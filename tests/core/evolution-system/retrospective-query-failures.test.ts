/**
 * Phase 2290 Step B: ordinary retrospective state queries must propagate the
 * original I/O failure instead of being folded into "absent".
 *
 * Every test uses the real NoFsyncFileSystem, RetrospectiveStore and
 * EvolutionSystem over a per-test temporary directory. Failures are injected
 * only at the FileSystem boundary; disk bytes and audit arguments are the
 * assertions.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { isFileNotFound } from '../../../src/foundation/fs/index.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { EvolutionSystem, type MotionReviewContext } from '../../../src/core/evolution-system/system.js';
import {
  CLAIMS_DIR,
  DISPATCHING_DIR,
  READY_DIR,
  RETIRED_DIR,
  SUBMITTED_DIR,
  ORPHAN_OUTCOMES_DIR,
  RetrospectiveStore,
} from '../../../src/core/evolution-system/retrospective-store.js';
import { RETRO_AUDIT_EVENTS } from '../../../src/core/evolution-system/retro-audit-events.js';
import { makeContractId, type ContractId } from '../../../src/core/contract/types.js';
import { makeFullTaskId } from '../../../src/core/async-task-system/types.js';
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
  motionFs: NoFsyncFileSystem;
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
    const clawFs = new NoFsyncFileSystem({ baseDir: clawDir });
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
  const baseDir = await createTempDir('retro-query-failures-');
  const motionDir = path.join(baseDir, 'motion');
  const clawsBaseDir = path.join(baseDir, 'claws');
  const clawDir = path.join(clawsBaseDir, 'claw-a');
  const contractId = makeContractId(`c-${randomUUID()}`);

  const clawFs = new NoFsyncFileSystem({ baseDir: clawDir });
  await clawFs.ensureDir(`contract/active/${contractId}`);
  await clawFs.writeAtomic(
    `contract/active/${contractId}/contract.yaml`,
    `contract_id: ${contractId}\nintent: query failure fixture`,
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

  const motionFs = new NoFsyncFileSystem({ baseDir: motionDir });
  const audit = makeAudit();
  const taskSystem = createTestTaskSystem(motionDir, motionFs, audit.audit as never);
  taskOwners.push(taskSystem);
  await taskSystem.initialize();
  const ctx: MotionReviewContext = {
    motionFs,
    motionBaseDir: motionDir,
    motionAudit: audit.audit,
    clawsBaseDir,
    clawFsFactory: (dir: string) => new NoFsyncFileSystem({ baseDir: dir }),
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
  return Object.assign(new Error(`injected query ${sentinel}`), { code });
}

interface ExistsRule {
  path: string;
  error?: Error;
  value?: boolean;
  atCall?: number;
  fromCall?: number;
  when?: () => boolean;
}

interface ExistsProbe {
  calls: string[];
  counts: () => Map<string, number>;
  restore: () => void;
}

function installExistsProbe(fs: NoFsyncFileSystem, rules: ExistsRule[]): ExistsProbe {
  const calls: string[] = [];
  const counts = new Map<string, number>();
  const original = fs.exists.bind(fs);
  const spy = vi.spyOn(fs, 'exists').mockImplementation(async (candidate: string) => {
    calls.push(candidate);
    const call = (counts.get(candidate) ?? 0) + 1;
    counts.set(candidate, call);
    for (const rule of rules) {
      if (rule.path !== candidate) continue;
      if (rule.when && !rule.when()) continue;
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

function rowPath(contractId: ContractId, dir: 'ready' | 'dispatching' | 'submitted'): string {
  const base = dir === 'ready' ? READY_DIR : dir === 'dispatching' ? DISPATCHING_DIR : SUBMITTED_DIR;
  return `${base}/${contractId}.json`;
}

async function readOptional(fs: NoFsyncFileSystem, filePath: string): Promise<string | null> {
  try {
    return await fs.read(filePath);
  } catch (err) {
    if (isFileNotFound(err)) return null;
    throw err;
  }
}

async function rowSnapshot(fs: NoFsyncFileSystem, contractId: ContractId): Promise<Record<string, string | null>> {
  const paths = [
    rowPath(contractId, 'ready'),
    rowPath(contractId, 'dispatching'),
    rowPath(contractId, 'submitted'),
    `${CLAIMS_DIR}/${contractId}.json`,
    `${RETIRED_DIR}/${contractId}.json`,
    `${ORPHAN_OUTCOMES_DIR}/${contractId}.json`,
  ];
  const snapshot: Record<string, string | null> = {};
  for (const candidate of paths) snapshot[candidate] = await readOptional(fs, candidate);
  return snapshot;
}

async function listNames(fs: NoFsyncFileSystem, dir: string): Promise<string[]> {
  try {
    return (await fs.list(dir, { includeDirs: false })).map(entry => entry.name).sort();
  } catch (err) {
    if (isFileNotFound(err)) return [];
    throw err;
  }
}

async function taskFiles(fs: NoFsyncFileSystem): Promise<string[]> {
  const dirs = [
    TASKS_QUEUES_PENDING_DIR,
    TASKS_QUEUES_RUNNING_DIR,
    TASKS_QUEUES_DONE_DIR,
    TASKS_QUEUES_FAILED_DIR,
  ];
  const files: string[] = [];
  for (const dir of dirs) {
    for (const name of await listNames(fs, dir)) files.push(`${dir}/${name}`);
  }
  return files;
}

function taskIdFromBytes(bytes: string | null): string {
  if (bytes === null) throw new Error('expected a durable row');
  return (JSON.parse(bytes) as { task_id: string }).task_id;
}

const QUERY_FAULTS = [
  { code: 'EACCES', sentinel: 'EACCES' },
  { code: 'EIO', sentinel: 'EIO' },
] as const;

describe('Phase 2290 Step B: ordinary retrospective query failures', () => {
  let fixture: Fixture | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const owner of taskOwners.splice(0)) await owner.requestShutdown().completion;
    if (fixture) await cleanupTempDir(fixture.baseDir);
    fixture = undefined;
  });

  describe('B01 _findAnyRow state probes', () => {
    for (const queryFault of QUERY_FAULTS) {
      for (const state of ['ready', 'dispatching', 'submitted'] as const) {
        it(`rejects the original ${queryFault.code} on ${state} from ensure and beginDispatch`, async () => {
          fixture = await createFixture();
          const f = fixture;
          const fault = faultOf(queryFault.code, queryFault.sentinel);
          const probe = installExistsProbe(f.motionFs, [{ path: rowPath(f.contractId, state), error: fault }]);

          await expect(f.store.ensure({
            contractId: f.contractId,
            targetExecutorId: 'claw-a',
          })).rejects.toBe(fault);
          await expect(f.store.beginDispatch(f.contractId)).rejects.toBe(fault);

          expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual({
            [rowPath(f.contractId, 'ready')]: null,
            [rowPath(f.contractId, 'dispatching')]: null,
            [rowPath(f.contractId, 'submitted')]: null,
            [`${CLAIMS_DIR}/${f.contractId}.json`]: null,
            [`${RETIRED_DIR}/${f.contractId}.json`]: null,
            [`${ORPHAN_OUTCOMES_DIR}/${f.contractId}.json`]: null,
          });
          expect(await taskFiles(f.motionFs)).toEqual([]);
          probe.restore();
        });
      }

      for (const state of ['dispatching', 'submitted'] as const) {
        it(`does not stop at a found ready row when ${state} ${queryFault.code} fails`, async () => {
          fixture = await createFixture();
          const f = fixture;
          await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
          const before = await rowSnapshot(f.motionFs, f.contractId);
          const fault = faultOf(queryFault.code, queryFault.sentinel);
          const probe = installExistsProbe(f.motionFs, [{ path: rowPath(f.contractId, state), error: fault }]);

          await expect(f.store.beginDispatch(f.contractId)).rejects.toBe(fault);

          expect(probe.calls).toEqual(
            state === 'dispatching'
              ? [
                rowPath(f.contractId, 'ready'),
                rowPath(f.contractId, 'dispatching'),
              ]
              : [
                rowPath(f.contractId, 'ready'),
                rowPath(f.contractId, 'dispatching'),
                rowPath(f.contractId, 'submitted'),
              ],
          );
          expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual(before);
          probe.restore();
        });
      }
    }
  });

  describe('B02 _resolveExistingIdentity recheck after a real read ENOENT', () => {
    for (const queryFault of QUERY_FAULTS) {
      it(`rejects ${queryFault.code} instead of registering a new identity`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        const before = await rowSnapshot(f.motionFs, f.contractId);
        const readyPath = rowPath(f.contractId, 'ready');
        const fault = faultOf(queryFault.code, queryFault.sentinel);
        let readObserved = false;
        const originalRead = f.motionFs.read.bind(f.motionFs);
        const readSpy = vi.spyOn(f.motionFs, 'read').mockImplementation(async (candidate: string) => {
          if (candidate === readyPath && !readObserved) {
            readObserved = true;
            throw Object.assign(new Error('injected read ENOENT'), { code: 'ENOENT' });
          }
          return originalRead(candidate);
        });
        const probe = installExistsProbe(f.motionFs, [{
          path: readyPath,
          error: fault,
          when: () => readObserved,
        }]);

        await expect(f.store.ensure({
          contractId: f.contractId,
          targetExecutorId: 'claw-a',
        })).rejects.toBe(fault);

        expect(readObserved).toBe(true);
        expect(readSpy.mock.calls.filter(([candidate]) => candidate === readyPath)).toHaveLength(1);
        expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual(before);
        expect(auditEvent(f.audit.events, RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT)).toBeUndefined();
        expect(await taskFiles(f.motionFs)).toEqual([]);
        probe.restore();
        readSpy.mockRestore();
      });
    }
  });

  describe('B03 beginDispatch post-scan state probes', () => {
    for (const queryFault of QUERY_FAULTS) {
      for (const state of ['ready', 'dispatching', 'submitted'] as const) {
        it(`rejects ${queryFault.code} on ${state} after a successful _findAnyRow`, async () => {
          fixture = await createFixture();
          const f = fixture;
          if (state === 'ready') {
            await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
          } else if (state === 'dispatching') {
            await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
            expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
          } else {
            await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
            expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
            expect(await f.store.markSubmitted(f.contractId)).toBe('submitted');
          }
          const before = await rowSnapshot(f.motionFs, f.contractId);
          const moveSpy = vi.spyOn(f.motionFs, 'move');
          const fault = faultOf(queryFault.code, queryFault.sentinel);
          const probe = installExistsProbe(f.motionFs, [{
            path: rowPath(f.contractId, state),
            error: fault,
            atCall: 2,
          }]);

          await expect(f.store.beginDispatch(f.contractId)).rejects.toBe(fault);

          const readyPath = rowPath(f.contractId, 'ready');
          const dispatchingPath = rowPath(f.contractId, 'dispatching');
          const submittedPath = rowPath(f.contractId, 'submitted');
          expect(probe.calls).toEqual(
            state === 'ready'
              ? [readyPath, dispatchingPath, submittedPath, readyPath]
              : state === 'dispatching'
                ? [readyPath, dispatchingPath, submittedPath, readyPath, dispatchingPath]
                : [readyPath, dispatchingPath, submittedPath, readyPath, dispatchingPath, submittedPath],
          );
          expect(moveSpy).not.toHaveBeenCalled();
          expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual(before);
          probe.restore();
          moveSpy.mockRestore();
        });
      }
    }
  });

  describe('B04 beginDispatch target pre-check failure', () => {
    for (const queryFault of QUERY_FAULTS) {
      it(`rejects ${queryFault.code} without moving the ready row`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        const before = await rowSnapshot(f.motionFs, f.contractId);
        const moveSpy = vi.spyOn(f.motionFs, 'move');
        const dispatchingPath = rowPath(f.contractId, 'dispatching');
        const fault = faultOf(queryFault.code, queryFault.sentinel);
        const probe = installExistsProbe(f.motionFs, [{ path: dispatchingPath, error: fault, atCall: 3 }]);

        await expect(f.store.beginDispatch(f.contractId)).rejects.toBe(fault);

        expect(probe.counts().get(dispatchingPath)).toBe(3);
        expect(moveSpy).not.toHaveBeenCalled();
        expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual(before);
        probe.restore();
        moveSpy.mockRestore();
      });
    }
  });

  describe('B05 markSubmitted entry probes', () => {
    for (const queryFault of QUERY_FAULTS) {
      it(`rejects ${queryFault.code} on the dispatching entry probe`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
        const before = await rowSnapshot(f.motionFs, f.contractId);
        const moveSpy = vi.spyOn(f.motionFs, 'move');
        const fault = faultOf(queryFault.code, queryFault.sentinel);
        const probe = installExistsProbe(f.motionFs, [{
          path: rowPath(f.contractId, 'dispatching'),
          error: fault,
        }]);

        await expect(f.store.markSubmitted(f.contractId)).rejects.toBe(fault);

        expect(moveSpy).not.toHaveBeenCalled();
        expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual(before);
        probe.restore();
        moveSpy.mockRestore();
      });

      it(`rejects ${queryFault.code} on the submitted probe after real dispatching absence`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        const before = await rowSnapshot(f.motionFs, f.contractId);
        const moveSpy = vi.spyOn(f.motionFs, 'move');
        const fault = faultOf(queryFault.code, queryFault.sentinel);
        const probe = installExistsProbe(f.motionFs, [{
          path: rowPath(f.contractId, 'submitted'),
          error: fault,
        }]);

        await expect(f.store.markSubmitted(f.contractId)).rejects.toBe(fault);

        expect(moveSpy).not.toHaveBeenCalled();
        expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual(before);
        probe.restore();
        moveSpy.mockRestore();
      });
    }
  });

  describe('B06 retireArchivedOrphan initial probes', () => {
    const evidence = {
      archivePath: 'contract/archive/completed/phase2290',
      completedAt: '2026-12-01T00:00:00.000Z',
    };

    for (const queryFault of QUERY_FAULTS) {
      it(`rejects ${queryFault.code} on dispatching and does not start the retired probe`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
        const item = await f.store.readDispatching(f.contractId);
        expect(item).not.toBeNull();
        const before = await rowSnapshot(f.motionFs, f.contractId);
        const moveSpy = vi.spyOn(f.motionFs, 'move');
        const fault = faultOf(queryFault.code, queryFault.sentinel);
        const probe = installExistsProbe(f.motionFs, [{
          path: rowPath(f.contractId, 'dispatching'),
          error: fault,
        }]);

        await expect(f.store.retireArchivedOrphan(item!, evidence)).rejects.toBe(fault);

        expect(probe.calls).toEqual([rowPath(f.contractId, 'dispatching')]);
        expect(moveSpy).not.toHaveBeenCalled();
        expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual(before);
        probe.restore();
        moveSpy.mockRestore();
      });

      it(`rejects ${queryFault.code} on retired after a successful dispatching probe`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
        const item = await f.store.readDispatching(f.contractId);
        expect(item).not.toBeNull();
        const before = await rowSnapshot(f.motionFs, f.contractId);
        const moveSpy = vi.spyOn(f.motionFs, 'move');
        const fault = faultOf(queryFault.code, queryFault.sentinel);
        const probe = installExistsProbe(f.motionFs, [{
          path: `${RETIRED_DIR}/${f.contractId}.json`,
          error: fault,
        }]);

        await expect(f.store.retireArchivedOrphan(item!, evidence)).rejects.toBe(fault);

        expect(probe.calls).toEqual([
          rowPath(f.contractId, 'dispatching'),
          `${RETIRED_DIR}/${f.contractId}.json`,
        ]);
        expect(moveSpy).not.toHaveBeenCalled();
        expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual(before);
        probe.restore();
        moveSpy.mockRestore();
      });
    }
  });

  describe('B07 serial short-circuit of the former Promise.all groups', () => {
    for (const queryFault of QUERY_FAULTS) {
      it(`beginDispatch starts only ready when both ready and dispatching would fail (${queryFault.code})`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        const readyPath = rowPath(f.contractId, 'ready');
        const dispatchingPath = rowPath(f.contractId, 'dispatching');
        const submittedPath = rowPath(f.contractId, 'submitted');
        const readyFault = faultOf(queryFault.code, `${queryFault.sentinel}_first`);
        const dispatchingFault = faultOf('EIO', 'second_if_started');
        const moveSpy = vi.spyOn(f.motionFs, 'move');
        const probe = installExistsProbe(f.motionFs, [
          { path: readyPath, error: readyFault, fromCall: 2 },
          { path: dispatchingPath, error: dispatchingFault, fromCall: 2 },
        ]);

        await expect(f.store.beginDispatch(f.contractId)).rejects.toBe(readyFault);

        expect(probe.calls).toEqual([readyPath, dispatchingPath, submittedPath, readyPath]);
        expect(probe.counts().get(dispatchingPath)).toBe(1);
        expect(probe.counts().get(submittedPath)).toBe(1);
        expect(moveSpy).not.toHaveBeenCalled();
        probe.restore();
        moveSpy.mockRestore();
      });

      it(`retireArchivedOrphan starts only dispatching when both probes would fail (${queryFault.code})`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
        const item = await f.store.readDispatching(f.contractId);
        expect(item).not.toBeNull();
        const dispatchingPath = rowPath(f.contractId, 'dispatching');
        const retiredPath = `${RETIRED_DIR}/${f.contractId}.json`;
        const dispatchingFault = faultOf(queryFault.code, `${queryFault.sentinel}_first`);
        const retiredFault = faultOf('EIO', 'second_if_started');
        const moveSpy = vi.spyOn(f.motionFs, 'move');
        const probe = installExistsProbe(f.motionFs, [
          { path: dispatchingPath, error: dispatchingFault },
          { path: retiredPath, error: retiredFault },
        ]);

        await expect(f.store.retireArchivedOrphan(item!, {
          archivePath: 'contract/archive/completed/phase2290',
          completedAt: '2026-12-01T00:00:00.000Z',
        })).rejects.toBe(dispatchingFault);

        expect(probe.calls).toEqual([dispatchingPath]);
        expect(probe.counts().get(retiredPath)).toBeUndefined();
        expect(moveSpy).not.toHaveBeenCalled();
        probe.restore();
        moveSpy.mockRestore();
      });
    }
  });

  describe('B08 preserved normal semantics', () => {
    it('keeps true absence, lifecycle dispositions, duplicate registration and multi-state stop', async () => {
      fixture = await createFixture();
      const f = fixture;

      expect(await f.store.beginDispatch(f.contractId)).toBe('missing');
      const registered = await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      const replayed = await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
      expect(replayed).toEqual(registered);
      expect(await f.store.beginDispatch(f.contractId)).toBe('acquired');
      expect(await f.store.beginDispatch(f.contractId)).toBe('busy');
      expect(await f.store.markSubmitted(f.contractId)).toBe('submitted');
      expect(await f.store.beginDispatch(f.contractId)).toBe('submitted');

      const second = makeContractId(`c-${randomUUID()}`);
      expect(await f.store.beginDispatch(second)).toBe('missing');
      await f.store.ensure({ contractId: second, targetExecutorId: 'claw-a' });
      await f.store.beginDispatch(second);
      const dispatchingBytes = await f.motionFs.read(rowPath(second, 'dispatching'));
      await f.motionFs.writeAtomic(rowPath(second, 'ready'), dispatchingBytes);
      const moveSpy = vi.spyOn(f.motionFs, 'move');
      await expect(f.store.beginDispatch(second))
        .rejects.toThrow(`Retrospective row for ${second} exists in multiple states`);
      expect(moveSpy).not.toHaveBeenCalled();
      expect(auditEvent(f.audit.events, RETRO_AUDIT_EVENTS.RETRO_STORE_MULTI_STATE)).toBeDefined();
      expect(await f.motionFs.read(rowPath(second, 'ready'))).toBe(dispatchingBytes);
      expect(await f.motionFs.read(rowPath(second, 'dispatching'))).toBe(dispatchingBytes);
      moveSpy.mockRestore();
    });

    it('keeps legacy v1 rows read-only and reuses their identity', async () => {
      fixture = await createFixture();
      const f = fixture;
      const taskId = makeFullTaskId('00000000-0000-0000-0000-000000002290');
      const createdAt = '2026-11-30T00:00:00.000Z';
      const legacy = {
        schema_version: 1,
        contract_id: f.contractId,
        task_id: taskId,
        target_claw: 'claw-a',
        created_at: createdAt,
        mode: 'shadow',
      };
      const legacyBytes = JSON.stringify(legacy, null, 2);
      await f.motionFs.writeAtomic(rowPath(f.contractId, 'ready'), legacyBytes);

      const result = await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });

      expect(result).toEqual({ taskId, createdAt });
      expect(await f.motionFs.read(rowPath(f.contractId, 'ready'))).toBe(legacyBytes);
    });

    it('keeps concurrent ensure and dispatch convergence', async () => {
      fixture = await createFixture();
      const f = fixture;

      const registrations = await Promise.all([
        f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' }),
        f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' }),
      ]);
      expect(registrations[0]).toEqual(registrations[1]);
      expect(await listNames(f.motionFs, CLAIMS_DIR)).toHaveLength(1);
      expect(await listNames(f.motionFs, READY_DIR)).toHaveLength(1);

      const dispositions = await Promise.all([
        f.store.beginDispatch(f.contractId),
        f.store.beginDispatch(f.contractId),
      ]);
      expect(dispositions.sort()).toEqual(['acquired', 'busy']);
      expect(await listNames(f.motionFs, READY_DIR)).toEqual([]);
      expect(await listNames(f.motionFs, DISPATCHING_DIR)).toHaveLength(1);
    });
  });

  describe('B09 downstream consumers', () => {
    for (const queryFault of QUERY_FAULTS) {
      it(`notifyContractCompleted rejects ${queryFault.code} instead of returning missing_work_item`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        const before = await rowSnapshot(f.motionFs, f.contractId);
        const fault = faultOf(queryFault.code, queryFault.sentinel);
        const probe = installExistsProbe(f.motionFs, [{
          path: rowPath(f.contractId, 'ready'),
          error: fault,
        }]);

        await expect(f.system.notifyContractCompleted(f.contractId, f.ctx)).rejects.toBe(fault);
        expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual(before);
        expect(await taskFiles(f.motionFs)).toEqual([]);
        probe.restore();
      });

      it(`observeContractCompleted rejects ${queryFault.code} and keeps code/message in the observe audit`, async () => {
        fixture = await createFixture();
        const f = fixture;
        const fault = faultOf(queryFault.code, queryFault.sentinel);
        const probe = installExistsProbe(f.motionFs, [{
          path: rowPath(f.contractId, 'ready'),
          error: fault,
        }]);

        // Phase 2291 Step B：查询异常不是接收确认，必须 reject 原对象而不是
        // 以 status=error resolve 让调用方推进水位。
        await expect(f.system.observeContractCompleted({
          contractId: f.contractId,
          executorId: 'claw-a',
        }, f.ctx)).rejects.toBe(fault);

        const entry = auditEvent(
          f.audit.events,
          RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
          'state=observe',
          `[${queryFault.code}]`,
          `injected query ${queryFault.sentinel}`,
        );
        expect(entry).toBeDefined();
        expect(await rowSnapshot(f.motionFs, f.contractId)).toEqual({
          [rowPath(f.contractId, 'ready')]: null,
          [rowPath(f.contractId, 'dispatching')]: null,
          [rowPath(f.contractId, 'submitted')]: null,
          [`${CLAIMS_DIR}/${f.contractId}.json`]: null,
          [`${RETIRED_DIR}/${f.contractId}.json`]: null,
          [`${ORPHAN_OUTCOMES_DIR}/${f.contractId}.json`]: null,
        });
        expect(await taskFiles(f.motionFs)).toEqual([]);
        probe.restore();
      });

      it(`recoverRetrospectives keeps ${queryFault.code} in the ready failure audit then converges`, async () => {
        fixture = await createFixture();
        const f = fixture;
        await f.store.ensure({ contractId: f.contractId, targetExecutorId: 'claw-a' });
        const readyBytes = await f.motionFs.read(rowPath(f.contractId, 'ready'));
        const taskId = taskIdFromBytes(readyBytes);
        const fault = faultOf(queryFault.code, queryFault.sentinel);
        const probe = installExistsProbe(f.motionFs, [{
          path: rowPath(f.contractId, 'ready'),
          error: fault,
        }]);

        const failed = await f.system.recoverRetrospectives(f.ctx);

        expect(failed).toEqual({ failed: 1, recovered: 0, driven: 0, retired: 0 });
        const failureEvent = auditEvent(
          f.audit.events,
          RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
          'state=ready',
          `[${queryFault.code}]`,
          `injected query ${queryFault.sentinel}`,
        );
        expect(failureEvent).toBeDefined();
        expect(failureEvent?.some(col => typeof col === 'string' && col.includes('missing_work_item'))).toBe(false);
        expect(await f.motionFs.read(rowPath(f.contractId, 'ready'))).toBe(readyBytes);
        expect(await taskFiles(f.motionFs)).toEqual([]);
        probe.restore();

        const recoveredFs = new NoFsyncFileSystem({ baseDir: f.motionDir });
        const recoveredAudit = makeAudit();
        const recoveredTasks = createTestTaskSystem(f.motionDir, recoveredFs, recoveredAudit.audit as never);
        taskOwners.push(recoveredTasks);
        await recoveredTasks.initialize();
        const recoveredSystem = new EvolutionSystem({
          fs: recoveredFs,
          audit: recoveredAudit.audit,
          taskSystem: recoveredTasks,
          prepareSubagentInput: prepareRetroInputForTest,
          contractManager: {} as never,
          skillVersions: { formatPublishedForContext: () => 'No skills loaded' } as never,
        });

        const recovered = await recoveredSystem.recoverRetrospectives(f.ctx);

        expect(recovered).toEqual({ failed: 0, recovered: 0, driven: 1, retired: 0 });
        const submittedBytes = await recoveredFs.read(rowPath(f.contractId, 'submitted'));
        expect(taskIdFromBytes(submittedBytes)).toBe(taskId);
        expect(await readOptional(recoveredFs, rowPath(f.contractId, 'ready'))).toBeNull();
        expect(await readOptional(recoveredFs, rowPath(f.contractId, 'dispatching'))).toBeNull();
        const tasks = await taskFiles(recoveredFs);
        expect(tasks).toHaveLength(1);
        expect(tasks[0]).toBe(`${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`);
        expect((JSON.parse(await recoveredFs.read(tasks[0])) as { id: string }).id).toBe(taskId);
      });
    }

    it('B06 markSubmitted failure keeps the unique real ATS task, original prepared bytes and stable task id', async () => {
      fixture = await createFixture();
      const f = fixture;
      const dispatchingPath = rowPath(f.contractId, 'dispatching');
      const submittedPath = rowPath(f.contractId, 'submitted');
      const fault = faultOf('EACCES', 'injected markSubmitted submit move');
      let failSubmitMove = true;
      const originalMove = f.motionFs.move.bind(f.motionFs);
      const moveSpy = vi.spyOn(f.motionFs, 'move').mockImplementation(async (from: string, to: string) => {
        if (failSubmitMove && from === dispatchingPath && to === submittedPath) throw fault;
        return originalMove(from, to);
      });

      const accepted = await f.system.observeContractCompleted({
        contractId: f.contractId,
        executorId: 'claw-a',
      }, f.ctx);

      expect(accepted.status).toBe('accepted_for_recovery');
      expect(accepted.detail).toContain('[EACCES]');
      const dispatchingBytes = await f.motionFs.read(dispatchingPath);
      const taskId = taskIdFromBytes(dispatchingBytes);
      expect((accepted as { taskId: string }).taskId).toBe(taskId);
      expect(await readOptional(f.motionFs, submittedPath)).toBeNull();
      const tasks = await taskFiles(f.motionFs);
      expect(tasks).toEqual([`${TASKS_QUEUES_PENDING_DIR}/${taskId}.json`]);
      const preparedBytes = await f.motionFs.read(tasks[0]);
      expect((JSON.parse(preparedBytes) as { id: string }).id).toBe(taskId);
      expect(auditEvent(
        f.audit.events,
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        'state=dispatching',
        '[EACCES]',
        'injected markSubmitted submit move',
      )).toBeDefined();
      // accepted 不写 submitted 事实。
      expect(auditEvent(f.audit.events, RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED)).toBeUndefined();

      failSubmitMove = false;
      const submitted = await f.system.observeContractCompleted({
        contractId: f.contractId,
        executorId: 'claw-a',
      }, f.ctx);
      expect(submitted.status).toBe('submitted');
      expect((submitted as { taskId: string }).taskId).toBe(taskId);
      // 真实 ATS 幂等：同一 task id 只有一个 task 文件，prepared 字节原样保留。
      expect(await taskFiles(f.motionFs)).toEqual(tasks);
      expect(await f.motionFs.read(tasks[0])).toBe(preparedBytes);
      expect(taskIdFromBytes(await f.motionFs.read(submittedPath))).toBe(taskId);
      expect(await readOptional(f.motionFs, dispatchingPath)).toBeNull();
      expect(auditEvent(f.audit.events, RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED)).toBeDefined();
      moveSpy.mockRestore();
    });
  });
});
