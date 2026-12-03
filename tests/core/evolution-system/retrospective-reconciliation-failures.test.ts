/**
 * Phase 2290 Step C: once a move has failed, a failed reconciliation query must
 * not replace or erase the original move failure.
 *
 * The module-internal AggregateError keeps both original objects in
 * `errors` order [move, query] and its message spells out the operation, the
 * query path and both formatted causes, because the final consumer only reads
 * `formatErr(message/cause)`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem, isFileNotFound } from '../../../src/foundation/fs/index.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { formatErr } from '../../../src/foundation/node-utils/index.js';
import { EvolutionSystem, type MotionReviewContext } from '../../../src/core/evolution-system/system.js';
import {
  CLAIMS_DIR,
  DISPATCHING_DIR,
  ORPHAN_OUTCOMES_DIR,
  READY_DIR,
  RETIRED_DIR,
  SUBMITTED_DIR,
  RetrospectiveStore,
} from '../../../src/core/evolution-system/retrospective-store.js';
import { RETRO_AUDIT_EVENTS } from '../../../src/core/evolution-system/retro-audit-events.js';
import { makeContractId, type ContractId } from '../../../src/core/contract/types.js';
import type { ArchivedOrphanEvidence, RetrospectiveWorkItem } from '../../../src/core/evolution-system/types.js';
import {
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import { createTestTaskSystem } from '../../helpers/task-system.js';
import { prepareRetroInputForTest } from './execution-input-fixture.js';

const taskOwners: ReturnType<typeof createTestTaskSystem>[] = [];

type AuditColumns = Array<string | number>;
interface AuditFixture {
  audit: AuditLog;
  events: AuditColumns[];
}

function makeAudit(): AuditFixture {
  const events: AuditColumns[] = [];
  const audit = {
    write: (type: string, ...cols: (string | number)[]) => { events.push([type, ...cols]); },
    preview: (value: string) => value,
    message: (value: string) => value,
    summary: (value: string) => value,
  } as unknown as AuditLog;
  return { audit, events };
}

function auditEvent(
  events: AuditColumns[],
  type: string,
  ...needles: string[]
): AuditColumns | undefined {
  return events.find(event => event[0] === type &&
    needles.every(needle => event.some(col => typeof col === 'string' && col.includes(needle))));
}

interface Fixture {
  baseDir: string;
  motionDir: string;
  motionFs: NodeFileSystem;
  clawsBaseDir: string;
  clawDir: string;
  contractId: ContractId;
  audit: AuditFixture;
  store: RetrospectiveStore;
  system: EvolutionSystem;
  ctx: MotionReviewContext;
}

function managerFactory(): MotionReviewContext['clawContractManagerFactory'] {
  return (async (clawDir: string) => {
    const clawFs = new NodeFileSystem({ baseDir: clawDir });
    const readFirst = async (paths: string[]): Promise<string> => {
      for (const candidate of paths) {
        try {
          return await clawFs.read(candidate);
        } catch (err) {
          if (!isFileNotFound(err)) throw err;
        }
      }
      throw new Error(`fixture file missing: ${paths.join(' | ')}`);
    };
    return {
      getProgress: async (contractId: ContractId) => {
        try {
          return JSON.parse(await readFirst([
            `contract/active/${contractId}/progress.json`,
            `contract/archive/completed/${contractId}/progress.json`,
          ]));
        } catch (err) {
          if (isFileNotFound(err)) return null;
          throw err;
        }
      },
      readContractYamlRaw: async (contractId: ContractId) => readFirst([
        `contract/active/${contractId}/contract.yaml`,
        `contract/archive/completed/${contractId}/contract.yaml`,
      ]),
    };
  }) as unknown as MotionReviewContext['clawContractManagerFactory'];
}

async function createFixture(): Promise<Fixture> {
  const baseDir = await createTempDir('retro-reconciliation-failures-');
  const motionDir = path.join(baseDir, 'motion');
  const clawsBaseDir = path.join(baseDir, 'claws');
  const clawDir = path.join(clawsBaseDir, 'claw-a');
  const contractId = makeContractId(`c-${randomUUID()}`);

  const clawFs = new NodeFileSystem({ baseDir: clawDir });
  await clawFs.ensureDir(`contract/active/${contractId}`);
  await clawFs.writeAtomic(
    `contract/active/${contractId}/contract.yaml`,
    `contract_id: ${contractId}\nintent: reconciliation failure fixture`,
  );
  await clawFs.writeAtomic(
    `contract/active/${contractId}/progress.json`,
    JSON.stringify({
      schema_version: 1,
      contract_id: contractId,
      status: 'completed',
      subtasks: {},
      completed_at: '2026-12-01T00:00:00.000Z',
    }),
  );

  const motionFs = new NodeFileSystem({ baseDir: motionDir });
  const audit = makeAudit();
  const taskSystem = createTestTaskSystem(motionDir, motionFs, audit.audit as never);
  taskOwners.push(taskSystem);
  await taskSystem.initialize();
  const ctx: MotionReviewContext = {
    motionFs,
    motionBaseDir: motionDir,
    motionAudit: audit.audit,
    clawsBaseDir,
    clawFsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
    clawContractManagerFactory: managerFactory(),
  };
  const system = new EvolutionSystem({
    fs: motionFs,
    audit: audit.audit,
    taskSystem,
    prepareSubagentInput: prepareRetroInputForTest,
    contractManager: {} as never,
    skillVersions: { formatPublishedForContext: () => 'No skills loaded' } as never,
  });
  const store = new RetrospectiveStore({ fs: motionFs, audit: audit.audit });
  return { baseDir, motionDir, motionFs, clawsBaseDir, clawDir, contractId, audit, store, system, ctx };
}

function faultOf(code: string, sentinel: string): NodeJS.ErrnoException {
  return Object.assign(new Error(sentinel), { code });
}

function rowPath(contractId: ContractId, dir: 'ready' | 'dispatching' | 'submitted'): string {
  const base = dir === 'ready' ? READY_DIR : dir === 'dispatching' ? DISPATCHING_DIR : SUBMITTED_DIR;
  return `${base}/${contractId}.json`;
}

function retiredPath(contractId: ContractId): string {
  return `${RETIRED_DIR}/${contractId}.json`;
}

function outcomePath(contractId: ContractId): string {
  return `${ORPHAN_OUTCOMES_DIR}/${contractId}.json`;
}

async function readOptional(fs: NodeFileSystem, filePath: string): Promise<string | null> {
  try {
    return await fs.read(filePath);
  } catch (err) {
    if (isFileNotFound(err)) return null;
    throw err;
  }
}

async function listNames(fs: NodeFileSystem, dir: string): Promise<string[]> {
  try {
    return (await fs.list(dir, { includeDirs: false })).map(entry => entry.name).sort();
  } catch (err) {
    if (isFileNotFound(err)) return [];
    throw err;
  }
}

async function taskFiles(fs: NodeFileSystem): Promise<string[]> {
  const files: string[] = [];
  for (const dir of [
    TASKS_QUEUES_PENDING_DIR,
    TASKS_QUEUES_RUNNING_DIR,
    TASKS_QUEUES_DONE_DIR,
    TASKS_QUEUES_FAILED_DIR,
  ]) {
    for (const name of await listNames(fs, dir)) files.push(`${dir}/${name}`);
  }
  return files;
}

interface ExistsRule {
  path: string;
  error?: Error;
  value?: boolean;
  atCall?: number;
  fromCall?: number;
}

interface ExistsProbe {
  calls: string[];
  counts: () => Map<string, number>;
  restore: () => void;
}

function installExistsProbe(fs: NodeFileSystem, rules: ExistsRule[]): ExistsProbe {
  const calls: string[] = [];
  const counts = new Map<string, number>();
  const original = fs.exists.bind(fs);
  const spy = vi.spyOn(fs, 'exists').mockImplementation(async (candidate: string) => {
    calls.push(candidate);
    const call = (counts.get(candidate) ?? 0) + 1;
    counts.set(candidate, call);
    for (const rule of rules) {
      if (rule.path !== candidate) continue;
      if (rule.atCall !== undefined && call !== rule.atCall) continue;
      if (rule.fromCall !== undefined && call < rule.fromCall) continue;
      if (rule.error) throw rule.error;
      if (rule.value !== undefined) return rule.value;
    }
    return original(candidate);
  });
  return {
    calls,
    counts: () => new Map(counts),
    restore: () => spy.mockRestore(),
  };
}

interface MoveSpyOptions {
  executeBeforeThrow?: boolean;
  deleteSourceBeforeThrow?: boolean;
}

function armMoveFailure(
  fs: NodeFileSystem,
  error: Error,
  options: MoveSpyOptions = {},
): ReturnType<typeof vi.spyOn<NodeFileSystem, 'move'>> {
  const original = fs.move.bind(fs);
  return vi.spyOn(fs, 'move').mockImplementation(async (from: string, to: string) => {
    if (options.deleteSourceBeforeThrow) {
      await fs.delete(from);
      throw error;
    }
    if (options.executeBeforeThrow) await original(from, to);
    throw error;
  });
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    value => { throw new Error(`expected rejection, resolved ${JSON.stringify(value)}`); },
    error => error,
  );
}

function expectTwoCauses(
  caught: unknown,
  moveError: Error,
  queryError: Error,
  queryPath: string,
): void {
  expect(caught).toBeInstanceOf(AggregateError);
  const aggregate = caught as AggregateError;
  expect(aggregate.errors).toHaveLength(2);
  expect(aggregate.errors[0]).toBe(moveError);
  expect(aggregate.errors[1]).toBe(queryError);
  const formatted = formatErr(aggregate);
  expect(formatted).toContain(`[${(moveError as NodeJS.ErrnoException).code}] ${moveError.message}`);
  expect(formatted).toContain(`[${(queryError as NodeJS.ErrnoException).code}] ${queryError.message}`);
  expect(formatted).toContain(queryPath);
  expect(formatted).toContain('operation=');
  expect(formatted).toContain('exists path=');
}

const ORPHAN_EVIDENCE: ArchivedOrphanEvidence = {
  archivePath: 'contract/archive/completed/phase2290',
  completedAt: '2026-12-01T00:00:00.000Z',
};

async function dispatchingItem(f: Fixture): Promise<RetrospectiveWorkItem> {
  const item = await f.store.readDispatching(f.contractId);
  if (!item) throw new Error('expected a dispatching row');
  return item;
}

async function archiveActiveContract(f: Fixture): Promise<void> {
  const clawFs = new NodeFileSystem({ baseDir: f.clawDir });
  await clawFs.moveDir(
    `contract/active/${f.contractId}`,
    `contract/archive/completed/${f.contractId}`,
  );
}

async function freshSystem(f: Fixture): Promise<EvolutionSystem> {
  const fs = new NodeFileSystem({ baseDir: f.motionDir });
  const audit = makeAudit();
  const taskSystem = createTestTaskSystem(f.motionDir, fs, audit.audit as never);
  taskOwners.push(taskSystem);
  await taskSystem.initialize();
  return new EvolutionSystem({
    fs,
    audit: audit.audit,
    taskSystem,
    prepareSubagentInput: prepareRetroInputForTest,
    contractManager: {} as never,
    skillVersions: { formatPublishedForContext: () => 'No skills loaded' } as never,
  });
}

describe('Phase 2290 Step C: move failure + reconciliation query failure', () => {
  let fixture: Fixture | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const owner of taskOwners.splice(0)) await owner.requestShutdown().completion;
    if (fixture) await cleanupTempDir(fixture.baseDir);
    fixture = undefined;
  });

  describe('C01 beginDispatch', () => {
    it('keeps both original errors and does not turn a failed query into busy', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      const readyBytes = await f.motionFs.read(rowPath(f.contractId, 'ready'));
      const moveError = faultOf('EPERM', 'C01 begin move sentinel');
      const queryError = faultOf('EACCES', 'C01 begin query sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, [{
        path: rowPath(f.contractId, 'dispatching'),
        error: queryError,
        atCall: 4,
      }]);

      const caught = await rejected(f.store.beginDispatch(f.contractId));

      expectTwoCauses(caught, moveError, queryError, rowPath(f.contractId, 'dispatching'));
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(probe.counts().get(rowPath(f.contractId, 'dispatching'))).toBe(4);
      expect(await f.motionFs.read(rowPath(f.contractId, 'ready'))).toBe(readyBytes);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
      const moveAudit = auditEvent(
        f.audit.events,
        RETRO_AUDIT_EVENTS.RETRO_DISPATCH_MOVE_FAILED,
        moveError.message,
      );
      expect(moveAudit).toBeDefined();
      probe.restore();
      moveSpy.mockRestore();
    });
  });

  describe('C02 markSubmitted submitted-query failure', () => {
    it('keeps [move, query] and never synthesizes row vanished or success', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const dispatchingBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      const moveError = faultOf('ENOENT', 'C02 move vanished sentinel');
      const queryError = faultOf('EIO', 'C02 submitted query sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, [{
        path: rowPath(f.contractId, 'submitted'),
        error: queryError,
        atCall: 1,
      }]);

      const caught = await rejected(f.store.markSubmitted(f.contractId));

      expectTwoCauses(caught, moveError, queryError, rowPath(f.contractId, 'submitted'));
      expect(formatErr(caught)).not.toContain('row vanished');
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(await f.motionFs.read(rowPath(f.contractId, 'dispatching'))).toBe(dispatchingBytes);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'submitted'))).toBeNull();
      expect(auditEvent(f.audit.events, RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED)).toBeUndefined();
      probe.restore();
      moveSpy.mockRestore();
    });
  });

  describe('C03 markSubmitted dispatching-query failure after submitted=false', () => {
    it('touches the second query, preserves both causes and does not retry the move', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const dispatchingBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      const moveError = faultOf('ENOENT', 'C03 move vanished sentinel');
      const queryError = faultOf('EACCES', 'C03 dispatching query sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, [{
        path: rowPath(f.contractId, 'dispatching'),
        error: queryError,
        atCall: 2,
      }]);

      const caught = await rejected(f.store.markSubmitted(f.contractId));

      expectTwoCauses(caught, moveError, queryError, rowPath(f.contractId, 'dispatching'));
      expect(probe.calls).toEqual([
        rowPath(f.contractId, 'dispatching'),
        rowPath(f.contractId, 'submitted'),
        rowPath(f.contractId, 'dispatching'),
      ]);
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(await f.motionFs.read(rowPath(f.contractId, 'dispatching'))).toBe(dispatchingBytes);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'submitted'))).toBeNull();
      probe.restore();
      moveSpy.mockRestore();
    });
  });

  describe('C04 retireArchivedOrphan', () => {
    it('keeps outcome bytes, refuses already_retired and converges after the fault is removed', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const item = await dispatchingItem(f);
      const dispatchingBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      const moveError = faultOf('EPERM', 'C04 retire move sentinel');
      const queryError = faultOf('EIO', 'C04 retired query sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, [{
        path: retiredPath(f.contractId),
        error: queryError,
        atCall: 2,
      }]);

      const caught = await rejected(f.store.retireArchivedOrphan(item, ORPHAN_EVIDENCE));

      expectTwoCauses(caught, moveError, queryError, retiredPath(f.contractId));
      const outcomeBytes = await f.motionFs.read(outcomePath(f.contractId));
      expect(outcomeBytes).toContain('retired_archived');
      expect(await f.motionFs.read(rowPath(f.contractId, 'dispatching'))).toBe(dispatchingBytes);
      expect(await readOptional(f.motionFs, retiredPath(f.contractId))).toBeNull();
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(auditEvent(f.audit.events, RETRO_AUDIT_EVENTS.RETRO_ORPHAN_ARCHIVED)).toBeUndefined();
      probe.restore();
      moveSpy.mockRestore();

      const recovered = await f.store.retireArchivedOrphan(item, ORPHAN_EVIDENCE);

      expect(recovered.kind).toBe('retired_archived');
      expect(await f.motionFs.read(retiredPath(f.contractId))).toBe(dispatchingBytes);
      expect(await f.motionFs.read(outcomePath(f.contractId))).toBe(outcomeBytes);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
      expect(await listNames(f.motionFs, ORPHAN_OUTCOMES_DIR)).toHaveLength(1);
    });
  });

  describe('C05 final recovery consumer', () => {
    it('keeps both ready begin-dispatch causes in RETRO_RECOVERY_FAILED and converges', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      const readyBytes = await f.motionFs.read(rowPath(f.contractId, 'ready'));
      const taskId = (JSON.parse(readyBytes) as { task_id: string }).task_id;
      const moveError = faultOf('EPERM', 'C05 ready move sentinel');
      const queryError = faultOf('EACCES', 'C05 ready query sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, [{
        path: rowPath(f.contractId, 'dispatching'),
        error: queryError,
        atCall: 4,
      }]);

      const result = await f.system.recoverRetrospectives(f.ctx);

      expect(result).toEqual({ failed: 1, recovered: 0, driven: 0, retired: 0 });
      const failureEvent = auditEvent(
        f.audit.events,
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        'state=ready',
        moveError.message,
        queryError.message,
        rowPath(f.contractId, 'dispatching'),
      );
      expect(failureEvent).toBeDefined();
      const reason = failureEvent!.find(
        col => typeof col === 'string' && col.startsWith('reason='),
      );
      expect(reason).toBeTypeOf('string');
      expect(reason).toContain(`[${moveError.code}] ${moveError.message}`);
      expect(reason).toContain(`[${queryError.code}] ${queryError.message}`);
      expect(reason).toContain(`exists path=${rowPath(f.contractId, 'dispatching')}`);
      expect(failureEvent?.some(col => typeof col === 'string' && col.includes('missing_work_item'))).toBe(false);
      expect(await taskFiles(f.motionFs)).toEqual([]);
      probe.restore();
      moveSpy.mockRestore();

      const recovered = await (await freshSystem(f)).recoverRetrospectives(f.ctx);
      expect(recovered).toEqual({ failed: 0, recovered: 0, driven: 1, retired: 0 });
      expect((JSON.parse(await f.motionFs.read(rowPath(f.contractId, 'submitted'))) as { task_id: string }).task_id)
        .toBe(taskId);
      expect(await taskFiles(f.motionFs)).toHaveLength(1);
    });

    it('keeps both markSubmitted causes after ATS already scheduled and replays one identity', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const dispatchingBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      const taskId = (JSON.parse(dispatchingBytes) as { task_id: string }).task_id;
      const moveError = faultOf('ENOENT', 'C05 submit move sentinel');
      const queryError = faultOf('EIO', 'C05 submit query sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, [{
        path: rowPath(f.contractId, 'submitted'),
        error: queryError,
        atCall: 1,
      }]);

      const result = await f.system.recoverRetrospectives(f.ctx);

      expect(result).toEqual({ failed: 1, recovered: 0, driven: 0, retired: 0 });
      const failureEvent = auditEvent(
        f.audit.events,
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        'state=dispatching',
        moveError.message,
        queryError.message,
        rowPath(f.contractId, 'submitted'),
      );
      expect(failureEvent).toBeDefined();
      const reason = failureEvent!.find(
        col => typeof col === 'string' && col.startsWith('reason='),
      );
      expect(reason).toBeTypeOf('string');
      expect(reason).toContain(`[${moveError.code}] ${moveError.message}`);
      expect(reason).toContain(`[${queryError.code}] ${queryError.message}`);
      expect(reason).toContain(`exists path=${rowPath(f.contractId, 'submitted')}`);
      expect(await f.motionFs.read(rowPath(f.contractId, 'dispatching'))).toBe(dispatchingBytes);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'submitted'))).toBeNull();
      const taskFile = `${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`;
      const payloadBefore = await f.motionFs.read(taskFile);
      expect(await taskFiles(f.motionFs)).toEqual([taskFile]);
      probe.restore();
      moveSpy.mockRestore();

      const recovered = await (await freshSystem(f)).recoverRetrospectives(f.ctx);
      expect(recovered).toEqual({ failed: 0, recovered: 1, driven: 0, retired: 0 });
      expect(await taskFiles(f.motionFs)).toEqual([taskFile]);
      expect(await f.motionFs.read(taskFile)).toBe(payloadBefore);
      expect((JSON.parse(await f.motionFs.read(rowPath(f.contractId, 'submitted'))) as { task_id: string }).task_id)
        .toBe(taskId);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
    });

    it('keeps both retire causes, durable outcome bytes and converges without duplicate facts', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const dispatchingBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      await archiveActiveContract(f);
      const moveError = faultOf('EPERM', 'C05 retire move sentinel');
      const queryError = faultOf('EACCES', 'C05 retire query sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, [{
        path: retiredPath(f.contractId),
        error: queryError,
        atCall: 2,
      }]);

      const result = await f.system.recoverRetrospectives(f.ctx);

      expect(result).toEqual({ failed: 1, recovered: 0, driven: 0, retired: 0 });
      const failureEvent = auditEvent(
        f.audit.events,
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        'state=dispatching',
        moveError.message,
        queryError.message,
        retiredPath(f.contractId),
      );
      expect(failureEvent).toBeDefined();
      const reason = failureEvent!.find(
        col => typeof col === 'string' && col.startsWith('reason='),
      );
      expect(reason).toBeTypeOf('string');
      expect(reason).toContain(`[${moveError.code}] ${moveError.message}`);
      expect(reason).toContain(`[${queryError.code}] ${queryError.message}`);
      expect(reason).toContain(`exists path=${retiredPath(f.contractId)}`);
      const outcomeBytes = await f.motionFs.read(outcomePath(f.contractId));
      expect(await f.motionFs.read(rowPath(f.contractId, 'dispatching'))).toBe(dispatchingBytes);
      expect(await readOptional(f.motionFs, retiredPath(f.contractId))).toBeNull();
      probe.restore();
      moveSpy.mockRestore();

      const recovered = await (await freshSystem(f)).recoverRetrospectives(f.ctx);
      expect(recovered).toEqual({ failed: 0, recovered: 0, driven: 0, retired: 1 });
      expect(await f.motionFs.read(retiredPath(f.contractId))).toBe(dispatchingBytes);
      expect(await f.motionFs.read(outcomePath(f.contractId))).toBe(outcomeBytes);
      expect(await listNames(f.motionFs, RETIRED_DIR)).toHaveLength(1);
      expect(await listNames(f.motionFs, ORPHAN_OUTCOMES_DIR)).toHaveLength(1);
    });
  });

  describe('C06 move-after-commit and move-before-commit', () => {
    it('does not fake success when the move committed and the query failed, then converges idempotently', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const originalBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      const moveError = faultOf('ENOENT', 'C06 committed move sentinel');
      const queryError = faultOf('EIO', 'C06 committed query sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError, { executeBeforeThrow: true });
      const probe = installExistsProbe(f.motionFs, [{
        path: rowPath(f.contractId, 'submitted'),
        error: queryError,
        atCall: 1,
      }]);

      const caught = await rejected(f.store.markSubmitted(f.contractId));

      expectTwoCauses(caught, moveError, queryError, rowPath(f.contractId, 'submitted'));
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
      expect(await f.motionFs.read(rowPath(f.contractId, 'submitted'))).toBe(originalBytes);
      probe.restore();
      moveSpy.mockRestore();

      const recoveredFs = new NodeFileSystem({ baseDir: f.motionDir });
      const recoveredStore = new RetrospectiveStore({
        fs: recoveredFs,
        audit: makeAudit().audit,
      });
      expect(await recoveredStore.markSubmitted(f.contractId)).toBe('already_submitted');
      expect(await f.motionFs.read(rowPath(f.contractId, 'submitted'))).toBe(originalBytes);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
      expect(await recoveredFs.read(rowPath(f.contractId, 'submitted'))).toBe(originalBytes);
      expect(await readOptional(recoveredFs, rowPath(f.contractId, 'dispatching'))).toBeNull();

      expect(await recoveredStore.markSubmitted(f.contractId)).toBe('already_submitted');
      expect(await recoveredFs.read(rowPath(f.contractId, 'submitted'))).toBe(originalBytes);
      expect(await readOptional(recoveredFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
    });

    it('preserves the dispatching row when the move did not commit', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const originalBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      const moveError = faultOf('ENOENT', 'C06 uncommitted move sentinel');
      const queryError = faultOf('EACCES', 'C06 uncommitted query sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, [{
        path: rowPath(f.contractId, 'submitted'),
        error: queryError,
        atCall: 1,
      }]);

      const caught = await rejected(f.store.markSubmitted(f.contractId));

      expectTwoCauses(caught, moveError, queryError, rowPath(f.contractId, 'submitted'));
      expect(await f.motionFs.read(rowPath(f.contractId, 'dispatching'))).toBe(originalBytes);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'submitted'))).toBeNull();
      probe.restore();
      moveSpy.mockRestore();

      const recoveredFs = new NodeFileSystem({ baseDir: f.motionDir });
      const recoveredStore = new RetrospectiveStore({
        fs: recoveredFs,
        audit: makeAudit().audit,
      });
      expect(await recoveredStore.markSubmitted(f.contractId)).toBe('submitted');
      expect(await f.motionFs.read(rowPath(f.contractId, 'submitted'))).toBe(originalBytes);
      expect(await recoveredFs.read(rowPath(f.contractId, 'submitted'))).toBe(originalBytes);
      expect(await readOptional(recoveredFs, rowPath(f.contractId, 'dispatching'))).toBeNull();

      expect(await recoveredStore.markSubmitted(f.contractId)).toBe('already_submitted');
      expect(await recoveredFs.read(rowPath(f.contractId, 'submitted'))).toBe(originalBytes);
      expect(await readOptional(recoveredFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
    });
  });

  describe('C07 preserved post-move convergence semantics', () => {
    it('beginDispatch returns busy when a concurrent dispatching row appears', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      const readyBytes = await f.motionFs.read(rowPath(f.contractId, 'ready'));
      const moveError = faultOf('EPERM', 'C07 begin concurrent move sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, [{
        path: rowPath(f.contractId, 'dispatching'),
        value: true,
        atCall: 4,
      }]);

      expect(await f.store.beginDispatch(f.contractId)).toBe('busy');
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(await f.motionFs.read(rowPath(f.contractId, 'ready'))).toBe(readyBytes);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
      probe.restore();
      moveSpy.mockRestore();
    });

    it('markSubmitted converges on a submitted winner while the dispatching source remains', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const dispatchingBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      await f.motionFs.writeAtomic(rowPath(f.contractId, 'submitted'), dispatchingBytes);
      const moveError = faultOf('ENOENT', 'C07 winner move sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);

      expect(await f.store.markSubmitted(f.contractId)).toBe('already_submitted');
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(await f.motionFs.read(rowPath(f.contractId, 'dispatching'))).toBe(dispatchingBytes);
      expect(await f.motionFs.read(rowPath(f.contractId, 'submitted'))).toBe(dispatchingBytes);
      expect(auditEvent(
        f.audit.events,
        RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED,
        'converged=already_submitted',
      )).toBeDefined();
      moveSpy.mockRestore();
    });

    it('markSubmitted retries exactly once when only dispatching remains', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const original = f.motionFs.move.bind(f.motionFs);
      const moveError = faultOf('ENOENT', 'C07 retry move sentinel');
      let moves = 0;
      const moveSpy = vi.spyOn(f.motionFs, 'move').mockImplementation(async (from: string, to: string) => {
        moves++;
        if (moves === 1) throw moveError;
        return original(from, to);
      });

      expect(await f.store.markSubmitted(f.contractId)).toBe('submitted');
      expect(moveSpy).toHaveBeenCalledTimes(2);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'submitted'))).not.toBeNull();
      moveSpy.mockRestore();
    });

    it('markSubmitted reports a genuine vanished row when both states are really absent', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const moveError = faultOf('ENOENT', 'C07 vanished move sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError, { deleteSourceBeforeThrow: true });

      await expect(f.store.markSubmitted(f.contractId)).rejects.toThrow(
        `Cannot mark submitted: row vanished for ${f.contractId} (neither dispatching nor submitted)`,
      );

      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'submitted'))).toBeNull();
      expect(auditEvent(
        f.audit.events,
        RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED_FAILED,
        'row vanished',
      )).toBeDefined();
      moveSpy.mockRestore();
    });

    it('markSubmitted rethrows a non-ENOENT move error without querying or retrying', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const dispatchingBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      const moveError = faultOf('EPERM', 'C07 permission move sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError);
      const probe = installExistsProbe(f.motionFs, []);

      await expect(f.store.markSubmitted(f.contractId)).rejects.toBe(moveError);
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(probe.calls).toEqual([rowPath(f.contractId, 'dispatching')]);
      expect(await f.motionFs.read(rowPath(f.contractId, 'dispatching'))).toBe(dispatchingBytes);
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'submitted'))).toBeNull();
      expect(auditEvent(
        f.audit.events,
        RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED_FAILED,
        moveError.message,
      )).toBeDefined();
      probe.restore();
      moveSpy.mockRestore();
    });

    it('retireArchivedOrphan converges as already_retired when the move committed and retired exists', async () => {
      fixture = await createFixture();
      const f = fixture;
      await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      const item = await dispatchingItem(f);
      const dispatchingBytes = await f.motionFs.read(rowPath(f.contractId, 'dispatching'));
      const moveError = faultOf('EPERM', 'C07 retire committed move sentinel');
      const moveSpy = armMoveFailure(f.motionFs, moveError, { executeBeforeThrow: true });

      const disposition = await f.store.retireArchivedOrphan(item, ORPHAN_EVIDENCE);

      expect(disposition.kind).toBe('already_retired');
      expect(await readOptional(f.motionFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
      expect(await f.motionFs.read(retiredPath(f.contractId))).toBe(dispatchingBytes);
      expect(await f.motionFs.read(outcomePath(f.contractId))).toContain('retired_archived');
      expect(moveSpy).toHaveBeenCalledTimes(1);
      moveSpy.mockRestore();
    });
  });
});
