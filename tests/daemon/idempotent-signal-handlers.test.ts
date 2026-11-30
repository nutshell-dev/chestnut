import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { testClawDaemonDir, testMotionDaemonDir } from '../helpers/daemon-dir.js';
import { createDaemonCommand, _resetDaemonSignalHandlers } from '../../src/daemon/daemon.js';
import { PROCESS_GENERATION_ENV } from '../../src/foundation/process-manager/index.js';

/** Existing normal daemon shutdown deadline asserted in the persisted summary. */
const NORMAL_SHUTDOWN_BUDGET_MS = 30_000;

let stopFn: (() => void) | null = null;

vi.mock('../../src/daemon/daemon-loop.js', () => ({
  startDaemonLoop: vi.fn(() => {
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
    const requestStop = vi.fn(() => {
      stopFn?.();
      return { snapshot: () => observation, completion: Promise.resolve(observation) };
    });
    return { promise, stop: stopFn, requestStop };
  }),
}));

vi.mock('../../src/foundation/audit/index.js', async (importOriginal) => ({
  // phase 1873 Step K: 部分 mock——barrel 其他导出（AUDIT_SNAPSHOT_IGNORE /
  // readLastAuditEvent 等）经模块图（last-exit-summary / snapshot-patterns）被消费。
  ...(await importOriginal<typeof import('../../src/foundation/audit/index.js')>()),
  AUDIT_FILE: 'audit.tsv',
  createSystemAudit: vi.fn(() => ({
    write: vi.fn(),
    preview: vi.fn((s: string) => s),
    message: vi.fn((s: string) => s),
    summary: vi.fn((s: string) => s),
  })),
}));

vi.mock('../../src/foundation/claw-identity/instance-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/instance-paths.js')>();
  return {
    ...actual,
    getClawDir: vi.fn(() => '/tmp/test-claw'),
    getNamedSubrootDir: vi.fn(() => '/tmp/test-motion'),
    getClawConfigPath: vi.fn(() => '/tmp/test-claw/config.yaml'),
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
  llmConfigIdentity: vi.fn(() => 'test-llm-identity'),
}));

vi.mock('../../src/foundation/process-manager/index.js', () => ({
  createAgentProcessManager: vi.fn(() => ({
    selfWritePid: vi.fn().mockResolvedValue(undefined),
    markReady: vi.fn().mockResolvedValue(undefined),
    selfRemovePid: vi.fn().mockResolvedValue(undefined),
    // phase 1873 Step B: 协议收归 PM capability——Daemon 侧只消费 typed outcome。
    activateChildGeneration: vi.fn().mockResolvedValue({ kind: 'activated', record: { generation_id: TEST_GENERATION_ID } }),
    retireGeneration: vi.fn().mockReturnValue({ kind: 'retired' }),
  })),
  PROCESS_GENERATION_ENV: 'CHESTNUT_PROCESS_GENERATION',
  makeDaemonDir: (s: string) => s,
  // phase 1864 Step D（CT-D4）：brand 构造经 PM adapter（拓扑只提供位置事实）。
  makeDaemonDirFromLocation: (location: { kind: 'local'; clawDir: string }) => location.clawDir,
  STATUS_SUBDIR: 'status',
}));

const mockFs = {
  list: vi.fn().mockResolvedValue([]),
  readSync: vi.fn((p: string) => {
    if (p.includes('llm-request-blocked-state.json') || p.includes('context-blocked-state.json')) {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return 'test-agents-md';
  }),
  delete: vi.fn().mockResolvedValue(undefined),
  resolve: vi.fn((...parts: string[]) => parts.join('/')),
  existsSync: vi.fn().mockReturnValue(false),
  statSync: vi.fn().mockReturnValue({ size: 0 }),
  readBytesSync: vi.fn().mockReturnValue(Buffer.from('')),
};

const TEST_GENERATION_ID = 'test-generation-id';

const mockAuditWriter = {
  write: vi.fn(() => ({ kind: 'durable' as const })),
  disposeWithOutcome: vi.fn(() => ({ observations: [] })),
  preview: vi.fn((s: string) => s),
  message: vi.fn((s: string) => s),
  summary: vi.fn((s: string) => s),
};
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
const mockProcessManager = {
  activateChildGeneration: vi.fn().mockResolvedValue({ kind: 'activated', record: { generation_id: TEST_GENERATION_ID } }),
  retireGeneration: vi.fn().mockReturnValue({ kind: 'retired' }),
};
const mockAssemble = vi.fn().mockResolvedValue({
  runtime: { initialize: vi.fn().mockResolvedValue(undefined) },
  // phase 1873 Step C: 装配交付的 EventLoop（daemon 只驱动）
  eventLoop: { run: vi.fn().mockResolvedValue(undefined), abort: vi.fn() },
  streamWriter: {},
  snapshot: { commit: vi.fn().mockResolvedValue({ ok: true }) },
  auditWriter: mockAuditWriter,
  heartbeat: null,
  processManager: mockProcessManager,
  requestDispose: mockRequestDispose,
  dispose: mockDispose,
});

const daemonCommand = createDaemonCommand({
  fsFactory: () => mockFs as any,
  rootConfig: { loadGlobal: () => ({} as any), loadClaw: () => ({} as any) },
  assemble: mockAssemble,
  childAdmission: {
    register: async () => ({
      kind: 'registered' as const,
      generationId: TEST_GENERATION_ID,
      identityDigest: 'test-digest',
      evidenceId: 'test-arrival',
    }),
  },
  auditEvents: {
    assembleFailed: 'assemble_failed',
    daemonStart: 'daemon_start',
    daemonCrash: 'daemon_crash',
  },
});

async function flushMicrotasks(n = 10): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

describe('daemon signal handler idempotent install (phase 175)', () => {
  beforeEach(() => {
    _resetDaemonSignalHandlers();
    stopFn = null;
    process.env[PROCESS_GENERATION_ENV] = TEST_GENERATION_ID;
  });

  afterEach(() => {
    if (stopFn) {
      stopFn();
      stopFn = null;
    }
    _resetDaemonSignalHandlers();
    vi.clearAllMocks();
    delete process.env[PROCESS_GENERATION_ENV];
  });

  it('case 1: daemonCommand 调 2 次 SIGTERM listener 不增', async () => {
    const before = process.listeners('SIGTERM').length;

    const p1 = daemonCommand('test-claw-1');
    await flushMicrotasks(10);
    const afterFirst = process.listeners('SIGTERM').length;

    if (stopFn) {
      stopFn();
      stopFn = null;
    }
    await p1.catch(() => { /* silent: shutdown */ });

    const p2 = daemonCommand('test-claw-2');
    await flushMicrotasks(10);
    const afterSecond = process.listeners('SIGTERM').length;

    if (stopFn) {
      stopFn();
      stopFn = null;
    }
    await p2.catch(() => { /* silent: shutdown */ });

    expect(afterFirst - before).toBe(1);
    expect(afterSecond).toBe(afterFirst);
  });

  it('case 2: _resetDaemonSignalHandlers 清 0', async () => {
    const beforeTerm = process.listeners('SIGTERM').length;
    const beforeInt = process.listeners('SIGINT').length;
    const beforeUncaught = process.listeners('uncaughtException').length;
    const beforeUnhandled = process.listeners('unhandledRejection').length;

    const p = daemonCommand('test-claw');
    await flushMicrotasks(10);

    expect(process.listeners('SIGTERM').length).toBe(beforeTerm + 1);
    expect(process.listeners('SIGINT').length).toBe(beforeInt + 1);
    expect(process.listeners('uncaughtException').length).toBe(beforeUncaught + 1);
    expect(process.listeners('unhandledRejection').length).toBe(beforeUnhandled + 1);

    if (stopFn) {
      stopFn();
      stopFn = null;
    }
    await p.catch(() => { /* silent: shutdown */ });

    _resetDaemonSignalHandlers();

    expect(process.listeners('SIGTERM').length).toBe(beforeTerm);
    expect(process.listeners('SIGINT').length).toBe(beforeInt);
    expect(process.listeners('uncaughtException').length).toBe(beforeUncaught);
    expect(process.listeners('unhandledRejection').length).toBe(beforeUnhandled);
  });

  it('case 3: 4 handler 全 idempotent', async () => {
    const beforeUncaught = process.listeners('uncaughtException').length;
    const beforeUnhandled = process.listeners('unhandledRejection').length;
    const beforeSigterm = process.listeners('SIGTERM').length;
    const beforeSigint = process.listeners('SIGINT').length;

    const p1 = daemonCommand('test-claw-1');
    await flushMicrotasks(10);

    expect(process.listeners('uncaughtException').length - beforeUncaught).toBe(1);
    expect(process.listeners('unhandledRejection').length - beforeUnhandled).toBe(1);
    expect(process.listeners('SIGTERM').length - beforeSigterm).toBe(1);
    expect(process.listeners('SIGINT').length - beforeSigint).toBe(1);

    if (stopFn) {
      stopFn();
      stopFn = null;
    }
    await p1.catch(() => { /* silent: shutdown */ });

    const p2 = daemonCommand('test-claw-2');
    await flushMicrotasks(10);

    expect(process.listeners('uncaughtException').length - beforeUncaught).toBe(1);
    expect(process.listeners('unhandledRejection').length - beforeUnhandled).toBe(1);
    expect(process.listeners('SIGTERM').length - beforeSigterm).toBe(1);
    expect(process.listeners('SIGINT').length - beforeSigint).toBe(1);

    if (stopFn) {
      stopFn();
      stopFn = null;
    }
    await p2.catch(() => { /* silent: shutdown */ });
  });

  it('case 4: concurrent SIGTERM during graceful shutdown → second session dispose suppressed + audit', async () => {
    const p = daemonCommand('test-claw-reentry');
    await flushMicrotasks(10);

    const sigtermListener = process.listeners('SIGTERM').pop() as () => void;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    sigtermListener();
    sigtermListener();

    await flushMicrotasks(10);

    expect(mockDispose).toHaveBeenCalledTimes(1);
    expect(mockAuditWriter.write).toHaveBeenCalledWith(
      'daemon_shutdown_reentry_suppressed',
      expect.stringMatching(/cause=SIGTERM/),
      expect.stringMatching(/in_progress=SIGTERM/),
      expect.stringMatching(/shutdown_id=/),
    );

    exitSpy.mockRestore();
    if (stopFn) {
      stopFn();
      stopFn = null;
    }
    await p.catch(() => { /* silent: shutdown */ });
  });

  it('case 5: SIGTERM during uncaughtException shutdown → suppressed (cross-entry guard)', async () => {
    const p = daemonCommand('test-claw-cross');
    await flushMicrotasks(10);

    const uncaughtListener = process.listeners('uncaughtException').pop() as (err: Error) => void | Promise<void>;
    const sigtermListener = process.listeners('SIGTERM').pop() as () => void;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    uncaughtListener(new Error('boom'));
    sigtermListener();

    await flushMicrotasks(10);

    expect(mockDispose).toHaveBeenCalledTimes(1);
    expect(mockAuditWriter.write).toHaveBeenCalledWith(
      'daemon_shutdown_reentry_suppressed',
      expect.stringMatching(/cause=SIGTERM/),
      expect.stringMatching(/in_progress=uncaughtException/),
      expect.stringMatching(/shutdown_id=/),
    );

    exitSpy.mockRestore();
    if (stopFn) {
      stopFn();
      stopFn = null;
    }
    await p.catch(() => { /* silent: shutdown */ });
  });
});


/**
 * Phase 1952 Step B：shutdown 退出路径边界。
 * - cleanup（dispose）超时是次失败事实：进程按入口语义退出，但超时必须留证
 *   （CLEANUP_PID_FAILED context=dispose_timeout）；
 * - 退出前 audit flush 失败不得阻断退出（stderr 留证，exit 码不变）。
 */
describe('phase 1952 Step B: shutdown 退出路径边界', () => {
  beforeEach(() => {
    _resetDaemonSignalHandlers();
    stopFn = null;
    process.env[PROCESS_GENERATION_ENV] = TEST_GENERATION_ID;
  });

  afterEach(() => {
    if (stopFn) {
      stopFn();
      stopFn = null;
    }
    _resetDaemonSignalHandlers();
    vi.clearAllMocks();
    delete process.env[PROCESS_GENERATION_ENV];
    // Fix 2 测试可能注入的 dispose 抛错面，用后即清（mockAuditWriter 跨用例共享）
    mockAuditWriter.disposeWithOutcome.mockImplementation(() => ({ observations: [] }));
  });

  it('J3: dispose 挂起 → 固定 30s deadline 保存完整快照 + exit(0) 不被拖延', async () => {
    vi.useFakeTimers();
    try {
      const p = daemonCommand('test-claw-dispose-timeout');
      await flushMicrotasks(10);

      const sigtermListener = process.listeners('SIGTERM').pop() as () => void;
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      // Session work and final dispose both remain pending at the fixed deadline.
      mockRequestDispose.mockImplementationOnce(() => {
        const pending = {
          ...mockSessionObservation,
          work: 'active' as const,
          pending: ['mock:session'],
          resources: [{ resource: 'llm', state: 'held' as const }],
        };
        return { snapshot: () => pending, completion: new Promise(() => { /* hang */ }) };
      });
      mockDispose.mockImplementationOnce(() => new Promise(() => { /* hang */ }));

      sigtermListener();
      await flushMicrotasks(5);
      // 30s 未到：没有最终截止观察、未退出。
      expect(mockAuditWriter.write.mock.calls.some(call => call[0] === 'daemon_shutdown_final_observation')).toBe(false);

      await vi.advanceTimersByTimeAsync(30_000);
      await flushMicrotasks(5);

      const finalCall = mockAuditWriter.write.mock.calls.find(call => call[0] === 'daemon_shutdown_final_observation');
      expect(finalCall).toBeDefined();
      expect(finalCall).toEqual(expect.arrayContaining(['state=deadline']));
      const summaryColumn = finalCall?.find(call => typeof call === 'string' && call.startsWith('summary='));
      const summary = JSON.parse(String(summaryColumn).slice('summary='.length));
      expect(summary.budget).toMatchObject({ kind: 'deadline', timeoutMs: NORMAL_SHUTDOWN_BUDGET_MS });
      expect(summary.pending).toContain('mock:session');
      expect(summary.resources).toContainEqual({ resource: 'llm', state: 'held' });
      expect(exitSpy).toHaveBeenCalledWith(0);

      exitSpy.mockRestore();
      await p.catch(() => { /* silent: shutdown */ });
    } finally {
      vi.useRealTimers();
    }
  });

  it('J4: disposeWithOutcome 抛错 → stderr 留证 + exit(0) 仍执行', async () => {
    const p = daemonCommand('test-claw-flush-fail');
    await flushMicrotasks(10);

    const sigtermListener = process.listeners('SIGTERM').pop() as () => void;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => { /* capture */ });
    mockAuditWriter.disposeWithOutcome.mockImplementation(() => {
      throw new Error('flush boom');
    });

    sigtermListener();
    await flushMicrotasks(10);

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringMatching(/audit flush failed before exit.*flush boom/),
    );

    exitSpy.mockRestore();
    consoleSpy.mockRestore();
    await p.catch(() => { /* silent: shutdown */ });
  });
});
