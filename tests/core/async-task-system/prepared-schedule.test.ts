import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { rmSync, mkdirSync, statSync } from 'node:fs';

import { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { InMemoryShortIdIndex } from '../../../src/core/async-task-system/short-id-index.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { TASK_AUDIT_EVENTS } from '../../../src/core/async-task-system/audit-events.js';
import { PREPARED_CLAIM_STAGING_PREFIX } from '../../../src/core/async-task-system/constants.js';
import {
  TASKS_QUEUES_PENDING_DIR,
  TASKS_QUEUES_RUNNING_DIR,
  TASKS_QUEUES_DONE_DIR,
  TASKS_QUEUES_FAILED_DIR,
  TASKS_QUEUES_CLAIMS_DIR,
} from '../../../src/core/async-task-system/dirs.js';
import { createTestTaskSystem, makeTaskSystemDeps } from '../../helpers/task-system.js';
import { SUBAGENT_DEFAULT_TIMEOUT_MS } from '../../helpers/test-timeouts.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import type { PreparedSubagentSchedule } from '../../../src/core/async-task-system/types.js';
import { makeTestPreparedSubagentInput } from '../../helpers/agent-access.js';

const owners: AsyncTaskSystem[] = [];
async function ready(system: AsyncTaskSystem): Promise<AsyncTaskSystem> {
  owners.push(system);
  await system.initialize();
  return system;
}
async function stopOwners(): Promise<void> {
  for (const system of owners.splice(0)) await system.requestShutdown().completion;
}

function makeAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
  const events: Array<[string, ...(string | number)[]]> = [];
  const audit: AuditLog = {
    write: (type: string, ...cols: (string | number)[]) => {
      events.push([type, ...cols]);
    },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
  return { audit, events };
}

function makeBasePayload(): PreparedSubagentSchedule['payload'] {
  return {
    kind: 'subagent',
    intent: 'retro summarize',
    timeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
    maxSteps: 10,
    parentClawId: 'claw-1',
    mode: 'standard',
  };
}

function makePrepared(overrides?: Partial<PreparedSubagentSchedule>): PreparedSubagentSchedule {
  const id = overrides?.id ?? (`${randomUUID()}` as import('../../../src/core/async-task-system/types.js').FullTaskId);
  return {
    id,
    createdAt: '2026-07-28T00:00:00.000Z',
    payload: { ...makeBasePayload(), ...overrides?.payload },
    ...overrides,
  };
}

async function placeTaskFile(
  fs: FileSystem,
  dir: string,
  fullId: string,
  payload: PreparedSubagentSchedule['payload'],
  createdAt: string,
): Promise<void> {
  const task = {
    ...payload,
    id: fullId,
    shortId: fullId.slice(0, 8),
    createdAt,
  };
  await fs.ensureDir(dir);
  await fs.writeAtomic(`${dir}/${fullId}.json`, JSON.stringify(task, null, 2));
}

describe('AsyncTaskSystem.schedulePrepared (Phase 1206 Step A)', () => {
  let baseDir: string;
  let fs: NoFsyncFileSystem;
  let system: AsyncTaskSystem;
  let audit: ReturnType<typeof makeAudit>;

  beforeEach(async () => {
    baseDir = await createTempDir('prepared-schedule-');
    mkdirSync(baseDir, { recursive: true });
    fs = new NoFsyncFileSystem({ baseDir });
    audit = makeAudit();
    system = await ready(createTestTaskSystem(baseDir, fs, audit.audit as import('../../../src/foundation/audit/writer.js').AuditWriter));
  });

  afterEach(async () => {
    await stopOwners();
    await cleanupTempDir(baseDir);
  });

  it('creates a new pending task when no existing file exists', async () => {
    const prepared = makePrepared();
    const result = await system.schedulePrepared('subagent', prepared);

    expect(result.taskId).toBe(prepared.id);
    expect(result.disposition).toBe('created');

    const pendingPath = `${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`;
    const exists = await fs.exists(pendingPath);
    expect(exists).toBe(true);

    const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvents).toHaveLength(1);
  });

  it('returns existing for identical payload in each lifecycle directory', async () => {
    const dirs = [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR];
    for (const dir of dirs) {
      await stopOwners();
      rmSync(baseDir, { recursive: true, force: true });
      mkdirSync(baseDir, { recursive: true });
      fs = new NoFsyncFileSystem({ baseDir });
      audit = makeAudit();
      system = await ready(createTestTaskSystem(baseDir, fs, audit.audit as import('../../../src/foundation/audit/writer.js').AuditWriter));

      const prepared = makePrepared();
      await placeTaskFile(fs, dir, prepared.id, prepared.payload, prepared.createdAt);

      const beforeStat = statSync(path.join(baseDir, `${dir}/${prepared.id}.json`));
      const beforeMtime = beforeStat.mtimeMs;

      const result = await system.schedulePrepared('subagent', prepared);
      expect(result.disposition).toBe('existing');
      expect(result.taskId).toBe(prepared.id);

      const afterStat = statSync(path.join(baseDir, `${dir}/${prepared.id}.json`));
      expect(afterStat.mtimeMs).toBe(beforeMtime);

      const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
      expect(scheduledEvents).toHaveLength(0);

      const confirmedEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_REPLAY_CONFIRMED);
      expect(confirmedEvents).toHaveLength(1);
    }
  });

  it('rejects when same id has different payload', async () => {
    const prepared = makePrepared();
    await placeTaskFile(fs, TASKS_QUEUES_PENDING_DIR, prepared.id, prepared.payload, prepared.createdAt);

    const conflicting = makePrepared({ id: prepared.id, payload: { ...prepared.payload, intent: 'different' } });
    await expect(system.schedulePrepared('subagent', conflicting)).rejects.toThrow(/payload hash mismatch/);

    const conflictEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT);
    expect(conflictEvents).toHaveLength(1);
  });

  it('rejects when existing file is corrupt JSON', async () => {
    const prepared = makePrepared();
    await fs.ensureDir(TASKS_QUEUES_PENDING_DIR);
    await fs.writeAtomic(`${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`, 'not-json');

    await expect(system.schedulePrepared('subagent', prepared)).rejects.toThrow(/corrupt JSON/);

    const conflictEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT);
    expect(conflictEvents).toHaveLength(1);
  });

  it('rejects when existing file schema mismatches', async () => {
    const prepared = makePrepared();
    await fs.ensureDir(TASKS_QUEUES_PENDING_DIR);
    await fs.writeAtomic(
      `${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`,
      JSON.stringify({ id: prepared.id, shortId: prepared.id.slice(0, 8), createdAt: prepared.createdAt, kind: 'subagent' }),
    );

    await expect(system.schedulePrepared('subagent', prepared)).rejects.toThrow(/schema mismatch/);

    const conflictEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT);
    expect(conflictEvents).toHaveLength(1);
  });

  it('rejects when task files exist in multiple lifecycle directories', async () => {
    const prepared = makePrepared();
    await placeTaskFile(fs, TASKS_QUEUES_PENDING_DIR, prepared.id, prepared.payload, prepared.createdAt);
    await placeTaskFile(fs, TASKS_QUEUES_DONE_DIR, prepared.id, prepared.payload, prepared.createdAt);

    await expect(system.schedulePrepared('subagent', prepared)).rejects.toThrow(/duplicate task files/);

    const conflictEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT);
    expect(conflictEvents).toHaveLength(1);
  });

  it('hash is stable regardless of object key order', async () => {
    const prepared = makePrepared();
    await system.schedulePrepared('subagent', prepared);

    const reorderedPayload = {
      mode: prepared.payload.mode,
      intent: prepared.payload.intent,
      timeoutMs: prepared.payload.timeoutMs,
      maxSteps: prepared.payload.maxSteps,
      parentClawId: prepared.payload.parentClawId,
      kind: prepared.payload.kind,
    } as PreparedSubagentSchedule['payload'];
    const reordered = makePrepared({ id: prepared.id, payload: reorderedPayload });

    const result = await system.schedulePrepared('subagent', reordered);
    expect(result.disposition).toBe('existing');
  });

  it('prepared schedule() writer returns shortId and writes pending', async () => {
    const payload = {
      ...makeBasePayload(),
      executionInput: {
        schema_version: 1 as const,
        input: makeTestPreparedSubagentInput('retro summarize', SUBAGENT_DEFAULT_TIMEOUT_MS),
      },
    };
    const shortId = await system.schedule('subagent', payload);
    expect(shortId).toBeTruthy();
    expect(shortId.length).toBe(8);

    const pendingFiles = await fs.list(TASKS_QUEUES_PENDING_DIR, { includeDirs: false });
    expect(pendingFiles.length).toBe(1);

    const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvents).toHaveLength(1);
  });

  it('does not rewrite existing file mtime on idempotent replay', async () => {
    const prepared = makePrepared();
    await placeTaskFile(fs, TASKS_QUEUES_PENDING_DIR, prepared.id, prepared.payload, prepared.createdAt);

    const beforeStat = statSync(path.join(baseDir, `${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`));
    // Allow filesystem timestamp to advance before re-checking mtime idempotency.
    const MTIME_ADVANCE_WAIT_MS = 20;
    await new Promise(r => setTimeout(r, MTIME_ADVANCE_WAIT_MS));

    await system.schedulePrepared('subagent', prepared);

    const afterStat = statSync(path.join(baseDir, `${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`));
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it('keeps file and emits audit when index save fails', async () => {
    const prepared = makePrepared();
    const shortIdIndex = new InMemoryShortIdIndex();

    const customSystem = new AsyncTaskSystem(baseDir, fs, {
      auditWriter: audit.audit as import('../../../src/foundation/audit/writer.js').AuditWriter,
      shortIdIndex,
      ...makeTaskSystemDeps(),
    });

    await ready(customSystem);
    shortIdIndex.save = () => { throw new Error('disk full'); };
    const result = await customSystem.schedulePrepared('subagent', prepared);
    expect(result.disposition).toBe('created');

    const exists = await fs.exists(`${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`);
    expect(exists).toBe(true);

    const scheduledEvent = audit.events.find(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvent).toBeTruthy();
    const indexPersistedCol = scheduledEvent!.find(c => typeof c === 'string' && c.startsWith('indexPersisted='));
    expect(indexPersistedCol).toBe('indexPersisted=false');
  });
});

describe('AsyncTaskSystem.schedulePrepared concurrency (Phase 1902 Step D)', () => {
  let baseDir: string;
  let fs: NoFsyncFileSystem;
  let audit: ReturnType<typeof makeAudit>;

  beforeEach(async () => {
    baseDir = await createTempDir('prepared-schedule-race-');
    mkdirSync(baseDir, { recursive: true });
    fs = new NoFsyncFileSystem({ baseDir });
    audit = makeAudit();
  });

  afterEach(async () => {
    await stopOwners();
    await cleanupTempDir(baseDir);
  });

  async function makeRaceSystem(raceFs?: FileSystem): Promise<AsyncTaskSystem> {
    return ready(createTestTaskSystem(baseDir, raceFs ?? fs, audit.audit as import('../../../src/foundation/audit/writer.js').AuditWriter));
  }

  it('concurrent schedulePrepared with same payload yields exactly one created and one pending file', async () => {
    const prepared = makePrepared();
    const systems = await Promise.all(Array.from({ length: 5 }, () => makeRaceSystem()));

    const results = await Promise.all(systems.map(s => s.schedulePrepared('subagent', prepared)));

    expect(results.every(r => r.taskId === prepared.id)).toBe(true);
    expect(results.filter(r => r.disposition === 'created')).toHaveLength(1);
    expect(results.filter(r => r.disposition === 'existing')).toHaveLength(4);

    const pendingFiles = await fs.list(TASKS_QUEUES_PENDING_DIR, { includeDirs: false });
    expect(pendingFiles).toHaveLength(1);

    const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvents).toHaveLength(1);
  });

  it('concurrent schedulePrepared with different payloads yields exactly one created and conflicts for the rest', async () => {
    const id = randomUUID() as import('../../../src/core/async-task-system/types.js').FullTaskId;
    const systems = await Promise.all(Array.from({ length: 3 }, () => makeRaceSystem()));

    const settled = await Promise.allSettled(systems.map((s, i) => s.schedulePrepared('subagent', makePrepared({
      id,
      payload: { ...makeBasePayload(), intent: `intent-${i}` },
    }))));

    const fulfilled = settled.filter(r => r.status === 'fulfilled');
    const rejected = settled.filter(r => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect((fulfilled[0] as PromiseFulfilledResult<{ disposition: string }>).value.disposition).toBe('created');
    expect(rejected).toHaveLength(2);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason.message).toMatch(/payload hash mismatch/);
    }

    const pendingFiles = await fs.list(TASKS_QUEUES_PENDING_DIR, { includeDirs: false });
    expect(pendingFiles).toHaveLength(1);

    const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvents).toHaveLength(1);
  });

  it('replays winner identity when the winning pending file is claimed during the EEXIST window', async () => {
    const prepared = makePrepared();
    const winnerTask = {
      ...prepared.payload,
      id: prepared.id,
      shortId: prepared.id.slice(0, 8),
      createdAt: prepared.createdAt,
    };

    // 模拟并发 winner + dispatcher：loser exclusive create 时 winner 已提交
    // pending 且被 claim 移到 running，随后报告 EEXIST。
    class WinnerClaimedFs extends NoFsyncFileSystem {
      override async writeExclusive(p: string, content: string): Promise<void> {
        if (p.startsWith(TASKS_QUEUES_PENDING_DIR)) {
          await super.writeAtomic(p, JSON.stringify(winnerTask, null, 2));
          await super.move(p, p.replace(TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR));
          const err = new Error('file already exists') as NodeJS.ErrnoException;
          err.code = 'EEXIST';
          throw err;
        }
        return super.writeExclusive(p, content);
      }
    }

    const raceSystem = await makeRaceSystem(new WinnerClaimedFs({ baseDir }));
    const result = await raceSystem.schedulePrepared('subagent', prepared);

    expect(result.taskId).toBe(prepared.id);
    expect(result.disposition).toBe('existing');

    // winner 被 move 到 running 期间不重写：pending 无第二份文件
    const pendingFiles = await fs.list(TASKS_QUEUES_PENDING_DIR, { includeDirs: false });
    expect(pendingFiles.filter(f => f.name.startsWith(prepared.id))).toHaveLength(0);
    expect(await fs.exists(`${TASKS_QUEUES_RUNNING_DIR}/${prepared.id}.json`)).toBe(true);

    const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvents).toHaveLength(0);
    const replayEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_REPLAY_CONFIRMED);
    expect(replayEvents).toHaveLength(1);
  });

  it('fails closed with typed indeterminate when EEXIST conflicts but the winner never becomes readable', async () => {
    const prepared = makePrepared();

    class PhantomConflictFs extends NoFsyncFileSystem {
      override async writeExclusive(p: string, content: string): Promise<void> {
        if (p.startsWith(TASKS_QUEUES_PENDING_DIR)) {
          const err = new Error('file already exists') as NodeJS.ErrnoException;
          err.code = 'EEXIST';
          throw err;
        }
        return super.writeExclusive(p, content);
      }
    }

    const raceSystem = await makeRaceSystem(new PhantomConflictFs({ baseDir }));
    await expect(raceSystem.schedulePrepared('subagent', prepared)).rejects.toThrow(/indeterminate/);

    // 绝不静默重建：任何 lifecycle 目录都没有该 id 的文件
    for (const dir of [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR]) {
      expect(await fs.exists(`${dir}/${prepared.id}.json`)).toBe(false);
    }

    const conflictEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT);
    expect(conflictEvents.some(e => e.some(c => typeof c === 'string' && c.includes('indeterminate')))).toBe(true);
  });

  it('retry after index save failure replays existing without rewriting the winner file', async () => {
    const prepared = makePrepared();
    const shortIdIndex = new InMemoryShortIdIndex();

    const failingSystem = new AsyncTaskSystem(baseDir, fs, {
      auditWriter: audit.audit as import('../../../src/foundation/audit/writer.js').AuditWriter,
      shortIdIndex,
      ...makeTaskSystemDeps(),
    });

    await ready(failingSystem);
    shortIdIndex.save = () => { throw new Error('disk full'); };
    const first = await failingSystem.schedulePrepared('subagent', prepared);
    expect(first.disposition).toBe('created');

    const pendingPath = path.join(baseDir, `${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`);
    const beforeMtime = statSync(pendingPath).mtimeMs;
    const MTIME_ADVANCE_WAIT_MS = 20;
    await new Promise(r => setTimeout(r, MTIME_ADVANCE_WAIT_MS));

    // index save 失败后的重试：exclusive create 已裁决 winner，replay 不覆盖
    const retrySystem = await makeRaceSystem();
    const second = await retrySystem.schedulePrepared('subagent', prepared);
    expect(second.disposition).toBe('existing');
    expect(statSync(pendingPath).mtimeMs).toBe(beforeMtime);

    const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvents).toHaveLength(1);
  });
});

describe('AsyncTaskSystem.schedulePrepared stable claim (Phase 1904 Step D)', () => {
  let baseDir: string;
  let fs: NoFsyncFileSystem;
  let audit: ReturnType<typeof makeAudit>;

  beforeEach(async () => {
    baseDir = await createTempDir('prepared-claim-');
    mkdirSync(baseDir, { recursive: true });
    fs = new NoFsyncFileSystem({ baseDir });
    audit = makeAudit();
  });

  afterEach(async () => {
    await stopOwners();
    await cleanupTempDir(baseDir);
  });

  async function makeSystem(raceFs?: FileSystem): Promise<AsyncTaskSystem> {
    return ready(createTestTaskSystem(baseDir, raceFs ?? fs, audit.audit as import('../../../src/foundation/audit/writer.js').AuditWriter));
  }

  /** winner 在 claim 落盘后、task 发布前崩潰（claim 已提交、task 从未发布）。 */
  class CrashAfterClaimFs extends NoFsyncFileSystem {
    override async writeExclusive(p: string, content: string): Promise<void> {
      if (p.startsWith(TASKS_QUEUES_PENDING_DIR)) {
        throw new Error('simulated crash before task publish');
      }
      return super.writeExclusive(p, content);
    }
  }

  it('replays winner when the loser scanned empty before the winner claimed and was moved to running (barrier)', async () => {
    const prepared = makePrepared();
    const winner = await makeSystem();
    const won = await winner.schedulePrepared('subagent', prepared);
    expect(won.disposition).toBe('created');
    // dispatcher 把 winner move 到 running —— pending 路径腾空
    await fs.move(
      `${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`,
      `${TASKS_QUEUES_RUNNING_DIR}/${prepared.id}.json`,
    );

    // 屏障：L 的首次四态扫描看不到任何 task file（扫描发生在 W 创建之前），
    // 直到 L 自己的 claim O_EXCL 之后才恢复真实视图。
    class ScanBlindFs extends NoFsyncFileSystem {
      private blind = true;
      override async exists(p: string): Promise<boolean> {
        if (this.blind && !p.startsWith(TASKS_QUEUES_CLAIMS_DIR)) return false;
        return super.exists(p);
      }
      override async writeExclusive(p: string, content: string): Promise<void> {
        if (p.startsWith(TASKS_QUEUES_CLAIMS_DIR)) this.blind = false;
        return super.writeExclusive(p, content);
      }
    }

    const loser = await makeSystem(new ScanBlindFs({ baseDir }));
    const result = await loser.schedulePrepared('subagent', prepared);

    expect(result.taskId).toBe(prepared.id);
    expect(result.disposition).toBe('existing');
    // 不产生第二 task artifact：pending 不再出现同 id 文件
    expect(await fs.exists(`${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`)).toBe(false);
    expect(await fs.exists(`${TASKS_QUEUES_RUNNING_DIR}/${prepared.id}.json`)).toBe(true);
    const claimFiles = await fs.list(TASKS_QUEUES_CLAIMS_DIR, { includeDirs: false });
    expect(claimFiles).toHaveLength(1);
    // 不产生第二 scheduled 事实
    const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvents).toHaveLength(1);
  });

  it('completes the winner commit from a stable claim after a crash window (claim exists, no task)', async () => {
    const prepared = makePrepared();
    const crashedWinner = await makeSystem(new CrashAfterClaimFs({ baseDir }));
    await expect(crashedWinner.schedulePrepared('subagent', prepared)).rejects.toThrow(/simulated crash/);

    // claim 已提交、task 未发布、无 scheduled 事实
    expect(await fs.exists(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`)).toBe(true);
    expect(await fs.exists(`${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`)).toBe(false);
    expect(audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED)).toHaveLength(0);

    // 同 payload 重试以 claim 身份完成 winner 的提交，不生成第二身份
    const retried = await (await makeSystem()).schedulePrepared('subagent', prepared);
    expect(retried.taskId).toBe(prepared.id);
    expect(retried.disposition).toBe('created');

    const pendingFiles = await fs.list(TASKS_QUEUES_PENDING_DIR, { includeDirs: false });
    expect(pendingFiles).toHaveLength(1);
    const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvents).toHaveLength(1);

    // 再次重试只 replay
    const again = await (await makeSystem()).schedulePrepared('subagent', prepared);
    expect(again.disposition).toBe('existing');
  });

  it('tolerates a legacy/corrupt claim whose first read is incomplete but completes during the reread window', async () => {
    const prepared = makePrepared();
    const crashedWinner = await makeSystem(new CrashAfterClaimFs({ baseDir }));
    await expect(crashedWinner.schedulePrepared('subagent', prepared)).rejects.toThrow(/simulated crash/);

    // Phase 1947 Step B：新发布协议（staging + link）下 claim 路径可见即完整；
    // 本用例保留为 legacy/外部损坏 claim 的读取侧防御——首读为空串、重读得到完整 claim。
    class PartialClaimFs extends NoFsyncFileSystem {
      private servedPartial = false;
      override async read(p: string): Promise<string> {
        if (!this.servedPartial && p.startsWith(TASKS_QUEUES_CLAIMS_DIR)) {
          this.servedPartial = true;
          return '';
        }
        return super.read(p);
      }
    }

    const retried = await (await makeSystem(new PartialClaimFs({ baseDir }))).schedulePrepared('subagent', prepared);
    expect(retried.taskId).toBe(prepared.id);
    expect(retried.disposition).toBe('created');
    expect(await fs.exists(`${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`)).toBe(true);
  });

  it('fails closed on a durably corrupt claim without creating a second task', async () => {
    const prepared = makePrepared();
    await fs.ensureDir(TASKS_QUEUES_CLAIMS_DIR);
    await fs.writeAtomic(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`, 'not-json');

    await expect((await makeSystem()).schedulePrepared('subagent', prepared)).rejects.toThrow(/indeterminate/);

    for (const dir of [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR]) {
      expect(await fs.exists(`${dir}/${prepared.id}.json`)).toBe(false);
    }
    const conflictEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT);
    expect(conflictEvents.some(e => e.some(c => typeof c === 'string' && c.includes('claim is corrupt')))).toBe(true);
  });

  it('fails closed with indeterminate when claim EEXIST conflicts but the claim never becomes readable', async () => {
    const prepared = makePrepared();

    // Phase 1947 Step B：claim 由 linkExclusiveSync 原子发布——拦截点迁到 link 层
    // （override writeExclusive 会误拦 staging 写入而非 claim 发布）。
    class PhantomClaimFs extends NoFsyncFileSystem {
      override linkExclusiveSync(from: string, to: string): void {
        if (to.startsWith(TASKS_QUEUES_CLAIMS_DIR)) {
          const err = new Error('file already exists') as NodeJS.ErrnoException;
          err.code = 'EEXIST';
          throw err;
        }
        super.linkExclusiveSync(from, to);
      }
    }

    await expect((await makeSystem(new PhantomClaimFs({ baseDir }))).schedulePrepared('subagent', prepared)).rejects.toThrow(/indeterminate/);

    for (const dir of [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR]) {
      expect(await fs.exists(`${dir}/${prepared.id}.json`)).toBe(false);
    }
    expect(audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED)).toHaveLength(0);
    // staging 已被 finally 清理（EEXIST 路径同享清理语义）
    const claimFiles = await fs.list(TASKS_QUEUES_CLAIMS_DIR, { includeDirs: false });
    expect(claimFiles.filter(f => f.name.startsWith(PREPARED_CLAIM_STAGING_PREFIX))).toHaveLength(0);
  });

  it('fails closed when the stable claim and the lifecycle task disagree on payload hash', async () => {
    const prepared = makePrepared();
    await (await makeSystem()).schedulePrepared('subagent', prepared);

    // 篡改 lifecycle task（claim 保持原 payload hash）
    const tamperedPayload = { ...prepared.payload, intent: 'tampered' };
    await placeTaskFile(fs, TASKS_QUEUES_PENDING_DIR, prepared.id, tamperedPayload, prepared.createdAt);

    // 以 tampered payload 调用：task hash 匹配、claim hash 不匹配 → fail-closed
    const tampered = makePrepared({ id: prepared.id, payload: tamperedPayload });
    await expect((await makeSystem()).schedulePrepared('subagent', tampered)).rejects.toThrow(/claim\/task payload hash mismatch/);
  });

  it('replays after terminal state with the stable claim in place', async () => {
    const prepared = makePrepared();
    const winner = await makeSystem();
    await winner.schedulePrepared('subagent', prepared);
    await fs.move(
      `${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`,
      `${TASKS_QUEUES_DONE_DIR}/${prepared.id}.json`,
    );

    const result = await (await makeSystem()).schedulePrepared('subagent', prepared);
    expect(result.disposition).toBe('existing');
    expect(result.taskId).toBe(prepared.id);

    // 终态后重试不产生第二 task 或第二 scheduled 事实
    const pendingFiles = await fs.list(TASKS_QUEUES_PENDING_DIR, { includeDirs: false });
    expect(pendingFiles.filter(f => f.name.startsWith(prepared.id))).toHaveLength(0);
    const scheduledEvents = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED);
    expect(scheduledEvents).toHaveLength(1);
  });

  it('backfills a stable claim once for a legacy task file and replays afterwards', async () => {
    const prepared = makePrepared();
    // 旧数据：task file 存在、无 claim
    await placeTaskFile(fs, TASKS_QUEUES_DONE_DIR, prepared.id, prepared.payload, prepared.createdAt);

    const first = await (await makeSystem()).schedulePrepared('subagent', prepared);
    expect(first.disposition).toBe('existing');

    const claim = JSON.parse(await fs.read(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`));
    expect(claim).toMatchObject({
      schema_version: 1,
      id: prepared.id,
      shortId: prepared.id.slice(0, 8),
      createdAt: prepared.createdAt,
    });
    expect(typeof claim.payloadHash).toBe('string');

    const backfilled = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_CLAIM_BACKFILLED);
    expect(backfilled).toHaveLength(1);

    const second = await (await makeSystem()).schedulePrepared('subagent', prepared);
    expect(second.disposition).toBe('existing');
    expect(audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_CLAIM_BACKFILLED)).toHaveLength(1);
  });
});

describe('AsyncTaskSystem.schedulePrepared claim atomic publish (Phase 1947 Step B)', () => {
  let baseDir: string;
  let fs: NoFsyncFileSystem;
  let audit: ReturnType<typeof makeAudit>;

  beforeEach(async () => {
    baseDir = await createTempDir('prepared-claim-atomic-');
    mkdirSync(baseDir, { recursive: true });
    fs = new NoFsyncFileSystem({ baseDir });
    audit = makeAudit();
  });

  afterEach(async () => {
    await stopOwners();
    await cleanupTempDir(baseDir);
  });

  async function makeSystem(raceFs?: FileSystem): Promise<AsyncTaskSystem> {
    return ready(createTestTaskSystem(baseDir, raceFs ?? fs, audit.audit as import('../../../src/foundation/audit/writer.js').AuditWriter));
  }

  async function listStaging(): Promise<string[]> {
    if (!(await fs.exists(TASKS_QUEUES_CLAIMS_DIR))) return [];
    const entries = await fs.list(TASKS_QUEUES_CLAIMS_DIR, { includeDirs: false });
    return entries.map(e => e.name).filter(n => n.startsWith(PREPARED_CLAIM_STAGING_PREFIX));
  }

  it('确定性并发：winner 停在 staging 写入时 claim 路径不存在；loser 原子发布；winner 恢复后读到完整 claim（无 indeterminate）', async () => {
    const prepared = makePrepared();

    // 屏障：winner 进入 staging writeExclusive 即 signal 并暂停（super 未调用，
    // staging 文件未落盘）；release 后才完成写入 + link。
    let releaseStaging!: () => void;
    let signalEntered!: () => void;
    const stagingEntered = new Promise<void>(resolve => { signalEntered = resolve; });
    const stagingRelease = new Promise<void>(resolve => { releaseStaging = resolve; });
    class BarrierFs extends NoFsyncFileSystem {
      override async writeExclusive(p: string, content: string): Promise<void> {
        if (p.startsWith(TASKS_QUEUES_CLAIMS_DIR) && path.basename(p).startsWith(PREPARED_CLAIM_STAGING_PREFIX)) {
          signalEntered();
          await stagingRelease;
        }
        return super.writeExclusive(p, content);
      }
    }

    const winner = await makeSystem(new BarrierFs({ baseDir }));
    const winnerPromise = winner.schedulePrepared('subagent', prepared);
    await stagingEntered;

    // winner 仍在 staging 写入阶段：claim 路径不存在（旧协议下此处已可见空/半写文件）
    expect(await fs.exists(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`)).toBe(false);

    // loser 用正常 FS 原子发布自己的 claim
    const loserResult = await (await makeSystem()).schedulePrepared('subagent', prepared);
    expect(loserResult.disposition).toBe('created');
    expect(await fs.exists(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`)).toBe(true);

    // 放行 winner：link EEXIST → 读到 loser 的完整 claim → replay（不抛 indeterminate）
    releaseStaging();
    const winnerResult = await winnerPromise;
    expect(winnerResult.taskId).toBe(prepared.id);
    expect(winnerResult.disposition).toBe('existing');

    // 恰好一个 pending、一个 claim、一条 scheduled 事实；无 staging 残留
    const pendingFiles = await fs.list(TASKS_QUEUES_PENDING_DIR, { includeDirs: false });
    expect(pendingFiles).toHaveLength(1);
    const claimFiles = await fs.list(TASKS_QUEUES_CLAIMS_DIR, { includeDirs: false });
    expect(claimFiles.map(f => f.name)).toEqual([`${prepared.id}.json`]);
    expect(await listStaging()).toEqual([]);
    expect(audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED)).toHaveLength(1);
    expect(audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT)).toHaveLength(0);
  });

  it('staging 正常清理：成功发布后 claims 目录只有 claim JSON，无 staging 残留', async () => {
    const prepared = makePrepared();
    const result = await (await makeSystem()).schedulePrepared('subagent', prepared);
    expect(result.disposition).toBe('created');

    const claimFiles = await fs.list(TASKS_QUEUES_CLAIMS_DIR, { includeDirs: false });
    expect(claimFiles.map(f => f.name)).toEqual([`${prepared.id}.json`]);
    expect(await listStaging()).toEqual([]);
  });

  it('启动 sweep：崩溃残留 staging 被 initialize() 清除，真 claim 保留', async () => {
    const prepared = makePrepared();
    await fs.ensureDir(TASKS_QUEUES_CLAIMS_DIR);
    await fs.writeAtomic(
      `${TASKS_QUEUES_CLAIMS_DIR}/${PREPARED_CLAIM_STAGING_PREFIX}stale-crashed`,
      'partial-content-from-crash',
    );
    const claim = {
      schema_version: 1,
      id: prepared.id,
      shortId: prepared.id.slice(0, 8),
      payloadHash: 'hash-x',
      createdAt: prepared.createdAt,
    };
    await fs.writeAtomic(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`, JSON.stringify(claim, null, 2));

    await (await makeSystem()).initialize();

    expect(await fs.exists(`${TASKS_QUEUES_CLAIMS_DIR}/${PREPARED_CLAIM_STAGING_PREFIX}stale-crashed`)).toBe(false);
    expect(await fs.exists(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`)).toBe(true);
  });

  it('staging 清理失败：schedule 仍成功且写 prepared_claim_staging_cleanup_failed audit（不静默）', async () => {
    const prepared = makePrepared();
    class StagingDeleteFailsFs extends NoFsyncFileSystem {
      override async delete(p: string): Promise<void> {
        if (path.basename(p).startsWith(PREPARED_CLAIM_STAGING_PREFIX)) {
          throw new Error('EIO injected');
        }
        return super.delete(p);
      }
    }

    const result = await (await makeSystem(new StagingDeleteFailsFs({ baseDir }))).schedulePrepared('subagent', prepared);
    expect(result.disposition).toBe('created');

    const cleanupFailures = audit.events.filter(
      e => e[0] === TASK_AUDIT_EVENTS.PREPARED_CLAIM_STAGING_CLEANUP_FAILED,
    );
    expect(cleanupFailures).toHaveLength(1);
    expect(cleanupFailures[0]).toContain('stage=post_publish');
    // 清理失败不阻断：claim 已提交且完整可读
    const raw = await fs.read(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`);
    expect(JSON.parse(raw)).toMatchObject({ id: prepared.id, schema_version: 1 });
  });
});

describe('AsyncTaskSystem.schedulePrepared path/content identity binding (Phase 1908 Step D)', () => {
  let baseDir: string;
  let fs: NoFsyncFileSystem;
  let audit: ReturnType<typeof makeAudit>;

  beforeEach(async () => {
    baseDir = await createTempDir('prepared-binding-');
    mkdirSync(baseDir, { recursive: true });
    fs = new NoFsyncFileSystem({ baseDir });
    audit = makeAudit();
  });

  afterEach(async () => {
    await stopOwners();
    await cleanupTempDir(baseDir);
  });

  async function makeSystem(): Promise<AsyncTaskSystem> {
    return ready(createTestTaskSystem(baseDir, fs, audit.audit as import('../../../src/foundation/audit/writer.js').AuditWriter));
  }

  async function placeClaim(fullId: string, claim: Record<string, unknown>): Promise<void> {
    await fs.ensureDir(TASKS_QUEUES_CLAIMS_DIR);
    await fs.writeAtomic(`${TASKS_QUEUES_CLAIMS_DIR}/${fullId}.json`, JSON.stringify(claim, null, 2));
  }

  it('fails closed when claim content id differs from the claim path key', async () => {
    const prepared = makePrepared();
    const otherId = randomUUID();
    await placeClaim(prepared.id, {
      schema_version: 1,
      id: otherId,
      shortId: otherId.slice(0, 8),
      payloadHash: 'deadbeef',
      createdAt: prepared.createdAt,
    });

    await expect((await makeSystem()).schedulePrepared('subagent', prepared)).rejects.toThrow(/indeterminate/);

    // 不创建 task artifact、不产生 scheduled 事实，claim 证据保留
    for (const dir of [TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RUNNING_DIR, TASKS_QUEUES_DONE_DIR, TASKS_QUEUES_FAILED_DIR]) {
      expect(await fs.exists(`${dir}/${prepared.id}.json`)).toBe(false);
    }
    expect(audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED)).toHaveLength(0);
    const conflicts = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT);
    expect(conflicts.some(e => e.some(c => typeof c === 'string' && c.includes('path_identity_mismatch')))).toBe(true);
    expect(await fs.exists(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`)).toBe(true);
  });

  it('fails closed when claim shortId is not the canonical short id of the path key', async () => {
    const prepared = makePrepared();
    await placeClaim(prepared.id, {
      schema_version: 1,
      id: prepared.id,
      shortId: 'ffffffff',
      payloadHash: 'deadbeef',
      createdAt: prepared.createdAt,
    });

    await expect((await makeSystem()).schedulePrepared('subagent', prepared)).rejects.toThrow(/indeterminate/);
    const conflicts = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT);
    expect(conflicts.some(e => e.some(c => typeof c === 'string' && c.includes('short_id_mismatch')))).toBe(true);
    expect(await fs.exists(`${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`)).toBe(false);
  });

  it('fails closed when lifecycle task file content id differs from its path', async () => {
    const system = await makeSystem();
    const prepared = makePrepared();
    const otherId = randomUUID();
    // 路径是 prepared.id，内容 id 是另一个 uuid（同 payload —— hash 不能替代 identity 校验）
    const task = {
      ...prepared.payload,
      id: otherId,
      shortId: otherId.slice(0, 8),
      createdAt: prepared.createdAt,
    };
    await fs.ensureDir(TASKS_QUEUES_PENDING_DIR);
    await fs.writeAtomic(`${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`, JSON.stringify(task, null, 2));

    await expect(system.schedulePrepared('subagent', prepared)).rejects.toThrow(/task file identity mismatch/);
    const conflicts = audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.PREPARED_TASK_IDENTITY_CONFLICT);
    expect(conflicts.some(e => e.some(c => typeof c === 'string' && c.includes('task file identity mismatch')))).toBe(true);
    // 不补建 claim、不产生 scheduled 事实
    expect(await fs.exists(`${TASKS_QUEUES_CLAIMS_DIR}/${prepared.id}.json`)).toBe(false);
    expect(audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED)).toHaveLength(0);
  });

  it('fails closed when lifecycle task file shortId is not canonical for its path id', async () => {
    const prepared = makePrepared();
    const task = {
      ...prepared.payload,
      id: prepared.id,
      shortId: 'ffffffff',
      createdAt: prepared.createdAt,
    };
    await fs.ensureDir(TASKS_QUEUES_PENDING_DIR);
    await fs.writeAtomic(`${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`, JSON.stringify(task, null, 2));

    await expect((await makeSystem()).schedulePrepared('subagent', prepared)).rejects.toThrow(/task file identity mismatch/);
    expect(audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED)).toHaveLength(0);
  });

  it('claim-only rebuild with mismatched claim identity does not rebuild and does not create a second identity', async () => {
    const prepared = makePrepared();
    // claim 存在但身份错配、task 缺失（崩溃窗口形态）—— 不得按 claim 重建
    const otherId = randomUUID();
    await placeClaim(prepared.id, {
      schema_version: 1,
      id: otherId,
      shortId: otherId.slice(0, 8),
      payloadHash: 'deadbeef',
      createdAt: prepared.createdAt,
    });

    await expect((await makeSystem()).schedulePrepared('subagent', prepared)).rejects.toThrow(/indeterminate/);
    expect(await fs.exists(`${TASKS_QUEUES_PENDING_DIR}/${prepared.id}.json`)).toBe(false);
    expect(audit.events.filter(e => e[0] === TASK_AUDIT_EVENTS.TASK_SCHEDULED)).toHaveLength(0);
  });
});
