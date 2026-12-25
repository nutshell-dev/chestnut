/**
 * Phase 1282 Step B: 首次启动 Watchdog-winner 真实 generation race 回归。
 *
 * 场景（Phase1280 现场）：Watchdog 在 CLI 之前提交 Motion spawning generation，
 * CLI `start` 的 ensureRunning 命中合法 conflict 后必须 join exact winner 至 ready，
 * 不得报 `chestnut start failed`、不得二次 spawn、不得阻断 Onboarding contract。
 *
 * 真实性边界：
 * - CLI 侧使用真实 ProcessManager（createProcessManagerForCLI call-through）+
 *   真实临时 workspace 磁盘 generation 协议；
 * - 「Watchdog winner」由第二个独立 PM context 按真实 generation 协议函数推进
 *   （candidate → spawning → pid → ready → active），child PID 是真实存活 sleeper 进程；
 * - 仅隔离语言输入（readline）、Motion init/chat、ContractSystem、notify 四类
 *   与 race 无关的交互。
 * - orphan enumerate 以确定性缝表达（默认无 orphan；race 语义不涉 orphan）——phase 1887。
 *
 * Gating：CLI PM 的 system audit 同步落盘 <workspace>/.chestnut/audit.tsv；
 * 等到 `process_generation_commit_lost` 出现即证明 CLI 已 conflict 并进入 join 轮询，
 * 此时 winner 才写 ready + activate —— 保证走的是 join 而非 already_ready。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getChestnutRoot } from '../helpers/instance-root.js';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { WAIT_FOR_DEFAULT_POLL_MS, TEST_CLI_PROCESS_TIMEOUT_MS } from '../helpers/test-timeouts.js';
import { PROCESS_EXEC_TIMEOUT_MIN_MS } from '../../src/foundation/process-exec/constants.js';
import {
  newProcessGeneration,
  prepareGeneration,
  commitSpawning,
  writeChildPid,
  writeBusinessFact,
  writeReadyFact,
  activateGeneration,
} from '../../src/foundation/process-manager/generation.js';
import { encodeMotionLLMReadyFact } from '../../src/daemon/index.js';
import { PROCESS_MANAGER_AUDIT_EVENTS } from '../../src/foundation/process-manager/audit-events.js';
import { makeAudit } from '../helpers/audit.js';
import { seedOwnerIntent } from '../helpers/process-owner.js';
import { captureOwnedProcessRef } from '../../src/foundation/process-exec/index.js';
import type { ProcessManagerContext } from '../../src/foundation/process-manager/types.js';
import { createUserMotionAccess } from '../../src/core/claw-topology/index.js';
import { WatchdogStartupCrashError } from '../../src/watchdog/spawn.js';


const h = vi.hoisted(() => ({
  counts: { contractCreate: 0, notify: 0, chat: 0, motionInit: 0 },
  ensureOutcome: undefined as Promise<unknown> | undefined,
}));

vi.mock('../../src/cli/first-run-setup.js', () => ({
  // Phase 1976：本测试治 spawn race，首次 setup 以已验证事实 no-op。
  runFirstRunSetup: vi.fn(async () => ({
    kind: 'verified',
    verified: { snapshot: { config: {}, identity: 'test-gate-identity', operationalIdentity: 'test-gate-identity' }, probe: { model: 'test-model' }, via: 'init' },
  })),
  runNonInteractiveFirstRun: vi.fn(async () => {
    throw new Error('unexpected non-interactive first-run setup');
  }),
}));

// Phase 1925 Step E / 1926 Step C：LLM 验证门控独立 own 测试；本文件治 generation
// race，门控 no-op 但须返回带身份的验证事实供 spawn options 消费。
vi.mock('../../src/cli/start-llm-gate.js', () => ({
  validateStartLLMOptions: vi.fn(),
  applyStartLLMOptions: vi.fn(async () => {}),
  START_GATE_EXIT_CODE: 3,
  START_USAGE_EXIT_CODE: 2,
  START_LLM_API_KEY_ENV: 'CHESTNUT_LLM_API_KEY',
  missingStartLLMParams: vi.fn(() => []),
  resolveNonInteractiveApiKey: vi.fn(async () => '${ANTHROPIC_API_KEY}'),
  ensureStartLLMVerified: vi.fn(async () => ({
    snapshot: { config: {}, identity: 'test-gate-identity', operationalIdentity: 'test-gate-identity' },
    probe: { model: 'test-model' },
    via: 'start',
  })),
}));

vi.mock('../../src/cli/commands/motion.js', () => ({
  initCommand: vi.fn(async () => { h.counts.motionInit++; }),
  chatCommand: vi.fn(async () => { h.counts.chat++; }),
  stopCommand: vi.fn(async () => {}),
  motionOutboxCommand: vi.fn(async () => {}),
}));

vi.mock('../../src/foundation/process-manager/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/process-manager/index.js')>();
  return {
    ...actual,
    // call-through 真实 PM；仅捕获 ensureRunning outcome 供断言（不改变任何行为）
    createProcessManagerForCLI: vi.fn((deps: Parameters<typeof actual.createProcessManagerForCLI>[0]) => {
      const pm = actual.createProcessManagerForCLI(deps);
      const originalEnsureRunning = pm.ensureRunning.bind(pm);
      pm.ensureRunning = ((...args: Parameters<typeof pm.ensureRunning>) => {
        h.ensureOutcome = originalEnsureRunning(...args);
        return h.ensureOutcome;
      }) as typeof pm.ensureRunning;
      return pm;
    }),
  };
});

vi.mock('../../src/core/contract/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/contract/index.js')>();
  return {
    ...actual,
    // phase 1879 Step B: start 的 ContractSystem 装配归 Assembly 窄 action context
    // （createMotionContractActionContext 内经 createContractSystem 工厂构造）——
    // mock 目标随装配收口从 ContractSystem 类迁到 createContractSystem 工厂。
    // phase 1901 Step B: motion context 注册 summon-verify policy，mock 补 registerCreatePolicy。
    createContractSystem: vi.fn(async () => ({
      registerCreatePolicy: vi.fn(),
      create: async (): Promise<string> => {
        h.counts.contractCreate++;
        return 'onboarding-race';
      },
    })),
  };
});

// phase 1864 Step C（CT-D2）：notify 发送归 Messaging（createClawNotifier）；mock 目标随 owner 迁移。
vi.mock('../../src/foundation/messaging/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/messaging/index.js')>();
  return {
    ...actual,
    createClawNotifier: vi.fn(() => ({
      notify: vi.fn(() => { h.counts.notify++; }),
      notifyAsync: vi.fn(async () => {}),
      notifyIntentAsync: vi.fn(async () => {}),
    })),
  };
});

vi.mock('readline', () => ({
  createInterface: () => ({
    question: (_prompt: string, cb: (answer: string) => void) => cb('auto'),
    close: () => {},
  }),
}));

// phase 1887 Step C: orphan cleanup 走确定性缝（1779 模式）——findProcessesDetailedAsync
// 经 hoisted impl 可控。默认确定性空列表（无 orphan → cleanupOrphans 走 not_needed →
// spawn 继续至 commit 竞争）；call-through 真实 pgrep 会让无 pgrep/受限环境下本用例以
// ProcessOrphanCleanupError（blocked stage=enumerate，fail-closed 不 spawn）误失败。
// race 语义（conflict → join exact winner）不依赖枚举结果；需要真实枚举的用例显式置
// undefined（call-through 真实实现）。
const orphanFind = vi.hoisted(() => ({
  impl: (() => []) as undefined | (() => Array<{ pid: number; command: string }>),
}));
vi.mock('../../src/foundation/process-manager/find.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/process-manager/find.js')>();
  return {
    ...actual,
    findProcessesDetailedAsync: async (...args: Parameters<typeof actual.findProcessesDetailedAsync>) =>
      orphanFind.impl ? orphanFind.impl() : actual.findProcessesDetailedAsync(...args),
  };
});

const fsFactory = (baseDir: string) => createNoFsyncFileSystem(baseDir);
const startDeps = () => ({
  fsFactory,
  rootConfig: {
    isInitialized: () => fs.existsSync(path.join(tmpDir, '.chestnut', 'config.yaml')),
    loadGlobal: vi.fn(),
    saveGlobal: vi.fn(),
    patchPrimary: vi.fn(),
    // Phase 1911 Step D：typed 初始化状态面（本测试治监督/spawn，非 init 协议，
    // mock 保持「config 在 = ready」的旧语义）
    inspectInitialization: () => ({
      state: fs.existsSync(path.join(tmpDir, '.chestnut', 'config.yaml'))
        ? 'ready' as const
        : 'absent' as const,
    }),
    completeInitialization: vi.fn(),
  },
});

let tmpDir: string;
let savedRoot: string | undefined;
let sleeperPid: number | undefined;

function waitForFileContent(filePath: string, needle: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf-8').includes(needle)) {
          resolve();
          return;
        }
      } catch { /* 读取竞态：下一轮重试 */ }
      if (Date.now() > deadline) {
        reject(new Error(`timeout waiting for ${needle} in ${filePath}`));
        return;
      }
      setTimeout(check, WAIT_FOR_DEFAULT_POLL_MS);
    };
    check();
  });
}

beforeEach(() => {
  h.counts = { contractCreate: 0, notify: 0, chat: 0, motionInit: 0 };
  h.ensureOutcome = undefined;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase1282-race-'));
  savedRoot = process.env.CHESTNUT_ROOT;
  process.env.CHESTNUT_ROOT = tmpDir;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  orphanFind.impl = () => [];  // 默认无 orphan
});

afterEach(() => {
  if (sleeperPid !== undefined) {
    try { process.kill(sleeperPid, 'SIGKILL'); } catch { /* already dead */ }
    sleeperPid = undefined;
  }
  if (savedRoot === undefined) delete process.env.CHESTNUT_ROOT;
  else process.env.CHESTNUT_ROOT = savedRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  orphanFind.impl = () => [];  // 恢复默认（确定性空列表）
});

describe('start watchdog winner spawn race (phase 1282)', () => {
  it('Watchdog spawning winner ready 后 CLI join 成功：零二次 spawn、contract/notify/chat 各一次', async () => {
    const { startCommand } = await import('../../src/cli/commands/start.js');
    const { resolveClawDaemonDir, MOTION_CLAW_ID } = await import('../../src/core/claw-topology/index.js');

    const motionDaemonDir = resolveClawDaemonDir(getChestnutRoot(), MOTION_CLAW_ID, createUserMotionAccess('read'));

    // --- Watchdog 侧：真实存活 child + 真实 generation 协议提交 spawning winner ---
    const { audit: winnerAudit } = makeAudit();
    const winnerCtx: ProcessManagerContext = {
      fs: createNoFsyncFileSystem(tmpDir),
      audit: winnerAudit,
    };
    seedOwnerIntent(winnerCtx, motionDaemonDir, 'running');
    const record = newProcessGeneration(winnerCtx, motionDaemonDir);
    prepareGeneration(winnerCtx, record);
    expect(commitSpawning(winnerCtx, record).kind).toBe('committed');

    const sleeper = spawn(process.execPath, ['-e', `setInterval(()=>{},${PROCESS_EXEC_TIMEOUT_MIN_MS})`], {
      detached: true,
      stdio: 'ignore',
    });
    sleeper.unref();
    expect(sleeper.pid).toBeDefined();
    sleeperPid = sleeper.pid!;
    const identity = captureOwnedProcessRef(sleeperPid);
    expect(identity.kind).toBe('captured');
    if (identity.kind !== 'captured') throw new Error('sleeper identity unavailable');
    expect((await writeChildPid(
      winnerCtx,
      record,
      sleeperPid,
      identity.target.startTime,
      identity.value,
    )).kind).toBe('written');

    // --- CLI 侧：真实 PM；winner 尚未 ready，ensureRunning 必走 conflict → join ---
    const ensureSupervision = vi.fn(async () => {});
    const startPromise = startCommand(startDeps(), { ensureSupervision });

    // CLI PM system audit 同步落盘；commit_lost 出现 = CLI 已 conflict 并进入 join 轮询
    const auditFile = path.join(tmpDir, '.chestnut', 'audit.tsv');
    await waitForFileContent(auditFile, PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_COMMIT_LOST, TEST_CLI_PROCESS_TIMEOUT_MS);

    // winner child：写 LLM 身份业务事实（Phase 1927 Step C：先于 ready，随目录迁 active）
    // + ready 事实并 activate（spawning → active）
    expect((await writeBusinessFact(winnerCtx, record, encodeMotionLLMReadyFact({
      generationId: record.generation_id,
      llmIdentity: 'test-gate-identity',
      committedAt: new Date().toISOString(),
    }))).kind).toBe('written');
    expect((await writeReadyFact(
      winnerCtx,
      record,
      sleeperPid,
      identity.target.startTime,
      identity.value,
    )).kind).toBe('written');
    const activation = activateGeneration(winnerCtx, motionDaemonDir, {
      generationId: record.generation_id,
      pid: sleeperPid,
    });
    expect(activation.kind).toBe('activated');

    // --- start 全程不抛：Onboarding contract 正常创建 ---
    await expect(startPromise).resolves.toBeUndefined();

    // ensureRunning outcome：joined exact winner generation（非 already_ready / spawned）
    expect(h.ensureOutcome).toBeDefined();
    await expect(h.ensureOutcome).resolves.toEqual({
      kind: 'joined',
      pid: sleeperPid,
      generationId: record.generation_id,
    });

    // 交互各恰好一次
    expect(h.counts.contractCreate).toBe(1);
    expect(h.counts.notify).toBe(1);
    expect(h.counts.chat).toBe(1);

    // CLI 真实 audit：join 成功落盘、零自有 spawn（未二次 spawn child）
    const auditContent = fs.readFileSync(auditFile, 'utf-8');
    expect(auditContent).toContain(PROCESS_MANAGER_AUDIT_EVENTS.ENSURE_JOINED);
    expect(auditContent).toContain(`generation=${record.generation_id}`);
    expect(auditContent).not.toContain(PROCESS_MANAGER_AUDIT_EVENTS.PROCESS_SPAWNED);
  });

  it('Phase 1927 Step C：winner 无 LLM 身份业务事实（旧 daemon/无身份 winner）→ join 后 fail-closed，不进 contract/chat', async () => {
    const { startCommand } = await import('../../src/cli/commands/start.js');
    const { resolveClawDaemonDir, MOTION_CLAW_ID } = await import('../../src/core/claw-topology/index.js');

    const motionDaemonDir = resolveClawDaemonDir(getChestnutRoot(), MOTION_CLAW_ID, createUserMotionAccess('read'));

    // --- Watchdog 侧：真实存活 child + spawning winner（不写 business.json，
    //     模拟旧 daemon 或早期版本的 watchdog winner）---
    const { audit: winnerAudit } = makeAudit();
    const winnerCtx: ProcessManagerContext = {
      fs: createNoFsyncFileSystem(tmpDir),
      audit: winnerAudit,
    };
    seedOwnerIntent(winnerCtx, motionDaemonDir, 'running');
    const record = newProcessGeneration(winnerCtx, motionDaemonDir);
    prepareGeneration(winnerCtx, record);
    expect(commitSpawning(winnerCtx, record).kind).toBe('committed');

    const sleeper = spawn(process.execPath, ['-e', `setInterval(()=>{},${PROCESS_EXEC_TIMEOUT_MIN_MS})`], {
      detached: true,
      stdio: 'ignore',
    });
    sleeper.unref();
    expect(sleeper.pid).toBeDefined();
    sleeperPid = sleeper.pid!;
    const identity = captureOwnedProcessRef(sleeperPid);
    expect(identity.kind).toBe('captured');
    if (identity.kind !== 'captured') throw new Error('sleeper identity unavailable');
    expect((await writeChildPid(
      winnerCtx,
      record,
      sleeperPid,
      identity.target.startTime,
      identity.value,
    )).kind).toBe('written');

    const ensureSupervision = vi.fn(async () => {});
    const startPromise = startCommand(startDeps(), { ensureSupervision });

    const auditFile = path.join(tmpDir, '.chestnut', 'audit.tsv');
    await waitForFileContent(auditFile, PROCESS_MANAGER_AUDIT_EVENTS.GENERATION_COMMIT_LOST, TEST_CLI_PROCESS_TIMEOUT_MS);

    // winner 只写 ready（无业务事实）并 activate
    expect((await writeReadyFact(
      winnerCtx,
      record,
      sleeperPid,
      identity.target.startTime,
      identity.value,
    )).kind).toBe('written');
    const activation = activateGeneration(winnerCtx, motionDaemonDir, {
      generationId: record.generation_id,
      pid: sleeperPid,
    });
    expect(activation.kind).toBe('activated');

    // join 成功但身份事实缺失 → typed fail-closed（不猜 winner 配置进 chat）
    await expect(startPromise).rejects.toThrow(/chestnut start failed/);
    expect(h.counts.contractCreate).toBe(0);
    expect(h.counts.chat).toBe(0);
  });

  it('Phase 2244 Step C：start 呈现受控 crash 摘要并保留原错误 cause', async () => {
    const { startCommand } = await import('../../src/cli/commands/start.js');
    const terminal = {
      kind: 'crashed' as const,
      reason: 'controlled summary\nfull child stack remains structured evidence',
      recorded_at: new Date().toISOString(),
    };
    const startupError = new WatchdogStartupCrashError('controlled summary', terminal);
    const ensureSupervision = vi.fn(async () => { throw startupError; });

    let failure: unknown;
    try {
      await startCommand(startDeps(), { ensureSupervision });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    const cliError = failure as Error & { cause?: unknown };
    expect(cliError.message).toBe(
      'chestnut start failed: Watchdog crashed during startup: controlled summary. ' +
      'Check watchdog log at .chestnut/watchdog/watchdog.log.',
    );
    expect(cliError.message).not.toContain('full child stack');
    expect(cliError.cause).toBe(startupError);
  });
});
