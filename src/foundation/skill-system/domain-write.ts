/**
 * Phase 2336 Step G: per-skill domain business writes.
 *
 * Durable business intent precedes every begin/save/publish action. VersionStore
 * owns content CAS; registry is entered only for short member/PoolView updates.
 * No legacy repositoryDir/workspaceParent/stateDir is used by this module.
 */
import * as path from 'path';
import type { AuditLog } from '../audit/index.js';
import { copyDirAbsolute, isFileNotFound, type FileSystem } from '../fs/index.js';
import { parseFrontmatterFrame } from '../messaging/index.js';
import { formatErr, newUuid, sha256Hex } from '../node-utils/index.js';
import {
  type PublishResult,
  type VersionId,
  type VersionStore,
} from '../version-store/index.js';
import { SKILL_AUDIT_EVENTS } from './audit-events.js';
import { openSkillDomain, planSkillDomain, type SkillDomain } from './domain-factory.js';
import { createSkillDomainMigration, type SkillDomainMigrationRecord } from './domain-migration.js';
import { createSkillDomainRegistry } from './domain-registry.js';
import {
  type DomainRegistryMember,
  type DomainRegistryRecord,
  type DomainFirstWriteIntent,
  DomainRegistryError,
  type PoolId,
  type PoolView,
  type SkillId,
} from './domain-types.js';
import {
  createDomainSkillEditStore,
  skillEditId,
  type DomainSkillEditRecord,
  type DomainSkillEditStore,
  type DomainViewIntent,
  type DomainWriteRecoveryFact,
} from './edit-store.js';
import type { SkillPoolBinding } from './pool-binding.js';
import type { PoolReadRoute, SkillVersionRefStore } from './version-ref.js';
import {
  SkillVersionError,
  type BeginEditInput,
  type ImportSkillInput,
  type RetryEditInput,
  type SkillBasis,
  type SkillEditHandle,
  type SkillEditInfo,
  type SkillPublishResult,
  type SubmitEditResult,
} from './version-types.js';
import { REAL_VERSION_STORE_ACCESS, type VersionStoreAccess } from './version-store-access.js';

const SKILL_NAME = /^[a-z0-9-]+$/;
const MAX_BASIS_CHARS = 16_000;
const UNPUBLISHABLE_ACTORS = new Set(['unattributed', 'unspecified']);
const DOMAIN_IMPORTS_DIR = 'imports';
const DOMAIN_MEMBERS_DIR = 'members';

export interface DomainImportRecord {
  schema: 2;
  operationId: string;
  skill: string;
  source: string;
  metadata: string;
  poolId: string;
  skillId: string;
  domainId: string;
  repositoryDir: string;
  repositoryId: string;
  base: string;
  baseGeneration: string;
  basePathRevision: string | null;
  beginOperationId: string;
  saveOperationId: string;
  publishOperationId: string;
  candidate: string | null;
  status: 'intent' | 'prepared' | 'completed';
  publishStarted: boolean;
  activateOnPublish: boolean;
  publishedVersion?: string;
  poolViewId?: string;
  viewIntent?: DomainViewIntent;
  result?: SkillPublishResult;
  recovery?: DomainWriteRecoveryFact;
  createdAt: string;
  updatedAt: string;
}

interface DomainRetirementRecord {
  schema: 1;
  operationId: string;
  poolId: string;
  skillId: string;
  domainId: string;
  status: 'intent' | 'completed';
  viewIntent?: DomainViewIntent & { retire: string[] };
  viewId?: string;
}

interface DomainContext {
  route: PoolReadRoute & { source: 'domain'; poolId: PoolId };
  migration: SkillDomainMigrationRecord;
  registry: DomainRegistryRecord;
}

export interface SkillDomainWriterOptions {
  binding: SkillPoolBinding;
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
  versionRefs: SkillVersionRefStore;
  /** 测试注入；生产为空，用真实 VersionStore。 */
  versionStore?: VersionStoreAccess;
}

export interface SkillDomainWriter {
  importSkill(input: ImportSkillInput): Promise<SkillPublishResult>;
  beginEdit(input: BeginEditInput, parentEditId?: string | null): Promise<SkillEditHandle>;
  submitEdit(editId: string): Promise<SubmitEditResult>;
  retryEdit(input: RetryEditInput): Promise<SkillEditHandle>;
  cancelEdit(editId: string): Promise<SkillEditInfo>;
  editStatus(editId: string): Promise<SkillEditInfo>;
  editHistory(skillName?: string): Promise<readonly SkillEditInfo[]>;
  loadEdit(editId: string): Promise<DomainSkillEditRecord | null>;
  /** Internal member lifecycle API; installation's per-target semantics are untouched. */
  retireMember(input: { name: string; operationId: string }): Promise<PoolView>;
}

function invalid(message: string, cause?: unknown): SkillVersionError {
  return new SkillVersionError('invalid_argument', message, { cause });
}

function storeError(message: string, cause?: unknown): SkillVersionError {
  return new SkillVersionError('store_error', message, { cause });
}

function validateName(name: string): string {
  if (typeof name !== 'string' || !SKILL_NAME.test(name)) {
    throw invalid(`skill name must match ${SKILL_NAME.source}: ${JSON.stringify(name)}`);
  }
  return name;
}

function validateBasis(basis: SkillBasis): string {
  if (basis === null || typeof basis !== 'object' || typeof basis.actor !== 'string'
      || basis.actor.length === 0 || typeof basis.reason !== 'string' || basis.reason.length === 0
      || !Array.isArray(basis.sourceRefs) || basis.sourceRefs.some(ref => typeof ref !== 'string')) {
    throw invalid('basis must have non-empty actor/reason and string[] sourceRefs');
  }
  const metadata = JSON.stringify({ actor: basis.actor, reason: basis.reason, sourceRefs: basis.sourceRefs });
  if (metadata.length > MAX_BASIS_CHARS) throw invalid(`basis exceeds ${MAX_BASIS_CHARS} chars when serialized`);
  return metadata;
}

function isPublishable(metadata: string): boolean {
  const basis = JSON.parse(metadata) as SkillBasis;
  return basis.reason.trim() !== '' && !UNPUBLISHABLE_ACTORS.has(basis.actor.trim().toLowerCase());
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown): boolean { return value === undefined || typeof value === 'string'; }

function assertViewIntent(value: unknown): void {
  if (value === undefined) return;
  if (!isObject(value) || typeof value.requestId !== 'string' || !Number.isSafeInteger(value.expectedEpoch)
      || !Array.isArray(value.activate) || !Array.isArray(value.versions)) throw new Error('invalid domain view intent');
}

function assertImportRecord(value: unknown, operationId: string): asserts value is DomainImportRecord {
  if (!isObject(value) || value.schema !== 2 || value.operationId !== operationId
      || typeof value.skill !== 'string' || typeof value.source !== 'string' || typeof value.metadata !== 'string'
      || typeof value.poolId !== 'string' || typeof value.skillId !== 'string' || typeof value.domainId !== 'string'
      || typeof value.repositoryDir !== 'string' || !path.isAbsolute(value.repositoryDir)
      || typeof value.repositoryId !== 'string' || typeof value.base !== 'string'
      || value.baseGeneration !== value.base
      || !(value.basePathRevision === null || typeof value.basePathRevision === 'string')
      || typeof value.beginOperationId !== 'string' || typeof value.saveOperationId !== 'string'
      || typeof value.publishOperationId !== 'string' || typeof value.publishStarted !== 'boolean'
      || typeof value.activateOnPublish !== 'boolean'
      || !(value.candidate === null || typeof value.candidate === 'string')
      || !['intent', 'prepared', 'completed'].includes(value.status as string)
      || !optionalString(value.publishedVersion) || !optionalString(value.poolViewId)
      || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') {
    throw storeError(`corrupt domain import record: ${operationId}`);
  }
  try { assertViewIntent(value.viewIntent); } catch (error) { throw storeError('corrupt domain import view intent', error); }
  if (value.status === 'completed' && value.result === undefined) {
    throw storeError(`completed domain import lacks its business result: ${operationId}`);
  }
}

function resultShape(value: PublishResult): SkillPublishResult {
  if (value.kind === 'published') return { kind: 'published', version: value.version as string };
  if (value.kind === 'conflict') {
    return { kind: 'conflict', current: value.current as string, retainedCandidate: value.retainedCandidate as string };
  }
  return { kind: 'busy', operationId: value.operationId };
}

export function createSkillDomainWriter(opts: SkillDomainWriterOptions): SkillDomainWriter {
  const access = opts.versionStore ?? REAL_VERSION_STORE_ACCESS;
  const routingFs = opts.fsFactory(opts.binding.routingDir);
  const edits: DomainSkillEditStore = createDomainSkillEditStore(routingFs);
  const registry = createSkillDomainRegistry({ routingDir: opts.binding.routingDir, fsFactory: opts.fsFactory, audit: opts.audit });
  const migration = createSkillDomainMigration({
    fsFactory: opts.fsFactory, audit: opts.audit, versionStore: opts.versionStore,
  });

  function importPath(operationId: string): string {
    return `${DOMAIN_IMPORTS_DIR}/${sha256Hex(`domain-import:${operationId}`)}.json`;
  }

  async function loadImport(operationId: string): Promise<DomainImportRecord | null> {
    let raw: string;
    try { raw = await routingFs.read(importPath(operationId)); } catch (error) {
      if (isFileNotFound(error)) return null;
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw) as unknown; } catch (error) {
      throw storeError(`corrupt domain import JSON: ${operationId}`, error);
    }
    assertImportRecord(parsed, operationId);
    return parsed;
  }

  async function saveImport(record: DomainImportRecord): Promise<void> {
    assertImportRecord(record, record.operationId);
    record.updatedAt = new Date().toISOString();
    const receipt = await routingFs.writeAtomic(importPath(record.operationId), JSON.stringify(record, null, 2));
    if (receipt.kind !== 'durable') {
      throw storeError(`domain import record durability is ${receipt.kind}`, receipt.error);
    }
  }

  async function context(): Promise<DomainContext> {
    const route = await opts.versionRefs.poolRoute();
    if (route.source !== 'domain' || route.poolId === null) throw invalid('domain writer requires a domain pool route');
    const current = await registry.snapshot();
    const migrationId = current.migrationRoute?.migrationId;
    if (migrationId === undefined) throw new SkillVersionError('migration_blocked', 'domain route lacks migrationId');
    const record = (await migration.status({ binding: opts.binding, migrationId })).record;
    if (record.state !== 'cutover_read' || record.poolId !== route.poolId
        || current.poolId !== route.poolId || current.migrationRoute?.migrationId !== record.migrationId) {
      throw new SkillVersionError('migration_blocked', 'domain writes require the matching cutover_read migration route');
    }
    if (current.writesEnabled !== true) {
      throw new SkillVersionError('migration_blocked',
        'skill domain writes remain disabled; explicitly run skill pool-migrate enable-writes with --confirm-no-rollback',
        { evidence: ['domains.json', `migrationId=${record.migrationId}`, 'writesEnabled=false'] });
    }
    return { route: route as DomainContext['route'], migration: record, registry: current };
  }

  function requireRecordContext(record: { poolId: string; skillId: string; domainId: string }, current: DomainContext): DomainRegistryMember {
    if (record.poolId !== current.route.poolId) throw storeError('domain operation belongs to another pool');
    const member = current.registry.members.find(candidate => candidate.skillId === record.skillId
      && candidate.domainId === record.domainId);
    if (member === undefined) throw storeError('domain operation lost its persistent member generation');
    return member;
  }

  function pathsFor(current: DomainContext, member: Pick<DomainRegistryMember, 'domainId'>) {
    return planSkillDomain(current.migration.domainParent, current.route.poolId, member.domainId);
  }

  async function openExisting(current: DomainContext, member: DomainRegistryMember, expectedRepositoryId?: string): Promise<SkillDomain> {
    const paths = pathsFor(current, member);
    const inspection = await access.inspectRepository({
      repositoryDir: paths.repositoryDir, fs: opts.fsFactory(paths.repositoryDir),
    });
    if (inspection.kind !== 'ready') throw storeError(`domain repository is not ready: ${paths.repositoryDir}`);
    if (expectedRepositoryId !== undefined && inspection.repositoryId !== expectedRepositoryId) {
      throw storeError(`domain repository identity drifted: ${member.domainId}`);
    }
    return openSkillDomain({
      domainParent: current.migration.domainParent,
      fsFactory: opts.fsFactory,
      audit: opts.audit,
      versionStore: opts.versionStore,
    }, {
      poolId: current.route.poolId, domainId: member.domainId,
      expectedRepositoryId: inspection.repositoryId, create: false,
    });
  }

  async function openRecordStore(
    current: DomainContext,
    record: { poolId: string; skillId: string; domainId: string; repositoryId: string; repositoryDir: string },
  ): Promise<{ member: DomainRegistryMember; domain: SkillDomain }> {
    const member = requireRecordContext(record, current);
    const domain = await openExisting(current, member, record.repositoryId);
    if (domain.repositoryDir !== record.repositoryDir) throw storeError('domain operation repository path drifted');
    return { member, domain };
  }

  interface ReservedTarget {
    member: DomainRegistryMember;
    /** Active members capture the public PoolView generation without touching VersionStore. */
    base: VersionId | null;
    activateOnPublish: boolean;
  }

  async function reserveTarget(
    current: DomainContext,
    name: string,
    reservationRequestId: string,
    allowActive: boolean,
  ): Promise<ReservedTarget> {
    let member = current.registry.members.find(candidate => candidate.name === name && candidate.state !== 'retired');
    if (member?.state === 'preparing') {
      // Only the original requestId can replay this reservation. A different same-name
      // operation cannot adopt its hidden generation, even after a crash.
      member = await registry.prepareMember({
        name, requestId: reservationRequestId, expectedEpoch: member.createdAtEpoch - 1,
      });
    }
    if (member === undefined) {
      member = await registry.prepareMember({
        name, requestId: reservationRequestId, expectedEpoch: current.registry.epoch,
      });
    }
    if (member.state === 'active') {
      if (!allowActive) {
        throw new DomainRegistryError('duplicate_name', `domain import requires a new member; active name exists: ${name}`);
      }
      const visible = current.registry.currentView?.members.find(candidate => candidate.skillId === member!.skillId);
      if (visible === undefined) throw storeError(`active domain member is absent from PoolView: ${name}`);
      return { member, base: visible.version, activateOnPublish: false };
    }
    return { member, base: null, activateOnPublish: true };
  }

  async function openTarget(current: DomainContext, reserved: ReservedTarget): Promise<{
    member: DomainRegistryMember;
    domain: SkillDomain;
    base: VersionId;
    basePathRevision: VersionId | null;
    activateOnPublish: boolean;
  }> {
    const { member, activateOnPublish } = reserved;
    // The caller persists the first-write boundary before entering this function:
    // even repository inspection/creation and base observation are subsequent VS actions.
    const domain = activateOnPublish
      ? await openSkillDomain({
        domainParent: current.migration.domainParent, fsFactory: opts.fsFactory, audit: opts.audit,
        versionStore: opts.versionStore,
      }, {
        poolId: current.route.poolId, domainId: member.domainId, create: true, resumeCreation: true,
      })
      : await openExisting(current, member);
    const base = reserved.base ?? await domain.store.readPublished();
    return {
      member, domain, base,
      basePathRevision: await domain.store.pathRevision(base, 'content'),
      activateOnPublish,
    };
  }

  async function bindVersion(record: {
    poolId: string; skillId: string; domainId: string; repositoryDir: string; skillName?: string; skill?: string;
  }, member: DomainRegistryMember, version: string): Promise<void> {
    await opts.versionRefs.bindDomainVersion({
      poolId: record.poolId as PoolId, skillId: record.skillId as SkillId,
      name: member.name, domainId: member.domainId,
      version: version as VersionId, repositoryDir: record.repositoryDir,
    });
  }

  async function token(record: {
    poolId: string; skillId: string; domainId: string; repositoryDir: string;
  }, member: DomainRegistryMember, version: string): Promise<string> {
    return opts.versionRefs.issueDomainToken({
      source: 'domain', version: version as VersionId, prefix: 'content', repositoryDir: record.repositoryDir,
      poolId: record.poolId as PoolId, skillId: record.skillId as SkillId, domainId: member.domainId,
    }, member.name);
  }

  async function firstWrite(
    current: DomainContext,
    member: DomainRegistryMember,
    operationKind: DomainFirstWriteIntent['operationKind'],
    requestId: string,
    operationId: string,
  ): Promise<void> {
    const prior = current.registry.firstWriteIntent;
    if (prior?.requestId === requestId) {
      if (prior.operationId !== operationId || prior.operationKind !== operationKind
          || prior.skillId !== member.skillId || prior.domainId !== member.domainId) {
        throw invalid(`first write requestId replayed with different identity: ${requestId}`);
      }
      return;
    }
    await registry.recordFirstWriteIntent({
      requestId, operationId, operationKind, migrationId: current.migration.migrationId,
      poolId: current.route.poolId, skillId: member.skillId, domainId: member.domainId,
      at: new Date().toISOString(),
    });
  }

  function viewIntentFor(
    record: { publishOperationId: string | null; skillId: string; activateOnPublish: boolean },
    version: string,
    current: DomainRegistryRecord,
  ): DomainViewIntent {
    if (current.currentView === undefined) throw storeError('domain write requires an existing migration PoolView');
    const operationId = record.publishOperationId;
    if (operationId === null) throw storeError('domain write lacks publishOperationId');
    const versions = current.currentView.members
      .filter(member => member.skillId !== record.skillId)
      .map(member => ({ skillId: member.skillId as string, version: member.version as string }));
    versions.push({ skillId: record.skillId, version });
    return {
      requestId: `domain-view-${operationId}`, expectedEpoch: current.epoch,
      activate: record.activateOnPublish ? [record.skillId] : [], versions,
    };
  }

  async function persistRecovery(
    record: DomainSkillEditRecord | DomainImportRecord,
    stage: DomainWriteRecoveryFact['stage'],
    error: unknown,
  ): Promise<void> {
    record.recovery = { stage, cause: formatErr(error), at: new Date().toISOString() };
    if ('editId' in record) await edits.save(record);
    else await saveImport(record);
  }

  function auditFailure(operation: string, identity: { operationId?: string; editId?: string }, error: unknown): void {
    opts.audit.write(
      SKILL_AUDIT_EVENTS.DOMAIN_OPERATION_FAILED,
      `operation=${operation}`, `cause=${formatErr(error)}`,
      ...(identity.operationId !== undefined ? [`operation_id=${identity.operationId}`] : []),
      ...(identity.editId !== undefined ? [`edit_id=${identity.editId}`] : []),
    );
  }

  async function validateCandidate(
    store: VersionStore,
    candidate: string,
    identity: { editId?: string; operationId?: string; skill: string },
  ): Promise<void> {
    const tmpRel = `tmp/domain-write-${newUuid()}`;
    const tmpAbs = path.join(opts.binding.routingDir, tmpRel);
    let failure: string | null = null;
    try {
      const prefixes = await store.listPrefixes(candidate as VersionId);
      if (prefixes.length !== 1 || prefixes[0] !== 'content') {
        throw new Error(`candidate root must contain only content, got ${JSON.stringify(prefixes)}`);
      }
      await store.exportVersion(candidate as VersionId, 'content', tmpAbs);
      const content = await opts.fsFactory(tmpAbs).read('SKILL.md');
      parseFrontmatterFrame(content, { eofTolerant: true });
    } catch (error) {
      failure = `candidate SKILL.md for "${identity.skill}" is missing or invalid: ${formatErr(error)}`;
    } finally {
      await routingFs.removeDir(tmpRel).catch(() => undefined);
    }
    if (failure !== null) {
      opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_VALIDATION_FAILED,
        `skill=${identity.skill}`, `candidate=${candidate}`, `reason=${failure}`,
        ...(identity.editId !== undefined ? [`editId=${identity.editId}`] : []),
        ...(identity.operationId !== undefined ? [`operationId=${identity.operationId}`] : []),
      );
      throw invalid(`${failure} (candidate ${candidate} retained)`);
    }
  }

  async function advanceView(
    record: DomainSkillEditRecord | DomainImportRecord,
    version: string,
  ): Promise<PoolView> {
    for (;;) {
      if (record.viewIntent === undefined) {
        const current = await registry.snapshot();
        record.viewIntent = viewIntentFor(record, version, current);
        if ('editId' in record) await edits.save(record);
        else await saveImport(record);
      }
      const intent = record.viewIntent;
      try {
        return await registry.advanceView({
          requestId: intent.requestId, expectedEpoch: intent.expectedEpoch,
          activate: intent.activate as SkillId[], versions: intent.versions.map(entry => ({
            skillId: entry.skillId as SkillId, version: entry.version as VersionId,
          })),
        });
      } catch (error) {
        if (!(error instanceof DomainRegistryError) || error.kind !== 'epoch_conflict') throw error;
        // epoch_conflict is a definite not-applied result under the registry lock.
        // Rebase only the visibility intent onto the latest complete PoolView; the
        // content candidate and publishRoot expected generation remain untouched.
        const current = await registry.snapshot();
        record.viewIntent = viewIntentFor(record, version, current);
        if ('editId' in record) await edits.save(record);
        else await saveImport(record);
      }
    }
  }

  async function editInfo(record: DomainSkillEditRecord, member?: DomainRegistryMember): Promise<SkillEditInfo> {
    const resolvedMember = member ?? (await registry.snapshot()).members.find(candidate =>
      candidate.skillId === record.skillId && candidate.domainId === record.domainId);
    if (resolvedMember === undefined) throw storeError(`domain edit lost member generation: ${record.editId}`);
    const publicVersion = async (version: string | null) => version === null ? null : token(record, resolvedMember, version);
    return {
      editId: record.editId, requestId: record.requestId, skillName: record.skillName,
      base: await publicVersion(record.base) as string,
      basePathRevision: await publicVersion(record.basePathRevision),
      candidate: await publicVersion(record.candidate),
      status: record.status, parentEditId: record.parentEditId,
      publishOperationId: record.publishOperationId,
      version: record.status === 'published' ? await publicVersion(record.version) : null,
      current: record.status === 'conflict' ? await publicVersion(record.current) : null,
      basis: JSON.parse(record.metadata) as SkillBasis,
      createdAt: record.createdAt, updatedAt: record.updatedAt,
    };
  }

  async function editHandle(record: DomainSkillEditRecord, member: DomainRegistryMember): Promise<SkillEditHandle> {
    if (record.workspaceId === null) throw storeError(`domain edit ${record.editId} has no workspace`);
    return {
      editId: record.editId, skillName: record.skillName,
      path: path.join(record.repositoryDir, '..', 'workspaces', record.workspaceId, 'content'),
      base: await token(record, member, record.base),
      basePathRevision: record.basePathRevision === null ? null : await token(record, member, record.basePathRevision),
    };
  }

  async function publicImport(record: DomainImportRecord, member: DomainRegistryMember): Promise<SkillPublishResult> {
    const result = record.result;
    if (result === undefined) throw storeError(`domain import has no completed result: ${record.operationId}`);
    if (result.kind === 'published') {
      return { kind: 'published', version: await token(record, member, result.version) };
    }
    if (result.kind === 'conflict') {
      return {
        kind: 'conflict', current: await token(record, member, result.current),
        retainedCandidate: await token(record, member, result.retainedCandidate),
      };
    }
    return result;
  }

  async function publishRoot(store: VersionStore, record: {
    publishOperationId: string; candidate: string; baseGeneration: string; metadata: string;
  }): Promise<PublishResult> {
    // A no-change candidate is already fully validated; never manufacture a new VS operation.
    if (record.candidate === record.baseGeneration) {
      const current = await store.readPublished();
      return current === record.baseGeneration
        ? { kind: 'published', version: current }
        : { kind: 'conflict', current, retainedCandidate: record.candidate as VersionId };
    }
    return store.publishRoot({
      operationId: record.publishOperationId, candidate: record.candidate as VersionId,
      expected: record.baseGeneration as VersionId, metadata: record.metadata,
    });
  }

  async function inspectOrPublish(store: VersionStore, record: {
    publishOperationId: string; candidate: string; baseGeneration: string; metadata: string;
  }): Promise<PublishResult> {
    const inspection = await store.inspectOperation(record.publishOperationId);
    if (inspection.kind !== 'unknown' && inspection.kind !== 'root_publish') {
      throw storeError(`domain publish operation has wrong kind: ${record.publishOperationId}`);
    }
    if (inspection.kind === 'root_publish') {
      if (inspection.metadata !== record.metadata) throw invalid('domain publish operation metadata drifted');
      if (inspection.status === 'completed' && inspection.result !== undefined) return inspection.result;
    }
    return publishRoot(store, record);
  }

  async function beginDomainEdit(
    input: BeginEditInput,
    metadata: string,
    parentEditId: string | null,
  ): Promise<SkillEditHandle> {
    const editId = skillEditId(input.requestId);
    const existing = await edits.load(editId);
    if (existing !== null) {
      if (existing.requestId !== input.requestId || existing.skillName !== input.skillName
          || existing.metadata !== metadata || existing.parentEditId !== parentEditId) {
        throw invalid('requestId replayed with different domain edit inputs or generations');
      }
      const current = await context();
      const member = requireRecordContext(existing, current);
      await firstWrite(current, member, 'edit', input.requestId, existing.publishOperationId as string);
      const { domain } = await openRecordStore(current, existing);
      // These bindings precede begin on the original attempt and are also repaired here;
      // a crash between the business intent and either binding must not strand the replay.
      await bindVersion(existing, member, existing.base);
      if (existing.basePathRevision !== null) await bindVersion(existing, member, existing.basePathRevision);
      if (existing.workspaceId === null) {
        const workspace = await domain.store.begin({
          operationId: `edit-begin-${existing.editId}`, base: existing.base as VersionId,
        });
        await opts.fsFactory(workspace.path).ensureDir('content');
        existing.workspaceId = workspace.id;
        existing.status = 'editing';
        await edits.save(existing);
      }
      return editHandle(existing, member);
    }

    const current = await context();
    const reserved = await reserveTarget(current, input.skillName, `domain-edit-member-${input.requestId}`, true);
    await firstWrite(current, reserved.member, 'edit', input.requestId, `edit-publish-${editId}`);
    const target = await openTarget(current, reserved);
    const now = new Date().toISOString();
    const record: DomainSkillEditRecord = {
      schema: 2, editId, requestId: input.requestId, skillName: input.skillName,
      repositoryDir: target.domain.repositoryDir, repositoryId: target.domain.repositoryId,
      poolId: current.route.poolId, skillId: target.member.skillId, domainId: target.member.domainId,
      metadata, base: target.base as string, baseGeneration: target.base as string,
      basePathRevision: target.basePathRevision as string | null,
      workspaceId: null, candidate: null, status: 'preparing', parentEditId,
      publishOperationId: `edit-publish-${editId}`, publishStarted: false,
      activateOnPublish: target.activateOnPublish, version: null, current: null,
      createdAt: now, updatedAt: now,
    };
    await edits.save(record);
    await bindVersion(record, target.member, record.base);
    if (record.basePathRevision !== null) await bindVersion(record, target.member, record.basePathRevision);
    const workspace = await target.domain.store.begin({
      operationId: `edit-begin-${editId}`, base: target.base,
    });
    await opts.fsFactory(workspace.path).ensureDir('content');
    record.workspaceId = workspace.id;
    record.status = 'editing';
    await edits.save(record);
    opts.audit.write(
      parentEditId === null ? SKILL_AUDIT_EVENTS.VERSION_EDIT_BEGAN : SKILL_AUDIT_EVENTS.VERSION_EDIT_RETRIED,
      `dir=${record.repositoryDir}`, `skill=${record.skillName}`, `editId=${editId}`,
      `base=${record.base}`, `poolId=${record.poolId}`, `skillId=${record.skillId}`, `domainId=${record.domainId}`,
      ...(parentEditId === null ? [] : [`parent=${parentEditId}`]),
    );
    return editHandle(record, target.member);
  }

  async function finalizeEdit(
    record: DomainSkillEditRecord,
    result: PublishResult,
    member: DomainRegistryMember,
  ): Promise<SubmitEditResult> {
    if (result.kind === 'busy') {
      return { kind: 'busy', editId: record.editId, operationId: result.operationId };
    }
    if (result.kind === 'conflict') {
      await bindVersion(record, member, result.current as string);
      if (record.candidate !== null) await bindVersion(record, member, record.candidate);
      record.status = 'conflict';
      record.current = result.current as string;
      delete record.recovery;
      await edits.save(record);
      opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_CONFLICT,
        `dir=${record.repositoryDir}`, `skill=${record.skillName}`, `editId=${record.editId}`,
        `current=${record.current}`, `candidate=${record.candidate}`, `poolId=${record.poolId}`,
      );
      return {
        kind: 'conflict', editId: record.editId,
        base: await token(record, member, record.base), current: await token(record, member, record.current),
        candidate: await token(record, member, record.candidate as string),
      };
    }

    record.publishedVersion = result.version as string;
    try { await edits.save(record); } catch (error) {
      await persistRecovery(record, 'commit-fact', error);
      throw error;
    }
    try { await bindVersion(record, member, result.version as string); } catch (error) {
      await persistRecovery(record, 'version-binding', error);
      throw error;
    }
    let view: PoolView;
    try { view = await advanceView(record, result.version as string); } catch (error) {
      await persistRecovery(record, 'pool-view', error);
      throw error;
    }
    record.poolViewId = view.viewId;
    try { await edits.save(record); } catch (error) {
      await persistRecovery(record, 'pool-view', error);
      throw error;
    }
    record.status = 'published';
    record.version = result.version as string;
    delete record.recovery;
    try { await edits.save(record); } catch (error) {
      await persistRecovery(record, 'business-receipt', error);
      throw error;
    }
    opts.audit.write(
      SKILL_AUDIT_EVENTS.VERSION_EDIT_PUBLISHED,
      `dir=${record.repositoryDir}`, `skill=${record.skillName}`, `editId=${record.editId}`,
      `version=${record.version}`, `poolId=${record.poolId}`, `skillId=${record.skillId}`,
      `domainId=${record.domainId}`, `viewId=${view.viewId}`,
    );
    return {
      kind: 'published', editId: record.editId,
      version: await token(record, member, record.version),
    };
  }

  async function submitDomainEdit(editId: string): Promise<SubmitEditResult> {
    const current = await context();
    const record = await edits.load(editId);
    if (record === null) throw new SkillVersionError('not_found', `no such domain skill edit: ${editId}`);
    const { member, domain } = await openRecordStore(current, record);
    if (record.status === 'published') {
      if (record.recovery !== undefined) {
        delete record.recovery;
        await edits.save(record);
      }
      return { kind: 'published', editId, version: await token(record, member, record.version as string) };
    }
    if (record.status === 'conflict') {
      return {
        kind: 'conflict', editId, base: await token(record, member, record.base),
        current: await token(record, member, record.current as string),
        candidate: await token(record, member, record.candidate as string),
      };
    }
    if (record.status === 'cancelled') throw invalid(`skill edit ${editId} is cancelled`);
    if (record.workspaceId === null) {
      throw invalid(`domain edit ${editId} has no workspace; replay beginEdit with the same requestId`);
    }

    if (record.candidate === null) {
      try {
        const candidate = await domain.store.save({
          workspaceId: record.workspaceId, operationId: `edit-save-${record.editId}`,
          message: `domain edit ${record.skillName}\n\n${(JSON.parse(record.metadata) as SkillBasis).reason}`,
        });
        record.candidate = candidate as string;
        record.status = 'saved';
        await edits.save(record);
        await bindVersion(record, member, candidate as string);
      } catch (error) {
        await persistRecovery(record, 'save', error);
        throw error;
      }
    }
    await validateCandidate(domain.store, record.candidate, { editId, skill: record.skillName });
    if (!isPublishable(record.metadata)) {
      return { kind: 'basis_required', editId, candidate: await token(record, member, record.candidate) };
    }
    if (!record.publishStarted) {
      record.publishStarted = true;
      await edits.save(record);
    }
    if (record.publishedVersion !== undefined) {
      return finalizeEdit(record, { kind: 'published', version: record.publishedVersion as VersionId }, member);
    }
    let result: PublishResult;
    try {
      result = await inspectOrPublish(domain.store, {
        publishOperationId: record.publishOperationId as string,
        candidate: record.candidate, baseGeneration: record.baseGeneration, metadata: record.metadata,
      });
    } catch (error) {
      await persistRecovery(record, 'publish', error);
      throw error;
    }
    return finalizeEdit(record, result, member);
  }

  async function retryDomainEdit(input: RetryEditInput): Promise<SkillEditHandle> {
    if (typeof input.requestId !== 'string' || input.requestId.length === 0) throw invalid('requestId must be non-empty');
    await context();
    const old = await edits.load(input.editId);
    if (old === null) throw new SkillVersionError('not_found', `no such domain skill edit: ${input.editId}`);
    if (old.status !== 'conflict') throw invalid(`only conflict edits can be retried: ${input.editId}`);
    // Business review creates a new operation and captures a new PoolView base. The old
    // candidate is neither rebased nor resubmitted with a newly observed expected value.
    return beginDomainEdit({
      skillName: old.skillName, requestId: input.requestId, basis: JSON.parse(old.metadata) as SkillBasis,
    }, old.metadata, old.editId);
  }

  async function cancelDomainEdit(editId: string): Promise<SkillEditInfo> {
    const current = await context();
    const record = await edits.load(editId);
    if (record === null) throw new SkillVersionError('not_found', `no such domain skill edit: ${editId}`);
    const { member, domain } = await openRecordStore(current, record);
    if (record.status === 'published' || record.status === 'conflict') {
      throw invalid(`skill edit ${editId} already ${record.status}`);
    }
    if (record.status === 'cancelled') return editInfo(record, member);
    if (record.publishStarted || record.publishedVersion !== undefined) {
      // A prepared/unknown/applied publish remains recoverable; cancellation cannot erase it.
      const result = await submitDomainEdit(editId);
      throw invalid(`domain edit ${editId} has a publish fact (${result.kind}); recover it instead of cancelling`);
    }
    if (record.status === 'editing' && record.workspaceId !== null && record.candidate === null) {
      try {
        const candidate = await domain.store.save({
          workspaceId: record.workspaceId, operationId: `edit-save-${record.editId}`,
          message: `cancel domain edit ${record.skillName}`,
        });
        record.candidate = candidate as string;
        await edits.save(record);
        await bindVersion(record, member, candidate as string);
      } catch (error) {
        await persistRecovery(record, 'save', error);
        throw storeError(`failed to save domain workspace before cancel; workspace retained: ${formatErr(error)}`, error);
      }
    }
    record.status = 'cancelled';
    delete record.recovery;
    await edits.save(record);
    opts.audit.write(
      SKILL_AUDIT_EVENTS.VERSION_EDIT_CANCELLED,
      `dir=${record.repositoryDir}`, `skill=${record.skillName}`, `editId=${editId}`, `candidate=${record.candidate}`,
    );
    return editInfo(record, member);
  }

  async function finalizeImport(
    record: DomainImportRecord,
    result: PublishResult,
    member: DomainRegistryMember,
  ): Promise<SkillPublishResult> {
    if (result.kind === 'busy') return { kind: 'busy', operationId: result.operationId };
    if (result.kind === 'conflict') {
      await bindVersion(record, member, result.current as string);
      if (record.candidate !== null) await bindVersion(record, member, record.candidate);
      record.status = 'completed';
      record.result = resultShape(result);
      delete record.recovery;
      await saveImport(record);
      opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_IMPORT_CONFLICT,
        `dir=${record.repositoryDir}`, `skill=${record.skill}`, `current=${result.current}`,
        `candidate=${result.retainedCandidate}`, `operationId=${record.operationId}`, `poolId=${record.poolId}`,
      );
      return publicImport(record, member);
    }
    record.publishedVersion = result.version as string;
    try { await saveImport(record); } catch (error) {
      await persistRecovery(record, 'commit-fact', error);
      throw error;
    }
    try { await bindVersion(record, member, result.version as string); } catch (error) {
      await persistRecovery(record, 'version-binding', error);
      throw error;
    }
    let view: PoolView;
    try { view = await advanceView(record, result.version as string); } catch (error) {
      await persistRecovery(record, 'pool-view', error);
      throw error;
    }
    record.poolViewId = view.viewId;
    try { await saveImport(record); } catch (error) {
      await persistRecovery(record, 'pool-view', error);
      throw error;
    }
    record.status = 'completed';
    record.result = { kind: 'published', version: result.version as string };
    delete record.recovery;
    try { await saveImport(record); } catch (error) {
      await persistRecovery(record, 'business-receipt', error);
      throw error;
    }
    opts.audit.write(
      SKILL_AUDIT_EVENTS.VERSION_IMPORT_PUBLISHED,
      `dir=${record.repositoryDir}`, `skill=${record.skill}`, `version=${result.version}`,
      `operationId=${record.operationId}`, `poolId=${record.poolId}`, `skillId=${record.skillId}`,
      `domainId=${record.domainId}`, `viewId=${view.viewId}`,
    );
    return publicImport(record, member);
  }

  async function importDomainSkill(input: ImportSkillInput, metadata: string): Promise<SkillPublishResult> {
    const existing = await loadImport(input.operationId);
    if (existing !== null) {
      if (existing.skill !== input.name || existing.metadata !== metadata || existing.source !== input.source) {
        throw invalid('operationId replayed with different domain import inputs or generations');
      }
      const current = await context();
      const member = requireRecordContext(existing, current);
      await firstWrite(current, member, 'import', input.operationId, input.operationId);
      const { domain } = await openRecordStore(current, existing);
      await bindVersion(existing, member, existing.base);
      if (existing.basePathRevision !== null) await bindVersion(existing, member, existing.basePathRevision);
      if (existing.status === 'completed') {
        if (existing.recovery !== undefined) {
          delete existing.recovery;
          await saveImport(existing);
        }
        return publicImport(existing, member);
      }
      if (existing.publishedVersion !== undefined) {
        return finalizeImport(existing, {
          kind: 'published', version: existing.publishedVersion as VersionId,
        }, member);
      }
      if (existing.candidate === null) {
        const workspace = await domain.store.begin({
          operationId: existing.beginOperationId, base: existing.base as VersionId,
        });
        await opts.fsFactory(workspace.path).removeDir('content').catch((error: unknown) => {
          if (!isFileNotFound(error)) throw error;
        });
        await copyDirAbsolute(input.source, path.join(workspace.path, 'content'));
        const candidate = await domain.store.save({
          workspaceId: workspace.id, operationId: existing.saveOperationId,
          message: `domain import ${input.name}\n\n${input.basis.reason}`,
        });
        existing.candidate = candidate as string;
        existing.status = 'prepared';
        await saveImport(existing);
        await bindVersion(existing, member, candidate as string);
      }
      await validateCandidate(domain.store, existing.candidate, { operationId: input.operationId, skill: input.name });
      if (!existing.publishStarted) {
        existing.publishStarted = true;
        await saveImport(existing);
      }
      const result = await inspectOrPublish(domain.store, {
        publishOperationId: existing.publishOperationId, candidate: existing.candidate,
        baseGeneration: existing.baseGeneration, metadata,
      });
      return finalizeImport(existing, result, member);
    }

    const current = await context();
    const reserved = await reserveTarget(current, input.name, `domain-import-member-${input.operationId}`, true);
    await firstWrite(current, reserved.member, 'import', input.operationId, input.operationId);
    const target = await openTarget(current, reserved);
    const now = new Date().toISOString();
    const record: DomainImportRecord = {
      schema: 2, operationId: input.operationId, skill: input.name, source: input.source, metadata,
      poolId: current.route.poolId, skillId: target.member.skillId, domainId: target.member.domainId,
      repositoryDir: target.domain.repositoryDir, repositoryId: target.domain.repositoryId,
      base: target.base as string, baseGeneration: target.base as string,
      basePathRevision: target.basePathRevision as string | null,
      beginOperationId: `${input.operationId}-begin`, saveOperationId: `${input.operationId}-save`,
      publishOperationId: input.operationId, candidate: null, status: 'intent', publishStarted: false,
      activateOnPublish: target.activateOnPublish, createdAt: now, updatedAt: now,
    };
    await saveImport(record);
    await bindVersion(record, target.member, record.base);
    if (record.basePathRevision !== null) await bindVersion(record, target.member, record.basePathRevision);

    const workspace = await target.domain.store.begin({ operationId: record.beginOperationId, base: target.base });
    await opts.fsFactory(workspace.path).removeDir('content').catch((error: unknown) => {
      if (!isFileNotFound(error)) throw error;
    });
    await copyDirAbsolute(input.source, path.join(workspace.path, 'content'));
    const candidate = await target.domain.store.save({
      workspaceId: workspace.id, operationId: record.saveOperationId,
      message: `domain import ${input.name}\n\n${input.basis.reason}`,
    });
    record.candidate = candidate as string;
    record.status = 'prepared';
    await saveImport(record);
    await bindVersion(record, target.member, candidate as string);
    await validateCandidate(target.domain.store, candidate as string, { operationId: input.operationId, skill: input.name });
    record.publishStarted = true;
    await saveImport(record);
    const result = await inspectOrPublish(target.domain.store, {
      publishOperationId: record.publishOperationId, candidate: record.candidate,
      baseGeneration: record.baseGeneration, metadata,
    });
    return finalizeImport(record, result, target.member);
  }

  function retirementPath(operationId: string): string {
    return `${DOMAIN_MEMBERS_DIR}/${sha256Hex(`domain-retire:${operationId}`)}.json`;
  }

  async function loadRetirement(operationId: string): Promise<DomainRetirementRecord | null> {
    let raw: string;
    try { raw = await routingFs.read(retirementPath(operationId)); } catch (error) {
      if (isFileNotFound(error)) return null;
      throw error;
    }
    const parsed = JSON.parse(raw) as DomainRetirementRecord;
    if (!isObject(parsed) || parsed.schema !== 1 || parsed.operationId !== operationId
        || typeof parsed.poolId !== 'string' || typeof parsed.skillId !== 'string'
        || typeof parsed.domainId !== 'string' || !['intent', 'completed'].includes(parsed.status)) {
      throw storeError(`corrupt domain retirement record: ${operationId}`);
    }
    return parsed;
  }

  async function saveRetirement(record: DomainRetirementRecord): Promise<void> {
    const receipt = await routingFs.writeAtomic(retirementPath(record.operationId), JSON.stringify(record, null, 2));
    if (receipt.kind !== 'durable') throw storeError('domain retirement record is not durable', receipt.error);
  }

  async function retireDomainMember(input: { name: string; operationId: string }): Promise<PoolView> {
    validateName(input.name);
    if (typeof input.operationId !== 'string' || input.operationId.length === 0) throw invalid('operationId must be non-empty');
    const existing = await loadRetirement(input.operationId);
    const current = await context();
    let record = existing;
    let member: DomainRegistryMember;
    if (record === null) {
      member = current.registry.members.find(candidate => candidate.name === input.name && candidate.state === 'active')
        ?? (() => { throw new SkillVersionError('not_found', `active domain member not found: ${input.name}`); })();
      record = {
        schema: 1, operationId: input.operationId, poolId: current.route.poolId,
        skillId: member.skillId, domainId: member.domainId, status: 'intent',
      };
      await saveRetirement(record);
    } else {
      if (record.poolId !== current.route.poolId) throw invalid('retirement operationId belongs to another pool');
      member = requireRecordContext(record, current);
    }
    if (record.status === 'completed') {
      const view = await registry.captureView(current.route.poolId);
      if (view === null || view.viewId !== record.viewId) throw storeError('retirement replay view mismatch');
      return view;
    }
    await firstWrite(current, member, 'retire', input.operationId, input.operationId);
    let view: PoolView;
    for (;;) {
      if (record.viewIntent === undefined) {
        const latest = await registry.snapshot();
        if (latest.currentView === undefined || member.state !== 'active') {
          throw storeError('retirement requires active member/view');
        }
        record.viewIntent = {
          requestId: `domain-retire-view-${input.operationId}`, expectedEpoch: latest.epoch,
          activate: [], retire: [member.skillId],
          versions: latest.currentView.members.filter(item => item.skillId !== member.skillId)
            .map(item => ({ skillId: item.skillId as string, version: item.version as string })),
        };
        await saveRetirement(record);
      }
      const intent = record.viewIntent;
      try {
        view = await registry.advanceView({
          requestId: intent.requestId, expectedEpoch: intent.expectedEpoch, retire: intent.retire as SkillId[],
          versions: intent.versions.map(item => ({ skillId: item.skillId as SkillId, version: item.version as VersionId })),
        });
        break;
      } catch (error) {
        if (!(error instanceof DomainRegistryError) || error.kind !== 'epoch_conflict') throw error;
        const latest = await registry.snapshot();
        const latestMember = latest.members.find(candidate => candidate.skillId === member.skillId
          && candidate.domainId === member.domainId);
        if (latest.currentView === undefined || latestMember?.state !== 'active') throw error;
        member = latestMember;
        record.viewIntent = {
          requestId: `domain-retire-view-${input.operationId}`, expectedEpoch: latest.epoch,
          activate: [], retire: [member.skillId],
          versions: latest.currentView.members.filter(item => item.skillId !== member.skillId)
            .map(item => ({ skillId: item.skillId as string, version: item.version as string })),
        };
        await saveRetirement(record);
      }
    }
    record.viewId = view.viewId;
    record.status = 'completed';
    await saveRetirement(record);
    return view;
  }

  return {
    async importSkill(input: ImportSkillInput): Promise<SkillPublishResult> {
      try {
        if (typeof input.operationId !== 'string' || input.operationId.length === 0) throw invalid('operationId must be non-empty');
        const metadata = validateBasis(input.basis);
        if (!path.isAbsolute(input.source) || path.normalize(input.source) !== input.source) {
          throw invalid(`source must be a normalized absolute path: ${input.source}`);
        }
        validateName(input.name);
        const sourceFs = opts.fsFactory(input.source);
        if (!(await sourceFs.exists('SKILL.md'))) throw invalid(`source has no SKILL.md: ${input.source}`);
        if (await sourceFs.exists('.git')) throw invalid(`source must not contain a .git entry: ${input.source}`);
        return await importDomainSkill(input, metadata);
      } catch (error) {
        auditFailure('import', { operationId: input.operationId }, error);
        throw error;
      }
    },
    async beginEdit(input: BeginEditInput, parentEditId: string | null = null): Promise<SkillEditHandle> {
      try {
        if (typeof input.requestId !== 'string' || input.requestId.length === 0) throw invalid('requestId must be non-empty');
        validateName(input.skillName);
        const metadata = validateBasis(input.basis);
        return await beginDomainEdit(input, metadata, parentEditId);
      } catch (error) {
        auditFailure(parentEditId === null ? 'begin' : 'retry', { operationId: input.requestId }, error);
        throw error;
      }
    },
    async submitEdit(editId: string): Promise<SubmitEditResult> {
      try { return await submitDomainEdit(editId); } catch (error) {
        auditFailure('submit', { editId }, error);
        throw error;
      }
    },
    retryEdit: retryDomainEdit,
    cancelEdit: cancelDomainEdit,
    async editStatus(editId: string): Promise<SkillEditInfo> {
      const record = await edits.load(editId);
      if (record === null) throw new SkillVersionError('not_found', `no such domain skill edit: ${editId}`);
      if (record.status === 'saved' && record.publishStarted) await submitDomainEdit(editId);
      return editInfo(record);
    },
    async editHistory(skillName?: string): Promise<readonly SkillEditInfo[]> {
      if (skillName !== undefined) validateName(skillName);
      const records = await edits.list();
      const result: SkillEditInfo[] = [];
      for (let index = records.length - 1; index >= 0; index -= 1) {
        const record = records[index];
        if (skillName !== undefined && record.skillName !== skillName) continue;
        if (record.status === 'saved' && record.publishStarted) await submitDomainEdit(record.editId);
        result.push(await editInfo(record));
      }
      return result;
    },
    loadEdit: edits.load,
    retireMember: retireDomainMember,
  };
}
