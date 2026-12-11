/**
 * Phase 2336 Step F-3/F-4: resumable baselines and read-only domain cutover.
 * Registry owns member/PoolView/route visibility atomically. Step G adds an
 * explicit enable-writes operation; rollback is confined to the first-write boundary.
 */
import * as path from 'path';
import { isFileNotFound } from '../fs/index.js';
import { formatErr, sha256Hex } from '../node-utils/index.js';
import {
  type VersionId,
  type VersionStore,
  type VersionStoreArchive,
} from '../version-store/index.js';
import { SKILL_AUDIT_EVENTS } from './audit-events.js';
import {
  openSkillDomain,
  planSkillDomain,
  SKILL_DOMAIN_CONTENT_PREFIX,
  type SkillDomainPaths,
} from './domain-factory.js';
import { createSkillDomainRegistry } from './domain-registry.js';
import {
  DomainRegistryError,
  type DomainId,
  type MigrationRouteBindingInput,
  type PoolView,
  type PoolId,
  type SkillDomainRegistry,
  type SkillId,
} from './domain-types.js';
import type { SkillPoolBinding } from './pool-binding.js';
import { withSkillStateLock } from './state-lock.js';
import { createSkillVersionRefStore } from './version-ref.js';
import {
  acquirePoolFence,
  inspectPoolFence,
  planPoolFence,
  releasePoolFence,
  type PoolFenceDependencies,
  type PoolFenceFacts,
} from './write-fence.js';
import { REAL_VERSION_STORE_ACCESS, type VersionStoreAccess } from './version-store-access.js';

export type SkillDomainMigrationState =
  | 'registered'
  | 'fenced'
  | 'drained'
  | 'frozen'
  | 'baselines_ready'
  | 'verified'
  | 'cutover_read';

export type SkillDomainMigrationStep = Exclude<
  SkillDomainMigrationState,
  'registered' | 'cutover_read'
>;
export type SkillDomainMigrationErrorKind =
  | 'invalid_argument'
  | 'not_found'
  | 'conflict'
  | 'blocked'
  | 'store_error';

export class SkillDomainMigrationError extends Error {
  readonly migrationId: string;
  readonly evidence: readonly string[];

  constructor(
    readonly kind: SkillDomainMigrationErrorKind,
    message: string,
    options: { migrationId: string; evidence?: readonly string[]; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.name = 'SkillDomainMigrationError';
    this.migrationId = options.migrationId;
    this.evidence = options.evidence ?? [];
  }
}

export interface SkillDomainMigrationInput {
  migrationId: string;
  binding: SkillPoolBinding;
  domainParent: string;
}

export interface LegacyMigrationPaths {
  repositoryDir: string;
  workspaceParent: string;
  stateDir: string;
  repositoryArchive: string;
  workspaceArchive: string;
  stateArchive: string;
}

export interface FrozenPoolFacts {
  repositoryId: string;
  version: VersionId;
  members: string[];
}

export interface MigrationFenceEvidence {
  check: 'acquire-and-inspect' | 'archive-treeFact-leak-detection';
  status: PoolFenceFacts['status'];
  targets: PoolFenceFacts['targets'];
  evidence: string[];
}

type MemberIntent = 'create' | 'begin' | 'export' | 'save' | 'publish' | 'verify';

export interface SkillDomainBaselineMapping extends SkillDomainPaths {
  name: string;
  sourcePrefix: string;
  skillId: SkillId;
  domainId: DomainId;
  repositoryId?: string;
  beginBase?: VersionId;
  workspaceId?: string;
  exportFact?: string;
  candidate?: VersionId;
  /** Only PublishResult.version is persisted as the public baseline identity. */
  baselineVersion?: VersionId;
  sourceFact?: string;
  baselineFact?: string;
  /** F-4 version-ref 持久绑定；不等于业务路由已公开。 */
  versionBindingId?: string;
  intents: MemberIntent[];
}

export interface RegistrationIntent {
  name: string;
  requestId: string;
  expectedEpoch: number;
}

export interface MigrationCutoverIntent extends MigrationRouteBindingInput {
  requestId: string;
  expectedEpoch: number;
  baselineDigest: string;
}

export interface MigrationCutoverEvidence {
  requestId: string;
  viewId: string;
  viewEpoch: number;
  routeEpoch: number;
}

export interface MigrationWriteEnableIntent {
  requestId: string;
  expectedEpoch: number;
}

export interface MigrationRollbackIntent {
  requestId: string;
  expectedEpoch: number;
  cutoverRequestId: string;
}

export interface MigrationRollbackEvidence {
  requestId: string;
  cutoverRequestId: string;
  fromEpoch: number;
  toEpoch: number;
}

export interface SkillDomainMigrationRecord {
  schema: 1;
  kind: 'skill-domain-migration';
  migrationId: string;
  inputDigest: string;
  binding: SkillPoolBinding;
  domainParent: string;
  poolId: PoolId;
  epoch: number;
  state: SkillDomainMigrationState;
  pendingStep: SkillDomainMigrationStep | null;
  legacy: LegacyMigrationPaths & { repositoryId: string };
  fenceEvidence?: MigrationFenceEvidence;
  drainEvidence?: MigrationFenceEvidence;
  freezeIntent?: FrozenPoolFacts;
  frozen?: FrozenPoolFacts;
  registrationIntents: RegistrationIntent[];
  members: SkillDomainBaselineMapping[];
  cutoverIntent?: MigrationCutoverIntent;
  cutoverEvidence?: MigrationCutoverEvidence;
  writeEnableIntent?: MigrationWriteEnableIntent;
  rollbackIntent?: MigrationRollbackIntent;
  rollbacks: MigrationRollbackEvidence[];
}

export interface SkillDomainMigrationStatus {
  record: SkillDomainMigrationRecord;
  fence: PoolFenceFacts | null;
}

export interface SkillDomainMigration {
  status(input: { binding: SkillPoolBinding; migrationId: string }): Promise<SkillDomainMigrationStatus>;
  prepareOrResume(input: SkillDomainMigrationInput): Promise<SkillDomainMigrationRecord>;
  cutover(input: { binding: SkillPoolBinding; migrationId: string }): Promise<SkillDomainMigrationRecord>;
  /** CLI 已显式确认；此处仍独立核验 cutover_read，不能靠文档或命令层代替。 */
  enableWrites(input: { binding: SkillPoolBinding; migrationId: string }): Promise<SkillDomainMigrationRecord>;
  rollback(input: { binding: SkillPoolBinding; migrationId: string }): Promise<SkillDomainMigrationRecord>;
}

const STATES: readonly SkillDomainMigrationState[] = [
  'registered', 'fenced', 'drained', 'frozen', 'baselines_ready', 'verified', 'cutover_read',
];
const NEXT_STEP: Record<
  Exclude<SkillDomainMigrationState, 'verified' | 'cutover_read'>,
  SkillDomainMigrationStep
> = {
  registered: 'fenced',
  fenced: 'drained',
  drained: 'frozen',
  frozen: 'baselines_ready',
  baselines_ready: 'verified',
};
const SKILL_NAME = /^[a-z0-9-]+$/;
const FILE_TYPE_MASK = 0o170000;
const SYMLINK_TYPE = 0o120000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVersion(value: unknown): value is VersionId {
  return typeof value === 'string' && value.length > 0;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sameBinding(left: SkillPoolBinding, right: SkillPoolBinding): boolean {
  return left.repositoryDir === right.repositoryDir
    && left.workspaceParent === right.workspaceParent
    && left.stateDir === right.stateDir
    && left.routingDir === right.routingDir;
}

function normalizedInput(input: SkillDomainMigrationInput): SkillDomainMigrationInput {
  const paths = [input.binding.repositoryDir, input.binding.workspaceParent,
    input.binding.stateDir, input.binding.routingDir, input.domainParent];
  if (paths.some(value => !path.isAbsolute(value) || path.normalize(value) !== value)) {
    throw new SkillDomainMigrationError(
      'invalid_argument', 'migration paths must be normalized absolute paths',
      { migrationId: input.migrationId },
    );
  }
  planPoolFence(input.binding, input.migrationId);
  return {
    migrationId: input.migrationId,
    binding: {
      repositoryDir: input.binding.repositoryDir,
      workspaceParent: input.binding.workspaceParent,
      stateDir: input.binding.stateDir,
      routingDir: input.binding.routingDir,
    },
    domainParent: input.domainParent,
  };
}

function digestInput(input: SkillDomainMigrationInput): string {
  return sha256Hex(JSON.stringify({ binding: input.binding, domainParent: input.domainParent }));
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative));
}

function assertDomainParentOutsideLegacy(input: SkillDomainMigrationInput): void {
  const legacy = [input.binding.repositoryDir, input.binding.workspaceParent, input.binding.stateDir];
  if (legacy.some(root => isInside(root, input.domainParent))) {
    throw new SkillDomainMigrationError(
      'conflict', 'domainParent must not be inside a fenced legacy resource',
      { migrationId: input.migrationId, evidence: legacy },
    );
  }
}

function legacyPaths(input: SkillDomainMigrationInput, repositoryId: string): LegacyMigrationPaths & { repositoryId: string } {
  const targets = planPoolFence(input.binding, input.migrationId);
  return {
    repositoryDir: input.binding.repositoryDir,
    workspaceParent: input.binding.workspaceParent,
    stateDir: input.binding.stateDir,
    repositoryArchive: targets.find(target => target.role === 'repository')?.archivePath ?? '',
    workspaceArchive: targets.find(target => target.role === 'workspaces')?.archivePath ?? '',
    stateArchive: targets.find(target => target.role === 'state')?.archivePath ?? '',
    repositoryId,
  };
}

function validateFrozen(value: unknown, hint: string): FrozenPoolFacts {
  if (!isRecord(value) || typeof value.repositoryId !== 'string' || value.repositoryId.length === 0
      || !isVersion(value.version) || !Array.isArray(value.members)
      || value.members.some(name => typeof name !== 'string' || !SKILL_NAME.test(name))) {
    throw new Error(`corrupt ${hint}`);
  }
  const members = [...value.members];
  if (new Set(members).size !== members.length) throw new Error(`ambiguous ${hint} member names`);
  return { repositoryId: value.repositoryId, version: value.version, members };
}

function validateRecord(
  value: unknown,
  binding: SkillPoolBinding,
  migrationId: string,
): SkillDomainMigrationRecord {
  if (!isRecord(value) || value.schema !== 1 || value.kind !== 'skill-domain-migration'
      || value.migrationId !== migrationId || typeof value.inputDigest !== 'string'
      || !isRecord(value.binding) || typeof value.domainParent !== 'string'
      || typeof value.poolId !== 'string' || !Number.isSafeInteger(value.epoch)
      || typeof value.state !== 'string' || !STATES.includes(value.state as SkillDomainMigrationState)
      || !Array.isArray(value.registrationIntents) || !Array.isArray(value.members)
      || !isRecord(value.legacy)) {
    throw new Error('corrupt or unsupported skill domain migration record');
  }
  const record = value as unknown as SkillDomainMigrationRecord;
  if (!sameBinding(record.binding, binding)
      || digestInput({ migrationId, binding, domainParent: record.domainParent }) !== record.inputDigest) {
    throw new Error('skill domain migration input digest or binding mismatch');
  }
  const stateIndex = STATES.indexOf(record.state);
  const expectedPending = record.state === 'verified' || record.state === 'cutover_read'
    ? null
    : NEXT_STEP[record.state];
  if (record.pendingStep !== null && record.pendingStep !== expectedPending) {
    throw new Error(`unexpected pending migration step: ${String(record.pendingStep)}`);
  }
  const expectedLegacy = legacyPaths({ migrationId, binding, domainParent: record.domainParent }, record.legacy.repositoryId);
  if (JSON.stringify(record.legacy) !== JSON.stringify(expectedLegacy)) {
    throw new Error('legacy/archive paths do not match the migration input');
  }
  if (record.freezeIntent !== undefined) validateFrozen(record.freezeIntent, 'freezeIntent');
  if (record.frozen !== undefined) validateFrozen(record.frozen, 'frozen');
  if (stateIndex >= STATES.indexOf('frozen') && record.frozen === undefined) {
    throw new Error('frozen migration state lacks frozen facts');
  }

  const registrationNames = new Set<string>();
  for (const intent of record.registrationIntents) {
    if (!isRecord(intent) || typeof intent.name !== 'string' || !SKILL_NAME.test(intent.name)
        || typeof intent.requestId !== 'string' || intent.requestId.length === 0
        || !Number.isSafeInteger(intent.expectedEpoch) || registrationNames.has(intent.name)) {
      throw new Error('corrupt or ambiguous registration intent');
    }
    registrationNames.add(intent.name);
  }
  const names = new Set<string>();
  const skills = new Set<string>();
  const domains = new Set<string>();
  const repositories = new Set<string>();
  for (const member of record.members) {
    if (!isRecord(member) || typeof member.name !== 'string' || !SKILL_NAME.test(member.name)
        || member.sourcePrefix !== member.name || typeof member.skillId !== 'string'
        || typeof member.domainId !== 'string' || member.contentPrefix !== SKILL_DOMAIN_CONTENT_PREFIX
        || !Array.isArray(member.intents) || names.has(member.name)
        || skills.has(member.skillId) || domains.has(member.domainId)) {
      throw new Error('corrupt or ambiguous domain baseline mapping');
    }
    const expectedPaths = planSkillDomain(record.domainParent, record.poolId, member.domainId);
    if (member.domainDir !== expectedPaths.domainDir || member.repositoryDir !== expectedPaths.repositoryDir
        || member.workspaceParent !== expectedPaths.workspaceParent || repositories.has(member.repositoryDir)) {
      throw new Error(`domain path collision or non-derived path: ${member.name}`);
    }
    if (isInside(binding.routingDir, member.repositoryDir) || isInside(binding.routingDir, member.workspaceParent)
        || [binding.repositoryDir, binding.workspaceParent, binding.stateDir]
          .some(root => isInside(root, member.repositoryDir) || isInside(root, member.workspaceParent))) {
      throw new Error(`domain path overlaps migration-owned or legacy state: ${member.name}`);
    }
    for (const field of ['repositoryId', 'beginBase', 'workspaceId', 'exportFact', 'candidate',
      'baselineVersion', 'sourceFact', 'baselineFact', 'versionBindingId'] as const) {
      if (member[field] !== undefined && typeof member[field] !== 'string') {
        throw new Error(`corrupt domain baseline field ${field}: ${member.name}`);
      }
    }
    names.add(member.name);
    skills.add(member.skillId);
    domains.add(member.domainId);
    repositories.add(member.repositoryDir);
  }
  if (record.frozen !== undefined
      && (record.members.some(member => !record.frozen?.members.includes(member.name))
        || (stateIndex >= STATES.indexOf('baselines_ready')
          && record.members.map(member => member.name).sort().join('\0')
            !== [...record.frozen.members].sort().join('\0')))) {
    throw new Error('baseline mappings do not exactly cover the frozen member list');
  }
  if (stateIndex >= STATES.indexOf('baselines_ready')
      && record.members.some(member => !isVersion(member.baselineVersion))) {
    throw new Error('baselines_ready lacks a PublishResult.version mapping');
  }
  if (stateIndex >= STATES.indexOf('verified')
      && record.members.some(member => typeof member.sourceFact !== 'string'
        || member.sourceFact !== member.baselineFact)) {
    throw new Error('verified migration lacks equal source/baseline tree facts');
  }
  if (!Array.isArray(record.rollbacks)) throw new Error('migration rollback evidence list is absent');
  const validRequest = (value: unknown): boolean => typeof value === 'string' && value.length > 0;
  const validEpoch = (value: unknown): boolean => typeof value === 'number'
    && Number.isSafeInteger(value) && value >= 0;
  if (record.cutoverIntent !== undefined) {
    const intent = record.cutoverIntent;
    if (!isRecord(intent) || !validRequest(intent.requestId) || !validEpoch(intent.expectedEpoch)
        || !validRequest(intent.baselineDigest)
        || intent.migrationId !== record.migrationId
        || intent.legacyRepositoryDir !== record.legacy.repositoryDir
        || intent.legacyStateArchive !== record.legacy.stateArchive
        || intent.legacyWorkspaceArchive !== record.legacy.workspaceArchive
        || intent.legacyRepositoryArchive !== record.legacy.repositoryArchive) {
      throw new Error('corrupt or mismatched cutover intent');
    }
  }
  if (record.cutoverEvidence !== undefined) {
    const evidence = record.cutoverEvidence;
    if (!isRecord(evidence) || !validRequest(evidence.requestId) || !validRequest(evidence.viewId)
        || !validEpoch(evidence.viewEpoch) || !validEpoch(evidence.routeEpoch)
        || evidence.routeEpoch < evidence.viewEpoch) throw new Error('corrupt cutover evidence');
  }
  if (record.writeEnableIntent !== undefined && (!isRecord(record.writeEnableIntent)
      || !validRequest(record.writeEnableIntent.requestId) || !validEpoch(record.writeEnableIntent.expectedEpoch))) {
    throw new Error('corrupt write enable intent');
  }
  if (record.rollbackIntent !== undefined && (!isRecord(record.rollbackIntent)
      || !validRequest(record.rollbackIntent.requestId) || !validEpoch(record.rollbackIntent.expectedEpoch)
      || !validRequest(record.rollbackIntent.cutoverRequestId))) {
    throw new Error('corrupt rollback intent');
  }
  const rollbackIds = new Set<string>();
  for (const evidence of record.rollbacks) {
    if (!isRecord(evidence) || !validRequest(evidence.requestId) || !validRequest(evidence.cutoverRequestId)
        || !validEpoch(evidence.fromEpoch) || !validEpoch(evidence.toEpoch)
        || evidence.toEpoch <= evidence.fromEpoch || rollbackIds.has(evidence.requestId)) {
      throw new Error('corrupt or ambiguous rollback evidence');
    }
    rollbackIds.add(evidence.requestId);
  }
  if (record.state === 'cutover_read'
      && (record.cutoverIntent === undefined || record.cutoverEvidence === undefined
        || record.cutoverIntent.requestId !== record.cutoverEvidence.requestId
        || record.epoch !== record.cutoverEvidence.routeEpoch
        || record.members.some(member => !validRequest(member.versionBindingId)))) {
    throw new Error('cutover_read lacks matching intent, binding and route evidence');
  }
  return record;
}

export interface SkillDomainMigrationDependencies extends PoolFenceDependencies {
  /** 测试注入；生产为空，用真实 VersionStore。 */
  versionStore?: VersionStoreAccess;
}

export function createSkillDomainMigration(deps: SkillDomainMigrationDependencies): SkillDomainMigration {
  const access = deps.versionStore ?? REAL_VERSION_STORE_ACCESS;
  const registryFor = (binding: SkillPoolBinding): SkillDomainRegistry => createSkillDomainRegistry({
    routingDir: binding.routingDir,
    fsFactory: deps.fsFactory,
    audit: deps.audit,
  });
  const refsFor = (binding: SkillPoolBinding) => createSkillVersionRefStore({
    routingDir: binding.routingDir,
    legacyRepositoryDir: binding.repositoryDir,
    fsFactory: deps.fsFactory,
    audit: deps.audit,
  });
  const recordName = (migrationId: string): string => `migrations/${migrationId}.domain.json`;

  async function readRecord(
    binding: SkillPoolBinding,
    migrationId: string,
  ): Promise<SkillDomainMigrationRecord | null> {
    let raw: string;
    try {
      raw = await deps.fsFactory(binding.routingDir).read(recordName(migrationId));
    } catch (error) {
      if (isFileNotFound(error)) return null;
      throw new SkillDomainMigrationError('store_error', 'skill domain migration record read failed', {
        migrationId, cause: error, evidence: [recordName(migrationId), formatErr(error)],
      });
    }
    try {
      return validateRecord(JSON.parse(raw) as unknown, binding, migrationId);
    } catch (error) {
      throw new SkillDomainMigrationError('conflict', 'skill domain migration record is corrupt or ambiguous', {
        migrationId, cause: error, evidence: [recordName(migrationId), formatErr(error)],
      });
    }
  }

  async function requireRecord(
    binding: SkillPoolBinding,
    migrationId: string,
  ): Promise<SkillDomainMigrationRecord> {
    const record = await readRecord(binding, migrationId);
    if (record === null) {
      throw new SkillDomainMigrationError('not_found', 'skill domain migration is not registered', { migrationId });
    }
    return record;
  }

  async function updateRecord(
    input: SkillDomainMigrationInput,
    update: (record: SkillDomainMigrationRecord) => void,
  ): Promise<SkillDomainMigrationRecord> {
    const stateFs = deps.fsFactory(input.binding.routingDir);
    await stateFs.ensureDir('.');
    return withSkillStateLock(stateFs, async () => {
      const current = await requireRecord(input.binding, input.migrationId);
      if (current.inputDigest !== digestInput(input)) {
        throw new SkillDomainMigrationError('conflict', 'same migrationId was resumed with different input', {
          migrationId: input.migrationId, evidence: [current.inputDigest, digestInput(input)],
        });
      }
      const next = clone(current);
      update(next);
      const validated = validateRecord(next, input.binding, input.migrationId);
      const receipt = await stateFs.writeAtomic(recordName(input.migrationId), JSON.stringify(validated, null, 2));
      if (receipt.kind !== 'durable') {
        throw new SkillDomainMigrationError(
          'store_error', `migration record update is not durable (${receipt.kind})`,
          { migrationId: input.migrationId, cause: receipt.error, evidence: [recordName(input.migrationId)] },
        );
      }
      return validated;
    });
  }

  async function register(input: SkillDomainMigrationInput): Promise<SkillDomainMigrationRecord> {
    const existing = await readRecord(input.binding, input.migrationId);
    if (existing !== null) {
      if (existing.inputDigest !== digestInput(input)) {
        throw new SkillDomainMigrationError('conflict', 'migrationId is already bound to different input', {
          migrationId: input.migrationId,
        });
      }
      return existing;
    }
    assertDomainParentOutsideLegacy(input);
    const route = await refsFor(input.binding).poolRoute();
    if (route.source !== 'legacy' || route.poolId !== null || route.repositoryDir !== input.binding.repositoryDir) {
      throw new SkillDomainMigrationError('conflict', 'F-3 requires the unchanged legacy pool read route', {
        migrationId: input.migrationId, evidence: [JSON.stringify(route)],
      });
    }
    const legacyInspection = await access.inspectRepository({
      repositoryDir: input.binding.repositoryDir,
      fs: deps.fsFactory(input.binding.repositoryDir),
    });
    if (legacyInspection.kind !== 'ready') {
      throw new SkillDomainMigrationError('blocked', 'legacy pool is not a complete ready VersionStore', {
        migrationId: input.migrationId,
        evidence: 'evidence' in legacyInspection ? legacyInspection.evidence : [legacyInspection.kind],
      });
    }
    const registry = registryFor(input.binding);
    const initialized = await registry.initialize();
    if (initialized.members.length !== 0 || initialized.currentView !== undefined) {
      throw new SkillDomainMigrationError('conflict', 'a fresh migration cannot reuse a non-empty registry or PoolView', {
        migrationId: input.migrationId, evidence: [JSON.stringify(initialized)],
      });
    }
    const stateFs = deps.fsFactory(input.binding.routingDir);
    await stateFs.ensureDir('.');
    return withSkillStateLock(stateFs, async () => {
      const raced = await readRecord(input.binding, input.migrationId);
      if (raced !== null) {
        if (raced.inputDigest !== digestInput(input)) {
          throw new SkillDomainMigrationError('conflict', 'migrationId registration raced with different input', {
            migrationId: input.migrationId,
          });
        }
        return raced;
      }
      const record: SkillDomainMigrationRecord = {
        schema: 1,
        kind: 'skill-domain-migration',
        migrationId: input.migrationId,
        inputDigest: digestInput(input),
        binding: input.binding,
        domainParent: input.domainParent,
        poolId: initialized.poolId,
        epoch: initialized.epoch,
        state: 'registered',
        pendingStep: null,
        legacy: legacyPaths(input, legacyInspection.repositoryId),
        registrationIntents: [],
        members: [],
        rollbacks: [],
      };
      const receipt = await stateFs.writeAtomic(recordName(input.migrationId), JSON.stringify(record, null, 2));
      if (receipt.kind !== 'durable') {
        throw new SkillDomainMigrationError('store_error', 'initial migration registration is not durable', {
          migrationId: input.migrationId, cause: receipt.error, evidence: [recordName(input.migrationId)],
        });
      }
      return record;
    });
  }

  function requireFenceFacts(facts: PoolFenceFacts, migrationId: string): PoolFenceFacts {
    if (facts.status !== 'fenced') {
      throw new SkillDomainMigrationError(
        facts.status === 'conflict' ? 'conflict' : 'blocked',
        `pool fence is ${facts.status}; migration stopped without refreezing`,
        { migrationId, evidence: facts.evidence },
      );
    }
    return facts;
  }

  async function requireFenced(input: SkillDomainMigrationInput): Promise<PoolFenceFacts> {
    return requireFenceFacts(await inspectPoolFence(deps, input.binding, input.migrationId), input.migrationId);
  }

  function fenceEvidence(
    check: MigrationFenceEvidence['check'],
    facts: PoolFenceFacts,
  ): MigrationFenceEvidence {
    return {
      check,
      status: facts.status,
      targets: facts.targets.map(target => ({ ...target })),
      evidence: [...facts.evidence],
    };
  }

  async function beginStep(
    input: SkillDomainMigrationInput,
    from: Exclude<SkillDomainMigrationState, 'verified' | 'cutover_read'>,
  ): Promise<SkillDomainMigrationRecord> {
    const step = NEXT_STEP[from];
    return updateRecord(input, record => {
      if (record.state !== from || (record.pendingStep !== null && record.pendingStep !== step)) {
        throw new SkillDomainMigrationError('conflict', `cannot begin ${step} from ${record.state}/${String(record.pendingStep)}`, {
          migrationId: input.migrationId,
        });
      }
      record.pendingStep = step;
    });
  }

  async function completeStep(
    input: SkillDomainMigrationInput,
    from: Exclude<SkillDomainMigrationState, 'verified' | 'cutover_read'>,
    facts: (record: SkillDomainMigrationRecord) => void,
  ): Promise<SkillDomainMigrationRecord> {
    const step = NEXT_STEP[from];
    return updateRecord(input, record => {
      if (record.state !== from || record.pendingStep !== step) {
        throw new SkillDomainMigrationError('conflict', `cannot complete ${step} from ${record.state}/${String(record.pendingStep)}`, {
          migrationId: input.migrationId,
        });
      }
      facts(record);
      record.state = step;
      record.pendingStep = null;
    });
  }

  async function scratchDir(input: SkillDomainMigrationInput, leaf: string): Promise<string> {
    const directory = path.join(input.binding.routingDir, 'migrations', `${input.migrationId}-scratch`, leaf);
    await deps.fsFactory(directory).ensureDir('.');
    return directory;
  }

  async function openLegacyArchive(input: SkillDomainMigrationInput): Promise<VersionStoreArchive> {
    const record = await requireRecord(input.binding, input.migrationId);
    return access.openArchive({
      repositoryDir: record.legacy.repositoryArchive,
      originalRepositoryDir: record.legacy.repositoryDir,
      fs: deps.fsFactory(record.legacy.repositoryArchive),
      scratchDir: await scratchDir(input, 'legacy-archive'),
      audit: deps.audit,
    });
  }

  async function captureFrozenPool(input: SkillDomainMigrationInput): Promise<FrozenPoolFacts> {
    await requireFenced(input);
    const record = await requireRecord(input.binding, input.migrationId);
    const inspection = await access.inspectRepository({
      repositoryDir: record.legacy.repositoryArchive,
      fs: deps.fsFactory(record.legacy.repositoryArchive),
    });
    if (inspection.kind !== 'ready' || inspection.repositoryId !== record.legacy.repositoryId) {
      throw new SkillDomainMigrationError('conflict', 'legacy archive identity is absent, not ready, or mismatched', {
        migrationId: input.migrationId,
        evidence: 'evidence' in inspection ? inspection.evidence : [inspection.kind],
      });
    }
    const archive = await openLegacyArchive(input);
    const version = await archive.readPublished();
    const members = await archive.listPrefixes(version);
    if (new Set(members).size !== members.length || members.some(name => !SKILL_NAME.test(name))) {
      throw new SkillDomainMigrationError('conflict', 'frozen pool has duplicate or unsupported skill prefixes', {
        migrationId: input.migrationId, evidence: members,
      });
    }
    return { repositoryId: inspection.repositoryId, version, members };
  }

  function assertSameFrozen(
    expected: FrozenPoolFacts,
    actual: FrozenPoolFacts,
    migrationId: string,
  ): void {
    if (expected.repositoryId !== actual.repositoryId || expected.version !== actual.version
        || JSON.stringify(expected.members) !== JSON.stringify(actual.members)) {
      throw new SkillDomainMigrationError('conflict', 'frozen pool facts changed; refusing to select another head', {
        migrationId, evidence: [JSON.stringify(expected), JSON.stringify(actual)],
      });
    }
  }

  async function assertRegistry(input: SkillDomainMigrationInput): Promise<void> {
    const record = await requireRecord(input.binding, input.migrationId);
    const registry = await registryFor(input.binding).snapshot();
    if (registry.poolId !== record.poolId || registry.currentView !== undefined) {
      throw new SkillDomainMigrationError('conflict', 'registry pool changed or a PoolView appeared before F-4', {
        migrationId: input.migrationId, evidence: [JSON.stringify(registry)],
      });
    }
    const intendedNames = new Set(record.registrationIntents.map(intent => intent.name));
    for (const member of registry.members) {
      const mapping = record.members.find(candidate => candidate.skillId === member.skillId);
      const matchesMapping = mapping !== undefined && mapping.name === member.name
        && mapping.domainId === member.domainId && member.state === 'preparing';
      // A crash may happen after registry.prepareMember but before its mapping is persisted.
      const matchesDurableIntent = mapping === undefined && intendedNames.has(member.name)
        && member.state === 'preparing';
      if (!matchesMapping && !matchesDurableIntent) {
        throw new SkillDomainMigrationError('conflict', 'registry contains an unexplained member or generation', {
          migrationId: input.migrationId, evidence: [JSON.stringify(member)],
        });
      }
    }
    for (const mapping of record.members) {
      const persisted = registry.members.find(member => member.skillId === mapping.skillId);
      if (persisted === undefined || persisted.name !== mapping.name || persisted.domainId !== mapping.domainId
          || persisted.state !== 'preparing') {
        throw new SkillDomainMigrationError('conflict', 'baseline mapping is absent or changed in the registry', {
          migrationId: input.migrationId, evidence: [mapping.name],
        });
      }
    }
  }

  function memberOperation(
    record: SkillDomainMigrationRecord,
    member: SkillDomainBaselineMapping,
    action: 'begin' | 'save' | 'publish',
  ): string {
    return `domain-migration-${record.migrationId}-${member.domainId}-${action}`;
  }

  async function addMemberIntent(
    input: SkillDomainMigrationInput,
    name: string,
    intent: MemberIntent,
  ): Promise<SkillDomainBaselineMapping> {
    const record = await updateRecord(input, current => {
      const member = current.members.find(candidate => candidate.name === name);
      if (member === undefined) throw new Error(`missing baseline mapping for intent ${intent}: ${name}`);
      if (!member.intents.includes(intent)) member.intents.push(intent);
    });
    const member = record.members.find(candidate => candidate.name === name);
    if (member === undefined) throw new Error('baseline mapping disappeared after durable intent');
    return member;
  }

  async function openMappedDomain(
    record: SkillDomainMigrationRecord,
    member: SkillDomainBaselineMapping,
  ): Promise<VersionStore> {
    if (member.repositoryId === undefined) {
      throw new SkillDomainMigrationError('conflict', 'domain has no persisted repository identity', {
        migrationId: record.migrationId, evidence: [member.name],
      });
    }
    return (await openSkillDomain({
      domainParent: record.domainParent,
      fsFactory: deps.fsFactory,
      audit: deps.audit,
      versionStore: deps.versionStore,
    }, {
      poolId: record.poolId,
      domainId: member.domainId,
      expectedRepositoryId: member.repositoryId,
      create: false,
    })).store;
  }

  async function contentFact(root: string): Promise<string> {
    const fs = deps.fsFactory(root);
    const rootStat = await fs.stat('.', { followSymlinks: false });
    if (!rootStat.isDirectory) throw new Error(`exported content root is not a directory: ${root}`);
    const lines = [`d:.:${rootStat.mode & 0o7777}`];
    const entries = await fs.list('.', { recursive: true, includeDirs: true });
    entries.sort((left, right) => left.path.localeCompare(right.path));
    for (const entry of entries) {
      const stat = await fs.stat(entry.path, { followSymlinks: false });
      const relative = entry.path.split(path.sep).join('/');
      if (stat.isDirectory) {
        lines.push(`d:${relative}:${stat.mode & 0o7777}`);
      } else if (stat.isFile) {
        const bytes = fs.readBytesSync(entry.path, 0, stat.size);
        lines.push(`f:${relative}:${stat.mode & 0o7777}:${stat.size}:${sha256Hex(bytes)}`);
      } else if ((stat.mode & FILE_TYPE_MASK) === SYMLINK_TYPE) {
        if (typeof fs.readlinkSync !== 'function') {
          throw new Error('exact symlink verification requires FileSystem.readlinkSync');
        }
        const target = fs.readlinkSync(entry.path).split(path.sep).join('/');
        lines.push(`l:${relative}:${stat.mode & 0o7777}:${target}`);
      } else {
        lines.push(`o:${relative}:${stat.mode}`);
      }
    }
    return sha256Hex(lines.join('\n'));
  }

  async function assertExportedFact(
    record: SkillDomainMigrationRecord,
    member: SkillDomainBaselineMapping,
    workspacePath: string,
  ): Promise<void> {
    if (member.exportFact === undefined) {
      throw new SkillDomainMigrationError('conflict', 'baseline export has no persisted tree fact', {
        migrationId: record.migrationId, evidence: [member.name],
      });
    }
    const actual = await contentFact(path.join(workspacePath, SKILL_DOMAIN_CONTENT_PREFIX));
    if (actual !== member.exportFact) {
      throw new SkillDomainMigrationError('conflict', 'baseline workspace changed after archive export', {
        migrationId: record.migrationId, evidence: [member.name, member.exportFact, actual],
      });
    }
  }

  async function prepareMemberMappings(input: SkillDomainMigrationInput): Promise<void> {
    const frozen = (await requireRecord(input.binding, input.migrationId)).frozen;
    if (frozen === undefined) throw new Error('baseline preparation requires frozen facts');
    for (const name of frozen.members) {
      let record = await requireRecord(input.binding, input.migrationId);
      let intent = record.registrationIntents.find(candidate => candidate.name === name);
      if (intent === undefined) {
        const epoch = (await registryFor(input.binding).snapshot()).epoch;
        intent = { name, requestId: `domain-migration-${input.migrationId}-register-${name}`, expectedEpoch: epoch };
        const durableIntent = intent;
        record = await updateRecord(input, current => {
          if (!current.registrationIntents.some(candidate => candidate.name === name)) {
            current.registrationIntents.push(durableIntent);
          }
        });
        intent = record.registrationIntents.find(candidate => candidate.name === name);
      }
      if (intent === undefined) throw new Error('registration intent was not persisted');
      const member = await registryFor(input.binding).prepareMember({
        name,
        requestId: intent.requestId,
        expectedEpoch: intent.expectedEpoch,
      });
      await updateRecord(input, current => {
        const existing = current.members.find(candidate => candidate.name === name);
        if (existing !== undefined) {
          if (existing.skillId !== member.skillId || existing.domainId !== member.domainId) {
            throw new Error(`registry replay returned a different generation: ${name}`);
          }
          return;
        }
        current.members.push({
          ...planSkillDomain(current.domainParent, current.poolId, member.domainId),
          name,
          sourcePrefix: name,
          skillId: member.skillId,
          domainId: member.domainId,
          intents: [],
        });
      });
    }
    await assertRegistry(input);
    const snapshot = await registryFor(input.binding).snapshot();
    await updateRecord(input, record => { record.epoch = snapshot.epoch; });
  }

  async function baselineMember(input: SkillDomainMigrationInput, name: string): Promise<void> {
    let record = await requireRecord(input.binding, input.migrationId);
    let member = record.members.find(candidate => candidate.name === name);
    if (member === undefined) throw new Error(`missing frozen member mapping: ${name}`);
    if (member.baselineVersion !== undefined) return;

    if (member.repositoryId === undefined) {
      member = await addMemberIntent(input, name, 'create');
      const opened = await openSkillDomain({
        domainParent: record.domainParent,
        fsFactory: deps.fsFactory,
        audit: deps.audit,
        versionStore: deps.versionStore,
      }, {
        poolId: record.poolId,
        domainId: member.domainId,
        create: true,
        resumeCreation: member.intents.includes('create'),
      });
      const beginBase = await opened.store.readPublished();
      await updateRecord(input, current => {
        const target = current.members.find(candidate => candidate.name === name);
        if (target === undefined) throw new Error(`mapping disappeared: ${name}`);
        if (target.repositoryId !== undefined && target.repositoryId !== opened.repositoryId) {
          throw new Error(`domain identity changed during recovery: ${name}`);
        }
        if (target.beginBase !== undefined && target.beginBase !== beginBase) {
          throw new Error(`domain initial head changed before baseline begin: ${name}`);
        }
        target.repositoryId = opened.repositoryId;
        target.beginBase = beginBase;
      });
    }

    record = await requireRecord(input.binding, input.migrationId);
    member = record.members.find(candidate => candidate.name === name);
    if (member?.repositoryId === undefined || member.beginBase === undefined) {
      throw new SkillDomainMigrationError('conflict', 'domain create did not persist identity and initial head', {
        migrationId: input.migrationId, evidence: [name],
      });
    }
    const beginBase = member.beginBase;
    member = await addMemberIntent(input, name, 'begin');
    let store = await openMappedDomain(record, member);
    let workspace = await store.begin({ operationId: memberOperation(record, member, 'begin'), base: beginBase });
    await updateRecord(input, current => {
      const target = current.members.find(candidate => candidate.name === name);
      if (target === undefined) throw new Error(`mapping disappeared: ${name}`);
      if (target.workspaceId !== undefined && target.workspaceId !== workspace.id) {
        throw new Error(`baseline workspace identity changed: ${name}`);
      }
      target.workspaceId = workspace.id;
    });

    member = await addMemberIntent(input, name, 'export');
    const archive = await openLegacyArchive(input);
    const contentDir = path.join(workspace.path, SKILL_DOMAIN_CONTENT_PREFIX);
    await archive.exportVersion((await requireRecord(input.binding, input.migrationId)).frozen?.version
      ?? (() => { throw new Error('frozen version disappeared'); })(), name, contentDir);
    const exportedFact = await contentFact(contentDir);
    await updateRecord(input, current => {
      const target = current.members.find(candidate => candidate.name === name);
      if (target === undefined) throw new Error(`mapping disappeared: ${name}`);
      if (target.exportFact !== undefined && target.exportFact !== exportedFact) {
        throw new Error(`archive export bytes/mode/links changed on re-entry: ${name}`);
      }
      target.exportFact = exportedFact;
    });

    record = await requireRecord(input.binding, input.migrationId);
    member = record.members.find(candidate => candidate.name === name);
    if (member === undefined) throw new Error(`mapping disappeared: ${name}`);
    if (member.candidate === undefined) {
      member = await addMemberIntent(input, name, 'save');
      store = await openMappedDomain(record, member);
      workspace = await store.begin({ operationId: memberOperation(record, member, 'begin'), base: beginBase });
      await assertExportedFact(record, member, workspace.path);
      const candidate = await store.save({
        workspaceId: workspace.id,
        operationId: memberOperation(record, member, 'save'),
        message: `domain migration baseline ${record.migrationId}: ${name}`,
      });
      await updateRecord(input, current => {
        const target = current.members.find(candidateMapping => candidateMapping.name === name);
        if (target === undefined) throw new Error(`mapping disappeared: ${name}`);
        if (target.candidate !== undefined && target.candidate !== candidate) {
          throw new Error(`save replay returned another candidate: ${name}`);
        }
        target.candidate = candidate;
      });
    }

    record = await requireRecord(input.binding, input.migrationId);
    member = record.members.find(candidate => candidate.name === name);
    if (member?.candidate === undefined) {
      throw new SkillDomainMigrationError('conflict', 'baseline candidate is not persisted', {
        migrationId: input.migrationId, evidence: [name],
      });
    }
    const candidate = member.candidate;
    member = await addMemberIntent(input, name, 'publish');
    store = await openMappedDomain(record, member);
    const result = await store.publishRoot({
      operationId: memberOperation(record, member, 'publish'),
      candidate,
      expected: beginBase,
      metadata: JSON.stringify({
        // SkillSystem 历史按既有 SkillBasis 判读；迁移身份作为附加证据保留。
        actor: 'skill-domain-migration',
        reason: `domain baseline ${record.migrationId}: ${name}`,
        sourceRefs: record.frozen?.version === undefined ? [] : [record.frozen.version],
        migrationId: record.migrationId,
        poolId: record.poolId,
        skillId: member.skillId,
        domainId: member.domainId,
        sourcePrefix: name,
        frozenVersion: record.frozen?.version,
      }),
    });
    if (result.kind !== 'published') {
      throw new SkillDomainMigrationError(
        result.kind === 'conflict' ? 'conflict' : 'blocked',
        `domain baseline publish did not complete: ${result.kind}`,
        { migrationId: input.migrationId, evidence: [name, JSON.stringify(result)] },
      );
    }
    const publishedHead = await store.readPublished();
    if (publishedHead !== result.version) {
      throw new SkillDomainMigrationError('conflict', 'published domain head differs from PublishResult.version', {
        migrationId: input.migrationId, evidence: [name, result.version, publishedHead],
      });
    }
    await updateRecord(input, current => {
      const target = current.members.find(candidateMapping => candidateMapping.name === name);
      if (target === undefined) throw new Error(`mapping disappeared: ${name}`);
      if (target.baselineVersion !== undefined && target.baselineVersion !== result.version) {
        throw new Error(`publish replay returned another baseline: ${name}`);
      }
      target.baselineVersion = result.version;
    });
  }

  async function verifyMember(input: SkillDomainMigrationInput, name: string): Promise<void> {
    let record = await requireRecord(input.binding, input.migrationId);
    let member = record.members.find(candidate => candidate.name === name);
    if (member?.baselineVersion === undefined || member.repositoryId === undefined) {
      throw new SkillDomainMigrationError('conflict', 'verification requires a persisted baseline and domain identity', {
        migrationId: input.migrationId, evidence: [name],
      });
    }
    if (member.sourceFact !== undefined && member.baselineFact !== undefined) {
      if (member.sourceFact !== member.baselineFact) {
        throw new SkillDomainMigrationError('conflict', 'persisted verification facts differ', {
          migrationId: input.migrationId, evidence: [name],
        });
      }
      return;
    }
    member = await addMemberIntent(input, name, 'verify');
    const archive = await openLegacyArchive(input);
    const frozenVersion = record.frozen?.version;
    if (frozenVersion === undefined) throw new Error('frozen version disappeared');
    if (await archive.readPublished() !== frozenVersion) {
      throw new SkillDomainMigrationError('conflict', 'archive published head changed before verification', {
        migrationId: input.migrationId, evidence: [name],
      });
    }
    const store = await openMappedDomain(record, member);
    const baselineVersion = member.baselineVersion;
    if (await store.readPublished() !== baselineVersion) {
      throw new SkillDomainMigrationError('conflict', 'domain head changed before verification', {
        migrationId: input.migrationId, evidence: [name],
      });
    }
    const verificationRoot = await scratchDir(input, `verify-${member.domainId}`);
    const sourceDir = path.join(verificationRoot, 'source');
    const actualDir = path.join(verificationRoot, 'actual');
    await archive.exportVersion(frozenVersion, name, sourceDir);
    await store.exportVersion(baselineVersion, SKILL_DOMAIN_CONTENT_PREFIX, actualDir);
    const [sourceFact, baselineFact] = await Promise.all([contentFact(sourceDir), contentFact(actualDir)]);
    if (sourceFact !== baselineFact) {
      throw new SkillDomainMigrationError('conflict', 'baseline differs from frozen bytes/directories/modes/links', {
        migrationId: input.migrationId, evidence: [name, sourceDir, actualDir, sourceFact, baselineFact],
      });
    }
    await updateRecord(input, current => {
      const target = current.members.find(candidate => candidate.name === name);
      if (target === undefined) throw new Error(`mapping disappeared: ${name}`);
      if ((target.sourceFact !== undefined && target.sourceFact !== sourceFact)
          || (target.baselineFact !== undefined && target.baselineFact !== baselineFact)) {
        throw new Error(`verification replay observed different content: ${name}`);
      }
      target.sourceFact = sourceFact;
      target.baselineFact = baselineFact;
    });
  }

  async function runFence(input: SkillDomainMigrationInput): Promise<void> {
    await beginStep(input, 'registered');
    const acquired = await acquirePoolFence(deps, input.binding, input.migrationId);
    const facts = requireFenceFacts(acquired, input.migrationId);
    const inspected = requireFenceFacts(
      await inspectPoolFence(deps, input.binding, input.migrationId), input.migrationId,
    );
    await completeStep(input, 'registered', record => {
      record.fenceEvidence = fenceEvidence('acquire-and-inspect', {
        ...inspected,
        evidence: [...facts.evidence, ...inspected.evidence],
      });
    });
  }

  async function runDrain(input: SkillDomainMigrationInput): Promise<void> {
    await beginStep(input, 'fenced');
    // No clock, sleep, timeout or process-age heuristic is a drain proof. inspectPoolFence
    // compares every archived treeFact with the snapshot taken when fencing completed.
    const facts = await requireFenced(input);
    await completeStep(input, 'fenced', record => {
      record.drainEvidence = fenceEvidence('archive-treeFact-leak-detection', facts);
    });
  }

  async function runFreeze(input: SkillDomainMigrationInput): Promise<void> {
    let record = await beginStep(input, 'drained');
    if (record.freezeIntent === undefined) {
      const proposed = await captureFrozenPool(input);
      record = await updateRecord(input, current => {
        if (current.freezeIntent !== undefined
            && JSON.stringify(current.freezeIntent) !== JSON.stringify(proposed)) {
          throw new Error('a different freeze intent was persisted concurrently');
        }
        current.freezeIntent = proposed;
      });
    }
    const intended = record.freezeIntent;
    if (intended === undefined) throw new Error('freeze intent was not persisted');
    const actual = await captureFrozenPool(input);
    assertSameFrozen(intended, actual, input.migrationId);
    await completeStep(input, 'drained', current => { current.frozen = intended; });
  }

  async function runBaselines(input: SkillDomainMigrationInput): Promise<void> {
    await beginStep(input, 'frozen');
    await requireFenced(input);
    await prepareMemberMappings(input);
    const frozen = (await requireRecord(input.binding, input.migrationId)).frozen;
    if (frozen === undefined) throw new Error('frozen member list disappeared');
    for (const name of frozen.members) await baselineMember(input, name);
    await assertRegistry(input);
    const epoch = (await registryFor(input.binding).snapshot()).epoch;
    await completeStep(input, 'frozen', record => { record.epoch = epoch; });
  }

  async function assertLegacyRoute(input: SkillDomainMigrationInput): Promise<void> {
    const route = await refsFor(input.binding).poolRoute();
    if (route.source !== 'legacy' || route.poolId !== null || route.repositoryDir !== input.binding.repositoryDir) {
      throw new SkillDomainMigrationError('conflict', 'PoolReadRoute changed although F-3 never performs cutover', {
        migrationId: input.migrationId, evidence: [JSON.stringify(route)],
      });
    }
  }

  async function runVerification(input: SkillDomainMigrationInput): Promise<void> {
    await beginStep(input, 'baselines_ready');
    const record = await requireRecord(input.binding, input.migrationId);
    if (record.frozen === undefined) throw new Error('frozen facts disappeared');
    assertSameFrozen(record.frozen, await captureFrozenPool(input), input.migrationId);
    for (const name of record.frozen.members) await verifyMember(input, name);
    await assertRegistry(input);
    const epoch = (await registryFor(input.binding).snapshot()).epoch;
    if (epoch !== record.epoch) {
      throw new SkillDomainMigrationError('conflict', 'registry epoch changed during baseline verification', {
        migrationId: input.migrationId, evidence: [`expected=${record.epoch}`, `actual=${epoch}`],
      });
    }
    await assertLegacyRoute(input);
    await completeStep(input, 'baselines_ready', () => {});
  }

  async function assertVerifiedEvidence(input: SkillDomainMigrationInput): Promise<void> {
    const record = await requireRecord(input.binding, input.migrationId);
    if (record.frozen === undefined) throw new Error('verified record lacks frozen facts');
    assertSameFrozen(record.frozen, await captureFrozenPool(input), input.migrationId);
    for (const member of record.members) {
      const store = await openMappedDomain(record, member);
      if (await store.readPublished() !== member.baselineVersion) {
        throw new SkillDomainMigrationError('conflict', 'verified domain head no longer matches its baseline', {
          migrationId: input.migrationId, evidence: [member.name],
        });
      }
    }
    await assertRegistry(input);
    if ((await registryFor(input.binding).snapshot()).epoch !== record.epoch) {
      throw new SkillDomainMigrationError('conflict', 'verified registry epoch changed', {
        migrationId: input.migrationId,
      });
    }
    await assertLegacyRoute(input);
  }

  function routeBinding(record: SkillDomainMigrationRecord): MigrationRouteBindingInput {
    return {
      migrationId: record.migrationId,
      legacyRepositoryDir: record.legacy.repositoryDir,
      legacyStateArchive: record.legacy.stateArchive,
      legacyWorkspaceArchive: record.legacy.workspaceArchive,
      legacyRepositoryArchive: record.legacy.repositoryArchive,
    };
  }

  function fixedVersions(record: SkillDomainMigrationRecord) {
    return record.members.map(member => {
      if (!isVersion(member.baselineVersion)) {
        throw new SkillDomainMigrationError('conflict', 'cutover requires every fixed baselineVersion', {
          migrationId: record.migrationId, evidence: [member.name],
        });
      }
      return { skillId: member.skillId, version: member.baselineVersion };
    });
  }

  function baselineDigest(record: SkillDomainMigrationRecord): string {
    fixedVersions(record);
    return sha256Hex(JSON.stringify(record.members.map(member => ({
      name: member.name,
      skillId: member.skillId,
      domainId: member.domainId,
      repositoryId: member.repositoryId,
      repositoryDir: member.repositoryDir,
      baselineVersion: member.baselineVersion,
      sourceFact: member.sourceFact,
      baselineFact: member.baselineFact,
    }))));
  }

  function assertViewMatches(record: SkillDomainMigrationRecord, view: PoolView): void {
    const expected = new Map(record.members.map(member => [member.skillId, member]));
    const valid = expected.size === view.members.length && view.members.every(member => {
      const mapping = expected.get(member.skillId);
      return mapping !== undefined && mapping.name === member.name
        && mapping.domainId === member.domainId && mapping.baselineVersion === member.version;
    });
    if (!valid) {
      throw new SkillDomainMigrationError('conflict', 'PoolView does not exactly match the persisted baseline mapping', {
        migrationId: record.migrationId, evidence: [view.viewId, baselineDigest(record)],
      });
    }
  }

  async function assertBaselineHeads(
    input: SkillDomainMigrationInput,
    record: SkillDomainMigrationRecord,
  ): Promise<void> {
    if (record.frozen === undefined) throw new Error('verified record lacks frozen facts');
    for (const member of record.members) {
      const store = await openMappedDomain(record, member);
      if (await store.readPublished() !== member.baselineVersion) {
        throw new SkillDomainMigrationError('conflict', 'domain head no longer matches its fixed baseline', {
          migrationId: input.migrationId, evidence: [member.name],
        });
      }
    }
  }

  async function readBackCutover(
    input: SkillDomainMigrationInput,
    record: SkillDomainMigrationRecord,
  ): Promise<{ view: PoolView; routeEpoch: number }> {
    const registry = await registryFor(input.binding).snapshot();
    const route = registry.migrationRoute;
    if (route === undefined || registry.currentView === undefined
        || route.migrationId !== input.migrationId || route.poolId !== record.poolId
        || route.epoch !== registry.epoch || route.viewId !== registry.currentView.viewId
        || JSON.stringify(routeBinding(record)) !== JSON.stringify({
          migrationId: route.migrationId,
          legacyRepositoryDir: route.legacyRepositoryDir,
          legacyStateArchive: route.legacyStateArchive,
          legacyWorkspaceArchive: route.legacyWorkspaceArchive,
          legacyRepositoryArchive: route.legacyRepositoryArchive,
        })) {
      throw new SkillDomainMigrationError('conflict', 'registry route readback does not match the cutover intent', {
        migrationId: input.migrationId, evidence: [JSON.stringify(route), JSON.stringify(registry.currentView)],
      });
    }
    if (record.cutoverEvidence !== undefined
        && record.cutoverEvidence.viewId !== registry.currentView.viewId) {
      throw new SkillDomainMigrationError('conflict', 'recutover attempted to replace the retained PoolView', {
        migrationId: input.migrationId,
        evidence: [record.cutoverEvidence.viewId, registry.currentView.viewId],
      });
    }
    assertViewMatches(record, registry.currentView);
    const publicRoute = await refsFor(input.binding).poolRoute();
    if (publicRoute.source !== 'domain' || publicRoute.poolId !== record.poolId
        || publicRoute.repositoryDir !== record.legacy.repositoryDir
        || publicRoute.originalRepositoryDir !== record.legacy.repositoryDir
        || publicRoute.archiveRepositoryDir !== record.legacy.repositoryArchive
        || publicRoute.archiveStateDir !== record.legacy.stateArchive
        || publicRoute.archiveWorkspaceParent !== record.legacy.workspaceArchive) {
      throw new SkillDomainMigrationError('conflict', 'business route readback disagrees with the registry authority', {
        migrationId: input.migrationId, evidence: [JSON.stringify(publicRoute)],
      });
    }
    return { view: registry.currentView, routeEpoch: route.epoch };
  }

  async function cutoverIntentFor(
    input: SkillDomainMigrationInput,
  ): Promise<{ record: SkillDomainMigrationRecord; intent: MigrationCutoverIntent }> {
    let record = await requireRecord(input.binding, input.migrationId);
    if (record.state !== 'verified' && record.state !== 'cutover_read') {
      throw new SkillDomainMigrationError('conflict', `cutover requires verified/cutover_read, not ${record.state}`, {
        migrationId: input.migrationId,
      });
    }
    const requestId = `domain-migration-${input.migrationId}-cutover-${record.rollbacks.length}`;
    const replaceAfterRollback = record.cutoverIntent !== undefined
      && record.cutoverIntent.requestId !== requestId
      && record.state === 'verified' && record.rollbacks.length > 0;
    if (record.cutoverIntent !== undefined && !replaceAfterRollback) {
      if (record.cutoverIntent.requestId !== requestId
          || record.cutoverIntent.baselineDigest !== baselineDigest(record)
          || JSON.stringify(routeBinding(record)) !== JSON.stringify({
            migrationId: record.cutoverIntent.migrationId,
            legacyRepositoryDir: record.cutoverIntent.legacyRepositoryDir,
            legacyStateArchive: record.cutoverIntent.legacyStateArchive,
            legacyWorkspaceArchive: record.cutoverIntent.legacyWorkspaceArchive,
            legacyRepositoryArchive: record.cutoverIntent.legacyRepositoryArchive,
          })) {
        throw new SkillDomainMigrationError('conflict', 'persisted cutover intent has drifted from fixed baseline facts', {
          migrationId: input.migrationId,
        });
      }
      return { record, intent: record.cutoverIntent };
    }
    const registry = await registryFor(input.binding).snapshot();
    if (registry.migrationRoute !== undefined || registry.epoch !== record.epoch) {
      throw new SkillDomainMigrationError('conflict', 'cannot persist a new cutover intent over an unexplained route/epoch', {
        migrationId: input.migrationId,
        evidence: [`expected=${record.epoch}`, `actual=${registry.epoch}`, JSON.stringify(registry.migrationRoute)],
      });
    }
    const intent: MigrationCutoverIntent = {
      ...routeBinding(record),
      requestId,
      expectedEpoch: record.epoch,
      baselineDigest: baselineDigest(record),
    };
    record = await updateRecord(input, current => {
      if (current.state !== 'verified') throw new Error('cutover intent raced with another migration state');
      if (current.cutoverIntent !== undefined) {
        if (JSON.stringify(current.cutoverIntent) === JSON.stringify(intent)) return;
        const priorGeneration = current.rollbacks.length - 1;
        const expectedPrior = `domain-migration-${input.migrationId}-cutover-${priorGeneration}`;
        if (!replaceAfterRollback || current.cutoverIntent.requestId !== expectedPrior) {
          throw new Error('cutover intent raced with different facts');
        }
      }
      current.cutoverIntent = intent;
    });
    return { record, intent };
  }

  async function cutover(rawInput: {
    binding: SkillPoolBinding;
    migrationId: string;
  }): Promise<SkillDomainMigrationRecord> {
    const input = await recordedInput(rawInput);
    try {
      let { record, intent } = await cutoverIntentFor(input);
      let fence = await inspectPoolFence(deps, input.binding, input.migrationId);
      if (record.rollbacks.length > 0 && fence.status === 'absent') {
        fence = await acquirePoolFence(deps, input.binding, input.migrationId);
      }
      requireFenceFacts(fence, input.migrationId);
      record = await requireRecord(input.binding, input.migrationId);
      assertSameFrozen(record.frozen ?? (() => { throw new Error('frozen facts disappeared'); })(),
        await captureFrozenPool(input), input.migrationId);
      await assertBaselineHeads(input, record);

      const before = await registryFor(input.binding).snapshot();
      if (before.poolId !== record.poolId || before.migrationRoute?.migrationId !== undefined
          && before.migrationRoute.migrationId !== input.migrationId) {
        throw new SkillDomainMigrationError('conflict', 'cutover registry belongs to another pool/migration', {
          migrationId: input.migrationId,
        });
      }
      if (before.migrationRoute === undefined) {
        if (before.epoch !== intent.expectedEpoch) {
          throw new SkillDomainMigrationError('conflict', 'registry epoch changed before cutover', {
            migrationId: input.migrationId,
            evidence: [`expected=${intent.expectedEpoch}`, `actual=${before.epoch}`],
          });
        }
        if (before.currentView === undefined) {
          await assertRegistry(input);
        } else {
          if (record.rollbacks.length === 0 || record.cutoverEvidence?.viewId !== before.currentView.viewId) {
            throw new SkillDomainMigrationError('conflict', 'an unexpected PoolView blocks initial cutover', {
              migrationId: input.migrationId,
            });
          }
          assertViewMatches(record, before.currentView);
        }
      }

      // All version-ref facts are durable before the registry route becomes visible.
      for (const member of record.members) {
        if (!isVersion(member.baselineVersion)) throw new Error('baseline disappeared before binding');
        const bindingId = await refsFor(input.binding).bindMigrationDomainVersion({
          migrationId: input.migrationId,
          poolId: record.poolId,
          skillId: member.skillId,
          name: member.name,
          domainId: member.domainId,
          version: member.baselineVersion,
          repositoryDir: member.repositoryDir,
        });
        await updateRecord(input, current => {
          const target = current.members.find(candidate => candidate.skillId === member.skillId);
          if (target === undefined || current.cutoverIntent?.requestId !== intent.requestId) {
            throw new Error('baseline binding drifted during cutover');
          }
          if (target.versionBindingId !== undefined && target.versionBindingId !== bindingId) {
            throw new Error(`version binding identity changed: ${target.name}`);
          }
          target.versionBindingId = bindingId;
        });
      }

      record = await requireRecord(input.binding, input.migrationId);
      let registry = await registryFor(input.binding).snapshot();
      if (registry.migrationRoute === undefined) {
        const inputRoute = routeBinding(record);
        if (registry.currentView === undefined) {
          await registryFor(input.binding).advanceView({
            requestId: intent.requestId,
            expectedEpoch: intent.expectedEpoch,
            activate: record.members.map(member => member.skillId),
            versions: fixedVersions(record),
            migrationRoute: inputRoute,
          });
        } else {
          await registryFor(input.binding).restoreMigrationRoute({
            ...inputRoute,
            requestId: intent.requestId,
            expectedEpoch: intent.expectedEpoch,
            viewId: registry.currentView.viewId,
          });
        }
      }
      const confirmed = await readBackCutover(input, record);
      const result = await updateRecord(input, current => {
        if (current.state === 'cutover_read') {
          if (current.cutoverEvidence?.viewId !== confirmed.view.viewId
              || current.cutoverEvidence.requestId !== intent.requestId) {
            throw new Error('concurrent cutover completion evidence differs');
          }
          return;
        }
        if (current.state !== 'verified' || current.cutoverIntent?.requestId !== intent.requestId) {
          throw new Error('cutover completion raced with another state');
        }
        current.state = 'cutover_read';
        current.epoch = confirmed.routeEpoch;
        current.cutoverEvidence = {
          requestId: intent.requestId,
          viewId: confirmed.view.viewId,
          viewEpoch: confirmed.view.epoch,
          routeEpoch: confirmed.routeEpoch,
        };
      });
      deps.audit.write(
        SKILL_AUDIT_EVENTS.DOMAIN_TRANSITION,
        'action=domain_cutover_read',
        `migration_id=${input.migrationId}`,
        `pool_id=${record.poolId}`,
        `view_id=${confirmed.view.viewId}`,
        `epoch=${confirmed.routeEpoch}`,
        'writes_enabled=false',
      );
      return result;
    } catch (error) {
      const failure = routeFailure(error, input.migrationId, 'cutover');
      auditRouteFailure('domain_cutover_read', input.migrationId, failure);
      throw failure;
    }
  }

  async function enableWrites(rawInput: {
    binding: SkillPoolBinding;
    migrationId: string;
  }): Promise<SkillDomainMigrationRecord> {
    const input = await recordedInput(rawInput);
    try {
      const record = await requireRecord(input.binding, input.migrationId);
      if (record.state !== 'cutover_read' || record.cutoverEvidence === undefined) {
        throw new SkillDomainMigrationError('conflict',
          `enable-writes requires cutover_read, not ${record.state}`, { migrationId: input.migrationId });
      }
      await requireFenced(input);
      const requestId = `domain-migration-${input.migrationId}-enable-writes-${record.rollbacks.length}`;
      const priorIntent = record.writeEnableIntent;
      if (priorIntent?.requestId === requestId) {
        const current = await registryFor(input.binding).snapshot();
        if (current.writesEnabled === true) {
          const enabledEpoch = priorIntent.expectedEpoch + 1;
          if (current.migrationRoute?.migrationId !== input.migrationId
              || current.epoch < enabledEpoch
              || (record.epoch !== priorIntent.expectedEpoch && record.epoch !== enabledEpoch)
              || (record.epoch === enabledEpoch && record.cutoverEvidence.routeEpoch !== enabledEpoch)) {
            throw new SkillDomainMigrationError('conflict', 'enabled write route disagrees with its durable intent', {
              migrationId: input.migrationId,
            });
          }
          // Replays after later PoolView advances are read-only status recovery: the
          // migration record intentionally retains the enable epoch, not the latest write epoch.
          if (record.epoch === enabledEpoch) return record;
          const result = await updateRecord(input, currentRecord => {
            if (currentRecord.state !== 'cutover_read' || currentRecord.writeEnableIntent?.requestId !== requestId
                || currentRecord.epoch !== priorIntent.expectedEpoch) {
              throw new Error('enable-writes completion raced with migration state');
            }
            currentRecord.epoch = enabledEpoch;
            currentRecord.cutoverEvidence!.routeEpoch = enabledEpoch;
          });
          deps.audit.write(
            SKILL_AUDIT_EVENTS.DOMAIN_TRANSITION,
            'action=domain_enable_writes', `migration_id=${input.migrationId}`,
            `pool_id=${record.poolId}`, `epoch=${enabledEpoch}`, 'writes_enabled=true',
            'first_write_direct_rollback=forbidden',
          );
          return result;
        }
      }
      // A first-time enable still verifies the immutable pre-write baseline. Once the
      // registry switch is durable, replay must not mistake later domain heads for drift.
      await assertBaselineHeads(input, record);
      await readBackCutover(input, record);
      let enabledRecord = record;
      if (record.writeEnableIntent?.requestId !== requestId) {
        const registry = await registryFor(input.binding).snapshot();
        if (registry.writesEnabled === true || registry.epoch !== record.epoch) {
          throw new SkillDomainMigrationError('conflict', 'cannot replace an unexplained write enable intent', {
            migrationId: input.migrationId,
          });
        }
        enabledRecord = await updateRecord(input, current => {
          if (current.state !== 'cutover_read') throw new Error('enable intent raced with migration state');
          current.writeEnableIntent = { requestId, expectedEpoch: current.epoch };
        });
      }
      const intent = enabledRecord.writeEnableIntent;
      if (intent === undefined) throw new Error('write enable intent disappeared');
      const enabled = await registryFor(input.binding).enableWrites({
        requestId: intent.requestId, migrationId: input.migrationId, expectedEpoch: intent.expectedEpoch,
      });
      const result = await updateRecord(input, current => {
        if (current.state !== 'cutover_read' || current.cutoverEvidence === undefined
            || current.rollbacks.length !== record.rollbacks.length) {
          throw new Error('enable-writes raced with migration state');
        }
        current.epoch = enabled.epoch;
        current.cutoverEvidence.routeEpoch = enabled.migrationRoute?.epoch ?? enabled.epoch;
      });
      deps.audit.write(
        SKILL_AUDIT_EVENTS.DOMAIN_TRANSITION,
        'action=domain_enable_writes', `migration_id=${input.migrationId}`,
        `pool_id=${record.poolId}`, `epoch=${enabled.epoch}`, 'writes_enabled=true',
        'first_write_direct_rollback=forbidden',
      );
      return result;
    } catch (error) {
      const failure = routeFailure(error, input.migrationId, 'enable-writes');
      auditRouteFailure('domain_enable_writes', input.migrationId, failure);
      throw failure;
    }
  }

  async function rollback(rawInput: {
    binding: SkillPoolBinding;
    migrationId: string;
  }): Promise<SkillDomainMigrationRecord> {
    const input = await recordedInput(rawInput);
    try {
      let record = await requireRecord(input.binding, input.migrationId);
      if (record.state === 'verified' && record.rollbacks.length > 0
          && record.cutoverEvidence !== undefined) {
        const fence = await inspectPoolFence(deps, input.binding, input.migrationId);
        const registry = await registryFor(input.binding).snapshot();
        if (fence.status !== 'absent' || registry.migrationRoute !== undefined) {
          throw new SkillDomainMigrationError('conflict', 'completed rollback replay found route/fence disagreement', {
            migrationId: input.migrationId, evidence: [...fence.evidence, JSON.stringify(registry.migrationRoute)],
          });
        }
        await assertLegacyRoute(input);
        return record;
      }
      // enable 本身不是业务写；registry 的首写意图（即使随后崩溃）才永久关闭直接回退。
      const writeGate = await registryFor(input.binding).snapshot();
      if (writeGate.firstWriteIntent !== undefined) {
        throw new SkillDomainMigrationError('conflict',
          `rollback is forbidden after first domain write intent ${writeGate.firstWriteIntent.operationId}`,
          { migrationId: input.migrationId, evidence: [writeGate.firstWriteIntent.operationId] });
      }
      if (record.state !== 'cutover_read' || record.cutoverEvidence === undefined
          || record.cutoverIntent === undefined) {
        throw new SkillDomainMigrationError('conflict', 'rollback requires cutover_read with writes never enabled', {
          migrationId: input.migrationId, evidence: [record.state],
        });
      }
      const activeCutoverEvidence = record.cutoverEvidence;
      const cutoverRequestId = activeCutoverEvidence.requestId;
      const requestId = `domain-migration-${input.migrationId}-rollback-${record.rollbacks.length}`;
      if (record.rollbackIntent === undefined
          || record.rollbackIntent.cutoverRequestId !== cutoverRequestId) {
        const registry = await registryFor(input.binding).snapshot();
        if (registry.epoch !== record.epoch || registry.migrationRoute === undefined) {
          throw new SkillDomainMigrationError('conflict', 'cannot persist rollback intent over an unexplained route/epoch', {
            migrationId: input.migrationId,
          });
        }
        record = await updateRecord(input, current => {
          if (current.state !== 'cutover_read'
              || current.cutoverEvidence?.requestId !== cutoverRequestId) {
            throw new Error('rollback intent raced with another migration state');
          }
          const nextIntent = { requestId, expectedEpoch: current.epoch, cutoverRequestId };
          if (current.rollbackIntent !== undefined
              && JSON.stringify(current.rollbackIntent) !== JSON.stringify(nextIntent)) {
            throw new Error('rollback intent raced with different facts');
          }
          current.rollbackIntent = nextIntent;
        });
      }
      const rollbackIntent = record.rollbackIntent;
      if (rollbackIntent === undefined || rollbackIntent.requestId !== requestId) {
        throw new SkillDomainMigrationError('conflict', 'rollback intent identity is ambiguous', {
          migrationId: input.migrationId,
        });
      }

      let registry = await registryFor(input.binding).snapshot();
      if (registry.migrationRoute !== undefined) {
        await requireFenced(input);
        await readBackCutover(input, record);
        await registryFor(input.binding).rollbackMigrationRoute({
          requestId: rollbackIntent.requestId,
          expectedEpoch: rollbackIntent.expectedEpoch,
          migrationId: input.migrationId,
        });
      }
      const released = await releasePoolFence(deps, input.binding, input.migrationId);
      if (released.status !== 'absent') {
        throw new SkillDomainMigrationError(
          released.status === 'conflict' ? 'conflict' : 'blocked',
          'rollback fence release is incomplete or conflicted; evidence retained',
          { migrationId: input.migrationId, evidence: released.evidence },
        );
      }
      registry = await registryFor(input.binding).snapshot();
      if (registry.migrationRoute !== undefined || registry.currentView === undefined
          || registry.currentView.viewId !== activeCutoverEvidence.viewId) {
        throw new SkillDomainMigrationError('conflict', 'rollback did not retain the exact PoolView while removing the route', {
          migrationId: input.migrationId,
        });
      }
      assertViewMatches(record, registry.currentView);
      const result = await updateRecord(input, current => {
        if (current.state === 'verified'
            && current.rollbacks.some(item => item.requestId === rollbackIntent.requestId)) return;
        if (current.state !== 'cutover_read'
            || current.cutoverEvidence?.requestId !== cutoverRequestId) {
          throw new Error('rollback completion raced with another state');
        }
        current.state = 'verified';
        current.epoch = registry.epoch;
        current.rollbacks.push({
          requestId: rollbackIntent.requestId,
          cutoverRequestId,
          fromEpoch: rollbackIntent.expectedEpoch,
          toEpoch: registry.epoch,
        });
      });
      await assertLegacyRoute(input);
      deps.audit.write(
        SKILL_AUDIT_EVENTS.DOMAIN_TRANSITION,
        'action=domain_rollback',
        `migration_id=${input.migrationId}`,
        `view_id=${registry.currentView.viewId}`,
        `epoch=${registry.epoch}`,
        'writes_enabled=false',
      );
      return result;
    } catch (error) {
      const failure = routeFailure(error, input.migrationId, 'rollback');
      auditRouteFailure('domain_rollback', input.migrationId, failure);
      throw failure;
    }
  }

  function routeFailure(
    error: unknown,
    migrationId: string,
    action: 'cutover' | 'rollback' | 'enable-writes',
  ): SkillDomainMigrationError {
    if (error instanceof SkillDomainMigrationError) return error;
    const conflict = error instanceof DomainRegistryError
      && error.kind !== 'store_error' && error.kind !== 'not_initialized';
    return new SkillDomainMigrationError(
      conflict ? 'conflict' : 'store_error',
      `skill domain ${action} failed: ${formatErr(error)}`,
      {
        migrationId,
        cause: error,
        evidence: error instanceof DomainRegistryError ? error.evidence : [formatErr(error)],
      },
    );
  }

  function auditRouteFailure(
    action: 'domain_cutover_read' | 'domain_rollback' | 'domain_enable_writes',
    migrationId: string,
    failure: SkillDomainMigrationError,
  ): void {
    deps.audit.write(
      SKILL_AUDIT_EVENTS.DOMAIN_OPERATION_FAILED,
      `action=${action}`,
      `migration_id=${migrationId}`,
      `kind=${failure.kind}`,
      ...failure.evidence.map(item => `evidence=${item}`),
    );
  }

  async function recordedInput(input: {
    binding: SkillPoolBinding;
    migrationId: string;
  }): Promise<SkillDomainMigrationInput> {
    try {
      planPoolFence(input.binding, input.migrationId);
    } catch (error) {
      throw new SkillDomainMigrationError('invalid_argument', 'invalid migrationId or pool binding', {
        migrationId: input.migrationId, cause: error, evidence: [formatErr(error)],
      });
    }
    return normalizedInput({
      ...input,
      domainParent: (await requireRecord(input.binding, input.migrationId)).domainParent,
    });
  }

  async function status(input: {
    binding: SkillPoolBinding;
    migrationId: string;
  }): Promise<SkillDomainMigrationStatus> {
    const normalized = await recordedInput(input);
    const record = await requireRecord(normalized.binding, normalized.migrationId);
    return {
      record,
      fence: record.state === 'registered'
        ? null
        : await inspectPoolFence(deps, normalized.binding, normalized.migrationId),
    };
  }

  async function prepareOrResume(rawInput: SkillDomainMigrationInput): Promise<SkillDomainMigrationRecord> {
    const input = normalizedInput(rawInput);
    try {
      await register(input);
      for (;;) {
        const record = await requireRecord(input.binding, input.migrationId);
        switch (record.state) {
          case 'registered':
            await runFence(input);
            break;
          case 'fenced':
            await runDrain(input);
            break;
          case 'drained':
            await runFreeze(input);
            break;
          case 'frozen':
            await runBaselines(input);
            break;
          case 'baselines_ready':
            await runVerification(input);
            break;
          case 'verified':
            if (record.rollbacks.length > 0) {
              if ((await inspectPoolFence(deps, input.binding, input.migrationId)).status !== 'absent') {
                throw new SkillDomainMigrationError('conflict', 'rolled-back migration replay requires an absent fence', {
                  migrationId: input.migrationId,
                });
              }
              await assertLegacyRoute(input);
              await assertBaselineHeads(input, record);
            } else {
              await assertVerifiedEvidence(input);
            }
            return record;
          case 'cutover_read': {
            await requireFenced(input);
            if ((await registryFor(input.binding).snapshot()).firstWriteIntent !== undefined) {
              throw new SkillDomainMigrationError('conflict',
                'cutover_read is no longer a pre-write migration after the first domain write intent',
                { migrationId: input.migrationId });
            }
            const intent = record.cutoverIntent;
            if (intent === undefined) throw new Error('cutover_read intent disappeared');
            await assertBaselineHeads(input, record);
            await readBackCutover(input, record);
            return record;
          }
        }
      }
    } catch (error) {
      const failure = error instanceof SkillDomainMigrationError
        ? error
        : new SkillDomainMigrationError('store_error', `skill domain migration failed: ${formatErr(error)}`, {
          migrationId: input.migrationId,
          cause: error,
          evidence: [formatErr(error)],
        });
      deps.audit.write(
        SKILL_AUDIT_EVENTS.DOMAIN_OPERATION_FAILED,
        'action=domain_prepare_or_resume',
        `migration_id=${input.migrationId}`,
        `kind=${failure.kind}`,
        ...failure.evidence.map(item => `evidence=${item}`),
      );
      throw failure;
    }
  }

  return { status, prepareOrResume, cutover, enableWrites, rollback };
}
