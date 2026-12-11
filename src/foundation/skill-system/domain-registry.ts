/**
 * Phase 2336 Step C：domains.json 内部持久登记。
 *
 * 所有读-改-写在既有 state.lock 临界区内重读并核对 expectedEpoch；单文件
 * 原子替换只保护单文件内容，不被称作内容发布协议。缺席只允许 initialize
 * 建立空登记；其他读取及任何损坏/未知 schema 都 fail-closed，绝不覆盖现场。
 */

import type { AuditLog } from '../audit/index.js';
import { isFileNotFound, type FileSystem } from '../fs/index.js';
import { formatErr, newUuid } from '../node-utils/index.js';
import { SKILL_AUDIT_EVENTS } from './audit-events.js';
import {
  DomainRegistryError,
  type AdvancePoolViewInput,
  type DomainMigrationRoute,
  type DomainFirstWriteIntent,
  type DomainRegistryMember,
  type DomainRegistryRecord,
  type EnableDomainWritesInput,
  type DomainId,
  type MemberState,
  type PoolId,
  type PoolView,
  type MigrationRouteBindingInput,
  type PrepareDomainMemberInput,
  type RestoreMigrationRouteInput,
  type RollbackMigrationRouteInput,
  type SkillDomainRegistry,
  type SkillId,
  type TransitionDomainMemberInput,
} from './domain-types.js';
import { SKILL_DOMAIN_REGISTRY_FILE } from './skill-paths.js';
import { withSkillStateLock } from './state-lock.js';

type MemberRegistryAction = 'prepare' | 'activate' | 'retire';
type MigrationRouteAction = 'restore_route' | 'rollback_route';
type DomainRegistryAction = MemberRegistryAction | 'advance_view' | MigrationRouteAction;

/** 请求幂等日志是内部持久细节，不进入公开快照或模块 barrel。 */
interface DomainRegistryOperationBase {
  requestId: string;
  input: string;
  fromEpoch: number;
  toEpoch: number;
}

interface MemberOperationRecord extends DomainRegistryOperationBase {
  action: MemberRegistryAction;
  result: DomainRegistryMember;
}

interface AdvanceViewOperationRecord extends DomainRegistryOperationBase {
  action: 'advance_view';
  result: PoolView;
}

interface RestoreRouteOperationRecord extends DomainRegistryOperationBase {
  action: 'restore_route';
  migrationId: string;
  result: PoolView;
}

interface RollbackRouteOperationRecord extends DomainRegistryOperationBase {
  action: 'rollback_route';
  migrationId: string;
  result: PoolView;
}

type DomainRegistryOperationRecord =
  | MemberOperationRecord
  | AdvanceViewOperationRecord
  | RestoreRouteOperationRecord
  | RollbackRouteOperationRecord;

interface DomainWriteEnablement {
  requestId: string;
  migrationId: string;
  expectedEpoch: number;
  fromEpoch: number;
  toEpoch: number;
}

interface DomainRegistryStoredRecord extends DomainRegistryRecord {
  operations: DomainRegistryOperationRecord[];
  /** enable 可跨 rollback/recutover 重放；历史请求不得互相覆盖。 */
  writeEnablements?: DomainWriteEnablement[];
}

const MEMBER_STATES: readonly MemberState[] = ['preparing', 'active', 'retired'];
const ACTIONS: readonly DomainRegistryAction[] = [
  'prepare', 'activate', 'retire', 'advance_view', 'restore_route', 'rollback_route',
];

export interface SkillDomainRegistryOptions {
  routingDir: string;
  fsFactory: (baseDir: string) => FileSystem;
  audit: AuditLog;
}

interface TransitionOutcome {
  member: DomainRegistryMember;
  poolId: PoolId;
  fromEpoch: number;
  toEpoch: number;
  replay: boolean;
}

interface AdvanceViewOutcome {
  view: PoolView;
  poolId: PoolId;
  fromEpoch: number;
  toEpoch: number;
  replay: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function corrupt(message: string, cause?: unknown): DomainRegistryError {
  return new DomainRegistryError('store_error', message, {
    cause,
    evidence: [SKILL_DOMAIN_REGISTRY_FILE],
  });
}

function assertMember(value: unknown, pathHint: string): asserts value is DomainRegistryMember {
  if (!isRecord(value)) throw corrupt(`corrupt domain registry member: ${pathHint}`);
  const valid = typeof value.skillId === 'string' && value.skillId.length > 0
    && typeof value.name === 'string' && value.name.length > 0
    && typeof value.domainId === 'string' && value.domainId.length > 0
    && typeof value.state === 'string' && MEMBER_STATES.includes(value.state as MemberState)
    && isEpoch(value.createdAtEpoch)
    && (value.retiredAtEpoch === undefined || isEpoch(value.retiredAtEpoch));
  if (!valid) throw corrupt(`corrupt domain registry member: ${pathHint}`);
  if (value.state === 'retired' && value.retiredAtEpoch === undefined) {
    throw corrupt(`retired domain registry member lacks retiredAtEpoch: ${pathHint}`);
  }
  if (value.state !== 'retired' && value.retiredAtEpoch !== undefined) {
    throw corrupt(`non-retired domain registry member has retiredAtEpoch: ${pathHint}`);
  }
}

function assertPoolView(value: unknown, pathHint: string): asserts value is PoolView {
  if (!isRecord(value) || typeof value.viewId !== 'string' || value.viewId.length === 0
      || !isEpoch(value.epoch) || !Array.isArray(value.members)) {
    throw corrupt(`corrupt domain pool view: ${pathHint}`);
  }
  const skillIds = new Set<string>();
  const domainIds = new Set<string>();
  const names = new Set<string>();
  for (const [index, member] of value.members.entries()) {
    if (!isRecord(member) || typeof member.skillId !== 'string' || member.skillId.length === 0
        || typeof member.name !== 'string' || member.name.length === 0
        || typeof member.domainId !== 'string' || member.domainId.length === 0
        || typeof member.version !== 'string' || member.version.length === 0
        || skillIds.has(member.skillId) || domainIds.has(member.domainId) || names.has(member.name)) {
      throw corrupt(`corrupt domain pool view member: ${pathHint}.members[${index}]`);
    }
    skillIds.add(member.skillId);
    domainIds.add(member.domainId);
    names.add(member.name);
  }
}

function assertMigrationRoute(
  value: unknown,
  pathHint: string,
): asserts value is DomainMigrationRoute {
  if (!isRecord(value) || typeof value.migrationId !== 'string' || value.migrationId.length === 0
      || typeof value.poolId !== 'string' || value.poolId.length === 0
      || typeof value.legacyRepositoryDir !== 'string' || value.legacyRepositoryDir.length === 0
      || typeof value.legacyStateArchive !== 'string' || value.legacyStateArchive.length === 0
      || typeof value.legacyWorkspaceArchive !== 'string' || value.legacyWorkspaceArchive.length === 0
      || typeof value.legacyRepositoryArchive !== 'string' || value.legacyRepositoryArchive.length === 0
      || !isEpoch(value.epoch) || typeof value.viewId !== 'string' || value.viewId.length === 0) {
    throw corrupt(`corrupt domain migration route: ${pathHint}`);
  }
}

function copyMigrationRoute(route: DomainMigrationRoute): DomainMigrationRoute {
  return { ...route };
}

function assertOperation(
  value: unknown,
  pathHint: string,
): asserts value is DomainRegistryOperationRecord {
  if (!isRecord(value)) throw corrupt(`corrupt domain registry operation: ${pathHint}`);
  const valid = typeof value.requestId === 'string' && value.requestId.length > 0
    && typeof value.action === 'string' && ACTIONS.includes(value.action as DomainRegistryAction)
    && typeof value.input === 'string' && value.input.length > 0
    && isEpoch(value.fromEpoch) && isEpoch(value.toEpoch);
  if (!valid || ((value.action === 'restore_route' || value.action === 'rollback_route')
      && (typeof value.migrationId !== 'string' || value.migrationId.length === 0))) {
    throw corrupt(`corrupt domain registry operation: ${pathHint}`);
  }
  if (!isEpoch(value.fromEpoch) || !isEpoch(value.toEpoch)
      || value.toEpoch !== value.fromEpoch + 1) {
    throw corrupt(`domain registry operation epoch is not adjacent: ${pathHint}`);
  }
  if (value.action === 'advance_view' || value.action === 'restore_route'
      || value.action === 'rollback_route') {
    assertPoolView(value.result, `${pathHint}.result`);
    if (value.action === 'advance_view' && value.result.epoch !== value.toEpoch) {
      throw corrupt(`domain pool view epoch does not match its operation: ${pathHint}`);
    }
    if (value.action !== 'advance_view' && value.result.epoch > value.toEpoch) {
      throw corrupt(`migration route operation result exceeds registry epoch: ${pathHint}`);
    }
    return;
  }
  assertMember(value.result, `${pathHint}.result`);
  const expectedState: Record<MemberRegistryAction, MemberState> = {
    prepare: 'preparing',
    activate: 'active',
    retire: 'retired',
  };
  if (value.result.state !== expectedState[value.action as MemberRegistryAction]) {
    throw corrupt(`domain registry operation result/action mismatch: ${pathHint}`);
  }
}

function assertFirstWriteIntent(value: unknown, poolId: string): asserts value is DomainFirstWriteIntent {
  if (!isRecord(value) || typeof value.requestId !== 'string' || value.requestId.length === 0
      || typeof value.operationId !== 'string' || value.operationId.length === 0
      || typeof value.operationKind !== 'string'
      || !['edit', 'import', 'retire'].includes(value.operationKind)
      || typeof value.migrationId !== 'string' || value.migrationId.length === 0
      || value.poolId !== poolId || typeof value.skillId !== 'string' || value.skillId.length === 0
      || typeof value.domainId !== 'string' || value.domainId.length === 0
      || typeof value.at !== 'string' || value.at.length === 0) {
    throw corrupt('corrupt first domain write intent');
  }
}

function assertRegistry(value: unknown): asserts value is DomainRegistryStoredRecord {
  if (!isRecord(value)) throw corrupt(`corrupt domain registry: ${SKILL_DOMAIN_REGISTRY_FILE}`);
  if (value.schema !== 1) {
    throw corrupt(`unsupported domain registry schema: ${String(value.schema)}`);
  }
  if (typeof value.poolId !== 'string' || value.poolId.length === 0
      || !isEpoch(value.epoch) || !Array.isArray(value.members)
      || !Array.isArray(value.operations)) {
    throw corrupt(`corrupt domain registry: ${SKILL_DOMAIN_REGISTRY_FILE}`);
  }
  const skillIds = new Set<string>();
  const domainIds = new Set<string>();
  const occupiedNames = new Set<string>();
  for (const [index, member] of value.members.entries()) {
    assertMember(member, `members[${index}]`);
    if (member.createdAtEpoch > value.epoch
        || (member.retiredAtEpoch !== undefined && member.retiredAtEpoch > value.epoch)) {
      throw corrupt(`domain registry member epoch exceeds registry epoch: members[${index}]`);
    }
    if (skillIds.has(member.skillId) || domainIds.has(member.domainId)) {
      throw corrupt(`domain registry contains a duplicate stable ID: members[${index}]`);
    }
    skillIds.add(member.skillId);
    domainIds.add(member.domainId);
    if (member.state !== 'retired') {
      if (occupiedNames.has(member.name)) {
        throw corrupt(`domain registry contains a duplicate occupied name: ${member.name}`);
      }
      occupiedNames.add(member.name);
    }
  }
  if (value.writesEnabled !== undefined && typeof value.writesEnabled !== 'boolean') {
    throw corrupt('domain registry writesEnabled must be boolean');
  }
  if (value.firstWriteIntent !== undefined) {
    const firstWriteIntent: unknown = value.firstWriteIntent;
    assertFirstWriteIntent(firstWriteIntent, value.poolId);
    const migrationRoute = value.migrationRoute;
    if (value.writesEnabled !== true || !isRecord(migrationRoute)
        || migrationRoute.migrationId !== firstWriteIntent.migrationId
        || migrationRoute.poolId !== firstWriteIntent.poolId
        || !value.members.some(member => member.skillId === firstWriteIntent.skillId
          && member.domainId === firstWriteIntent.domainId)) {
      throw corrupt('first domain write intent does not match the enabled route/member');
    }
  }
  const enablementIds = new Set<string>();
  if (value.writeEnablements !== undefined && !Array.isArray(value.writeEnablements)) {
    throw corrupt('domain registry writeEnablements must be an array');
  }
  for (const [index, item] of (value.writeEnablements ?? []).entries()) {
    if (!isRecord(item) || typeof item.requestId !== 'string' || item.requestId.length === 0
        || typeof item.migrationId !== 'string' || item.migrationId.length === 0
        || !isEpoch(item.expectedEpoch) || !isEpoch(item.fromEpoch) || !isEpoch(item.toEpoch)
        || item.expectedEpoch !== item.fromEpoch || item.toEpoch !== item.fromEpoch + 1
        || item.toEpoch > value.epoch || enablementIds.has(item.requestId)) {
      throw corrupt(`corrupt domain write enablement: ${index}`);
    }
    enablementIds.add(item.requestId);
  }
  const enabledRoute: unknown = value.migrationRoute;
  if (value.writesEnabled === true && (!isRecord(enabledRoute)
      || !(value.writeEnablements ?? []).some(item => item.migrationId === enabledRoute.migrationId
        && item.toEpoch <= (value.epoch as number)))) {
    throw corrupt('enabled domain writes lack matching durable enablement/route');
  }
  if (value.currentView !== undefined) {
    assertPoolView(value.currentView, 'currentView');
    if (value.currentView.epoch > value.epoch) {
      throw corrupt('domain pool view epoch exceeds registry epoch: currentView');
    }
  }
  if (value.migrationRoute !== undefined) {
    assertMigrationRoute(value.migrationRoute, 'migrationRoute');
    if (value.migrationRoute.poolId !== value.poolId || value.currentView === undefined
        || value.migrationRoute.viewId !== value.currentView.viewId
        || value.migrationRoute.epoch > value.epoch
        || value.migrationRoute.epoch < value.currentView.epoch) {
      throw corrupt('domain migration route does not match pool/currentView/epoch');
    }
  }
  const requestIds = new Set<string>();
  for (const [index, operation] of value.operations.entries()) {
    assertOperation(operation, `operations[${index}]`);
    if (operation.toEpoch > value.epoch || requestIds.has(operation.requestId)) {
      throw corrupt(`corrupt domain registry operation linkage: operations[${index}]`);
    }
    const viewMembers = operation.action === 'advance_view' || operation.action === 'restore_route'
        || operation.action === 'rollback_route'
      ? operation.result.members
      : [operation.result];
    if (viewMembers.some(member => !skillIds.has(member.skillId))) {
      throw corrupt(`corrupt domain registry operation linkage: operations[${index}]`);
    }
    requestIds.add(operation.requestId);
  }
  const advanceOperations = value.operations.filter(
    (operation: DomainRegistryOperationRecord): operation is AdvanceViewOperationRecord =>
      operation.action === 'advance_view',
  );
  const viewIds = new Set<string>();
  for (const operation of advanceOperations) {
    if (viewIds.has(operation.result.viewId)) {
      throw corrupt(`duplicate domain pool viewId: ${operation.result.viewId}`);
    }
    viewIds.add(operation.result.viewId);
  }
  const views = [
    ...(value.currentView !== undefined ? [value.currentView] : []),
    ...advanceOperations.map(operation => operation.result),
  ];
  for (const view of views) {
    for (const viewMember of view.members) {
      const member = value.members.find(candidate => candidate.skillId === viewMember.skillId);
      if (member === undefined || member.name !== viewMember.name
          || member.domainId !== viewMember.domainId) {
        throw corrupt(`domain pool view does not match stable member identity: ${view.viewId}`);
      }
    }
  }
  if (value.currentView !== undefined) {
    const currentView = value.currentView;
    const active = value.members.filter(member => member.state === 'active');
    const viewMembers = new Map(currentView.members.map(member => [member.skillId, member]));
    if (viewMembers.size !== active.length || active.some(member => {
      const viewMember = viewMembers.get(member.skillId);
      return viewMember === undefined || viewMember.name !== member.name
        || viewMember.domainId !== member.domainId;
    })) {
      throw corrupt(`domain pool view does not exactly cover active members: ${currentView.viewId}`);
    }
    const latest = advanceOperations.at(-1)?.result;
    const sameView = latest !== undefined && latest.viewId === currentView.viewId
      && latest.epoch === currentView.epoch && latest.members.length === currentView.members.length
      && latest.members.every((member, index) => {
        const current = currentView.members[index];
        return member.skillId === current.skillId && member.name === current.name
          && member.domainId === current.domainId && member.version === current.version;
      });
    if (!sameView) {
      throw corrupt(`current domain pool view is not the latest advance_view result: ${currentView.viewId}`);
    }
  }
}

async function readRegistry(stateFs: FileSystem): Promise<DomainRegistryStoredRecord | null> {
  let raw: string;
  try {
    raw = await stateFs.read(SKILL_DOMAIN_REGISTRY_FILE);
  } catch (error) {
    if (isFileNotFound(error)) return null;
    throw new DomainRegistryError(
      'store_error',
      `domain registry read failed: ${SKILL_DOMAIN_REGISTRY_FILE}`,
      { cause: error, evidence: [SKILL_DOMAIN_REGISTRY_FILE] },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw corrupt(`domain registry is not valid JSON: ${SKILL_DOMAIN_REGISTRY_FILE}`, error);
  }
  assertRegistry(parsed);
  return parsed;
}

async function requireRegistry(stateFs: FileSystem): Promise<DomainRegistryStoredRecord> {
  const record = await readRegistry(stateFs);
  if (record === null) {
    throw new DomainRegistryError(
      'not_initialized',
      `domain registry is not initialized: ${SKILL_DOMAIN_REGISTRY_FILE}`,
      { evidence: [SKILL_DOMAIN_REGISTRY_FILE] },
    );
  }
  return record;
}

async function writeRegistry(stateFs: FileSystem, record: DomainRegistryStoredRecord): Promise<void> {
  assertRegistry(record);
  const receipt = await stateFs.writeAtomic(
    SKILL_DOMAIN_REGISTRY_FILE,
    JSON.stringify(record, null, 2),
  );
  if (receipt.kind !== 'durable') {
    throw new DomainRegistryError(
      'store_error',
      `domain registry update is visible but not durable (${receipt.kind})`,
      {
        cause: receipt.error,
        evidence: [SKILL_DOMAIN_REGISTRY_FILE, `receipt=${receipt.kind}`],
      },
    );
  }
}

function requireNonEmpty(value: string, field: string): void {
  if (value.trim().length === 0) {
    throw new DomainRegistryError('invalid_argument', `${field} must be non-empty`);
  }
}

function requireEpoch(value: number): void {
  if (!isEpoch(value)) {
    throw new DomainRegistryError('invalid_argument', 'expectedEpoch must be a non-negative integer');
  }
}

function requireMigrationRouteBinding(input: MigrationRouteBindingInput): void {
  requireNonEmpty(input.migrationId, 'migrationId');
  for (const [field, value] of Object.entries({
    legacyRepositoryDir: input.legacyRepositoryDir,
    legacyStateArchive: input.legacyStateArchive,
    legacyWorkspaceArchive: input.legacyWorkspaceArchive,
    legacyRepositoryArchive: input.legacyRepositoryArchive,
  })) requireNonEmpty(value, field);
}

function routeFromInput(
  input: MigrationRouteBindingInput,
  poolId: PoolId,
  epoch: number,
  viewId: string,
): DomainMigrationRoute {
  return { ...input, poolId, epoch, viewId };
}

function copyMember(member: DomainRegistryMember): DomainRegistryMember {
  return { ...member };
}

function copyView(view: PoolView): PoolView {
  return {
    viewId: view.viewId,
    epoch: view.epoch,
    members: view.members.map(member => ({ ...member })),
  };
}

function publicRecord(record: DomainRegistryStoredRecord): DomainRegistryRecord {
  return {
    schema: 1,
    poolId: record.poolId,
    epoch: record.epoch,
    members: record.members.map(copyMember),
    ...(record.currentView !== undefined ? { currentView: copyView(record.currentView) } : {}),
    ...(record.migrationRoute !== undefined
      ? { migrationRoute: copyMigrationRoute(record.migrationRoute) } : {}),
    ...(record.writesEnabled !== undefined ? { writesEnabled: record.writesEnabled } : {}),
    ...(record.firstWriteIntent !== undefined
      ? { firstWriteIntent: { ...record.firstWriteIntent } } : {}),
  };
}

function auditFailure(
  audit: AuditLog,
  operation: 'initialize' | 'snapshot' | 'active_members' | 'capture_view' | DomainRegistryAction,
  error: unknown,
  details: Record<string, unknown> = {},
): void {
  const payload = JSON.stringify({ operation, ...details, cause: formatErr(error) });
  audit.write(
    SKILL_AUDIT_EVENTS.DOMAIN_OPERATION_FAILED,
    ...(typeof details.requestId === 'string' ? [`request_id=${details.requestId}`] : []),
    `payload=${payload}`,
  );
}

function auditTransition(
  audit: AuditLog,
  action: DomainRegistryAction | 'initialize',
  requestId: string | undefined,
  poolId: PoolId,
  fromEpoch: number,
  toEpoch: number,
  member?: DomainRegistryMember,
  view?: PoolView,
): void {
  const payload = JSON.stringify({
    action,
    poolId,
    oldEpoch: fromEpoch,
    newEpoch: toEpoch,
    ...(view !== undefined && { viewId: view.viewId }),
    ...(member !== undefined && {
      skillId: member.skillId,
      domainId: member.domainId,
      name: member.name,
      state: member.state,
    }),
  });
  audit.write(
    SKILL_AUDIT_EVENTS.DOMAIN_TRANSITION,
    ...(requestId !== undefined ? [`request_id=${requestId}`] : []),
    `payload=${payload}`,
  );
}

async function withFailureAudit<T>(
  audit: AuditLog,
  operation: 'initialize' | 'snapshot' | 'active_members' | 'capture_view' | DomainRegistryAction,
  details: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    auditFailure(audit, operation, error, details);
    throw error;
  }
}

function freshId(kind: 'pool' | 'skill' | 'domain' | 'view'): string {
  return `${kind}-${newUuid()}`;
}

function unusedMemberIds(record: DomainRegistryStoredRecord): { skillId: SkillId; domainId: DomainId } {
  const skillIds = new Set(record.members.map(member => member.skillId));
  const domainIds = new Set(record.members.map(member => member.domainId));
  let skillId: SkillId;
  let domainId: DomainId;
  do { skillId = freshId('skill') as SkillId; } while (skillIds.has(skillId));
  do { domainId = freshId('domain') as DomainId; } while (domainIds.has(domainId));
  return { skillId, domainId };
}

function operationInput(
  action: DomainRegistryAction,
  input: PrepareDomainMemberInput | TransitionDomainMemberInput | AdvancePoolViewInput,
): string {
  if (action === 'prepare') {
    const prepare = input as PrepareDomainMemberInput;
    return JSON.stringify({ action, name: prepare.name, expectedEpoch: prepare.expectedEpoch });
  }
  if (action === 'advance_view') {
    const advance = input as AdvancePoolViewInput;
    return JSON.stringify({
      action,
      expectedEpoch: advance.expectedEpoch,
      activate: advance.activate ?? [],
      retire: advance.retire ?? [],
      versions: advance.versions,
      ...(advance.migrationRoute !== undefined ? { migrationRoute: advance.migrationRoute } : {}),
    });
  }
  const transition = input as TransitionDomainMemberInput;
  return JSON.stringify({ action, skillId: transition.skillId, expectedEpoch: transition.expectedEpoch });
}

function replay(
  record: DomainRegistryStoredRecord,
  requestId: string,
  input: string,
): DomainRegistryOperationRecord | null {
  const prior = record.operations.find(operation => operation.requestId === requestId);
  if (prior === undefined) return null;
  if (prior.input !== input) {
    throw new DomainRegistryError(
      'request_conflict',
      `domain registry requestId was already used with different input: ${requestId}`,
    );
  }
  return prior.action === 'advance_view' || prior.action === 'restore_route'
      || prior.action === 'rollback_route'
    ? { ...prior, result: copyView(prior.result) }
    : { ...prior, result: copyMember(prior.result) };
}

function requireEpochMatch(record: DomainRegistryStoredRecord, expectedEpoch: number): void {
  if (record.epoch !== expectedEpoch) {
    throw new DomainRegistryError(
      'epoch_conflict',
      `stale domain registry epoch: expected=${expectedEpoch}, actual=${record.epoch}`,
    );
  }
}

function appendOperation(
  record: DomainRegistryStoredRecord,
  action: MemberRegistryAction,
  requestId: string,
  input: string,
  result: DomainRegistryMember,
  fromEpoch: number,
): void {
  record.operations.push({
    requestId,
    action,
    input,
    result: copyMember(result),
    fromEpoch,
    toEpoch: record.epoch,
  });
}

export function createSkillDomainRegistry(opts: SkillDomainRegistryOptions): SkillDomainRegistry {
  const stateFs = opts.fsFactory(opts.routingDir);

  async function initialize(): Promise<DomainRegistryRecord> {
    const result = await withFailureAudit(opts.audit, 'initialize', {}, async () => {
      await stateFs.ensureDir('.');
      return withSkillStateLock(stateFs, async () => {
        const existing = await readRegistry(stateFs);
        if (existing !== null) return { record: existing, created: false };
        const record: DomainRegistryStoredRecord = {
          schema: 1,
          poolId: freshId('pool') as PoolId,
          epoch: 0,
          members: [],
          operations: [],
        };
        await writeRegistry(stateFs, record);
        return { record, created: true };
      });
    });
    if (result.created) {
      auditTransition(opts.audit, 'initialize', undefined, result.record.poolId, 0, 0);
    }
    return publicRecord(result.record);
  }

  async function snapshot(): Promise<DomainRegistryRecord> {
    const record = await withFailureAudit(opts.audit, 'snapshot', {}, () => requireRegistry(stateFs));
    return publicRecord(record);
  }

  async function activeMembers(): Promise<readonly DomainRegistryMember[]> {
    const record = await withFailureAudit(
      opts.audit,
      'active_members',
      {},
      () => requireRegistry(stateFs),
    );
    return record.members.filter(member => member.state === 'active').map(copyMember);
  }

  async function captureView(expectedPoolId?: PoolId): Promise<PoolView | null> {
    const record = await withFailureAudit(
      opts.audit,
      'capture_view',
      expectedPoolId === undefined ? {} : { poolId: expectedPoolId },
      () => requireRegistry(stateFs),
    );
    if (expectedPoolId !== undefined && record.poolId !== expectedPoolId) {
      throw new DomainRegistryError(
        'store_error',
        `domain pool route and registry have different poolId values: ${expectedPoolId}`,
        { evidence: [SKILL_DOMAIN_REGISTRY_FILE, `pool=${expectedPoolId}`] },
      );
    }
    return record.currentView === undefined ? null : copyView(record.currentView);
  }

  async function prepareMember(input: PrepareDomainMemberInput): Promise<DomainRegistryMember> {
    requireNonEmpty(input.name, 'name');
    requireNonEmpty(input.requestId, 'requestId');
    requireEpoch(input.expectedEpoch);
    const serialized = operationInput('prepare', input);
    const outcome = await withFailureAudit(opts.audit, 'prepare', { ...input }, async () =>
      withSkillStateLock(stateFs, async (): Promise<TransitionOutcome> => {
        const record = await requireRegistry(stateFs);
        const prior = replay(record, input.requestId, serialized);
        if (prior !== null) {
          if (prior.action !== 'prepare' && prior.action !== 'activate' && prior.action !== 'retire') {
            throw corrupt(`domain registry member request replayed as a view/route operation: ${input.requestId}`);
          }
          return {
            member: copyMember(prior.result),
            poolId: record.poolId,
            fromEpoch: record.epoch,
            toEpoch: record.epoch,
            replay: true,
          };
        }
        requireEpochMatch(record, input.expectedEpoch);
        if (record.members.some(member => member.state !== 'retired' && member.name === input.name)) {
          throw new DomainRegistryError(
            'duplicate_name',
            `domain registry name is already occupied: ${input.name}`,
          );
        }
        const fromEpoch = record.epoch;
        record.epoch += 1;
        const ids = unusedMemberIds(record);
        const member: DomainRegistryMember = {
          ...ids,
          name: input.name,
          state: 'preparing',
          createdAtEpoch: record.epoch,
        };
        record.members.push(member);
        appendOperation(record, 'prepare', input.requestId, serialized, member, fromEpoch);
        await writeRegistry(stateFs, record);
        return { member, poolId: record.poolId, fromEpoch, toEpoch: record.epoch, replay: false };
      }));
    if (!outcome.replay) {
      auditTransition(
        opts.audit,
        'prepare',
        input.requestId,
        outcome.poolId,
        outcome.fromEpoch,
        outcome.toEpoch,
        outcome.member,
      );
    }
    return copyMember(outcome.member);
  }

  async function transitionMember(
    action: 'activate' | 'retire',
    input: TransitionDomainMemberInput,
  ): Promise<DomainRegistryMember> {
    requireNonEmpty(input.skillId, 'skillId');
    requireNonEmpty(input.requestId, 'requestId');
    requireEpoch(input.expectedEpoch);
    const serialized = operationInput(action, input);
    const outcome = await withFailureAudit(opts.audit, action, { ...input }, async () =>
      withSkillStateLock(stateFs, async (): Promise<TransitionOutcome> => {
        const record = await requireRegistry(stateFs);
        const prior = replay(record, input.requestId, serialized);
        if (prior !== null) {
          if (prior.action !== 'prepare' && prior.action !== 'activate' && prior.action !== 'retire') {
            throw corrupt(`domain registry member request replayed as a view/route operation: ${input.requestId}`);
          }
          return {
            member: copyMember(prior.result),
            poolId: record.poolId,
            fromEpoch: record.epoch,
            toEpoch: record.epoch,
            replay: true,
          };
        }
        requireEpochMatch(record, input.expectedEpoch);
        if (record.currentView !== undefined) {
          throw new DomainRegistryError(
            'invalid_transition',
            `${action}Member cannot change member visibility after a PoolView exists; use advanceView`,
          );
        }
        const member = record.members.find(candidate => candidate.skillId === input.skillId);
        if (member === undefined) {
          throw new DomainRegistryError('not_found', `domain registry skillId not found: ${input.skillId}`);
        }
        if (action === 'activate' && member.state !== 'preparing') {
          throw new DomainRegistryError(
            'invalid_transition',
            `only preparing members can become active: ${input.skillId} is ${member.state}`,
          );
        }
        if (action === 'retire' && member.state === 'retired') {
          throw new DomainRegistryError(
            'invalid_transition',
            `member is already retired: ${input.skillId}`,
          );
        }
        const fromEpoch = record.epoch;
        record.epoch += 1;
        member.state = action === 'activate' ? 'active' : 'retired';
        if (action === 'retire') member.retiredAtEpoch = record.epoch;
        appendOperation(record, action, input.requestId, serialized, member, fromEpoch);
        await writeRegistry(stateFs, record);
        return { member, poolId: record.poolId, fromEpoch, toEpoch: record.epoch, replay: false };
      }));
    if (!outcome.replay) {
      auditTransition(
        opts.audit,
        action,
        input.requestId,
        outcome.poolId,
        outcome.fromEpoch,
        outcome.toEpoch,
        outcome.member,
      );
    }
    return copyMember(outcome.member);
  }

  async function advanceView(input: AdvancePoolViewInput): Promise<PoolView> {
    requireNonEmpty(input.requestId, 'requestId');
    requireEpoch(input.expectedEpoch);
    if (input.migrationRoute !== undefined) requireMigrationRouteBinding(input.migrationRoute);
    if (!Array.isArray(input.versions)
        || (input.activate !== undefined && !Array.isArray(input.activate))
        || (input.retire !== undefined && !Array.isArray(input.retire))) {
      throw new DomainRegistryError('invalid_argument', 'advanceView activate/retire/versions must be arrays');
    }
    if (input.versions.some(entry => !isRecord(entry)
        || typeof entry.skillId !== 'string' || entry.skillId.length === 0
        || typeof entry.version !== 'string' || entry.version.length === 0)) {
      throw new DomainRegistryError('invalid_argument', 'advanceView versions require non-empty skillId/version pairs');
    }
    const activate = input.activate ?? [];
    const retire = input.retire ?? [];
    const idLists = [activate, retire, input.versions.map(entry => entry.skillId)];
    for (const ids of idLists) {
      if (new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || id.length === 0)) {
        throw new DomainRegistryError('invalid_argument', 'advanceView skillId lists must be unique and non-empty');
      }
    }
    if (activate.some(skillId => retire.includes(skillId))) {
      throw new DomainRegistryError('invalid_argument', 'advanceView cannot activate and retire the same skillId');
    }
    const serialized = operationInput('advance_view', input);
    const outcome = await withFailureAudit(opts.audit, 'advance_view', { ...input }, async () =>
      withSkillStateLock(stateFs, async (): Promise<AdvanceViewOutcome> => {
        const record = await requireRegistry(stateFs);
        const prior = replay(record, input.requestId, serialized);
        if (prior !== null) {
          if (prior.action !== 'advance_view') {
            throw corrupt(`domain registry advance_view request replayed as member operation: ${input.requestId}`);
          }
          return {
            view: copyView(prior.result),
            poolId: record.poolId,
            fromEpoch: record.epoch,
            toEpoch: record.epoch,
            replay: true,
          };
        }
        requireEpochMatch(record, input.expectedEpoch);
        if (input.migrationRoute !== undefined && record.currentView !== undefined) {
          throw new DomainRegistryError(
            'invalid_transition',
            'an existing migration PoolView must be restored by restoreMigrationRoute, not replaced',
          );
        }
        const activateIds = new Set(activate);
        const retireIds = new Set(retire);
        for (const skillId of [...activateIds, ...retireIds]) {
          const member = record.members.find(candidate => candidate.skillId === skillId);
          if (member === undefined) {
            throw new DomainRegistryError('not_found', `domain registry skillId not found: ${skillId}`);
          }
          if (activateIds.has(skillId) && member.state !== 'preparing') {
            throw new DomainRegistryError(
              'invalid_transition',
              `only preparing members can become active: ${skillId} is ${member.state}`,
            );
          }
          if (retireIds.has(skillId) && member.state === 'retired') {
            throw new DomainRegistryError('invalid_transition', `member is already retired: ${skillId}`);
          }
        }
        const nextActive = record.members.filter(member =>
          !retireIds.has(member.skillId)
          && (member.state === 'active' || activateIds.has(member.skillId)));
        const versions = new Map(input.versions.map(entry => [entry.skillId, entry.version]));
        if (versions.size !== nextActive.length
            || nextActive.some(member => !versions.has(member.skillId))) {
          throw new DomainRegistryError(
            'invalid_argument',
            'advanceView versions must exactly cover the next active member set',
          );
        }

        const fromEpoch = record.epoch;
        record.epoch += 1;
        for (const member of record.members) {
          if (activateIds.has(member.skillId)) member.state = 'active';
          if (retireIds.has(member.skillId)) {
            member.state = 'retired';
            member.retiredAtEpoch = record.epoch;
          }
        }
        const view: PoolView = {
          viewId: freshId('view'),
          epoch: record.epoch,
          members: nextActive.map(member => ({
            skillId: member.skillId,
            name: member.name,
            domainId: member.domainId,
            version: versions.get(member.skillId)!,
          })),
        };
        record.currentView = view;
        const route = input.migrationRoute ?? record.migrationRoute;
        if (route !== undefined) {
          record.migrationRoute = routeFromInput(route, record.poolId, record.epoch, view.viewId);
        }
        record.operations.push({
          requestId: input.requestId,
          action: 'advance_view',
          input: serialized,
          result: copyView(view),
          fromEpoch,
          toEpoch: record.epoch,
        });
        await writeRegistry(stateFs, record);
        return { view, poolId: record.poolId, fromEpoch, toEpoch: record.epoch, replay: false };
      }));
    if (!outcome.replay) {
      auditTransition(
        opts.audit,
        'advance_view',
        input.requestId,
        outcome.poolId,
        outcome.fromEpoch,
        outcome.toEpoch,
        undefined,
        outcome.view,
      );
    }
    return copyView(outcome.view);
  }

  async function enableWrites(input: EnableDomainWritesInput): Promise<DomainRegistryRecord> {
    requireNonEmpty(input.requestId, 'requestId');
    requireNonEmpty(input.migrationId, 'migrationId');
    requireEpoch(input.expectedEpoch);
    const outcome = await withFailureAudit(opts.audit, 'snapshot', { requestId: input.requestId }, async () =>
      withSkillStateLock(stateFs, async () => {
        const record = await requireRegistry(stateFs);
        const prior = (record.writeEnablements ?? []).find(item => item.requestId === input.requestId);
        if (prior !== undefined) {
          if (prior.migrationId !== input.migrationId || prior.expectedEpoch !== input.expectedEpoch) {
            throw new DomainRegistryError('request_conflict',
              `enable-writes requestId was already used with different input: ${input.requestId}`);
          }
          if (record.writesEnabled !== true || record.migrationRoute?.migrationId !== input.migrationId) {
            throw corrupt(`enable-writes replay has no active enabled route: ${input.requestId}`);
          }
          return { record, replay: true, fromEpoch: prior.fromEpoch, toEpoch: prior.toEpoch };
        }
        if (record.writesEnabled === true) throw corrupt('enabled domain writes have no matching request history');
        requireEpochMatch(record, input.expectedEpoch);
        if (record.migrationRoute?.migrationId !== input.migrationId
            || record.migrationRoute.poolId !== record.poolId || record.currentView === undefined
            || record.migrationRoute.viewId !== record.currentView.viewId) {
          throw new DomainRegistryError('invalid_transition',
            'enable-writes requires the matching cutover_read route and current PoolView');
        }
        const fromEpoch = record.epoch;
        record.epoch += 1;
        record.writesEnabled = true;
        record.migrationRoute.epoch = record.epoch;
        const enablement: DomainWriteEnablement = {
          requestId: input.requestId, migrationId: input.migrationId,
          expectedEpoch: input.expectedEpoch, fromEpoch, toEpoch: record.epoch,
        };
        record.writeEnablements = [...(record.writeEnablements ?? []), enablement];
        await writeRegistry(stateFs, record);
        return { record, replay: false, fromEpoch, toEpoch: record.epoch };
      }));
    if (!outcome.replay) {
      opts.audit.write(
        SKILL_AUDIT_EVENTS.DOMAIN_TRANSITION,
        'action=enable_writes', `request_id=${input.requestId}`,
        `migration_id=${input.migrationId}`, `pool_id=${outcome.record.poolId}`,
        `old_epoch=${outcome.fromEpoch}`, `new_epoch=${outcome.toEpoch}`, 'writes_enabled=true',
      );
    }
    return publicRecord(outcome.record);
  }

  async function recordFirstWriteIntent(input: DomainFirstWriteIntent): Promise<DomainFirstWriteIntent> {
    requireNonEmpty(input.requestId, 'requestId');
    requireNonEmpty(input.operationId, 'operationId');
    requireNonEmpty(input.migrationId, 'migrationId');
    requireNonEmpty(input.skillId, 'skillId');
    requireNonEmpty(input.domainId, 'domainId');
    requireNonEmpty(input.at, 'at');
    return withSkillStateLock(stateFs, async () => {
      const record = await requireRegistry(stateFs);
      if (record.writesEnabled !== true || record.migrationRoute?.migrationId !== input.migrationId
          || record.migrationRoute.poolId !== input.poolId || record.poolId !== input.poolId) {
        throw new DomainRegistryError('invalid_transition',
          'first domain write intent requires the explicitly enabled matching migration route');
      }
      const member = record.members.find(candidate => candidate.skillId === input.skillId
        && candidate.domainId === input.domainId);
      if (member === undefined || member.state === 'retired') {
        throw new DomainRegistryError('not_found', 'first domain write intent references an unknown/retired member');
      }
      const prior = record.firstWriteIntent;
      if (prior !== undefined) {
        if (prior.requestId === input.requestId && JSON.stringify(prior) !== JSON.stringify(input)) {
          throw new DomainRegistryError('request_conflict',
            `first domain write requestId replayed with different input: ${input.requestId}`);
        }
        return { ...prior };
      }
      record.firstWriteIntent = { ...input };
      await writeRegistry(stateFs, record);
      opts.audit.write(
        SKILL_AUDIT_EVENTS.DOMAIN_TRANSITION,
        'action=first_write_intent', `request_id=${input.requestId}`,
        `operation_id=${input.operationId}`, `operation_kind=${input.operationKind}`,
        `migration_id=${input.migrationId}`, `pool_id=${input.poolId}`,
        `skill_id=${input.skillId}`, `domain_id=${input.domainId}`,
      );
      return { ...input };
    });
  }

  async function migrationRoute(): Promise<DomainMigrationRoute | null> {
    const record = await readRegistry(stateFs);
    return record?.migrationRoute === undefined ? null : copyMigrationRoute(record.migrationRoute);
  }

  async function restoreMigrationRoute(input: RestoreMigrationRouteInput): Promise<PoolView> {
    requireNonEmpty(input.requestId, 'requestId');
    requireNonEmpty(input.viewId, 'viewId');
    requireEpoch(input.expectedEpoch);
    requireMigrationRouteBinding(input);
    const serialized = JSON.stringify({
      action: 'restore_route',
      expectedEpoch: input.expectedEpoch,
      migrationId: input.migrationId,
      legacyRepositoryDir: input.legacyRepositoryDir,
      legacyStateArchive: input.legacyStateArchive,
      legacyWorkspaceArchive: input.legacyWorkspaceArchive,
      legacyRepositoryArchive: input.legacyRepositoryArchive,
      viewId: input.viewId,
    });
    const outcome = await withFailureAudit(opts.audit, 'restore_route', { ...input }, async () =>
      withSkillStateLock(stateFs, async (): Promise<AdvanceViewOutcome> => {
        const record = await requireRegistry(stateFs);
        const prior = replay(record, input.requestId, serialized);
        if (prior !== null) {
          if (prior.action !== 'restore_route') {
            throw corrupt(`migration restore request replayed as another operation: ${input.requestId}`);
          }
          return {
            view: copyView(prior.result), poolId: record.poolId,
            fromEpoch: record.epoch, toEpoch: record.epoch, replay: true,
          };
        }
        requireEpochMatch(record, input.expectedEpoch);
        if (record.migrationRoute !== undefined || record.currentView === undefined
            || record.currentView.viewId !== input.viewId) {
          throw new DomainRegistryError(
            'invalid_transition',
            'migration route restore requires the exact retained PoolView and no active route',
          );
        }
        const fromEpoch = record.epoch;
        record.epoch += 1;
        record.migrationRoute = routeFromInput(input, record.poolId, record.epoch, input.viewId);
        const view = copyView(record.currentView);
        record.operations.push({
          requestId: input.requestId,
          action: 'restore_route',
          migrationId: input.migrationId,
          input: serialized,
          result: copyView(view),
          fromEpoch,
          toEpoch: record.epoch,
        });
        await writeRegistry(stateFs, record);
        return { view, poolId: record.poolId, fromEpoch, toEpoch: record.epoch, replay: false };
      }));
    if (!outcome.replay) {
      auditTransition(opts.audit, 'restore_route', input.requestId, outcome.poolId,
        outcome.fromEpoch, outcome.toEpoch, undefined, outcome.view);
    }
    return copyView(outcome.view);
  }

  async function rollbackMigrationRoute(input: RollbackMigrationRouteInput): Promise<PoolView> {
    requireNonEmpty(input.requestId, 'requestId');
    requireNonEmpty(input.migrationId, 'migrationId');
    requireEpoch(input.expectedEpoch);
    const serialized = JSON.stringify({
      action: 'rollback_route',
      expectedEpoch: input.expectedEpoch,
      migrationId: input.migrationId,
    });
    const outcome = await withFailureAudit(opts.audit, 'rollback_route', { ...input }, async () =>
      withSkillStateLock(stateFs, async (): Promise<AdvanceViewOutcome> => {
        const record = await requireRegistry(stateFs);
        if (record.firstWriteIntent !== undefined) {
          throw new DomainRegistryError(
            'invalid_transition',
            `rollback is permanently forbidden after first domain write intent ${record.firstWriteIntent.operationId}`,
            { evidence: [SKILL_DOMAIN_REGISTRY_FILE, `operationId=${record.firstWriteIntent.operationId}`] },
          );
        }
        const prior = replay(record, input.requestId, serialized);
        if (prior !== null) {
          if (prior.action !== 'rollback_route') {
            throw corrupt(`migration rollback request replayed as another operation: ${input.requestId}`);
          }
          return {
            view: copyView(prior.result), poolId: record.poolId,
            fromEpoch: record.epoch, toEpoch: record.epoch, replay: true,
          };
        }
        requireEpochMatch(record, input.expectedEpoch);
        if (record.migrationRoute?.migrationId !== input.migrationId
            || record.currentView === undefined
            || record.migrationRoute.viewId !== record.currentView.viewId) {
          throw new DomainRegistryError(
            'invalid_transition',
            'migration route rollback requires the matching active route and PoolView',
          );
        }
        const fromEpoch = record.epoch;
        const view = copyView(record.currentView);
        record.epoch += 1;
        delete record.migrationRoute;
        // enable 本身不是业务写；尚无首写意图时仍可回退并重新关闭开关。
        record.writesEnabled = false;
        record.operations.push({
          requestId: input.requestId,
          action: 'rollback_route',
          migrationId: input.migrationId,
          input: serialized,
          result: copyView(view),
          fromEpoch,
          toEpoch: record.epoch,
        });
        await writeRegistry(stateFs, record);
        return { view, poolId: record.poolId, fromEpoch, toEpoch: record.epoch, replay: false };
      }));
    if (!outcome.replay) {
      auditTransition(opts.audit, 'rollback_route', input.requestId, outcome.poolId,
        outcome.fromEpoch, outcome.toEpoch, undefined, outcome.view);
    }
    return copyView(outcome.view);
  }

  return {
    initialize,
    snapshot,
    activeMembers,
    prepareMember,
    activateMember: input => transitionMember('activate', input),
    retireMember: input => transitionMember('retire', input),
    captureView,
    advanceView,
    enableWrites,
    recordFirstWriteIntent,
    migrationRoute,
    restoreMigrationRoute,
    rollbackMigrationRoute,
  };
}
