import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { testClawDaemonDir, testMotionDaemonDir } from '../helpers/daemon-dir.js';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';

const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });
import { ProcessManager } from '../../src/foundation/process-manager/index.js';
import { PROCESS_GENERATION_ENV } from '../../src/foundation/process-manager/generation.js';
import { EXPECTED_LLM_IDENTITY_ENV } from '../../src/daemon/index.js';
import { once } from 'events';
import { EventEmitter } from 'events';

/** Independent bounded waits for mocked process registration and audit observation. */
const PROCESS_HANDLER_WAIT_BUDGET_MS = 10_000;
const AUDIT_CALL_WAIT_BUDGET_MS = 15_000;

// ============================================================================
// Hoisted mock state（供 vi.mock factory 引用，必须 hoisted）
// ============================================================================
const mockState = vi.hoisted(() => {
  // phase 1873 Step B: 常量须在 hoisted 工厂内定义（工厂先于模块级 const 执行）
  const TEST_GENERATION_ID = 'test-generation-id';
  const mockAuditWrite = vi.fn();
  const mockSnapshotCommit = vi.fn().mockResolvedValue({ ok: true });
  const mockRuntime = {
    initialize: vi.fn().mockResolvedValue(undefined),
    resumeContractIfPaused: vi.fn().mockResolvedValue(undefined),
  };
  const mockStreamWriter = { open: vi.fn(), write: vi.fn(), close: vi.fn() };
  const mockHeartbeat = { isDue: vi.fn(() => false), fire: vi.fn() };
  const mockAssemble = vi.fn();
  const mockSessionObservation = {
    observedAt: '2026-11-27T00:00:00.000Z',
    work: 'quiesced' as const,
    pending: [],
    owners: [],
    resources: [],
    failures: [],
  };
  const mockDispose = vi.fn().mockResolvedValue({ ...mockSessionObservation, kind: 'complete' as const });
  const mockRequestDispose = vi.fn(() => ({
    snapshot: () => mockSessionObservation,
    completion: Promise.resolve(mockSessionObservation),
  }));
  const mockCaptureCurrentProcessIdentity = vi.fn(() => ({
    kind: 'captured',
    target: { pid: process.pid, startTime: 'Tue Nov 10 13:27:59 2026' },
    evidence: { version: 1, atMs: 0, facts: [] },
  }));
  // phase 1873 Step E: 三句柄 dispose 断言面（preAssemble createSystemAudit / 主 auditWriter）
  const mockPreAssembleDispose = vi.fn();
  const mockMainAuditDispose = vi.fn(() => ({ observations: [] }));
  // phase 1873 Step D: 共享 PM mock（装配交付实例默认引用；断言 dispose/retire 收束面）。
  const mockProcessManager = {
    activateChildGeneration: vi.fn().mockResolvedValue({ kind: 'activated', record: { generation_id: TEST_GENERATION_ID } }),
    retireGeneration: vi.fn().mockReturnValue({ kind: 'retired' }),
  };

  let stopFn: (() => void) | null = null;
  const mockStartDaemonLoop = vi.fn(() => {
    let resolve: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    stopFn = () => resolve();
    const observation = {
      observedAt: '2026-11-27T00:00:00.000Z',
      work: 'quiesced' as const,
      pending: [],
      failures: [],
      recoveryRefs: [],
    };
    return {
      promise,
      stop: stopFn,
      requestStop: vi.fn(() => {
        stopFn?.();
        return { snapshot: () => observation, completion: Promise.resolve(observation) };
      }),
    };
  });

  const processHandlers: Record<string, Function[]> = {};

  return {
    TEST_GENERATION_ID,
    mockAuditWrite,
    mockSnapshotCommit,
    mockRuntime,
    mockStreamWriter,
    mockHeartbeat,
    mockAssemble,
    mockDispose,
    mockRequestDispose,
    mockCaptureCurrentProcessIdentity,
    mockPreAssembleDispose,
    mockMainAuditDispose,
    mockProcessManager,
    mockStartDaemonLoop,
    get stopFn() { return stopFn; },
    set stopFn(v) { stopFn = v; },
    processHandlers,
  };
});



// EventEmitter for deterministic mock call detection (phase 779 Step C/D)
// Created at module level (after imports) to avoid vi.hoisted TDZ issues.
const mockStartDaemonLoopCallEvent = new EventEmitter();
const mockProcessOnEvent = new EventEmitter();       // NEW (phase 790)
const mockAuditEvent = new EventEmitter();           // NEW (phase 790)

// ============================================================================
// Module mocks（Step 1 D3 6 层映射）
// ============================================================================

vi.mock('../../src/daemon/daemon-loop.js', () => ({
  startDaemonLoop: mockState.mockStartDaemonLoop,
}));

vi.mock('../../src/core/contract/manager.js', () => {
  const ContractSystem = vi.fn().mockImplementation(() => ({
    createSubmitSubtaskTool: vi.fn(() => ({ name: 'submit_subtask', profiles: ['full'] })),
  }));
  return {
    ContractSystem,
    createContractSystem: vi.fn((deps: any) => new (ContractSystem as any)(deps)),
  };
});

vi.mock('../../src/foundation/audit/index.js', async (importOriginal) => ({
  // phase 1873 Step K: 部分 mock——barrel 其他导出（AUDIT_SNAPSHOT_IGNORE /
  // readLastAuditEvent）经 daemon 模块图被消费。
  ...(await importOriginal<typeof import('../../src/foundation/audit/index.js')>()),
  AUDIT_FILE: 'audit.tsv',
  createSystemAudit: vi.fn(() => ({
    write: mockState.mockAuditWrite,
    preview: vi.fn((s: string) => s),
    message: vi.fn((s: string) => s),
    summary: vi.fn((s: string) => s),
    // phase 1873 Step E: preAssembleAudit 成功路径 dispose 断言面
    dispose: mockState.mockPreAssembleDispose,
  })),
}));

vi.mock('../../src/foundation/claw-identity/instance-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/instance-paths.js')>();
  return {
    ...actual,
    getChestnutRoot: vi.fn(() => '/tmp/test-root'),
    getClawDir: vi.fn((name: string) => `/tmp/test-root/claws/${name}`),
    getNamedSubrootDir: vi.fn((name: string) => `/tmp/test-root/${name}`),
    getClawConfigPath: vi.fn((name: string) => `/tmp/test-root/claws/${name}/config.yaml`),
    resolveAgentDir: vi.fn((id: string) => id === 'motion' ? '/tmp/test-root/motion' : `/tmp/test-root/claws/${id}`),
  };
});
vi.mock('../../src/assembly/config/config-load.js', async () => ({
  loadGlobalConfig: vi.fn(() => ({})),
  isInitialized: vi.fn(),
  saveGlobalConfig: vi.fn(),
  loadClawConfig: vi.fn(() => ({})),
  patchGlobalConfigPrimary: vi.fn(),
  saveClawConfig: vi.fn(),
  clawExists: vi.fn(() => true),
}));
vi.mock('../../src/core/llm-configuration/index.js', async () => ({
  resolveLLMConfig: vi.fn(),
  snapshotLLMConfig: vi.fn(() => ({
    identity: 'test-llm-identity', operationalIdentity: 'test-llm-identity',
  })),
  llmConfigIdentity: vi.fn(() => 'test-llm-identity'),
}));

vi.mock('../../src/foundation/process-exec/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/foundation/process-exec/index.js')>()),
  captureCurrentProcessRef: mockState.mockCaptureCurrentProcessIdentity,
}));

// node 内置 mock
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    writeFileSync: vi.fn(),
    readFileSync: vi.fn((path: string) => {
      if (path.endsWith('AGENTS.md')) return 'test-prompt-content';
      if (path.endsWith('pid')) return String(process.pid);
      if (path.endsWith('llm-request-blocked-state.json') || path.endsWith('context-blocked-state.json')) {
        const err = new Error(`ENOENT: no such file or directory, open '${path}'`);
        (err as NodeJS.ErrnoException).code = 'ENOENT';
        throw err;
      }
      throw new Error(`unexpected readFileSync: ${path}`);
    }),
    unlinkSync: vi.fn(),
    readdirSync: vi.fn(() => []),  // heartbeat 清理空列表
    mkdirSync: vi.fn(),
  };
});

class ProcessExitError extends Error {
  constructor(public code: number | undefined) { super(`process.exit(${code})`); }
}

// ============================================================================
// process spy lifecycle helpers（β 治本 / phase 785 Step A）
//   - spy 归 describe 拥有 / beforeEach 重建 / afterEach restoreAllMocks 清除
//   - module-level 不持 vi.spyOn 句柄 / 0 跨 file 污染
// ============================================================================
function installProcessSpies(): void {
  vi.spyOn(process, 'on').mockImplementation((event: string, handler: (...args: unknown[]) => void) => {
    if (!mockState.processHandlers[event]) mockState.processHandlers[event] = [];
    mockState.processHandlers[event].push(handler);
    mockProcessOnEvent.emit('register', event);          // NEW (phase 790)
    return process;
  });

  vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null | undefined) => {
    throw new ProcessExitError(typeof code === 'number' ? code : undefined);
  });

  // 保护 mockStartDaemonLoop 不受 restoreAllMocks 影响（vi.fn mockRestore 会还原为 hoisted 原始实现）
  mockState.mockStartDaemonLoop.mockImplementation((options: any) => {
    let resolve: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    mockState.stopFn = () => resolve();
    mockStartDaemonLoopCallEvent.emit('call', options);
    const observation = {
      observedAt: '2026-11-27T00:00:00.000Z',
      work: 'quiesced' as const,
      pending: [],
      failures: [],
      recoveryRefs: [],
    };
    return {
      promise,
      stop: mockState.stopFn,
      requestStop: vi.fn(() => {
        mockState.stopFn?.();
        return { snapshot: () => observation, completion: Promise.resolve(observation) };
      }),
    };
  });

  // NEW (phase 790): mockAuditWrite emit 副 channel
  mockState.mockAuditWrite.mockImplementation((firstArg: string, ...rest: unknown[]) => {
    mockAuditEvent.emit('write', firstArg, ...rest);
    return { kind: 'durable' };
  });
}

// ============================================================================
// Helpers
// ============================================================================
const TEST_GENERATION_ID = mockState.TEST_GENERATION_ID;
// phase 1873 Step C: 装配交付的 EventLoop（daemon 只驱动同一实例）
const mockEventLoop = { run: vi.fn().mockResolvedValue(undefined), abort: vi.fn() };

function makeMockInstances(overrides?: Partial<any>) {
  return {
    clawId: 'test',
    runtime: mockState.mockRuntime,
    eventLoop: mockEventLoop,
    streamWriter: mockState.mockStreamWriter,
    snapshot: { commit: mockState.mockSnapshotCommit },
    auditWriter: { write: mockState.mockAuditWrite, disposeWithOutcome: mockState.mockMainAuditDispose },
    heartbeat: mockState.mockHeartbeat,
    // phase 1873 Step B/D: 协议归 PM capability；Step D 收束断言用共享 mock。
    processManager: mockState.mockProcessManager,
    requestDispose: mockState.mockRequestDispose,
    dispose: mockState.mockDispose,
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubEnv(PROCESS_GENERATION_ENV, TEST_GENERATION_ID);
  vi.stubEnv(EXPECTED_LLM_IDENTITY_ENV, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function waitForProcessOn(event: string, timeoutMs = PROCESS_HANDLER_WAIT_BUDGET_MS): Promise<Function> {
  const existing = mockState.processHandlers[event]?.[0];
  if (existing) return existing;
  return new Promise<Function>((resolve, reject) => {
    const timer = setTimeout(() => {
      mockProcessOnEvent.off('register', onRegister);
      reject(new Error(`waitForProcessOn timeout: ${event}`));
    }, timeoutMs);
    const onRegister = (registeredEvent: string) => {
      if (registeredEvent === event) {
        clearTimeout(timer);
        mockProcessOnEvent.off('register', onRegister);
        resolve(mockState.processHandlers[event][0]);
      }
    };
    mockProcessOnEvent.on('register', onRegister);
  });
}

async function waitForAuditCall(eventName: string, timeoutMs = AUDIT_CALL_WAIT_BUDGET_MS): Promise<readonly unknown[]> {
  const existing = mockState.mockAuditWrite.mock.calls.find((c: unknown[]) => c[0] === eventName);
  if (existing) return existing;
  return new Promise<readonly unknown[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      mockAuditEvent.off('write', onWrite);
      reject(new Error(`waitForAuditCall timeout: ${eventName}`));
    }, timeoutMs);
    const onWrite = (firstArg: string, ...rest: unknown[]) => {
      if (firstArg === eventName) {
        clearTimeout(timer);
        mockAuditEvent.off('write', onWrite);
        resolve([firstArg, ...rest]);
      }
    };
    mockAuditEvent.on('write', onWrite);
  });
}

// ============================================================================
// Tests
// ============================================================================
import { createDaemonCommand, _resetDaemonSignalHandlers } from '../../src/daemon/daemon.js';
import { AssemblyConstructionError } from '../../src/assembly/index.js';

const mockShimStandDown = vi.hoisted(() => vi.fn());
const daemonCommand = createDaemonCommand({
  fsFactory,
  rootConfig: { loadGlobal: () => ({} as any), loadClaw: () => ({} as any) },
  assemble: mockState.mockAssemble,
  // Phase 2280 E05: admission is mandatory; these tests focus on the daemon
  // command body, so the arrival capability is a registered stub.
  childAdmission: {
    register: vi.fn(async () => ({
      kind: 'registered' as const,
      generationId: 'test-generation-id',
      identityDigest: 'test-digest',
      evidenceId: 'test-arrival',
    })),
  },
  // phase 1873 Step F: 内层 handler 就绪后 shim 让位（entry 注入；断言接线）
  shimStandDown: mockShimStandDown,
  auditEvents: {
    assembleFailed: 'assemble_failed',
    preRuntimeFailed: 'daemon_pre_runtime_failed',
    daemonStart: 'daemon_start',
    daemonCrash: 'daemon_crash',
  },
});

describe('daemonCommand - A4a startup success', () => {
  beforeEach(() => {
    _resetDaemonSignalHandlers();  // phase 251: clear module-level sigtermHandler/sigintHandler/uncaughtHandler/unhandledRejectionHandler refs so test #N's installation isn't seeing test #N-1's stale handler closure
    mockProcessOnEvent.removeAllListeners();
    mockAuditEvent.removeAllListeners();
    vi.clearAllMocks();
    mockState.mockPreAssembleDispose.mockClear();
    mockState.mockMainAuditDispose.mockClear();
    Object.keys(mockState.processHandlers).forEach(k => delete mockState.processHandlers[k]);
    installProcessSpies();
    mockState.mockSnapshotCommit.mockResolvedValue({ ok: true });
    // phase 1873 Step D: restoreAllMocks 会清掉共享 vi.fn 实现 → 每轮重装 PM capability
    // （与 mockStartDaemonLoop 的既有保护模式同型）。
    mockState.mockProcessManager.activateChildGeneration.mockResolvedValue({
      kind: 'activated',
      record: { generation_id: TEST_GENERATION_ID },
    });
    mockState.mockProcessManager.retireGeneration.mockReturnValue({ kind: 'retired' });
  });

  afterEach(() => {
    if (mockState.stopFn) mockState.stopFn();
    mockState.stopFn = null;
    vi.restoreAllMocks();
  });

  it('claw: assemble 成功 → daemon_start audit + snapshot.commit 被调', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));

    // 触发：daemonCommand 启动后立即被 startDaemonLoop 阻塞在 await promise
    // 通过 stopFn 释放 promise 让 daemonCommand 返回
    const cmdPromise = daemonCommand('test-claw');

    // Wait for mockStartDaemonLoop call event instead of fragile flushMicrotasks (phase 779 Step C)
    const [loopCallOptions] = await once(mockStartDaemonLoopCallEvent, 'call');
    const loopCallOptionsCaptured = loopCallOptions as {
      eventLoop?: unknown;
      heartbeatIdentity?: { generationId: string; startTime: string };
    };
    if (mockState.stopFn) mockState.stopFn();
    await cmdPromise.catch(() => { /* silent: expected-failure */ });  // 忽略 process.exit 抛错（若有）

    // 断言
    expect(mockState.mockAssemble).toHaveBeenCalledWith(expect.objectContaining({
      identity: 'claw',
      clawId: 'test-claw',
    }));
    expect(mockState.mockRuntime.initialize).toHaveBeenCalled();
    // phase 1873 Step C: daemon 把装配交付的 eventLoop 原样传入驱动循环（只驱动、不构造）
    expect(loopCallOptionsCaptured.eventLoop).toBe(mockEventLoop);
    // Phase 2153 B2：heartbeat 与 activation 复用同一次 capture 的 generation/startTime。
    expect(loopCallOptionsCaptured.heartbeatIdentity).toEqual({
      generationId: TEST_GENERATION_ID,
      startTime: 'Tue Nov 10 13:27:59 2026',
    });
    const activationInput = mockState.mockProcessManager.activateChildGeneration.mock.calls[0][1];
    expect(activationInput.generationId).toBe(loopCallOptionsCaptured.heartbeatIdentity?.generationId);
    expect(activationInput.startTime).toBe(loopCallOptionsCaptured.heartbeatIdentity?.startTime);
    expect(mockState.mockCaptureCurrentProcessIdentity).toHaveBeenCalledTimes(1);
    // phase 1873 Step F: 内层 graceful handler 就绪后 shim 已让位
    expect(mockShimStandDown).toHaveBeenCalled();
    // phase 1873 Step E: 装配完成、职责段结束 → preAssembleAudit 成功路径 dispose
    expect(mockState.mockPreAssembleDispose).toHaveBeenCalled();
    expect(mockState.mockAuditWrite).toHaveBeenCalledWith('daemon_start', expect.stringContaining('sha256:'));
    expect(mockState.mockSnapshotCommit).toHaveBeenCalled();
  });

  it('motion: assemble 成功 + identity=motion + onInboxMessages undefined (phase411)', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'motion' }));

    const started = once(mockStartDaemonLoopCallEvent, 'call');
    const running = daemonCommand('motion');
    try {
      await Promise.race([
        started,
        running.then(() => { throw new Error('daemon ended before loop started'); }),
      ]);
    } finally {
      if (mockState.stopFn) mockState.stopFn();
    }
    await running;

    // 断言：motion 身份分支
    expect(mockState.mockAssemble).toHaveBeenCalledWith(expect.objectContaining({
      identity: 'motion',
    }));

    // phase411: onInboxMessages 已移除（review_request 由 ContractSystem.contract_completed 事件驱动）
    expect(mockState.mockStartDaemonLoop).toHaveBeenCalledWith(expect.objectContaining({
      label: '[motion daemon]',
      motion: expect.objectContaining({ heartbeat: expect.anything() }),
    }));

    // Phase 1927 Step C：motion activation 携带 LLM 身份业务事实（generation 身份 + 身份摘要）
    const activationInput = mockState.mockProcessManager.activateChildGeneration.mock.calls[0][1];
    expect(typeof activationInput.businessFact).toBe('string');
    const fact = JSON.parse(activationInput.businessFact as string) as Record<string, unknown>;
    expect(fact['generationId']).toBe(TEST_GENERATION_ID);
    expect(fact['llmIdentity']).toBe('test-llm-identity');
    expect(typeof fact['committedAt']).toBe('string');

    // Phase 2153 B2：daemon owner → Assembly capability 的唯一字段名适配点。
    const protocol = mockState.mockAssemble.mock.calls[0][0].executorDaemonProtocol;
    const heartbeatFs = {
      readSync: vi.fn()
        .mockReturnValueOnce(JSON.stringify({
          schema_version: 2,
          ts: 1234,
          pid: 5150,
          generation_id: TEST_GENERATION_ID,
          start_time: 'Tue Nov 10 13:27:59 2026',
        }))
        .mockReturnValueOnce(JSON.stringify({ schema_version: 1, ts: 1234, pid: 5150 })),
    };
    expect(protocol.readHeartbeat(heartbeatFs)).toEqual({
      kind: 'ok',
      ts: 1234,
      pid: 5150,
      generationId: TEST_GENERATION_ID,
      startTime: 'Tue Nov 10 13:27:59 2026',
    });
    expect(protocol.readHeartbeat(heartbeatFs)).toEqual({
      kind: 'corrupt',
      reason: 'legacy schema_version=1',
    });
  });

  it('Phase 1927 Step C：claw 不发布 LLM 身份业务事实（motion 专属协议）', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));

    const cmdPromise = daemonCommand('test-claw');
    await once(mockStartDaemonLoopCallEvent, 'call');
    if (mockState.stopFn) mockState.stopFn();
    await cmdPromise.catch(() => { /* silent: expected-failure */ });

    const activationInput = mockState.mockProcessManager.activateChildGeneration.mock.calls[0][1];
    expect(activationInput.businessFact).toBeUndefined();
  });

  it('Phase 2145：identity unknown 保留证据审计，activation 不伪造 startTime', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));
    mockState.mockCaptureCurrentProcessIdentity.mockReturnValueOnce({
      kind: 'unknown',
      reason: 'query_failed',
      evidence: { version: 1, atMs: 1, facts: ['raw-probe-evidence'] },
    } as any);

    const running = daemonCommand('test-claw');
    await once(mockStartDaemonLoopCallEvent, 'call');
    if (mockState.stopFn) mockState.stopFn();
    await running;

    const activationInput = mockState.mockProcessManager.activateChildGeneration.mock.calls[0][1];
    expect(activationInput.startTime).toBeUndefined();
    const loopOptions = mockState.mockStartDaemonLoop.mock.calls[0][0];
    expect(loopOptions.heartbeatIdentity).toBeUndefined();
    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'daemon_process_identity_unknown',
      'kind=unknown',
      'reason=query_failed',
      expect.stringContaining('raw-probe-evidence'),
    );
  });
});


describe('daemonCommand - A4a startup failure', () => {
  beforeEach(() => {
    _resetDaemonSignalHandlers();  // phase 251: clear module-level sigtermHandler/sigintHandler/uncaughtHandler/unhandledRejectionHandler refs so test #N's installation isn't seeing test #N-1's stale handler closure
    mockProcessOnEvent.removeAllListeners();
    mockAuditEvent.removeAllListeners();
    vi.clearAllMocks();
    mockState.mockPreAssembleDispose.mockClear();
    mockState.mockMainAuditDispose.mockClear();
    Object.keys(mockState.processHandlers).forEach(k => delete mockState.processHandlers[k]);
    installProcessSpies();
    mockState.mockSnapshotCommit.mockResolvedValue({ ok: true });
    // phase 1873 Step D: restoreAllMocks 会清掉共享 vi.fn 实现 → 每轮重装 PM capability
    mockState.mockProcessManager.activateChildGeneration.mockResolvedValue({
      kind: 'activated',
      record: { generation_id: TEST_GENERATION_ID },
    });
    mockState.mockProcessManager.retireGeneration.mockReturnValue({ kind: 'retired' });
    mockState.mockRuntime.initialize.mockResolvedValue(undefined);
    mockState.mockRuntime.resumeContractIfPaused.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('motion: 显式 expected LLM 身份不匹配 → 装配前拒绝', async () => {
    vi.stubEnv(EXPECTED_LLM_IDENTITY_ENV, 'phase2087-mismatch');

    await expect(daemonCommand('motion')).rejects.toThrow('process.exit(1)');

    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'daemon_pre_runtime_failed',
      'stage=llm_identity',
      'phase=preconstruct',
      expect.stringContaining('reason='),
    );
    expect(mockState.mockAssemble).not.toHaveBeenCalled();
    expect(mockState.mockStartDaemonLoop).not.toHaveBeenCalled();
  });

  it('it #4: assemble 任意 error（不按错误名分支）→ audit module=pre_assemble + exit 1', async () => {
    // Phase 1239: Assembly 兼容 lock 冲突错误类型已清退；daemon 不按错误名分支，
    // 任意 pre-assemble error 统一写 assemble_failed。自定义 name 证明无名称分支。
    const arbitraryErr = new Error('mock assemble crash');
    arbitraryErr.name = 'TotallyUnrelatedError';
    mockState.mockAssemble.mockRejectedValue(arbitraryErr);

    await expect(daemonCommand('test-claw')).rejects.toThrow('process.exit(1)');

    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'assemble_failed',
      'module=pre_assemble',
      'phase=preconstruct',
      expect.stringMatching(/reason=.*mock assemble crash/),
    );
  });

  it('Phase 2257 K: assemble 构造失败在退出前留存 cleanup 快照且不等待 active work', async () => {
    const cause = new Error('partial assembly boom');
    const cleanupObservation = {
      observedAt: '2026-11-27T00:00:00.000Z',
      work: 'active' as const,
      pending: ['cron:job-1'],
      owners: [{
        owner: 'cron',
        phase: 'request',
        observedAt: '2026-11-27T00:00:00.000Z',
        work: 'active' as const,
        pending: ['cron:job-1'],
        failures: [],
        recoveryRefs: [],
      }],
      resources: [{ resource: 'llm', state: 'held' as const }],
      failures: [],
    };
    const cleanup = {
      snapshot: vi.fn(() => cleanupObservation),
      // Deliberately never settles: daemon must not wait for it before exit.
      completion: new Promise<never>(() => {}),
    };
    mockState.mockAssemble.mockRejectedValue(new AssemblyConstructionError(cause, cleanup));

    await expect(daemonCommand('test-claw')).rejects.toThrow('process.exit(1)');

    expect(cleanup.snapshot).toHaveBeenCalledTimes(1);
    const call = mockState.mockAuditWrite.mock.calls.find(columns => columns[0] === 'assemble_failed');
    expect(call).toBeDefined();
    expect(call).toContain('cause=partial assembly boom');
    const cleanupColumn = call?.find(column => typeof column === 'string' && column.startsWith('cleanup='));
    expect(JSON.parse(String(cleanupColumn).slice('cleanup='.length))).toEqual(cleanupObservation);
    expect(mockState.mockPreAssembleDispose).toHaveBeenCalled();
  });

  it('it #4b: activation capability 失败（stop_intent 类）→ audit + exit 1（phase 1873 Step B：协议归 PM）', async () => {
    // 协议细节（stop intent → retire）归 PM 面测试（tests/foundation/process-manager/activation.test.ts）；
    // daemon 侧断言 = 消费 failed outcome → 同一审计列 + 退出。
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({
      clawId: 'test-claw',
      processManager: {
        activateChildGeneration: vi.fn().mockResolvedValue({
          kind: 'failed',
          stage: 'stop_intent',
          reason: 'stop intent recorded before activation',
        }),
        retireGeneration: vi.fn().mockReturnValue({ kind: 'retired' }),
      },
    }));

    await expect(daemonCommand('test-claw')).rejects.toThrow('process.exit(1)');

    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'daemon_pre_runtime_failed',
      'stage=generation_activation',
      'phase=post_assemble',
      expect.stringMatching(/reason=.*stop intent/),
    );
  });

  it('it #5: runtime.initialize 失败 → assemble_failed audit + dispose + retire + exit 1（phase 1873 Step D）', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));
    mockState.mockRuntime.initialize.mockRejectedValue(new Error('init failed'));

    await expect(daemonCommand('test-claw')).rejects.toThrow('process.exit(1)');

    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'daemon_pre_runtime_failed',
      'stage=runtime',
      'phase=post_assemble_init',
      expect.stringContaining('reason=init failed'),
    );
    // Step D：已提交装配的失败先收束 session，再由 exit 输入退出（无活进程 retire）
    expect(mockState.mockDispose).toHaveBeenCalledWith(expect.stringContaining('post_assemble_failure'));
    expect(mockState.mockProcessManager.retireGeneration).not.toHaveBeenCalled();
  });

  it('phase 1873 Step D: generation activation 失败 → dispose（无 retire，record 未建立）+ exit 1', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({
      clawId: 'test-claw',
      processManager: {
        activateChildGeneration: vi.fn().mockResolvedValue({
          kind: 'failed',
          stage: 'spawning_not_found',
          reason: 'spawning generation not found: none',
        }),
        retireGeneration: vi.fn().mockReturnValue({ kind: 'retired' }),
      },
    }));

    await expect(daemonCommand('test-claw')).rejects.toThrow('process.exit(1)');

    expect(mockState.mockDispose).toHaveBeenCalledWith(expect.stringContaining('post_assemble_failure'));
    expect(mockState.mockProcessManager.retireGeneration).not.toHaveBeenCalled();
  });

  it('Phase 2257 J: post-assemble dispose 次生失败进入关闭摘要 + 退出不被阻断', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));
    mockState.mockRuntime.initialize.mockRejectedValue(new Error('init failed'));
    mockState.mockDispose.mockRejectedValueOnce(new Error('dispose boom'));

    await expect(daemonCommand('test-claw')).rejects.toThrow('process.exit(1)');

    const finalCall = mockState.mockAuditWrite.mock.calls.find(call => call[0] === 'daemon_shutdown_final_observation');
    expect(finalCall).toBeDefined();
    const summaryColumn = finalCall?.find(col => typeof col === 'string' && col.startsWith('summary='));
    const summary = JSON.parse(String(summaryColumn).slice('summary='.length));
    expect(summary.firstCause).toBe('post_assemble_failure:runtime');
    expect(summary.failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'post_assemble:runtime', error: 'init failed' }),
      expect.objectContaining({ stage: 'session:dispose', error: 'dispose boom' }),
    ]));
    expect(summary.session.kind).toBe('blocked');
  });

  it('Phase 2145：host-exit 安装失败走 post-assemble dispose/retire/audit 收束', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));
    vi.mocked(process.on).mockImplementation(((event: string) => {
      if (event === 'SIGTERM') throw new Error('host signal unavailable');
      return process;
    }) as typeof process.on);

    await expect(daemonCommand('test-claw')).rejects.toThrow('process.exit(1)');

    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'daemon_pre_runtime_failed',
      'stage=host_exit_subscription',
      'phase=post_assemble_init',
      expect.stringContaining('host signal unavailable'),
    );
    expect(mockState.mockDispose).toHaveBeenCalledWith('post_assemble_failure:host_exit_subscription');
    expect(mockState.mockProcessManager.retireGeneration).not.toHaveBeenCalled();
  });

  it('it #6: snapshot.commit uncategorized → snapshot_commit_uncategorized audit', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));
    mockState.mockSnapshotCommit.mockResolvedValue({
      ok: false,
      error: { kind: 'uncategorized', exitCode: 128, stderr: 'test-stderr' },
    });

    const cmdPromise = daemonCommand('test-claw');
    await waitForAuditCall('snapshot_commit_uncategorized');
    if (mockState.stopFn) mockState.stopFn();
    await cmdPromise.catch(() => { /* silent: expected-failure */ });

    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'snapshot_commit_uncategorized',
      'context=daemon-start',
      'exitCode=128',
    );
  });

  it('it #7: snapshot.commit rejects → snapshot_commit_failed audit', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));
    mockState.mockSnapshotCommit.mockRejectedValue(new Error('git not found'));

    const cmdPromise = daemonCommand('test-claw');
    await waitForAuditCall('snapshot_commit_failed');
    if (mockState.stopFn) mockState.stopFn();
    await cmdPromise.catch(() => { /* silent: expected-failure */ });

    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'snapshot_commit_failed',
      'context=daemon-start',
      expect.stringContaining('reason=git not found'),
    );
  });
});


describe('daemonCommand - A4d shutdown signal', () => {
  beforeEach(() => {
    _resetDaemonSignalHandlers();  // phase 251: clear module-level sigtermHandler/sigintHandler/uncaughtHandler/unhandledRejectionHandler refs so test #N's installation isn't seeing test #N-1's stale handler closure
    mockProcessOnEvent.removeAllListeners();
    mockAuditEvent.removeAllListeners();
    vi.clearAllMocks();
    mockState.mockPreAssembleDispose.mockClear();
    mockState.mockMainAuditDispose.mockClear();
    Object.keys(mockState.processHandlers).forEach(k => delete mockState.processHandlers[k]);
    installProcessSpies();
    mockState.mockSnapshotCommit.mockResolvedValue({ ok: true });
    // phase 1873 Step D: restoreAllMocks 会清掉共享 vi.fn 实现 → 每轮重装 PM capability
    mockState.mockProcessManager.activateChildGeneration.mockResolvedValue({
      kind: 'activated',
      record: { generation_id: TEST_GENERATION_ID },
    });
    mockState.mockProcessManager.retireGeneration.mockReturnValue({ kind: 'retired' });
    mockState.mockRuntime.initialize.mockResolvedValue(undefined);
    mockState.mockRuntime.resumeContractIfPaused.mockResolvedValue(undefined);
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));
    mockState.mockDispose.mockResolvedValue({
      observedAt: '2026-11-27T00:00:00.000Z',
      work: 'quiesced',
      pending: [],
      owners: [],
      resources: [],
      failures: [],
      kind: 'complete',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('it #8: SIGTERM → shutdown → session dispose + retire generation + exit 0', async () => {
    const instances = makeMockInstances({ clawId: 'test-claw' });
    mockState.mockAssemble.mockResolvedValue(instances);
    const cmdPromise = daemonCommand('test-claw');
    const sigtermHandler = await waitForProcessOn('SIGTERM');

    // subscribeHostExit owns the listener Promise; assert the async shutdown effects
    // instead of expecting the host notification wrapper itself to reject.
    sigtermHandler!();
    await vi.waitFor(() => {
      expect(mockState.mockDispose).toHaveBeenCalledWith('SIGTERM');
      expect(process.exit).toHaveBeenCalledWith(0);
    });

    expect(instances.processManager.retireGeneration).not.toHaveBeenCalled();
    // phase 1873 Step E: exit(0) 前主 auditWriter flush（dispose）
    expect(mockState.mockMainAuditDispose).toHaveBeenCalled();

    await cmdPromise.catch(() => { /* silent: expected-failure */ });
  });

  it('it #9: SIGINT → shutdown → session dispose + exit 0', async () => {
    const cmdPromise = daemonCommand('test-claw');
    const sigintHandler = await waitForProcessOn('SIGINT');

    sigintHandler!();
    await vi.waitFor(() => {
      expect(mockState.mockDispose).toHaveBeenCalledWith('SIGINT');
      expect(process.exit).toHaveBeenCalledWith(0);
    });


    await cmdPromise.catch(() => { /* silent: expected-failure */ });
  });
});


describe('daemonCommand - A4d crash handler', () => {
  beforeEach(() => {
    _resetDaemonSignalHandlers();  // phase 251: clear module-level sigtermHandler/sigintHandler/uncaughtHandler/unhandledRejectionHandler refs so test #N's installation isn't seeing test #N-1's stale handler closure
    mockProcessOnEvent.removeAllListeners();
    mockAuditEvent.removeAllListeners();
    vi.clearAllMocks();
    mockState.mockPreAssembleDispose.mockClear();
    mockState.mockMainAuditDispose.mockClear();
    Object.keys(mockState.processHandlers).forEach(k => delete mockState.processHandlers[k]);
    installProcessSpies();
    mockState.mockSnapshotCommit.mockResolvedValue({ ok: true });
    // phase 1873 Step D: restoreAllMocks 会清掉共享 vi.fn 实现 → 每轮重装 PM capability
    mockState.mockProcessManager.activateChildGeneration.mockResolvedValue({
      kind: 'activated',
      record: { generation_id: TEST_GENERATION_ID },
    });
    mockState.mockProcessManager.retireGeneration.mockReturnValue({ kind: 'retired' });
    mockState.mockRuntime.initialize.mockResolvedValue(undefined);
    mockState.mockRuntime.resumeContractIfPaused.mockResolvedValue(undefined);
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('it #10: uncaughtException → daemon_crash audit + exit 1', async () => {
    const cmdPromise = daemonCommand('test-claw');
    const handler = await waitForProcessOn('uncaughtException');

    const testErr = new Error('test uncaught');
    testErr.stack = 'mock-stack';

    // phase 517 B2: handler 现在异步走 gracefulShutdown → .finally(process.exit)
    // process.exit mocked-throws、最终 rejected promise
    await expect(handler!(testErr)).rejects.toThrow('process.exit(1)');

    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'daemon_crash',
      expect.stringMatching(/^error=test uncaught\nmock-stack/),
    );

    if (mockState.stopFn) mockState.stopFn();
    await cmdPromise.catch(() => { /* silent: expected-failure */ });
  });

  it('it #11: unhandledRejection → daemon_crash audit + exit 1', async () => {
    const cmdPromise = daemonCommand('test-claw');
    const handler = await waitForProcessOn('unhandledRejection');

    // phase 517 B2: 同 #10 — 异步 graceful shutdown 后 process.exit
    await expect(handler!('reject reason string')).rejects.toThrow('process.exit(1)');

    expect(mockState.mockAuditWrite).toHaveBeenCalledWith(
      'daemon_crash',
      'error=reject reason string',
    );

    if (mockState.stopFn) mockState.stopFn();
    await cmdPromise.catch(() => { /* silent: expected-failure */ });
  });
});


describe('daemonCommand - review_request dispatch (phase184)', () => {
  beforeEach(() => {
    _resetDaemonSignalHandlers();  // phase 251: clear module-level sigtermHandler/sigintHandler/uncaughtHandler/unhandledRejectionHandler refs so test #N's installation isn't seeing test #N-1's stale handler closure
    mockProcessOnEvent.removeAllListeners();
    mockAuditEvent.removeAllListeners();
    vi.clearAllMocks();
    mockState.mockPreAssembleDispose.mockClear();
    mockState.mockMainAuditDispose.mockClear();
    Object.keys(mockState.processHandlers).forEach(k => delete mockState.processHandlers[k]);
    installProcessSpies();
    mockState.mockSnapshotCommit.mockResolvedValue({ ok: true });
    // phase 1873 Step D: restoreAllMocks 会清掉共享 vi.fn 实现 → 每轮重装 PM capability
    mockState.mockProcessManager.activateChildGeneration.mockResolvedValue({
      kind: 'activated',
      record: { generation_id: TEST_GENERATION_ID },
    });
    mockState.mockProcessManager.retireGeneration.mockReturnValue({ kind: 'retired' });
    mockState.mockRuntime.initialize.mockResolvedValue(undefined);
    mockState.mockRuntime.resumeContractIfPaused.mockResolvedValue(undefined);
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'motion' }));
  });

  afterEach(() => {
    if (mockState.stopFn) mockState.stopFn();
    mockState.stopFn = null;
    vi.restoreAllMocks();
  });

  it('phase411: onInboxMessages 始终 undefined（review_request 已由 ContractSystem 事件驱动）', async () => {
    const started = once(mockStartDaemonLoopCallEvent, 'call');
    const running = daemonCommand('motion');
    try {
      await Promise.race([
        started,
        running.then(() => { throw new Error('daemon ended before loop started'); }),
      ]);
    } finally {
      if (mockState.stopFn) mockState.stopFn();
    }

    const options = mockState.mockStartDaemonLoop.mock.calls[0][0];
    expect(options.motion?.onInboxMessages).toBeUndefined();

    await running;
  });

  it('claw 模式下 onInboxMessages 未注册（undefined）', async () => {
    mockState.mockAssemble.mockResolvedValue(makeMockInstances({ clawId: 'test-claw' }));

    const cmdPromise = daemonCommand('test-claw');

    // Guard: ensure mockStartDaemonLoop has been called before reading calls[0] (phase 779 Step D / B.flaky-2)
    await once(mockStartDaemonLoopCallEvent, 'call');

    const options = mockState.mockStartDaemonLoop.mock.calls[0][0];
    expect(options.motion?.onInboxMessages).toBeUndefined();

    if (mockState.stopFn) mockState.stopFn();
    await cmdPromise.catch(() => { /* silent: expected-failure */ });
  });
});
