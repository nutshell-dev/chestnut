import { fixtureCompletionGate } from './completion-gate-fixture.js';
/**
 * Phase 170 — random-dream late-settle pending + sweep 反向 case
 *
 * 覆盖路径：
 * - timeout → pending 写入 + audit _PENDING
 * - sweep + result.txt 已存在 → consume + notify + entry drop + audit _CONSUMED
 * - sweep + result.txt 未存在 + 未过 grace → 保 entry + 0 notify
 * - sweep + result.txt 未存在 + 超 grace → abandon + audit _ABANDONED
 * - 既有 state 缺 pendingLateSettle → backward compat load default []
 * - sweep 同 entry 重入 idempotent
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fsSync from 'fs';
import { promises as fs } from 'fs';
import { runRandomDream, type RandomDreamOptions } from '../../../src/core/memory/random-dream.js';
import { prepareRandomDreamInputFixture } from './random-dream-prepare-fixture.js';
import { MEMORY_AUDIT_EVENTS } from '../../../src/core/memory/audit-events.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createClawTopology, makeClawNotifyTargetResolver } from '../../../src/core/claw-topology/index.js';
import { createClawNotifier } from '../../../src/foundation/messaging/index.js';
import { MOTION_CLAW_ID } from '../../../src/core/claw-topology/index.js';
import type { AsyncTaskSystem } from '../../../src/core/async-task-system/system.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

// ─── AsyncTaskSystem mock ──────────────────────────────────────────

const mockWritePendingSubAgentTask = vi.fn();

function makeMockTaskSystem(): AsyncTaskSystem {
  return {
    schedule: mockWritePendingSubAgentTask,
    shutdown: vi.fn().mockResolvedValue(true),
  } as unknown as AsyncTaskSystem;
}

// ─── 工具函数 ─────────────────────────────────────────────────

const mockAudit = { write: vi.fn() , preview: vi.fn((s: string) => s), message: vi.fn((s: string) => s), summary: vi.fn((s: string) => s)};

function makeOpts(chestnutRoot: string, motionDir: string): RandomDreamOptions {
  const fs = new NodeFileSystem({ baseDir: chestnutRoot });
  const taskSystem = makeMockTaskSystem();
  lastTaskSystem = taskSystem;
  return {
    clawTopology: createClawTopology({ fs, chestnutRoot, motionDir }),
    motionDir: motionDir as any,
    taskSystem,
    prepareSubagentInput: prepareRandomDreamInputFixture,
    fs,
    motionFs: new NodeFileSystem({ baseDir: motionDir }),
    get completionGate() { return fixtureCompletionGate(this.motionFs); },
    audit: mockAudit as any,
    notifyMotion: (msg) =>
      createClawNotifier({ fs, audit: mockAudit as any, resolveTarget: makeClawNotifyTargetResolver(chestnutRoot) }).notifyAsync(MOTION_CLAW_ID, msg),
  };
}

/**
 * Test-local barrier（Phase1374 族 / phase 1881）: resolves once RandomDream
 * durably writes its state file via the provided opts' fs instance. Wraps the
 * existing writeAtomicSync so the real durable write completes before resolve.
 */
function observeRandomDreamStateWrite(opts: RandomDreamOptions): Promise<void> {
  return new Promise<void>((resolve) => {
    const originalWriteAtomicSync = opts.fs.writeAtomicSync.bind(opts.fs);
    vi.spyOn(opts.fs, 'writeAtomicSync').mockImplementation((relativePath, content) => {
      originalWriteAtomicSync(relativePath, content);
      if (relativePath === '.random-dream-state.json') resolve();
    });
  });
}

function readOutboxPending(motionDir: string): string[] {
  const outboxDir = path.join(motionDir, 'outbox', 'pending');
  if (!fsSync.existsSync(outboxDir)) return [];
  return fsSync.readdirSync(outboxDir)
    .filter(f => f.endsWith('.md'))
    .map(f => fsSync.readFileSync(path.join(outboxDir, f), 'utf8'));
}

function readInboxPending(motionDir: string): string[] {
  const inboxDir = path.join(motionDir, 'inbox', 'pending');
  if (!fsSync.existsSync(inboxDir)) return [];
  return fsSync.readdirSync(inboxDir)
    .filter(f => f.endsWith('.md'))
    .map(f => fsSync.readFileSync(path.join(inboxDir, f), 'utf8'));
}

async function writeTaskCompletion(motionDir: string, taskId: string, logContent: string) {
  const taskResultDir = path.join(motionDir, 'tasks', 'queues', 'results', taskId);
  await fs.mkdir(taskResultDir, { recursive: true });
  await fs.writeFile(path.join(taskResultDir, 'result.txt'), 'done', 'utf-8');
  await fs.writeFile(path.join(taskResultDir, 'daemon.log'), logContent, 'utf-8');
}

// ─── 测试 ─────────────────────────────────────────────────────

let lastTaskSystem: AsyncTaskSystem | undefined;

describe('random-dream late-settle (phase 170)', () => {
  let chestnutRoot: string;
  let motionDir: string;

  beforeEach(async () => {
    vi.restoreAllMocks();
    chestnutRoot = await createTempDir();
    motionDir = path.join(chestnutRoot, 'motion');
    await fs.mkdir(path.join(motionDir, 'inbox', 'pending'), { recursive: true });
    mockWritePendingSubAgentTask.mockReset();
    mockAudit.write.mockReset();
  });

  afterEach(async () => {
    await lastTaskSystem?.shutdown(200);
    lastTaskSystem = undefined;
    await Promise.all([cleanupTempDir(chestnutRoot), cleanupTempDir(motionDir)]);
    vi.clearAllMocks();
  });

  // ── case 1: timeout → pending 写入 ────────────────────────────

  it('timeout 写 pending state + emit _PENDING', async () => {
    vi.useFakeTimers();
    try {
      await fs.mkdir(
        path.join(chestnutRoot, 'claws', 'claw-1', 'contract', 'archive', 'contract-001'),
        { recursive: true }
      );
      const taskId = 'timeout1';
      mockWritePendingSubAgentTask.mockResolvedValue(taskId);

      const taskResultDir = path.join(motionDir, 'tasks', 'queues', 'results', taskId);
      await fs.mkdir(taskResultDir, { recursive: true });
      // 只有 daemon.log，没有 result.txt → timeout
      fsSync.writeFileSync(path.join(taskResultDir, 'daemon.log'), '=== started ===');

      const opts = { ...makeOpts(chestnutRoot, motionDir), subagentTimeoutMs: 1000, pulseIntervalMs: 10 };
      const statePersisted = observeRandomDreamStateWrite(opts);
      const runPromise = runRandomDream(opts);
      // state-write completion barrier（Phase1374 族 / phase 1881）：discover 是真实 async I/O
      // （structured archive query），等 schedule 后 pending state 真实落盘（无步数/墙钟预算，
      // 负载下等多久都可以）；落盘后 poll tick 全是 sync fs 检查 + fake timer，
      // 一次推进越过 subagentTimeoutMs=1000 deadline 即确定性走 timeout 路径
      await statePersisted;
      await vi.advanceTimersByTimeAsync(1001);
      await runPromise;

      // state 文件应含 pendingLateSettle entry
      const statePath = path.join(chestnutRoot, '.random-dream-state.json');
      expect(fsSync.existsSync(statePath)).toBe(true);
      const state = JSON.parse(fsSync.readFileSync(statePath, 'utf-8'));
      expect(state.pendingLateSettle).toHaveLength(1);
      expect(state.pendingLateSettle[0].taskId).toBe(taskId);

      // audit 含 _PENDING + 等待到期事实；不伪造子代理终态。
      const pendingCalls = mockAudit.write.mock.calls.filter((c: any[]) =>
        c[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_LATE_SETTLE_PENDING
      );
      expect(pendingCalls).toHaveLength(1);
      expect(pendingCalls[0][1]).toMatch(/^taskId=/);
      expect(pendingCalls[0]).toContain('wait_outcome=timed_out');

      const timeoutCalls = mockAudit.write.mock.calls.filter((c: any[]) =>
        c[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_WAIT_TIMEOUT
      );
      expect(timeoutCalls).toHaveLength(1);
      expect(mockAudit.write.mock.calls.filter((c: any[]) =>
        c[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_SUBAGENT_TIMEOUT
      )).toHaveLength(0);

      // 0 motion notify
      const inboxFiles = fsSync.readdirSync(path.join(motionDir, 'inbox', 'pending'));
      const randomDreamFiles = inboxFiles.filter(f =>
        fsSync.readFileSync(path.join(motionDir, 'inbox', 'pending', f), 'utf8').includes('type: random_dream')
      );
      expect(randomDreamFiles).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // ── case 2: sweep + result.txt 存在 → consume ─────────────────

  it('sweep + result.txt 存在 → consume + notify + entry drop', async () => {
    const taskId = 'late-1';
    const now = Date.now();
    // state 文件预置 pending entry
    await fs.writeFile(
      path.join(chestnutRoot, '.random-dream-state.json'),
      JSON.stringify({
        completedContractIds: [],
        pendingLateSettle: [{
          taskId,
          scheduledAt: now - 3600_000,
          expectedTimeoutAt: now - 60_000,
          contractIds: [],
        }],
      }),
      'utf-8'
    );

    const dreamLog = `[DREAM_OUTPUT contract_id="c1"]跨 claw 洞见[/DREAM_OUTPUT]`;
    await writeTaskCompletion(motionDir, taskId, dreamLog);

    // mock discoverWeightedContracts 返 [] (skip pulse、仅触 sweep)
    // 但 discoverWeightedContracts 依赖 archive query，需要无 archive 目录
    // 这里直接不创建 claws 目录即可让 discover 返 []

    await runRandomDream(makeOpts(chestnutRoot, motionDir));

    // dream-outputs snapshot 写入
    const dreamOutputPath = path.join(motionDir, 'memory', 'dream-outputs', `${taskId}.txt`);
    expect(fsSync.existsSync(dreamOutputPath)).toBe(true);
    const content = fsSync.readFileSync(dreamOutputPath, 'utf-8');
    expect(content).toContain('跨 claw 洞见');

    // self-inbox notification
    const inboxContents = readInboxPending(motionDir);
    expect(inboxContents.length).toBeGreaterThan(0);
    expect(inboxContents[0]).toContain('type: random_dream_completed');
    expect(inboxContents[0]).toContain('from: "random-dream"');
    expect(inboxContents[0]).toContain('dreamId:');

    // phase 1835: 正文自含任务标识/输出块数/产物路径与用途说明，不只检查 metadata
    expect(inboxContents[0]).toContain('跨 claw 经验探索输出已保存。');
    expect(inboxContents[0]).toContain(`任务：${taskId}`);
    expect(inboxContents[0]).toContain('产物：1 个输出块');
    expect(inboxContents[0]).toContain(`位置：motion 目录下的 memory/dream-outputs/${taskId}.txt`);
    expect(inboxContents[0]).toContain('尚未自动整理为可检索的长期记忆');
    expect(inboxContents[0]).not.toContain('contracts');

    // state 文件 entry drop
    const state = JSON.parse(fsSync.readFileSync(path.join(chestnutRoot, '.random-dream-state.json'), 'utf-8'));
    expect(state.pendingLateSettle).toHaveLength(0);

    // audit 含 _CONSUMED + DREAM_OUTPUT_PERSISTED
    const consumedCalls = mockAudit.write.mock.calls.filter((c: any[]) =>
      c[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_LATE_SETTLE_CONSUMED
    );
    expect(consumedCalls).toHaveLength(1);

    const persistedCalls = mockAudit.write.mock.calls.filter((c: any[]) =>
      c[0] === MEMORY_AUDIT_EVENTS.DREAM_OUTPUT_PERSISTED
    );
    expect(persistedCalls).toHaveLength(1);
  });

  it('当前 late-settle output 写入失败保留恢复义务并交付阶段错误', async () => {
    const taskId = 'late-output-failure';
    const now = Date.now();
    await fs.writeFile(path.join(chestnutRoot, '.random-dream-state.json'), JSON.stringify({
      completedContractIds: [],
      pendingLateSettle: [{
        taskId,
        scheduledAt: now - 3600_000,
        expectedTimeoutAt: now - 60_000,
        contractIds: ['c1'],
      }],
    }));
    await writeTaskCompletion(motionDir, taskId, '[DREAM_OUTPUT contract_id="c1"]insight[/DREAM_OUTPUT]');
    const opts = makeOpts(chestnutRoot, motionDir);
    vi.spyOn(opts.motionFs, 'writeAtomic').mockRejectedValue(new Error('ENOSPC: dream output'));

    await expect(runRandomDream(opts)).rejects.toThrow(/taskId=late-output-failure.*stage=late_output_write.*ENOSPC/);

    const state = JSON.parse(await fs.readFile(path.join(chestnutRoot, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingLateSettle).toHaveLength(1);
    expect(state.pendingLateSettle[0].taskId).toBe(taskId);
    expect(state.completedContractIds).toEqual([]);
    expect(readInboxPending(motionDir)).toEqual([]);
  });

  // ── case 3: result.txt 未存在 + 未过 grace → 保 ──────────────

  it('result.txt 未存在 + 未过 grace → 保 entry + 0 notify', async () => {
    const now = Date.now();
    await fs.writeFile(
      path.join(chestnutRoot, '.random-dream-state.json'),
      JSON.stringify({
        completedContractIds: [],
        pendingLateSettle: [{
          taskId: 'p-1',
          scheduledAt: now - 3 * 24 * 60 * 60_000, // 3 天前
          expectedTimeoutAt: now - 3 * 24 * 60 * 60_000 + 3600_000,
          contractIds: [],
        }],
      }),
      'utf-8'
    );

    await runRandomDream(makeOpts(chestnutRoot, motionDir));

    const state = JSON.parse(fsSync.readFileSync(path.join(chestnutRoot, '.random-dream-state.json'), 'utf-8'));
    expect(state.pendingLateSettle).toHaveLength(1);
    expect(state.pendingLateSettle[0].taskId).toBe('p-1');

    // 0 audit _CONSUMED / _ABANDONED
    const consumedCalls = mockAudit.write.mock.calls.filter((c: any[]) =>
      c[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_LATE_SETTLE_CONSUMED
    );
    expect(consumedCalls).toHaveLength(0);

    const abandonedCalls = mockAudit.write.mock.calls.filter((c: any[]) =>
      c[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_LATE_SETTLE_ABANDONED
    );
    expect(abandonedCalls).toHaveLength(0);

    // 0 outbox write
    const outboxContents = readOutboxPending(motionDir);
    expect(outboxContents).toHaveLength(0);
  });

  // ── case 4: result.txt 未存在 + 超 grace → abandon ───────────

  it('result.txt 未存在 + 超 grace → abandon + 0 notify', async () => {
    const now = Date.now();
    await fs.writeFile(
      path.join(chestnutRoot, '.random-dream-state.json'),
      JSON.stringify({
        completedContractIds: [],
        pendingLateSettle: [{
          taskId: 'a-1',
          scheduledAt: now - 8 * 24 * 60 * 60_000, // 8 天前
          expectedTimeoutAt: now - 8 * 24 * 60 * 60_000 + 3600_000,
          contractIds: [],
        }],
      }),
      'utf-8'
    );

    await runRandomDream(makeOpts(chestnutRoot, motionDir));

    const state = JSON.parse(fsSync.readFileSync(path.join(chestnutRoot, '.random-dream-state.json'), 'utf-8'));
    expect(state.pendingLateSettle).toHaveLength(0);

    // audit 含 _ABANDONED + age_ms + grace_ms
    const abandonedCalls = mockAudit.write.mock.calls.filter((c: any[]) =>
      c[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_LATE_SETTLE_ABANDONED
    );
    expect(abandonedCalls).toHaveLength(1);
    expect(abandonedCalls[0][1]).toMatch(/^taskId=/);
    expect(abandonedCalls[0][2]).toMatch(/^age_ms=/);
    expect(abandonedCalls[0][3]).toMatch(/^grace_ms=/);

    // 0 outbox write
    const outboxContents = readOutboxPending(motionDir);
    expect(outboxContents).toHaveLength(0);
  });

  // ── case 6: sweep 同 entry 重入 idempotent ────────────────────

  it('sweep 同 entry 重入 idempotent + motion dedup', async () => {
    const taskId = 't-1';
    const now = Date.now();
    // 预置 state + result.txt
    await fs.writeFile(
      path.join(chestnutRoot, '.random-dream-state.json'),
      JSON.stringify({
        completedContractIds: [],
        pendingLateSettle: [{
          taskId,
          scheduledAt: now - 3600_000,
          expectedTimeoutAt: now - 60_000,
          contractIds: [],
        }],
      }),
      'utf-8'
    );

    const dreamLog = `[DREAM_OUTPUT contract_id="c1"]洞见[/DREAM_OUTPUT]`;
    await writeTaskCompletion(motionDir, taskId, dreamLog);

    const opts = makeOpts(chestnutRoot, motionDir);

    // 1st sweep
    await runRandomDream(opts);

    // state 已清 pending
    const stateAfter1 = JSON.parse(fsSync.readFileSync(path.join(chestnutRoot, '.random-dream-state.json'), 'utf-8'));
    expect(stateAfter1.pendingLateSettle).toHaveLength(0);

    // 手动把 state 改回 pending（模拟 race：sweep 已消费但 state 未落盘前的旧视图）
    await fs.writeFile(
      path.join(chestnutRoot, '.random-dream-state.json'),
      JSON.stringify({
        completedContractIds: [],
        pendingLateSettle: [{
          taskId,
          scheduledAt: now - 3600_000,
          expectedTimeoutAt: now - 60_000,
          contractIds: [],
        }],
      }),
      'utf-8'
    );

    // 2nd sweep（重入）
    await runRandomDream(opts);

    // snapshot path 仍写（覆写 same path、不视作 break）
    const dreamOutputPath = path.join(motionDir, 'memory', 'dream-outputs', `${taskId}.txt`);
    expect(fsSync.existsSync(dreamOutputPath)).toBe(true);

    // self-inbox 写 2 次（重入），文件名不同但内容 taskId 一致
    const inboxContents = readInboxPending(motionDir);
    expect(inboxContents.length).toBeGreaterThanOrEqual(1);
    expect(inboxContents[0]).toContain('type: random_dream_completed');
    expect(inboxContents[0]).toContain('from: "random-dream"');
    // phase 1835: 重入重投正文保持同一语义（任务/块数/路径）
    expect(inboxContents[0]).toContain(`任务：${taskId}`);
    expect(inboxContents[0]).toContain('产物：1 个输出块');
    expect(inboxContents[0]).toContain(`位置：motion 目录下的 memory/dream-outputs/${taskId}.txt`);

    // state 最终 pending = []
    const stateFinal = JSON.parse(fsSync.readFileSync(path.join(chestnutRoot, '.random-dream-state.json'), 'utf-8'));
    expect(stateFinal.pendingLateSettle).toHaveLength(0);
  });
});
