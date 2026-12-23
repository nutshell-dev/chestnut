import { legacyTestProviderFactory } from '../../helpers/llm-provider.js';
/**
 * Phase 1844 组合行为：真实 LLM owner（createLLMOrchestrator，call 内置恢复 admission）
 * + 真实 EventLoop.run + 真实 Messaging inbox + 假 provider（仅模拟网络边界、计数
 * 真实调用）。验证「owner 公开安排是尚未到时的 at 时，不登记新执行提醒」，及到期 /
 * 用户提前 / on_change 启动 / 既有 pending 义务的边界。
 *
 * 时钟：共享受控变量 sharedNow——owner 与 EventLoop/controller 的 Date.now
 * 经 vi.spyOn 取同一变量；推进共享时钟代替真实 sleep，结束恢复 Date.now。
 *
 * 边界说明：runtime 是窄测试驱动（真实 InboxReader.peekPending/drainAndDeliver/ack
 * 与真实 owner.call），不是完整 Runtime 执行器——本文件不宣称验证智能体完成
 * 契约，只验证 run/owner/provider 与消息链的组合事实。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import * as fsNative from 'fs';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { EventLoop } from '../../../src/core/event-loop/index.js';
import { createExecutionRecoveryStore } from '../../../src/core/event-loop/execution-recovery.js';
import { EVENTLOOP_AUDIT_EVENTS } from '../../../src/core/event-loop/audit-events.js';
import { EXECUTION_RECOVERY_DIR, EXECUTION_INACTIVITY_TIMEOUT_MS } from '../../../src/core/event-loop/constants.js';
import { createInboxReader, writeInboxAsync } from '../../../src/foundation/messaging/index.js';
import type { InboxHandle, InboxMessage } from '../../../src/foundation/messaging/index.js';
import { decodeInbox } from '../../../src/foundation/messaging/codec-inbox.js';
import { createLLMOrchestrator } from '../../../src/foundation/llm-orchestrator/index.js';
import type {
  LLMEventSink,
  LLMRecoveryFacts,
  LLMOrchestratorOwner,
  LLMResponse,
} from '../../../src/foundation/llm-orchestrator/index.js';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
type ProviderAdapter = llmProviderCall.ProviderAdapter;
import type { ProviderConnection } from '../../helpers/llm-provider.js';
import { LLMAuthError, LLMQuotaError } from '../../../src/foundation/llm-provider/errors.js';
import { testProviderConnection } from '../../helpers/llm-provider.js';

const CLAW_ID = 'worker';
const CONTRACT_ID = 'contract-1844';
const BASE_NOW = 1_800_000_000_000;
const OK_RESPONSE: LLMResponse = {
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
};

/** 共享受控时钟：owner 与 EventLoop 的 Date.now spy 读同一变量。 */
let sharedNow = BASE_NOW;

const cleanupDirs: string[] = [];
const cleanupOwners: LLMOrchestratorOwner[] = [];

beforeEach(() => {
  sharedNow = BASE_NOW;
  vi.spyOn(Date, 'now').mockImplementation(() => sharedNow);
});

afterEach(async () => {
  for (const owner of cleanupOwners.splice(0)) {
    try { await owner.close(); } catch { /* ignore */ }
  }
  vi.restoreAllMocks();
  for (const dir of cleanupDirs.splice(0)) {
    try { await cleanupTempDir(dir); } catch { /* ignore */ }
  }
});

function providerConfig(): ProviderConnection {
  return testProviderConnection({
    name: 'primary',
    apiKey: 'key-primary',
    model: 'model-primary',
    temperature: 0,
    timeoutMs: 1_000, // time-fixture: configuration/payload round-trip input, not an independent wait budget
    apiFormat: 'anthropic',
  });
}

interface Fixture {
  rootDir: string;
  /** claw agentDir（<root>/claws/worker）。 */
  dir: string;
  pendingDir: string;
  doneDir: string;
  fs: FileSystem;
  /** 停滞观察基线（sharedNow - 10*timeout，在 fixture 创建时冻结）。 */
  activityAt: number;
  readonly owner: LLMOrchestratorOwner;
  /** 重启：新 owner 读取原目录（真实恢复链）。 */
  reopen: () => Promise<void>;
  /** 推进共享时钟（owner 与 EventLoop 同时看到）。 */
  advance: (ms: number) => void;
  /** 之后的 provider 调用成功（不清除 owner 已记录的等待）。 */
  succeed: () => void;
  providerCalls: () => number;
  /** owner 持久状态字节（审计「纯观察不改状态」用）。 */
  stateBytes: () => string;
}

/**
 * 真实产品链建立「未来 at」（quota 失败）或「on_change」（auth 失败）：
 * owner.call 内置 begin/admission → 真实抛错 → finish(failed)，由 owner 自己生成等待安排，
 * 不手写 owner 状态 JSON。
 */
async function makeFixture(failure: 'quota' | 'auth'): Promise<Fixture> {
  const rootDir = await createTrackedTempDir('exec-recovery-llm-wait-');
  cleanupDirs.push(rootDir);
  const dir = path.join(rootDir, 'claws', CLAW_ID);
  const pendingDir = path.join(dir, 'inbox', 'pending');
  const doneDir = path.join(dir, 'inbox', 'done');
  fsNative.mkdirSync(pendingDir, { recursive: true });
  const fs = createNoFsyncFileSystem(dir);

  let providerCalls = 0;
  let providerError: Error | undefined =
    failure === 'auth' ? new LLMAuthError('primary') : new LLMQuotaError('primary', 'insufficient quota');
  const adapter: ProviderAdapter = {
    name: 'primary',
    model: 'model-primary',
    call: async () => {
      providerCalls += 1;
      if (providerError) throw providerError;
      return OK_RESPONSE;
    },
    stream: async function* () { throw new Error('stream unused in this suite'); },
  };

  const sink: LLMEventSink = { emit: () => { /* events not under test */ } };
  const makeOwner = () => createLLMOrchestrator({
    lifecycle: { mode: 'durable', fs },
    primary: {
      entryId: 'f45e77ca-216f-4d5a-8f14-a63c0fc2c451',
      input: providerConfig(), callDefaults: {},
    },
    maxAttempts: 1,
    retryDelayMs: 1,
    events: sink,
    providerFactory: legacyTestProviderFactory((_connection) => adapter),
  });
  let owner = makeOwner();
  cleanupOwners.push(owner);

  // 真实 owner invocation 失败产生等待安排，finish 由 owner.call 自动完成。
  await expect(
    owner.call({ messages: [{ role: 'user', content: 'work' }] }),
  ).rejects.toThrow();

  return {
    rootDir,
    dir,
    pendingDir,
    doneDir,
    fs,
    activityAt: sharedNow - 10 * EXECUTION_INACTIVITY_TIMEOUT_MS,
    get owner() { return owner; },
    reopen: async () => {
      await owner.close();
      owner = makeOwner();
      cleanupOwners.push(owner);
    },
    advance: (ms) => { sharedNow += ms; },
    succeed: () => { providerError = undefined; },
    providerCalls: () => providerCalls,
    stateBytes: () =>
      fsNative.readFileSync(path.join(dir, 'status', 'llm-instance-state.json'), 'utf8'),
  };
}

type AuditEntry = [string, ...(string | number)[]];

interface RunOutcome {
  auditEntries: AuditEntry[];
  /** processTurn 真实执行次数（每次都会真实调用 owner.call）。 */
  processed: number;
}

/**
 * 窄测试驱动 runtime：真实 peekPending/drainAndDeliver/ack，processTurn 真实调用
 * owner.call（假 provider 计数即真实请求计数）。普通等待 fallback 设小值；
 * 从既有 recovery_wait 审计点 abort 收束，finally 确保运行结束不遗留后台 run。
 */
async function runLoop(f: Fixture): Promise<RunOutcome> {
  const auditEntries: AuditEntry[] = [];
  let loop: EventLoop | undefined;
  const audit = {
    write: (type: string, ...cols: (string | number)[]) => {
      auditEntries.push([type, ...cols]);
      // 既有 recovery_wait 审计点 = 已进入 owner 安排的等待：收束本次 run
      if (cols.includes('type=recovery_wait')) loop?.abort();
    },
  };
  const reader = createInboxReader(f.fs, audit, '.');
  await reader.init();
  let processed = 0;

  const runtime = {
    abort: () => {},
    getCurrentTraceId: () => undefined,
    computeTurnRequestFingerprint: async () => 'fp-1844',
    peekPendingTurnFacts: async () => {
      const view = await reader.peekPending();
      return { addressed: view.entries.map(e => e.message), controls: [] };
    },
    peekPendingInterventionFacts: async () => {
      const view = await reader.peekPending();
      return {
        userIds: view.entries
          .filter(e => e.message.type === 'user_chat' || e.message.type === 'user_inbox_message')
          .map(e => e.message.id),
      };
    },
    consumePendingControls: async () => ({ consumed: 0 }),
    // Phase 1847: 真实 Messaging 驱动返回原批次（消息+句柄），format 单独生成原注入数据
    prepareInbox: async () => {
      const result = await reader.drainAndDeliver();
      if (result.kind !== 'complete') throw new Error('partial drain not expected');
      const handleByPath = new Map(result.handles.map(h => [h.filePath, h]));
      return {
        entries: result.entries.map(e => ({
          message: e.message,
          handle: handleByPath.get(e.filePath)!,
        })),
      };
    },
    formatPreparedInbox: async (batch: { entries: ReadonlyArray<{ message: InboxMessage }> }) => ({
      injected: batch.entries.map(e => ({ role: 'user' as const, content: e.message.content })),
      sources: batch.entries.map(e => ({ text: e.message.content, type: e.message.type })),
      count: batch.entries.length,
      infos: batch.entries.map(e => e.message),
      // Phase 1967 Step B: 无预算场景 mock = 全选（selected=entries、无 deferred）
      selected: batch.entries,
      deferred: [],
      oversizedAlone: false,
    }),
    getMessages: async () => [],
    getSystemPrompt: async () => 'sys',
    getToolsForLLM: () => [],
    proactiveTrimIfNeeded: async (m: unknown[]) => m,
    processTurn: async (_messages: unknown, _system: unknown, _tools: unknown, _callbacks: unknown, _trace: unknown, recoveryFacts?: LLMRecoveryFacts) => {
      processed += 1;
      await f.owner.call({ messages: [{ role: 'user', content: 'turn' }], recoveryFacts });
      return { status: 'success' as const };
    },
    ackHandles: async (handles: InboxHandle[]) => {
      for (const h of handles) await reader.ack(h);
    },
    nackHandles: async (handles: InboxHandle[], reason: string) => {
      for (const h of handles) await reader.nack(h, reason);
    },
    reactiveTrim: async () => {
      throw new Error('reactiveTrim not expected in these tests');
    },
    // Phase 1944 Step B: post-drain catch 的 disposition 事实转发 owner 结论（同生产 Runtime 语义）。
    getLLMFailureDisposition: (error: unknown) => f.owner.getFailureDisposition(error),
  };

  loop = new EventLoop({
    runtime: runtime as never,
    fsFactory: (baseDir: string) =>
      baseDir === f.dir ? f.fs : createNoFsyncFileSystem(baseDir),
    agentDir: f.dir,
    clawId: CLAW_ID,
    audit: audit as never,
    inbox: { clawRoot: f.dir, fallbackTimeoutMs: 20 },
    executionRecovery: {
      inspectLlmRecoverySchedule: () => f.owner.inspectRecoverySchedule(),
      probeActivity: async () => ({
        activeContractId: CONTRACT_ID,
        lastActivityAt: f.activityAt,
        // Phase 1989：本族用例不演行动信号——probe 显式 null（无 tool_call 事实）。
        lastToolCallAt: null,
      }),
      timeoutMs: EXECUTION_INACTIVITY_TIMEOUT_MS,
    },
  });
  await loop.initialize();
  try {
    await loop.run();
  } finally {
    loop.abort();
  }
  return { auditEntries, processed };
}

function recordPath(f: Fixture): string {
  return path.join(f.dir, EXECUTION_RECOVERY_DIR, `${CONTRACT_ID}.json`);
}

/** 按消息 type 计数（不能把用户消息数当提醒数）。 */
function messagesByType(dir: string, type: string): string[] {
  if (!fsNative.existsSync(dir)) return [];
  return fsNative.readdirSync(dir)
    .filter(name => name.endsWith('.md'))
    .map(name => decodeInbox(fsNative.readFileSync(path.join(dir, name), 'utf8')))
    .filter(m => m.type === type)
    .map(m => m.id);
}

function scheduleCheckAudits(entries: AuditEntry[]): AuditEntry[] {
  return entries.filter(e =>
    e.some(col => String(col) === 'context=executionRecoveryScheduleCheck'));
}

describe('execution-recovery LLM 等待期抑制组合（Phase 1844）', () => {
  it('未来 at + 空 pending：不登记提醒/record，纯观察不改 owner 字节与 revision，无 provider 新请求，不进入准入等待', async () => {
    const f = await makeFixture('quota');
    // 重启：新 owner 读取原目录，inspectRecoverySchedule 仍是未来 at
    await f.reopen();
    const schedule = await f.owner.inspectRecoverySchedule();
    expect(schedule.kind).toBe('at');
    const bytesBefore = f.stateBytes();

    const r = await runLoop(f);

    // 无新提醒：pending 无任何消息，record 未建立
    expect(fsNative.readdirSync(f.pendingDir).filter(n => n.endsWith('.md'))).toHaveLength(0);
    expect(fsNative.existsSync(recordPath(f))).toBe(false);
    // 纯观察不改 owner：状态字节与 revision 不变，无新 provider 请求
    expect(f.stateBytes()).toBe(bytesBefore);
    expect((await f.owner.inspectRecoverySchedule()).revision).toBe(schedule.revision);
    expect(f.providerCalls()).toBe(1);
    expect(r.processed).toBe(0);
    // 抑制审计留证；空工作不进入准入（无 recovery_wait）
    const checks = scheduleCheckAudits(r.auditEntries);
    expect(checks).toHaveLength(1);
    expect(checks[0][0]).toBe(EVENTLOOP_AUDIT_EVENTS.ITERATION);
    expect(checks[0].some(col => String(col) === 'reason=llm_retry_scheduled')).toBe(true);
    expect(r.auditEntries.some(e => e.some(col => String(col) === 'type=recovery_wait'))).toBe(false);
  });

  it('到期 at：推进共享时钟到 deadline 后 run 登记提醒、真实 owner 准入、provider 成功一次、消息真实消费落 done', async () => {
    const f = await makeFixture('quota');
    f.succeed();
    const schedule = await f.owner.inspectRecoverySchedule();
    if (schedule.kind !== 'at') throw new Error('expected at schedule');
    // 推进到 deadline（resumeAt === now 已到期，不因 inspect 仍返回 at 继续抑制）
    sharedNow = Date.parse(schedule.resumeAt);

    const r = await runLoop(f);

    expect(r.processed).toBe(1);
    expect(f.providerCalls()).toBe(2);
    // 提醒真实生成并被消费落 done（恰好 1 条 execution_recovery）
    expect(messagesByType(f.doneDir, 'execution_recovery')).toHaveLength(1);
    expect(fsNative.readdirSync(f.pendingDir).filter(n => n.endsWith('.md'))).toHaveLength(0);
    // record 已确认交付（attempt1）
    const record = JSON.parse(fsNative.readFileSync(recordPath(f), 'utf8'));
    expect(record.attempts).toBe(1);
    expect(record.delivery?.kind).toBe('confirmed');
    // 无抑制审计（已到期不抑制）
    expect(scheduleCheckAudits(r.auditEntries)).toHaveLength(0);
  });

  it('用户提前：未来 at 下真实用户消息触达 owner 并实际调用 provider，未生成额外提醒', async () => {
    const f = await makeFixture('quota');
    f.succeed();
    await writeInboxAsync(f.fs, f.dir, {
      id: 'user-early-1',
      type: 'user_inbox_message',
      from: 'user',
      to: CLAW_ID,
      priority: 'normal',
      timestamp: new Date(sharedNow).toISOString(),
      content: 'please continue',
    }, { write: () => {} });

    const r = await runLoop(f);

    // 用户消息触达 owner.begin 获提前资格：真实 provider 调用 +1，消息被消费
    expect(r.processed).toBe(1);
    expect(f.providerCalls()).toBe(2);
    expect(messagesByType(f.doneDir, 'user_inbox_message')).toEqual(['user-early-1']);
    // 未生成额外执行提醒（pending/done 均无 execution_recovery）
    expect(messagesByType(f.pendingDir, 'execution_recovery')).toHaveLength(0);
    expect(messagesByType(f.doneDir, 'execution_recovery')).toHaveLength(0);
    expect(fsNative.existsSync(recordPath(f))).toBe(false);
    // 抑制审计仍留证（新登记被未来 at 挡住，用户消息不受影响）
    expect(scheduleCheckAudits(r.auditEntries)
      .some(e => e.some(col => String(col) === 'reason=llm_retry_scheduled'))).toBe(true);
  });

  it('Phase 2034 C：permanent at 到期后提醒产生工作并真实准入、provider 探测一次', async () => {
    const f = await makeFixture('auth');
    const schedule = await f.owner.inspectRecoverySchedule();
    if (schedule.kind !== 'at') throw new Error('expected permanent at schedule');
    sharedNow = Date.parse(schedule.resumeAt);
    f.succeed();

    const r = await runLoop(f);

    // permanent 不再永久停止：cooldown 到期 → 提醒产生工作 → 自动准入 → 真实探测
    expect(r.processed).toBe(1);
    expect(f.providerCalls()).toBe(2);
    expect(messagesByType(f.doneDir, 'execution_recovery')).toHaveLength(1);
    expect(scheduleCheckAudits(r.auditEntries)).toHaveLength(0);
  });

  it('Phase 2058 D：provider 失败 nack/audit 后直接等待 owner schedule，不再开启 waiting-only turn', async () => {
    const f = await makeFixture('quota');
    // 新用户事实授予提前准入；本次真实 provider 仍失败，由 EventLoop 直接消费新安排。
    await writeInboxAsync(f.fs, f.dir, {
      id: 'user-provider-failure-1',
      type: 'user_inbox_message',
      from: 'user',
      to: CLAW_ID,
      priority: 'normal',
      timestamp: new Date(sharedNow).toISOString(),
      content: 'retry now',
    }, { write: () => {} });

    const r = await runLoop(f);

    expect(r.processed).toBe(1);
    expect(f.providerCalls()).toBe(2);
    expect(messagesByType(f.pendingDir, 'user_inbox_message')).toEqual(['user-provider-failure-1']);
    expect(r.auditEntries.some(e =>
      e.some(col => String(col) === 'type=llm_failure_deferred')
    )).toBe(true);
    expect(r.auditEntries.some(e => e.some(col => String(col) === 'type=recovery_wait'))).toBe(true);
  });

  it('已有 pending 义务 + 未来 at：inspect 0 调用，原身份义务继续投递并确认，不实际发请求', async () => {
    const f = await makeFixture('quota');
    // 通过真实 store.save 预置本模块 record（不是手写 owner 状态）：
    // observedActivityAt 必须等于 probe 的 lastActivityAt（不触发 reset）
    const store = createExecutionRecoveryStore({
      agentFs: f.fs,
      audit: { write: () => {} },
    });
    const scheduledAt = sharedNow - EXECUTION_INACTIVITY_TIMEOUT_MS;
    store.save({
      schema_version: 1,
      contractId: CONTRACT_ID,
      observedActivityAt: f.activityAt,
      attempts: 1,
      lastAttemptAt: scheduledAt,
      delivery: {
        kind: 'pending',
        id: 'execution_recovery-preserved',
        attempt: 1,
        scheduledAt,
        body: 'preserved body',
      },
    });
    const inspectSpy = vi.spyOn(f.owner, 'inspectRecoverySchedule');

    const r = await runLoop(f);

    // 旧义务不经新检查：inspect 0 调用；义务按原身份投递并真实确认
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(scheduleCheckAudits(r.auditEntries)).toHaveLength(0);
    const record = JSON.parse(fsNative.readFileSync(recordPath(f), 'utf8'));
    expect(record.attempts).toBe(1);
    expect(record.delivery).toMatchObject({
      kind: 'confirmed',
      id: 'execution_recovery-preserved',
      body: 'preserved body',
    });
    // 消息在 pending（owner 未来 at 未准入消费），provider 无新请求
    expect(messagesByType(f.pendingDir, 'execution_recovery'))
      .toEqual(['execution_recovery-preserved']);
    expect(f.providerCalls()).toBe(1);
    // 既有 waiting 下的 admission 仍保留 typed waiting fallback：可进入 turn，但 provider 请求为 0。
    expect(r.processed).toBe(1);
    // fallback 到达 recovery_wait 后由测试 abort 收束。
    expect(r.auditEntries.some(e => e.some(col => String(col) === 'type=recovery_wait'))).toBe(true);
  });
});
