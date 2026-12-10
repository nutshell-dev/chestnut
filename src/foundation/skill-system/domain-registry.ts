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
  type DomainRegistryMember,
  type DomainRegistryRecord,
  type DomainId,
  type MemberState,
  type PoolId,
  type PrepareDomainMemberInput,
  type SkillDomainRegistry,
  type SkillId,
  type TransitionDomainMemberInput,
} from './domain-types.js';
import { SKILL_DOMAIN_REGISTRY_FILE } from './skill-paths.js';
import { withSkillStateLock } from './state-lock.js';

type DomainRegistryAction = 'prepare' | 'activate' | 'retire';

/** 请求幂等日志是内部持久细节，不进入公开快照或模块 barrel。 */
interface DomainRegistryOperationRecord {
  requestId: string;
  action: DomainRegistryAction;
  input: string;
  result: DomainRegistryMember;
  fromEpoch: number;
  toEpoch: number;
}

interface DomainRegistryStoredRecord extends DomainRegistryRecord {
  operations: DomainRegistryOperationRecord[];
}

const MEMBER_STATES: readonly MemberState[] = ['preparing', 'active', 'retired'];
const ACTIONS: readonly DomainRegistryAction[] = ['prepare', 'activate', 'retire'];

export interface SkillDomainRegistryOptions {
  stateDir: string;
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

function assertOperation(
  value: unknown,
  pathHint: string,
): asserts value is DomainRegistryOperationRecord {
  if (!isRecord(value)) throw corrupt(`corrupt domain registry operation: ${pathHint}`);
  const valid = typeof value.requestId === 'string' && value.requestId.length > 0
    && typeof value.action === 'string' && ACTIONS.includes(value.action as DomainRegistryAction)
    && typeof value.input === 'string' && value.input.length > 0
    && isEpoch(value.fromEpoch) && isEpoch(value.toEpoch);
  if (!valid) throw corrupt(`corrupt domain registry operation: ${pathHint}`);
  assertMember(value.result, `${pathHint}.result`);
  if (!isEpoch(value.fromEpoch) || !isEpoch(value.toEpoch)
      || value.toEpoch !== value.fromEpoch + 1) {
    throw corrupt(`domain registry operation epoch is not adjacent: ${pathHint}`);
  }
  const expectedState: Record<DomainRegistryAction, MemberState> = {
    prepare: 'preparing',
    activate: 'active',
    retire: 'retired',
  };
  if (value.result.state !== expectedState[value.action as DomainRegistryAction]) {
    throw corrupt(`domain registry operation result/action mismatch: ${pathHint}`);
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
  const requestIds = new Set<string>();
  for (const [index, operation] of value.operations.entries()) {
    assertOperation(operation, `operations[${index}]`);
    if (operation.toEpoch > value.epoch || requestIds.has(operation.requestId)
        || !skillIds.has(operation.result.skillId)) {
      throw corrupt(`corrupt domain registry operation linkage: operations[${index}]`);
    }
    requestIds.add(operation.requestId);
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

function copyMember(member: DomainRegistryMember): DomainRegistryMember {
  return { ...member };
}

function publicRecord(record: DomainRegistryStoredRecord): DomainRegistryRecord {
  return {
    schema: 1,
    poolId: record.poolId,
    epoch: record.epoch,
    members: record.members.map(copyMember),
  };
}

function auditFailure(
  audit: AuditLog,
  operation: 'initialize' | 'snapshot' | 'active_members' | DomainRegistryAction,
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
): void {
  const payload = JSON.stringify({
    action,
    poolId,
    oldEpoch: fromEpoch,
    newEpoch: toEpoch,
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
  operation: 'initialize' | 'snapshot' | 'active_members' | DomainRegistryAction,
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

function freshId(kind: 'pool' | 'skill' | 'domain'): string {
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
  input: PrepareDomainMemberInput | TransitionDomainMemberInput,
): string {
  if (action === 'prepare') {
    const prepare = input as PrepareDomainMemberInput;
    return JSON.stringify({ action, name: prepare.name, expectedEpoch: prepare.expectedEpoch });
  }
  const transition = input as TransitionDomainMemberInput;
  return JSON.stringify({ action, skillId: transition.skillId, expectedEpoch: transition.expectedEpoch });
}

function replay(
  record: DomainRegistryStoredRecord,
  requestId: string,
  input: string,
): DomainRegistryMember | null {
  const prior = record.operations.find(operation => operation.requestId === requestId);
  if (prior === undefined) return null;
  if (prior.input !== input) {
    throw new DomainRegistryError(
      'request_conflict',
      `domain registry requestId was already used with different input: ${requestId}`,
    );
  }
  return copyMember(prior.result);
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
  action: DomainRegistryAction,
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
  const stateFs = opts.fsFactory(opts.stateDir);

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
          return {
            member: prior,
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
          return {
            member: prior,
            poolId: record.poolId,
            fromEpoch: record.epoch,
            toEpoch: record.epoch,
            replay: true,
          };
        }
        requireEpochMatch(record, input.expectedEpoch);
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

  return {
    initialize,
    snapshot,
    activeMembers,
    prepareMember,
    activateMember: input => transitionMember('activate', input),
    retireMember: input => transitionMember('retire', input),
  };
}
