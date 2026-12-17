/**
 * invariants — mechanical merge of the following source files
 * (no assertion logic changed):
 *  - assemble-evolution-toolregistry.test.ts
 *  - assemble-dream-trigger-guard.test.ts
 *  - assemble-evolution-guard.test.ts
 */

import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { buildTestGlobalConfig } from '../helpers/global-config.js';
import { makeMockCreateSkillVersions } from '../helpers/skill-versions.js';
import { createTempDir, cleanupTempDir } from '../utils/temp.js';
import { prepareRetroInputForTest } from '../core/evolution-system/execution-input-fixture.js';
import { isFileNotFound } from '../../src/foundation/fs/index.js';
import { sha256Hex } from '../../src/foundation/node-utils/index.js';
import {
  CLAIMS_DIR,
  READY_DIR,
  DISPATCHING_DIR,
  SUBMITTED_DIR,
  RETIRED_DIR,
  ORPHAN_OUTCOMES_DIR,
} from '../../src/core/evolution-system/retrospective-store.js';
import { RETRO_AUDIT_EVENTS } from '../../src/core/evolution-system/retro-audit-events.js';
import { CONTRACT_AUDIT_EVENTS } from '../../src/core/contract/audit-events.js';
import { Runtime as RealRuntime } from '../../src/core/runtime/runtime.js';
import { RUNTIME_AUDIT_EVENTS } from '../../src/core/runtime/runtime-audit-events.js';
import type { PreparedInboxBatch } from '../../src/core/runtime/types.js';
import { writeNewSummary } from '../../src/core/claw-topology/jobs/outbox-summary/write.js';
import { decodeInbox, encodeInbox } from '../../src/foundation/messaging/codec-inbox.js';
import {
  createInboxMessageTypeRegistry,
  registerInboxMessageTypes,
} from '../../src/foundation/messaging/index.js';
import type { InboxMessage } from '../../src/foundation/messaging/index.js';

// 重依赖延迟加载：collect 段不执行 assembly 大图顶层代码
let assemble: typeof import('../../src/assembly/assemble.js').assemble;
let createMemorySystem: typeof import('../../src/core/memory/index.js').createMemorySystem;
let CronRunner: typeof import('../../src/foundation/cron/runner.js').CronRunner;
let createEvolutionSystem: typeof import('../../src/core/evolution-system/index.js').createEvolutionSystem;

beforeAll(async () => {
  const assembleMod = await import('../../src/assembly/assemble.js');
  assemble = assembleMod.assemble;
  const memoryMod = await import('../../src/core/memory/index.js');
  createMemorySystem = memoryMod.createMemorySystem;
  const cronMod = await import('../../src/foundation/cron/runner.js');
  CronRunner = cronMod.CronRunner;
  const evolutionMod = await import('../../src/core/evolution-system/index.js');
  createEvolutionSystem = evolutionMod.createEvolutionSystem;
});

const { mockSkillFactory } = vi.hoisted(() => ({
  mockSkillFactory: vi.fn(function () {
    return {
      loadAll: vi.fn().mockResolvedValue(undefined),
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
      getSkills: vi.fn(function () {
        return [];
      }),
    };
  }),
}));

// Phase 1919 Step B：dispatch 版本服务 DI 注入（隔离真实嵌套 Git / mock fs）
const mockCreateSkillVersions = makeMockCreateSkillVersions();

const mockAuditWrite = vi.fn();
const mockRuntime = {
  stop: vi.fn().mockResolvedValue(undefined),
};
const mockStreamWriter = {
  open: vi.fn(),
  write: vi.fn(),
  close: vi.fn(),
};
const mockSnapshot = {
  init: vi.fn(),
  commit: vi.fn(),
  maintain: vi.fn(),
};
const mockProcessManager = {};
const mockCronRunner = {
  start: vi.fn(),
  stop: vi.fn(),
};
const mockHeartbeat = {};
const mockMemorySystem = {
  runDeepDream: vi.fn(),
  runRandomDream: vi.fn(),
};

// Mutable state shared across the heavy assemble-graph describe blocks,
// referenced by module-level vi.mock factories.
let capturedContractCallback: ((contractId: string) => Promise<void>) | undefined;
let capturedContractBridgeCreateReader: ((clawId: string, clawDir: string) => Promise<unknown>) | undefined;
let createContractSystemCalls: any[][] = [];
const capturedContractSystems: any[] = [];
// phase 1869 Step G: RuntimeDependencies 捕获（装配面接线锁定）。
const capturedRuntimeDeps: any[] = [];

vi.mock('../../src/foundation/audit/writer.js', () => ({
  AuditWriter: vi.fn(function () {
    return {
      write: mockAuditWrite,
      preview: vi.fn(function (s: string) {
        return s;
      }),
      message: vi.fn(function (s: string) {
        return s;
      }),
      summary: vi.fn(function (s: string) {
        return s;
      }),
    };
  }),
  AUDIT_FILE: 'audit.tsv',
  TICK_RETENTION_DAYS: 30,
}));

vi.mock('../../src/foundation/snapshot/index.js', async () => {
  const { z } = await vi.importActual<typeof import('zod')>('zod');
  return {
    Snapshot: vi.fn(function () {
      return mockSnapshot;
    }),
    createSnapshot: vi.fn(function () {
      return mockSnapshot;
    }),
    SNAPSHOT_FILE_ROUTING: {},
    snapshotMaintenanceConfigSchema: z.object({
      enabled: z.boolean().default(true),
      timeout_ms: z.number().default(300_000),
      git_warn_bytes: z.number().default(512 * 1024 * 1024),
      loose_object_warn_count: z.number().default(10_000),
      disk_available_warn_bytes: z.number().default(1024 * 1024 * 1024),
    }),
  };
});

vi.mock('../../src/assembly/config/snapshot-patterns.js', () => ({
  SNAPSHOT_IGNORE_PATTERNS: ['.git', 'node_modules'],
}));

vi.mock('../../src/foundation/stream/writer.js', () => ({
  StreamWriter: vi.fn(function () {
    return mockStreamWriter;
  }),
  createStreamWriter: vi.fn(function () {
    return mockStreamWriter;
  }),
}));

vi.mock('../../src/foundation/stream/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/foundation/stream/index.js')>();
  return {
    ...mod,
    createStreamWriter: vi.fn(function () {
      return mockStreamWriter;
    }),
    STREAM_FILE_ROUTING: {},
  };
});

vi.mock('../../src/foundation/fs/node-fs.js', () => ({
  NodeFileSystem: vi.fn(function ({ baseDir }: { baseDir: string }) {
    return {
      ensureDir: vi.fn().mockResolvedValue(undefined),
      ensureDirSync: vi.fn(),
      existsSync: vi.fn(function () {
        return false;
      }),
      statSync: vi.fn(function () {
        return { size: 0 };
      }),
      readBytesSync: vi.fn(function () {
        return Buffer.from('');
      }),
      // phase 1818: createClawPermissionChecker 构造期必需 canonical resolve capability，
      // mock 亦须提供（词法 join 即可——本文件断言与 containment 无关）
      resolve: vi.fn(function (p: string) {
        return path.isAbsolute(p) ? p : path.join(baseDir, p);
      }),
      // phase 1817: GuardedWrite 消费 realpath/writeAtomic/append——构造期校验一并要求
      realpath: vi.fn(async function (p: string) {
        return path.isAbsolute(p) ? p : path.join(baseDir, p);
      }),
      realpathSync: vi.fn(function (p: string) {
        return path.isAbsolute(p) ? p : path.join(baseDir, p);
      }),
      writeAtomic: vi.fn().mockResolvedValue(undefined),
      append: vi.fn().mockResolvedValue(undefined),
      // Phase 1826: LLM 恢复状态 owner session 构造期读取（默认 ENOENT = 首次启动）。
      readSync: vi.fn(function () {
        const err = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }),
      writeAtomicSync: vi.fn(),
      deleteSync: vi.fn(),
    };
  }),
}));

vi.mock('../../src/assembly/cleanup.js', () => ({
  cleanupOrphanedTemp: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../src/foundation/process-manager/agent-factory.js', () => ({
  createAgentProcessManager: vi.fn(function () {
    return mockProcessManager;
  }),
}));

vi.mock('../../src/core/runtime/index.js', async (importOriginal) => {
  const HeartbeatCtor = vi.fn(function () {
    return mockHeartbeat;
  });
  return {
    ...(await importOriginal<typeof import('../../src/core/runtime/index.js')>()),
    Runtime: vi.fn(function () {
      return mockRuntime;
    }),
    createRuntime: vi.fn(function (opts: { dependencies?: unknown }) {
      // phase 1869 Step G: 捕获 RuntimeDependencies 供装配面接线断言。
      capturedRuntimeDeps.push(opts?.dependencies);
      return mockRuntime;
    }),
    buildMotionSystemPrompt: vi.fn(function () {
      return Promise.resolve('');
    }),
    Heartbeat: HeartbeatCtor,
    createHeartbeat: vi.fn(function (...args: any[]) {
      return new (HeartbeatCtor as any)(...args);
    }),
  };
});

vi.mock('../../src/foundation/cron/runner.js', () => {
  const CronRunner = vi.fn(function () {
    return mockCronRunner;
  });
  return {
    CronRunner,
    parseSchedule: vi.fn(function (s: string) {
      return s;
    }),
    // phase 1445 Step D: mirror 实然工厂契约 — createCronRunner 内自动 start(tickMs)
    createCronRunner: vi.fn(function (jobs: any, sink: any, tickMs?: number) {
      const r = new (CronRunner as any)(jobs, sink);
      r.start(tickMs);
      return r;
    }),
  };
});

vi.mock('../../src/core/memory/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/memory/index.js')>()),
  createMemorySystem: vi.fn(function () {
    return mockMemorySystem;
  }),
  createClawContractBridge: vi.fn(function (deps: any) {
    capturedContractBridgeCreateReader = deps.createReader;
    return { getContractProgress: vi.fn(), dispose: vi.fn() };
  }),
  memorySearchTool: { name: 'memory_search' },
  MEMORY_DIR: 'memory',
  MEMORY_FILE_ROUTING: {},
}));

let capturedContractObserverDeps: any;
const capturedTaskSystems: any[] = [];

vi.mock('../../src/core/contract/jobs/contract-observer.js', () => {
  const mockRunContractObserver = vi.fn();
  return {
    runContractObserver: mockRunContractObserver,
    CONTRACT_OBSERVER_CRON_TIMEOUT_MS: 5 * 60_000,
    createContractObserverJob: vi.fn(function (deps, globalConfig) {
      capturedContractObserverDeps = deps;
      return {
        name: 'contract-observer',
        enabled: globalConfig.cron.jobs.contract_observer.enabled,
        schedule: globalConfig.cron.jobs.contract_observer.schedule,
        handler: (signal: AbortSignal) => mockRunContractObserver({ ...deps, signal }),
        timeoutMs: 5 * 60_000,
      };
    }),
  };
});

vi.mock('../../src/foundation/llm-orchestrator/orchestrator.js', () => {
  // Phase 1933 Step B/E/F: mock 保真——owner 面（snapshot/probe/scheduleProbe/
  // subscribeReady）装配期被同步调用，缺省即 TypeError。
  const makeInstance = () => ({
    close: vi.fn(),
    healthCheck: vi.fn(),
    getProviderInfo: vi.fn(),
    reloadConfig: vi.fn(),
    getProviderIdentities: vi.fn(function () { return []; }),
    getLegacyProviderIdentities: vi.fn(function () { return []; }),
    snapshot: vi.fn(function () { return { providers: [] }; }),
    probe: vi.fn(),
    scheduleProbe: vi.fn(),
    subscribeReady: vi.fn(function () { return () => {}; }),
  });
  return {
    LLMOrchestratorImpl: vi.fn(function () { return makeInstance(); }),
    createDurableLLMOrchestrator: vi.fn(function () { return makeInstance(); }),
  };
});

vi.mock('../../src/foundation/monitor/monitor.js', () => ({
  JsonlLogger: vi.fn(function () {
    return { log: vi.fn(), close: vi.fn() };
  }),
}));

vi.mock('../../src/foundation/tools/registry.js', async (importOriginal) => ({
  // Phase 2291 Step C：真实 retro prepared 构造需要同模块的
  // createCanonicalToolManifestFromDefinitions；整模块 mock 会把它抹掉，
  // 使 scheduler 之前就失败。保留既有 registry 工厂覆盖，其余导出取真实值。
  ...(await importOriginal<typeof import('../../src/foundation/tools/registry.js')>()),
  ToolRegistryImpl: vi.fn(function () {
    return {
      register: vi.fn(),
      getForProfile: vi.fn(function () {
        return [];
      }),
      getAll: vi.fn(function () {
        return [];
      }),
      formatForLLM: vi.fn(),
      unregister: vi.fn(),
    };
  }),
  createToolRegistry: vi.fn(function () {
    return {
      register: vi.fn(),
      getForProfile: vi.fn(function () {
        return [];
      }),
      getAll: vi.fn(function () {
        return [];
      }),
      formatForLLM: vi.fn(),
      unregister: vi.fn(),
    };
  }),
}));

vi.mock('../../src/foundation/tools/executor.js', () => ({
  ToolExecutorImpl: vi.fn(function () {
    return { execute: vi.fn() };
  }),
  createToolExecutor: vi.fn(function (...args: any[]) {
    return new (vi.fn(function () {
      return { execute: vi.fn() };
    }) as any)(...args);
  }),
}));

vi.mock('../../src/core/evolution-system/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/core/evolution-system/index.js')>();
  return {
  ...mod,
  EvolutionSystem: vi.fn(function () {
    return {
      notifyContractCompleted: vi.fn().mockResolvedValue({ status: 'submitted' }),
      observeContractCompleted: vi.fn().mockResolvedValue({ status: 'submitted' }),
      init: vi.fn().mockResolvedValue(undefined),
    };
  }),
  createEvolutionSystem: vi.fn(function () {
    return {
      notifyContractCompleted: vi.fn().mockResolvedValue({ status: 'submitted' }),
      observeContractCompleted: vi.fn(async function (_ref: any, ctx: any) {
        // Simulate the real path where factory is called (evolution-system/system.ts)
        ctx.clawContractManagerFactory('/tmp/claws/test-claw', 'test-claw', {
          resolve: (value: string) => value,
          realpath: async (value: string) => value,
          writeAtomic: vi.fn(),
          append: vi.fn(),
        } as any);
        return { status: 'submitted' };
      }),
      registerRetrospective: vi.fn().mockResolvedValue(undefined),
      init: vi.fn().mockResolvedValue(undefined),
    };
  }),
  DISPATCH_SKILLS_PATH: 'clawspace/dispatch-skills',
  DISPATCH_SKILLS_SUBDIR: 'dispatch-skills',
  RETRO_AUDIT_EVENTS: { RETRO_TRIGGERED: 'retro_triggered' },
  };
});

vi.mock('../../src/core/contract/manager.js', () => {
  const ContractSystem = vi.fn(function () {
    const instance = {
      loadPaused: vi.fn(),
      resume: vi.fn(),
      onContractCompleted: vi.fn(function (cb: (contractId: string) => Promise<void>) {
        capturedContractCallback = cb;
        return () => {};
      }),
      init: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue({ alreadyClosed: false, failures: [] }),
      registerCreatePolicy: vi.fn(),
      createSubmitSubtaskTool: vi.fn(function () {
        return { name: 'submit_subtask', profiles: ['full'] };
      }),
      failActiveForExecutor: vi.fn().mockResolvedValue({ kind: 'committed' }),
    };
    capturedContractSystems.push(instance);
    return instance;
  });
  return {
    ContractSystem,
    // phase 1445 Step D: mirror 实然工厂契约 — bootReconcile=true 时工厂内 await init()
    createContractSystem: vi.fn(async function (deps: any) {
      const m = new (ContractSystem as any)(deps);
      if (deps.bootReconcile) await m.init();
      return m;
    }),
  };
});

vi.mock('../../src/core/async-task-system/system.js', () => {
  const AsyncTaskSystem = vi.fn(function () {
    const instance = {
      initialize: vi.fn().mockResolvedValue(undefined),
      startDispatch: vi.fn(),
      shutdown: vi.fn(),
      addPostProcessor: vi.fn(),
      setMainDialogStore: vi.fn(),
      getInProcessRunningCount: vi.fn(function () {
        return 0;
      }),
    };
    capturedTaskSystems.push(instance);
    return instance;
  });
  return {
    AsyncTaskSystem,
    createAsyncTaskSystem: vi.fn(function (clawDir: any, fs: any, options: any) {
      return new (AsyncTaskSystem as any)(clawDir, fs, options);
    }),
  };
});

vi.mock('../../src/core/runtime/injector.js', () => ({
  ContextInjector: vi.fn(function () {
    return { buildSystemPrompt: vi.fn(), buildParts: vi.fn() };
  }),
  createContextInjector: vi.fn(function (...args: any[]) {
    return new (vi.fn(function () {
      return { buildSystemPrompt: vi.fn(), buildParts: vi.fn() };
    }) as any)(...args);
  }),
}));

vi.mock('../../src/foundation/tools/context.js', () => ({
  ExecContextImpl: vi.fn(function () {
    return { signal: undefined };
  }),
}));

vi.mock('../../src/foundation/messaging/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/messaging/index.js')>();
  const MockInboxWriter = vi.fn().mockImplementation(function () {
    return {
      write: vi.fn().mockResolvedValue(undefined),
      writeSync: vi.fn(),
    };
  });
  (MockInboxWriter as any).readMeta = vi.fn();
  return {
    ...actual,
    InboxReader: vi.fn(function () {
      return {
        init: vi.fn().mockResolvedValue(undefined),
        drainInbox: vi.fn(function () {
          return [];
        }),
        drainAndDeliver: vi.fn(function () {
          return { kind: 'complete', entries: [], handles: [] };
        }),
        markDone: vi.fn(),
        markFailed: vi.fn(),
        ack: vi.fn(),
        nack: vi.fn(),
      };
    }),
    OutboxWriter: vi.fn(function () {
      return { write: vi.fn().mockResolvedValue(undefined) };
    }),
    InboxWriter: MockInboxWriter,
    createInboxReader: vi.fn(function () {
      return {
        init: vi.fn().mockResolvedValue(undefined),
        drainInbox: vi.fn(function () {
          return [];
        }),
        drainAndDeliver: vi.fn(function () {
          return { kind: 'complete', entries: [], handles: [] };
        }),
        markDone: vi.fn(),
        markFailed: vi.fn(),
        ack: vi.fn(),
        nack: vi.fn(),
      };
    }),
    createInboxWriter: vi.fn(function () {
      return { write: vi.fn().mockResolvedValue(undefined), writeSync: vi.fn() };
    }),
    createOutboxWriter: vi.fn(function () {
      return { write: vi.fn().mockResolvedValue(undefined) };
    }),
    readInboxFileMeta: vi.fn(),
    createInboxMessageTypeRegistry: vi.fn(function () {
      const map = new Map();
      return {
        register: vi.fn(function (declaration: { type: string; rendering: unknown }) {
          map.set(declaration.type, declaration.rendering);
        }),
        resolve: vi.fn(function (type: string) {
          return map.get(type);
        }),
      };
    }),
    // phase 1869 Step H: mock 保真——与真实 helper 同行为（逐条 register），
    // 使 registry.resolve 断言可穿到装配面（原先 no-op 使注册不可观测）。
    registerInboxMessageTypes: vi.fn(
      function (registry: { register: (d: { type: string; rendering: unknown }) => void }, declarations: readonly { type: string; rendering: unknown }[]) {
        for (const d of declarations) registry.register(d);
      },
    ),
  };
});

vi.mock('../../src/foundation/dialog-store/index.js', () => ({
  DialogStore: vi.fn(function () {
    return { load: vi.fn(), save: vi.fn(), archive: vi.fn(), systemPrompt: '' };
  }),
  createDialogStore: vi.fn(function () {
    return { load: vi.fn(), save: vi.fn(), archive: vi.fn(), restorePrefix: vi.fn() };
  }),
  DIALOG_DIR: 'dialog',
  DIALOG_ARCHIVE_DIR: 'dialog/archive',
  CURRENT_DIALOG_FILE: 'current.json',
}));

vi.mock('../../src/core/llm-configuration/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/llm-configuration/index.js')>();
  // phase 1886 Step B: 兼容 alias buildLLMConfig 已删除，mock 归名单名；
  // mockImplementationOnce 语义不变。
  const llmConfigFn = vi.fn(function () {
    return {
      provider: 'mock',
      primary: {
        entryId: '7f0b9273-38f2-4d5b-9f82-4a32853d228e',
        input: { provider: 'mock' },
        callDefaults: {},
      },
      fallbacks: [],
      retry: { maxAttempts: 1, delayMs: 0 },
    };
  });
  const durableRaw = {
    primary: {
      entry_id: '7f0b9273-38f2-4d5b-9f82-4a32853d228e',
      provider_id: 'custom:anthropic',
      api_format: 'anthropic',
      auth_profile: 'api_key',
      api_key: 'test-key',
      model: 'mock',
      base_url: 'https://provider.example.test',
    },
    retry_attempts: 1,
    retry_delay_ms: 0,
  } as const;
  const durableGlobal = {
    llm: actual.llmOrchestratorConfigSchema.parse(durableRaw),
    raw: durableRaw,
    revision: { id: '1', revision: 1 },
  };
  // Phase 1927 Step E：orchestrator 装配注入 CredentialStore——mock 提供同名缝
  return {
    ...actual,
    resolveLLMConfig: llmConfigFn,
    snapshotLLMDurableConfig: vi.fn(() => actual.snapshotLLMDurableConfig(durableGlobal)),
    createAuthenticationCapability: vi.fn(function () { return { describe: vi.fn() }; }),
    createLLMConfiguration: vi.fn(() => ({
      ensureEntryIds: vi.fn().mockResolvedValue(undefined),
      loadGlobal: vi.fn(),
      loadSnapshot: vi.fn(),
      readRevision: vi.fn(() => ({ id: '1', revision: 1 })),
    })),
    createLLMApplicationStore: vi.fn(() => ({ read: vi.fn(), record: vi.fn() })),
    llmConfigIdentity: vi.fn(() => 'test-llm-identity'),
  };
});

vi.mock('../../src/core/contract/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/core/contract/index.js')>();
  return {
    ...mod,
    createContractSystem: vi.fn(function (...args: any[]) {
      createContractSystemCalls.push(args);
      return mod.createContractSystem(...args);
    }),
  };
});

describe('assemble-evolution-toolregistry', () => {
// ============================================================================
// Shared mocks (mirror assemble-evolution-guard.test.ts pattern)
// ============================================================================

// phase 693 Step C: SNAPSHOT_IGNORE_PATTERNS 迁 assembly/snapshot-patterns

// ============================================================================
// Tests
// ============================================================================
describe('assemble evolution clawContractManagerFactory toolRegistry (phase 951)', () => {
  const baseConfig = {
    identity: 'motion' as const,
    clawId: 'motion',
    clawDir: '/tmp/motion',
    globalConfig: buildTestGlobalConfig({
      cron: { enabled: true, tick_interval_ms: 1000 },
      watchdog: { disk_warning_mb: 500 },
      motion: {
        heartbeat_interval_ms: 5000,
        max_steps: 30,
        max_concurrent_tasks: 5,
      },
      tool_timeout_ms: 30000,
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditWrite.mockClear();
    mockSnapshot.init.mockResolvedValue({ ok: true });
    mockSnapshot.commit.mockResolvedValue({ ok: true });
    mockSnapshot.maintain.mockResolvedValue({ kind: 'completed' });
    capturedContractCallback = undefined;
    capturedContractBridgeCreateReader = undefined;
    capturedContractObserverDeps = undefined;
    createContractSystemCalls = [];
  });

  it('clawContractManagerFactory passes main toolRegistry to createContractSystem', async () => {
    await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    // Phase 1396 Step M：retrospective 触发入口改为 ContractObserver bridge
    // （motion manager 的进程内 onContractCompleted 订阅已删除，避免双 producer）
    expect(capturedContractObserverDeps).toBeDefined();
    expect(capturedContractObserverDeps.onCompletedContract).toBeDefined();
    await capturedContractObserverDeps.onCompletedContract('motion', 'test-contract-id');

    // There should be at least 2 createContractSystem calls:
    // 1. main contract manager (line 233)
    // 2. factory call inside observeContractCompleted
    expect(createContractSystemCalls.length).toBeGreaterThanOrEqual(2);

    // Find the main call (deps.clawDir === clawDir)
    const mainCall = createContractSystemCalls.find((args) => args[0].clawDir === baseConfig.clawDir);
    expect(mainCall).toBeDefined();
    const mainRegistry = mainCall![0].toolRegistry;

    // Find the factory call (deps.clawDir !== clawDir)
    const factoryCall = createContractSystemCalls.find((args) => args[0].clawDir !== baseConfig.clawDir && args[0].toolRegistry !== undefined);
    expect(factoryCall).toBeDefined();
    const factoryRegistry = factoryCall![0].toolRegistry;

    // Phase 2091: daemon 与 per-worker factory 都必须注入真实取消投递能力。
    expect(mainCall![0].deliverCancellation).toEqual(expect.any(Function));
    expect(factoryCall![0].deliverCancellation).toEqual(expect.any(Function));

    // motion-addons 的 memory bridge 绑定实际 worker，而非 motion 自身。
    expect(capturedContractBridgeCreateReader).toBeDefined();
    await capturedContractBridgeCreateReader!('worker-1', '/tmp/claws/worker-1');
    const bridgeCall = createContractSystemCalls.find((args) => args[0].clawId === 'worker-1');
    expect(bridgeCall).toBeDefined();
    expect(bridgeCall![0].deliverCancellation).toEqual(expect.any(Function));

    // The factory must pass the SAME main registry instance (not a new empty one)
    expect(factoryRegistry).toBe(mainRegistry);
  });
});
});

describe('assemble-dream-trigger-guard', () => {
// phase 279: hoist 3 dyn imports

// ============================================================================
// Shared mocks
// ============================================================================

// phase 693 Step C: SNAPSHOT_IGNORE_PATTERNS 迁 assembly/snapshot-patterns

// ============================================================================
// Tests
// ============================================================================
describe('Assembly — dream-trigger handler memorySystem guard (F-r72-asm-P0-2)', () => {
  const baseConfig = {
    identity: 'motion' as const,
    clawId: 'motion',
    clawDir: '/tmp/motion',
    // Phase 1974 Step B：executor-supervisor 的 daemon 协议 capability
    // （生产由 daemon.ts 经 AssembleConfig 注入；测试给窄 fake）。
    executorDaemonProtocol: {
      createSpawnOptions: () => ({ command: 'node', args: [], logFile: '/tmp/executor.log' }),
      readHeartbeat: () => ({ kind: 'missing' as const }),
    },
    globalConfig: buildTestGlobalConfig({
      cron: {
        enabled: true,
        tick_interval_ms: 1000,
        jobs: {
          dream_trigger: { enabled: true },
        },
      },
      watchdog: { disk_warning_mb: 500 },
      motion: {
        heartbeat_interval_ms: 5000,
        max_steps: 30,
        max_concurrent_tasks: 5,
      },
      tool_timeout_ms: 30000,
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditWrite.mockClear();
    mockSnapshot.init.mockResolvedValue({ ok: true });
    mockSnapshot.commit.mockResolvedValue({ ok: true });
    mockSnapshot.maintain.mockResolvedValue({ kind: 'completed' });
  });

  it('handler returns early when memorySystem is undefined (non-motion claw)', async () => {
    (createMemorySystem as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(undefined);

    await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    const jobs = (CronRunner as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const dreamJob = jobs.find((j: any) => j.name === 'dream-trigger');
    expect(dreamJob).toBeDefined();

    // handler 应静默返回，不抛 NPE
    await expect(dreamJob.handler()).resolves.toBeUndefined();

    expect(mockMemorySystem.runDeepDream).not.toHaveBeenCalled();
    expect(mockMemorySystem.runRandomDream).not.toHaveBeenCalled();
  });

  it('handler invokes memorySystem methods when motion claw assembles', async () => {
    await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    const jobs = (CronRunner as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const dreamJob = jobs.find((j: any) => j.name === 'dream-trigger');
    expect(dreamJob).toBeDefined();

    await dreamJob.handler();

    expect(mockMemorySystem.runDeepDream).toHaveBeenCalledTimes(1);
    expect(mockMemorySystem.runRandomDream).toHaveBeenCalledTimes(1);
  });

  // Phase 1974 Step D：executor-supervisor cron job 接入装配面——descriptor 存在、
  // 空 workspace（无 claw 候选）handler 安全返回、不抛错。
  it('executor-supervisor job handler 空 workspace 安全返回（Phase 1974）', async () => {
    await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    const jobs = (CronRunner as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const supervisorJob = jobs.find((j: any) => j.name === 'executor-supervisor');
    expect(supervisorJob).toBeDefined();
    expect(supervisorJob.enabled).toBe(true);

    await expect(supervisorJob.handler()).resolves.toBeUndefined();
  });
});
});

describe('assemble-evolution-guard', () => {
  // phase 280: hoist 2 dyn

// ============================================================================
// Shared mocks
// ============================================================================

// phase 693 Step C: SNAPSHOT_IGNORE_PATTERNS 迁 assembly/snapshot-patterns

// ============================================================================
// Tests
// ============================================================================
describe('contract observer bridge → evolution guard (phase 620 / phase 1396 Step M)', () => {
  const baseConfig = {
    identity: 'motion' as const,
    clawId: 'motion',
    clawDir: '/tmp/motion',
    globalConfig: buildTestGlobalConfig({
      cron: { enabled: true, tick_interval_ms: 1000 },
      watchdog: { disk_warning_mb: 500 },
      motion: {
        heartbeat_interval_ms: 5000,
        max_steps: 30,
        max_concurrent_tasks: 5,
      },
      tool_timeout_ms: 30000,
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditWrite.mockClear();
    mockSnapshot.init.mockResolvedValue({ ok: true });
    mockSnapshot.commit.mockResolvedValue({ ok: true });
    mockSnapshot.maintain.mockResolvedValue({ kind: 'completed' });
    capturedContractCallback = undefined;
    capturedTaskSystems.length = 0;
  });

  it('does not throw when evolutionSystem missing (defensive guard)', async () => {
    (createEvolutionSystem as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(undefined);

    await expect(assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions })).resolves.toBeDefined();
  });

  it('observer bridge calls observeContractCompleted when evolutionSystem present (phase 1396 Step M)', async () => {
    const mockObserve = vi.fn().mockResolvedValue({ status: 'submitted' });
    (createEvolutionSystem as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      observeContractCompleted: mockObserve,
      notifyContractCompleted: vi.fn().mockResolvedValue({ status: 'submitted' }),
      registerRetrospective: vi.fn().mockResolvedValue(undefined),
      init: vi.fn().mockResolvedValue(undefined),
    });

    await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    expect(capturedContractObserverDeps).toBeDefined();
    expect(capturedContractObserverDeps.onCompletedContract).toBeDefined();
    await capturedContractObserverDeps.onCompletedContract('claw-a', 'test-contract-id');

    expect(mockObserve).toHaveBeenCalledTimes(1);
    expect(mockObserve).toHaveBeenCalledWith(
      { contractId: 'test-contract-id', executorId: 'claw-a' },
      expect.anything(),
    );

    // Phase 1396 Step M: observer bridge 完成事实交付触发 retro_triggered audit
    expect(mockAuditWrite).toHaveBeenCalledWith(
      'retro_triggered',
      'contractId=test-contract-id',
      'source=contract_observer',
      'status=submitted',
    );
  });

  it('rethrows the original error after audit when observeContractCompleted rejects', async () => {
    const mockObserve = vi.fn().mockRejectedValue(new Error('retro dispatch failed'));
    (createEvolutionSystem as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      observeContractCompleted: mockObserve,
      notifyContractCompleted: vi.fn().mockResolvedValue({ status: 'submitted' }),
      registerRetrospective: vi.fn().mockResolvedValue(undefined),
      init: vi.fn().mockResolvedValue(undefined),
    });

    await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    expect(capturedContractObserverDeps).toBeDefined();
    expect(capturedContractObserverDeps.onCompletedContract).toBeDefined();
    await expect(capturedContractObserverDeps.onCompletedContract('claw-a', 'test-contract-id')).rejects.toThrow('retro dispatch failed');

    expect(mockObserve).toHaveBeenCalledTimes(1);
    expect(mockAuditWrite).toHaveBeenCalledWith(
      'contract_completed_handler_failed',
      'contractId=test-contract-id',
      'source=contract_observer',
      expect.stringContaining('retro dispatch failed'),
    );

    // Phase 1206 Step E: motion-only registration; post-processor bound to evolutionSystem
    const taskSystem = capturedTaskSystems.at(-1);
    expect(taskSystem).toBeDefined();
    const retroPostProcessorCalls = taskSystem.addPostProcessor.mock.calls.filter(
      (c: any[]) => c[0] === 'summon-contract-extract' || c[0] === 'dispatch-contract-extract',
    );
    expect(retroPostProcessorCalls.length).toBe(2);
    const boundRegister = retroPostProcessorCalls[0][1];
    expect(typeof boundRegister).toBe('function');
  });
});
});




describe('assemble-evolution-stepE-boundaries', () => {
  const baseClawConfig = {
    max_steps: 30,
    tool_profile: 'full',
    subagent_max_steps: 10,
    max_concurrent_tasks: 5,
  };

  const motionBaseConfig = {
    identity: 'motion' as const,
    clawId: 'motion',
    clawDir: '/tmp/motion',
    globalConfig: buildTestGlobalConfig({
      cron: { enabled: true, tick_interval_ms: 1000 },
      watchdog: { disk_warning_mb: 500 },
      motion: {
        heartbeat_interval_ms: 5000,
        max_steps: 30,
        max_concurrent_tasks: 5,
      },
      tool_timeout_ms: 30000,
    }),
  };

  const clawBaseConfig = {
    identity: 'claw' as const,
    clawId: 'claw-a',
    clawDir: '/tmp/claws/claw-a',
    globalConfig: buildTestGlobalConfig({
      cron: { enabled: true, tick_interval_ms: 1000 },
      watchdog: { disk_warning_mb: 500 },
      motion: {
        heartbeat_interval_ms: 5000,
        max_steps: 30,
        max_concurrent_tasks: 5,
      },
      tool_timeout_ms: 30000,
    }),
    clawConfig: baseClawConfig,
  };

  function makeEvolutionSystemMock(overrides?: { observeContractCompleted?: any }) {
    return {
      observeContractCompleted: overrides?.observeContractCompleted ?? vi.fn().mockResolvedValue({ status: 'submitted' }),
      notifyContractCompleted: vi.fn().mockResolvedValue({ status: 'submitted' }),
      registerRetrospective: vi.fn().mockResolvedValue(undefined),
      init: vi.fn().mockResolvedValue(undefined),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditWrite.mockClear();
    mockSnapshot.init.mockResolvedValue({ ok: true });
    mockSnapshot.commit.mockResolvedValue({ ok: true });
    mockSnapshot.maintain.mockResolvedValue({ kind: 'completed' });
    capturedContractCallback = undefined;
    capturedContractObserverDeps = undefined;
    capturedTaskSystems.length = 0;
    (createEvolutionSystem as unknown as ReturnType<typeof vi.fn>).mockImplementation(function () {
      return makeEvolutionSystemMock();
    });
  });

  afterEach(() => {
    (createEvolutionSystem as unknown as ReturnType<typeof vi.fn>).mockReset();
  });

  it('non-motion assembly does not register retrospective post-processor', async () => {
    (createEvolutionSystem as unknown as ReturnType<typeof vi.fn>).mockImplementation(function () {
      return undefined;
    });

    await assemble(clawBaseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    const taskSystem = capturedTaskSystems.at(-1);
    expect(taskSystem).toBeDefined();
    const retroPostProcessorCalls = taskSystem.addPostProcessor.mock.calls.filter(
      (c: any[]) => c[0] === 'summon-contract-extract' || c[0] === 'dispatch-contract-extract',
    );
    expect(retroPostProcessorCalls.length).toBe(0);
  });

  it('contract observer bridge callback rethrows the original error', async () => {
    const mockObserve = vi.fn().mockRejectedValue(new Error('observer bridge failed'));
    (createEvolutionSystem as unknown as ReturnType<typeof vi.fn>).mockImplementation(function () {
      return makeEvolutionSystemMock({ observeContractCompleted: mockObserve });
    });

    await assemble(motionBaseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    expect(capturedContractObserverDeps).toBeDefined();
    expect(capturedContractObserverDeps.onCompletedContract).toBeDefined();
    await expect(capturedContractObserverDeps.onCompletedContract('claw-a', 'test-contract-id')).rejects.toThrow('observer bridge failed');

    expect(mockAuditWrite).toHaveBeenCalledWith(
      'contract_completed_handler_failed',
      'contractId=test-contract-id',
      'source=contract_observer',
      expect.stringContaining('observer bridge failed'),
    );
  });
});


describe('phase1396-summon-claim-wiring', () => {
  /**
   * Phase 1396 Step B: Assembly wiring invariants.
   * - motion 装配的 summon post-processor 必须注入 claimStore + contractQuery
   *   （创建事实核实不再依赖 audit evidence 行）。
   * - summon-verify policy 必须带 claimStore（0/1 创建 claim）。
   */
  const ROOT = path.resolve(process.cwd());
  const businessSystemsSrc = fs.readFileSync(
    path.join(ROOT, 'src', 'assembly', 'business-systems.ts'),
    'utf-8',
  );

  it('business-systems 为 summon post-processor 注入 claimStore + contractQuery', () => {
    const idx = businessSystemsSrc.indexOf('createSummonContractExtractPostProcessor(');
    expect(idx).toBeGreaterThanOrEqual(0);
    const call = businessSystemsSrc.slice(idx, idx + 500);
    expect(call).toContain('claimStore');
    expect(call).toContain('contractQuery');
  });

  it('business-systems 为 summon-verify policy 注入 claimStore', () => {
    const call = businessSystemsSrc.match(/createSummonVerifyPolicy\(\{[\s\S]*?\}\)/);
    expect(call).not.toBeNull();
    expect(call![0]).toContain('claimStore');
  });
});


describe('phase1901-contract-action-policy-assembly', () => {
  /**
   * Phase 1901 Step B: policy authority 与 support capability 分离装配。
   * - 新增 policy-only 选项 registerSummonVerifyPolicy（--file / start 路径）；
   * - policy 注册条件 = withSummonVerifyPolicy || registerSummonVerifyPolicy；
   * - support tools（fileTools/topology/crossTargetAccess）仍仅由 withSummonVerifyPolicy
   *   授予（--dir 保留，file/start 不扩大 capability）。
   */
  const ROOT = path.resolve(process.cwd());
  const actionSrc = fs.readFileSync(
    path.join(ROOT, 'src', 'assembly', 'contract-action.ts'),
    'utf-8',
  );

  it('contract-action.ts 提供 policy-only 选项且 policy 注册条件覆盖两选项', () => {
    expect(actionSrc).toContain('registerSummonVerifyPolicy?: boolean');
    expect(actionSrc).toMatch(
      /opts\.withSummonVerifyPolicy \|\| opts\.registerSummonVerifyPolicy/,
    );
    // policy 注册在任一选项下生效
    expect(actionSrc).toMatch(/if \(summonPolicy\) \{\s*system\.registerCreatePolicy\('summon-verify', summonPolicy\)/);
  });

  it('support tools/topology 仍仅由 withSummonVerifyPolicy 授予（--dir 不退化、file/start 不扩大）', () => {
    const toolsBlock = actionSrc.match(/if \(opts\.withSummonVerifyPolicy\) \{[\s\S]*?\n  \}/);
    expect(toolsBlock).not.toBeNull();
    expect(toolsBlock![0]).toContain('createFileTools');
    expect(toolsBlock![0]).toContain('wireClawTopology');
    expect(toolsBlock![0]).toContain('createCrossTargetAccess');
    // policy 构造不绑定 support tools：createSummonVerifyPolicy 出现在该块之外
    expect(toolsBlock![0]).not.toContain('createSummonVerifyPolicy');
  });
});


describe('phase1396-execution-recovery-wiring', () => {
  /**
   * Phase 1396 Step E: Assembly 为 EventLoop 注入执行停滞恢复依赖。
   * Phase 1840: 提醒链失败出口退役——instances.executionRecovery 不再携带
   * failureSink，装配不调用 ContractSystem.failActiveForExecutor（该入口保留给
   * 其他真实失败源）。
   * - instances.executionRecovery 存在（daemon → EventLoop options）。
   */
  const baseConfig = {
    identity: 'motion' as const,
    clawId: 'motion',
    clawDir: '/tmp/motion',
    globalConfig: buildTestGlobalConfig({
      cron: { enabled: true, tick_interval_ms: 1000 },
      watchdog: { disk_warning_mb: 500 },
      motion: {
        heartbeat_interval_ms: 5000,
        max_steps: 30,
        max_concurrent_tasks: 5,
      },
      tool_timeout_ms: 30000,
    }),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditWrite.mockClear();
    mockSnapshot.init.mockResolvedValue({ ok: true });
    mockSnapshot.commit.mockResolvedValue({ ok: true });
    mockSnapshot.maintain.mockResolvedValue({ kind: 'completed' });
    capturedContractSystems.length = 0;
    capturedRuntimeDeps.length = 0;
  });

  it('assemble 输出 executionRecovery：无 failureSink 属性，failActiveForExecutor 未被提醒装配调用', async () => {
    const instances = await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    expect(instances.executionRecovery).toBeDefined();
    expect(instances.executionRecovery).not.toHaveProperty('failureSink');
    const contractManager = capturedContractSystems[0];
    expect(contractManager).toBeDefined();
    expect(contractManager.failActiveForExecutor).not.toHaveBeenCalled();
  });

  it('probeActivity / isAsyncTaskInFlight 已接线（mock fs 无 active contract → undefined）', async () => {
    const instances = await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });

    const probe = await instances.executionRecovery!.probeActivity();
    expect(probe.activeContractId).toBeUndefined();
    await expect(instances.executionRecovery!.isAsyncTaskInFlight!()).resolves.toBe(false);
  });

  it('phase 1869 Step G: contractTerminalFact capability 已注入（消费适用性判定接线）', async () => {
    await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });
    const deps = capturedRuntimeDeps.at(-1);
    expect(deps).toBeDefined();
    expect(typeof deps.contractTerminalFact).toBe('function');
  });

  it('phase 1869 Step H: execution_recovery rendering 已装配（真实 registry resolve 命中）', async () => {
    await assemble(baseConfig, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });
    const deps = capturedRuntimeDeps.at(-1);
    expect(deps.formatterRegistry.resolve('execution_recovery')).toEqual({
      kind: 'standard',
      presentation: 'system',
    });
  });
});

/**
 * Phase 2291 Step C：真实装配回调 → 真实 ContractObserver → 磁盘 state 的永久回归。
 *
 * 只隔离无关的模型/进程/定时器边界与只读 ContractSystem 数据；EvolutionSystem、
 * RetrospectiveStore、NodeFileSystem、runContractObserver 均通过 importActual
 * 接入真实源码，水位断言读取 motion 磁盘上的 contract-observer-state.json。
 */
describe('phase2291 — real assembly callback → observer durable delivery', () => {
  let RealNodeFileSystem: typeof import('../../src/foundation/fs/node-fs.js').NodeFileSystem;
  let RealEvolutionSystem: typeof import('../../src/core/evolution-system/system.js').EvolutionSystem;
  let RealRetrospectiveStore: typeof import('../../src/core/evolution-system/retrospective-store.js').RetrospectiveStore;
  let realRunContractObserver: typeof import('../../src/core/contract/jobs/contract-observer.js').runContractObserver;

  beforeAll(async () => {
    RealNodeFileSystem = (await vi.importActual<
      typeof import('../../src/foundation/fs/node-fs.js')
    >('../../src/foundation/fs/node-fs.js')).NodeFileSystem;
    RealEvolutionSystem = (await vi.importActual<
      typeof import('../../src/core/evolution-system/system.js')
    >('../../src/core/evolution-system/system.js')).EvolutionSystem;
    RealRetrospectiveStore = (await vi.importActual<
      typeof import('../../src/core/evolution-system/retrospective-store.js')
    >('../../src/core/evolution-system/retrospective-store.js')).RetrospectiveStore;
    realRunContractObserver = (await vi.importActual<
      typeof import('../../src/core/contract/jobs/contract-observer.js')
    >('../../src/core/contract/jobs/contract-observer.js')).runContractObserver;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditWrite.mockClear();
    mockSnapshot.init.mockResolvedValue({ ok: true });
    mockSnapshot.commit.mockResolvedValue({ ok: true });
    mockSnapshot.maintain.mockResolvedValue({ kind: 'completed' });
    capturedContractObserverDeps = undefined;
  });

  const CLAW_A = 'claw-a';
  const CLAW_B = 'claw-b';
  // 本相位真实装配链自带临时磁盘/Observer 多实例，使用文件内命名预算而非裸数字。
  const PHASE2291_CHAIN_TEST_TIMEOUT_MS = 60_000;

  interface AuditEvent extends Array<unknown> {
    0: string;
  }

  interface Chain {
    root: string;
    motionDir: string;
    clawsDir: string;
    parentFs: InstanceType<typeof RealNodeFileSystem>;
    motionFs: InstanceType<typeof RealNodeFileSystem>;
    events: AuditEvent[];
    audit: { write: (type: string, ...cols: unknown[]) => void; preview: (v: string) => string; message: (v: string) => string; summary: (v: string) => string };
    scheduled: any[];
    scheduler: { schedulePrepared: ReturnType<typeof vi.fn> };
    notified: any[];
    clawIds: string[];
    statePath: string;
  }

  function makeAuditFixture() {
    const events: AuditEvent[] = [];
    const audit = {
      write: (type: string, ...cols: unknown[]) => { events.push([type, ...cols] as unknown as AuditEvent); },
      preview: (value: string) => value,
      message: (value: string) => value,
      summary: (value: string) => value,
    };
    return { events, audit };
  }

  async function createChain(clawIds: string[] = [CLAW_A]): Promise<Chain> {
    const root = await createTempDir('phase2291-chain-');
    const motionDir = path.join(root, 'motion');
    const clawsDir = path.join(root, 'claws');
    const parentFs = new RealNodeFileSystem({ baseDir: root });
    const motionFs = new RealNodeFileSystem({ baseDir: motionDir });
    await parentFs.ensureDir('motion/status');
    const { events, audit } = makeAuditFixture();
    const scheduled: any[] = [];
    const scheduler = {
      schedulePrepared: vi.fn(async (_kind: string, prepared: any) => {
        scheduled.push(prepared);
        return { taskId: prepared.id, disposition: 'created' };
      }),
    };
    const notified: any[] = [];
    const statePath = path.join(motionDir, 'status/contract-observer-state.json');
    return {
      root, motionDir, clawsDir, parentFs, motionFs, events, audit,
      scheduled, scheduler, notified, clawIds, statePath,
    };
  }

  function cursorOf(contractId: string, completedAt: string) {
    return { archivedAt: Date.parse(completedAt), lastContractId: contractId };
  }

  async function writeCompletedArchive(
    chain: Chain,
    clawId: string,
    contractId: string,
    completedAt: string,
  ): Promise<void> {
    const dir = `claws/${clawId}/contract/archive/completed/${contractId}`;
    await chain.parentFs.ensureDir(dir);
    await chain.parentFs.writeAtomic(`${dir}/progress.json`, JSON.stringify({
      schema_version: 1,
      contract_id: contractId,
      status: 'completed',
      subtasks: { s1: { status: 'completed', completed_at: completedAt } },
    }));
    await chain.parentFs.writeAtomic(
      `${dir}/contract.yaml`,
      `contract_id: ${contractId}\nintent: phase2291 assembly chain`,
    );
  }

  function emptyState(): any {
    return {
      version: 7,
      lastCheckTs: 0,
      clawWatermarks: {},
      bootstrapDone: true,
      completedWatermarks: {},
      cancelledWatermarks: {},
      crashedWatermarks: {},
      reportedCorrupted: {},
      reportedActiveState: {},
      retrospectiveWatermarks: {},
    };
  }

  async function seedState(chain: Chain, state: any): Promise<void> {
    await chain.parentFs.writeAtomic('motion/status/contract-observer-state.json', JSON.stringify(state));
  }

  async function readState(chain: Chain): Promise<any> {
    return JSON.parse(await chain.parentFs.read('motion/status/contract-observer-state.json'));
  }

  function makeContext(chain: Chain, motionFs: InstanceType<typeof RealNodeFileSystem>) {
    return {
      motionFs,
      motionBaseDir: chain.motionDir,
      motionAudit: chain.audit,
      clawsBaseDir: chain.clawsDir,
      clawFsFactory: (dir: string) => new RealNodeFileSystem({ baseDir: dir }),
      clawContractManagerFactory: async (clawDir: string) => {
        const clawFs = new RealNodeFileSystem({ baseDir: clawDir });
        return {
          getProgress: async (contractId: string) => {
            try {
              return JSON.parse(await clawFs.read(`contract/archive/completed/${contractId}/progress.json`));
            } catch (err) {
              if (isFileNotFound(err)) return null;
              throw err;
            }
          },
          readContractYamlRaw: async (contractId: string) =>
            clawFs.read(`contract/archive/completed/${contractId}/contract.yaml`),
        };
      },
    };
  }

  function makeRealSystem(
    chain: Chain,
    motionFs: InstanceType<typeof RealNodeFileSystem>,
    scheduler = chain.scheduler,
  ) {
    return new RealEvolutionSystem({
      fs: motionFs,
      audit: chain.audit as any,
      taskSystem: scheduler as any,
      prepareSubagentInput: prepareRetroInputForTest,
      contractManager: {} as any,
      skillVersions: { formatPublishedForContext: async () => 'No skills loaded' } as any,
    });
  }

  async function assembleChain(
    chain: Chain,
    opts?: { motionFs?: InstanceType<typeof RealNodeFileSystem>; scheduler?: Chain['scheduler'] },
  ): Promise<{ callback: (clawId: string, contractId: string) => Promise<void>; motionFs: InstanceType<typeof RealNodeFileSystem> }> {
    const motionFs = opts?.motionFs ?? chain.motionFs;
    const scheduler = opts?.scheduler ?? chain.scheduler;
    const context = makeContext(chain, motionFs);
    const factory = createEvolutionSystem as unknown as ReturnType<typeof vi.fn>;
    factory.mockImplementationOnce(async (deps: any) => {
      // 使用生产装配创建的同一个 motionReviewContext 身份，替换其资源为真实磁盘/只读数据。
      Object.assign(deps.motionReviewContext, context);
      return new RealEvolutionSystem({
        ...deps,
        fs: motionFs,
        audit: chain.audit as any,
        taskSystem: scheduler as any,
        prepareSubagentInput: prepareRetroInputForTest,
      });
    });
    mockAuditWrite.mockClear();
    await assemble({
      identity: 'motion',
      clawId: 'motion',
      clawDir: chain.motionDir,
      globalConfig: buildTestGlobalConfig({
        cron: { enabled: true, tick_interval_ms: 1000 },
        watchdog: { disk_warning_mb: 500 },
        motion: {
          heartbeat_interval_ms: 5000,
          max_steps: 30,
          max_concurrent_tasks: 5,
        },
        tool_timeout_ms: 30000,
      }),
    }, undefined, { createSkillSystem: mockSkillFactory, createSkillVersions: mockCreateSkillVersions });
    expect(capturedContractObserverDeps?.onCompletedContract).toBeDefined();
    return { callback: capturedContractObserverDeps.onCompletedContract, motionFs };
  }

  async function runObserverTick(
    chain: Chain,
    onCompletedContract?: (clawId: string, contractId: string) => Promise<void>,
    observerFs?: InstanceType<typeof RealNodeFileSystem>,
  ): Promise<void> {
    await realRunContractObserver({
      clawTopology: {
        enumerate: () => chain.clawIds,
        resolve: (clawId: any) => ({ kind: 'local' as const, clawDir: path.join(chain.clawsDir, String(clawId)) }),
      } as any,
      motionDir: chain.motionDir,
      fs: observerFs ?? chain.parentFs,
      motionAudit: chain.audit as any,
      notifyMotion: async (message: any) => { chain.notified.push(message); },
      onCompletedContract,
    });
  }

  function handlerFailures(): any[][] {
    return mockAuditWrite.mock.calls.filter(
      (call: any[]) => call[0] === CONTRACT_AUDIT_EVENTS.CONTRACT_COMPLETED_HANDLER_FAILED,
    );
  }

  function retroTriggered(): any[][] {
    return mockAuditWrite.mock.calls.filter(
      (call: any[]) => call[0] === RETRO_AUDIT_EVENTS.RETRO_TRIGGERED,
    );
  }

  function contractRefOf(prepared: any): string | undefined {
    return prepared?.payload?.correlation?.ref;
  }

  it('C01 unconfirmed ensure failure blocks retro/total watermarks; fresh assembly retries only retro', async () => {
    const chain = await createChain();
    let ensureSpy: any;
    try {
      const completedAt = '2026-12-01T00:00:00.000Z';
      await writeCompletedArchive(chain, CLAW_A, 'c1', completedAt);
      await seedState(chain, emptyState());

      const first = await assembleChain(chain);
      const fault = Object.assign(new Error('injected C01 ensure EACCES'), { code: 'EACCES' });
      let failEnsureDir = true;
      const originalEnsureDir = first.motionFs.ensureDir.bind(first.motionFs);
      ensureSpy = vi.spyOn(first.motionFs, 'ensureDir').mockImplementation(async (p: string) => {
        if (failEnsureDir) throw fault;
        return originalEnsureDir(p);
      });

      await runObserverTick(chain, first.callback);

      const state1 = await readState(chain);
      expect(state1.retrospectiveWatermarks[CLAW_A]).toBeUndefined();
      expect(state1.clawWatermarks[CLAW_A]).toBeUndefined();
      expect(state1.completedWatermarks[CLAW_A]).toEqual(cursorOf('c1', completedAt));
      expect(await chain.motionFs.exists(`${READY_DIR}/c1.json`)).toBe(false);
      expect(await chain.motionFs.exists(`${DISPATCHING_DIR}/c1.json`)).toBe(false);
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/c1.json`)).toBe(false);
      expect(chain.scheduled).toHaveLength(0);

      // 原 owner audit 保留 code/message；Assembly 与 Observer 各有一条失败审计。
      const ownerFailure = chain.events.find(event => event[0] === RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED);
      expect(ownerFailure).toBeDefined();
      expect(ownerFailure).toEqual(expect.arrayContaining([
        'state=observe',
        expect.stringContaining('[EACCES]'),
        expect.stringContaining('injected C01 ensure EACCES'),
      ]));
      expect(handlerFailures()).toHaveLength(1);
      expect(handlerFailures()[0]).toEqual(expect.arrayContaining([
        'contractId=c1',
        expect.stringContaining('[EACCES]'),
      ]));
      expect(chain.events.some(event => event[0] === 'contract_observer_event_failed' &&
        event.some(col => typeof col === 'string' && col.includes('retro_callback_failed')))).toBe(true);
      expect(retroTriggered()).toHaveLength(0);
      // Motion 通知成功并独立推进 completed 水位，但不得重发。
      expect(chain.notified).toHaveLength(1);

      failEnsureDir = false;
      ensureSpy.mockRestore();
      ensureSpy = undefined;

      // 新 NodeFileSystem/System/装配回调读同一磁盘 state，不复制内存游标。
      const secondMotionFs = new RealNodeFileSystem({ baseDir: chain.motionDir });
      const second = await assembleChain(chain, { motionFs: secondMotionFs });
      await runObserverTick(chain, second.callback, new RealNodeFileSystem({ baseDir: chain.root }));

      const state2 = await readState(chain);
      expect(state2.retrospectiveWatermarks[CLAW_A]).toEqual(cursorOf('c1', completedAt));
      expect(state2.clawWatermarks[CLAW_A]).toEqual(cursorOf('c1', completedAt));
      expect(chain.notified).toHaveLength(1);
      const submitted = JSON.parse(await chain.motionFs.read(`${SUBMITTED_DIR}/c1.json`));
      expect(submitted.contract_id).toBe('c1');
      expect(submitted.task_id).toBe(chain.scheduled[0].id);
      // 第二 tick 只补 retro：成功通知不重发，也不再产生 handler 失败。
      expect(retroTriggered()).toHaveLength(1);
      expect(retroTriggered()[0]).toEqual(expect.arrayContaining([
        'contractId=c1',
        'status=submitted',
      ]));
      expect(handlerFailures()).toHaveLength(0);
    } finally {
      ensureSpy?.mockRestore();
      await cleanupTempDir(chain.root);
    }
  }, PHASE2291_CHAIN_TEST_TIMEOUT_MS);

  it('C02 keeps per-claw continuous prefix, isolates other claws and retries only unreceived items', async () => {
    const chain = await createChain([CLAW_A, CLAW_B]);
    let writeSpy: any;
    try {
      const a1At = '2026-12-01T00:00:01.000Z';
      const a2At = '2026-12-01T00:00:02.000Z';
      const a3At = '2026-12-01T00:00:03.000Z';
      const b1At = '2026-12-01T00:00:01.500Z';
      await writeCompletedArchive(chain, CLAW_A, 'a1', a1At);
      await writeCompletedArchive(chain, CLAW_A, 'a2', a2At);
      await writeCompletedArchive(chain, CLAW_A, 'a3', a3At);
      await writeCompletedArchive(chain, CLAW_B, 'b1', b1At);
      await seedState(chain, emptyState());

      const first = await assembleChain(chain);
      const fault = Object.assign(new Error('injected C02 a2 ready EACCES'), { code: 'EACCES' });
      const a2Ready = `${READY_DIR}/a2.json`;
      let failA2 = true;
      const originalWriteExclusive = first.motionFs.writeExclusive.bind(first.motionFs);
      writeSpy = vi.spyOn(first.motionFs, 'writeExclusive').mockImplementation(async (p: string, content: string) => {
        if (failA2 && p === a2Ready) throw fault;
        return originalWriteExclusive(p, content);
      });

      await runObserverTick(chain, first.callback);

      const state1 = await readState(chain);
      // claw-a 只推进到 a1 的连续成功前缀；a2 失败后 a3 本 tick 不交付。
      expect(state1.retrospectiveWatermarks[CLAW_A]).toEqual(cursorOf('a1', a1At));
      expect(state1.clawWatermarks[CLAW_A]).toEqual(cursorOf('a1', a1At));
      // claw-b 独立推进到 b1。
      expect(state1.retrospectiveWatermarks[CLAW_B]).toEqual(cursorOf('b1', b1At));
      expect(state1.clawWatermarks[CLAW_B]).toEqual(cursorOf('b1', b1At));
      // Motion 通知是另一消费者，仍推进到 a3/b1。
      expect(state1.completedWatermarks[CLAW_A]).toEqual(cursorOf('a3', a3At));
      expect(state1.completedWatermarks[CLAW_B]).toEqual(cursorOf('b1', b1At));
      expect(chain.scheduled.map(contractRefOf)).toEqual(['a1', 'b1']);
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/a1.json`)).toBe(true);
      // a2 的首次 ready row 写入失败：只有已持久化的 claim，没有 row、没有提交。
      expect(await chain.motionFs.exists(`${CLAIMS_DIR}/a2.json`)).toBe(true);
      expect(await chain.motionFs.exists(`${READY_DIR}/a2.json`)).toBe(false);
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/a2.json`)).toBe(false);
      expect(await chain.motionFs.exists(`${READY_DIR}/a3.json`)).toBe(false);
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/a3.json`)).toBe(false);
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/b1.json`)).toBe(true);
      expect(chain.notified).toHaveLength(1);

      failA2 = false;
      writeSpy.mockRestore();
      writeSpy = undefined;

      const secondMotionFs = new RealNodeFileSystem({ baseDir: chain.motionDir });
      const second = await assembleChain(chain, { motionFs: secondMotionFs });
      await runObserverTick(chain, second.callback, new RealNodeFileSystem({ baseDir: chain.root }));

      const state2 = await readState(chain);
      expect(state2.retrospectiveWatermarks[CLAW_A]).toEqual(cursorOf('a3', a3At));
      expect(state2.clawWatermarks[CLAW_A]).toEqual(cursorOf('a3', a3At));
      expect(state2.retrospectiveWatermarks[CLAW_B]).toEqual(cursorOf('b1', b1At));
      expect(state2.clawWatermarks[CLAW_B]).toEqual(cursorOf('b1', b1At));
      expect(chain.notified).toHaveLength(1);
      // 只补 a2/a3；a1、b1 已接收不重复派发。
      expect(chain.scheduled.map(contractRefOf)).toEqual(['a1', 'b1', 'a2', 'a3']);
      for (const id of ['a1', 'a2', 'a3', 'b1']) {
        expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/${id}.json`)).toBe(true);
      }
    } finally {
      writeSpy?.mockRestore();
      await cleanupTempDir(chain.root);
    }
  }, PHASE2291_CHAIN_TEST_TIMEOUT_MS);

  it('C02 all-retro-failure tick rejects without overwriting the prior state bytes', async () => {
    const chain = await createChain();
    let ensureSpy: any;
    try {
      const completedAt = '2026-12-01T00:00:00.000Z';
      await writeCompletedArchive(chain, CLAW_A, 'c1', completedAt);
      const seeded = emptyState();
      // 预种 completed 水位隔离 Motion 通知，只剩唯一的 retro 消费者。
      seeded.lastCheckTs = 123;
      seeded.completedWatermarks[CLAW_A] = cursorOf('c1', completedAt);
      await seedState(chain, seeded);
      const before = await chain.parentFs.read('motion/status/contract-observer-state.json');

      const assembled = await assembleChain(chain);
      const fault = Object.assign(new Error('injected C02 all-failure EACCES'), { code: 'EACCES' });
      ensureSpy = vi.spyOn(assembled.motionFs, 'ensureDir').mockImplementation(async () => { throw fault; });

      await expect(runObserverTick(chain, assembled.callback)).rejects.toBe(fault);

      expect(chain.notified).toHaveLength(0);
      expect(await chain.parentFs.read('motion/status/contract-observer-state.json')).toBe(before);
      expect(await chain.motionFs.exists(`${READY_DIR}/c1.json`)).toBe(false);
      expect(chain.scheduled).toHaveLength(0);
    } finally {
      ensureSpy?.mockRestore();
      await cleanupTempDir(chain.root);
    }
  }, PHASE2291_CHAIN_TEST_TIMEOUT_MS);

  it('C03 accepted dispatch failure advances watermarks, next contract continues, archived row retires once', async () => {
    const chain = await createChain();
    try {
      const c1At = '2026-12-01T00:00:01.000Z';
      const c2At = '2026-12-01T00:00:02.000Z';
      await writeCompletedArchive(chain, CLAW_A, 'c1', c1At);
      await writeCompletedArchive(chain, CLAW_A, 'c2', c2At);
      await seedState(chain, emptyState());

      const schedulerFault = new Error('injected C03 scheduler failure');
      let failContract: string | undefined = 'c1';
      const scheduler = {
        schedulePrepared: vi.fn(async (_kind: string, prepared: any) => {
          chain.scheduled.push(prepared);
          if (contractRefOf(prepared) === failContract) {
            failContract = undefined;
            throw schedulerFault;
          }
          return { taskId: prepared.id, disposition: 'created' };
        }),
      };
      const assembled = await assembleChain(chain, { scheduler });
      await runObserverTick(chain, assembled.callback);

      const state1 = await readState(chain);
      // 已接收 = retro/总水位可越过 c1，并继续 c2。
      expect(state1.retrospectiveWatermarks[CLAW_A]).toEqual(cursorOf('c2', c2At));
      expect(state1.clawWatermarks[CLAW_A]).toEqual(cursorOf('c2', c2At));
      const c1Row = await chain.motionFs.read(`${DISPATCHING_DIR}/c1.json`);
      const c1TaskId = JSON.parse(c1Row).task_id;
      const store = new RealRetrospectiveStore({ fs: chain.motionFs, audit: chain.audit as any });
      const c1Item = await store.readDispatching('c1' as any);
      expect(c1Item).not.toBeNull();
      expect(c1Item!.task_id).toBe(c1TaskId);
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/c1.json`)).toBe(false);
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/c2.json`)).toBe(true);
      // 明确 accepted 审计，不伪称提交成功。
      expect(retroTriggered()).toHaveLength(2);
      expect(retroTriggered()).toContainEqual(expect.arrayContaining(['contractId=c1', 'status=accepted_for_recovery']));
      expect(retroTriggered()).toContainEqual(expect.arrayContaining(['contractId=c2', 'status=submitted']));
      expect(chain.events).toContainEqual(expect.arrayContaining([
        RETRO_AUDIT_EVENTS.RETRO_RECOVERY_FAILED,
        'contractId=c1',
        'state=dispatching',
        expect.stringContaining('injected C03 scheduler failure'),
      ]));

      // 两次新实例启动恢复：第一次按 2185 生命周期 retire；第二次无重复迁移。
      const recoveredFs1 = new RealNodeFileSystem({ baseDir: chain.motionDir });
      const system1 = makeRealSystem(chain, recoveredFs1, scheduler);
      const recovery1 = await system1.recoverRetrospectives(makeContext(chain, recoveredFs1) as any);
      expect(recovery1).toEqual({ failed: 0, recovered: 0, driven: 0, retired: 1 });
      expect(await recoveredFs1.exists(`${DISPATCHING_DIR}/c1.json`)).toBe(false);
      const retiredBytes = await chain.motionFs.read(`${RETIRED_DIR}/c1.json`);
      expect(retiredBytes).toBe(c1Row);
      const outcomeBytes = await chain.motionFs.read(`${ORPHAN_OUTCOMES_DIR}/c1.json`);
      const outcome = JSON.parse(outcomeBytes);
      expect(outcome).toMatchObject({
        schema_version: 1,
        outcome: 'retired_archived',
        contract_id: 'c1',
        task_id: c1TaskId,
        dispatching_sha256: sha256Hex(c1Row),
        dispatching_bytes: c1Row,
      });
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/c1.json`)).toBe(false);

      const recoveredFs2 = new RealNodeFileSystem({ baseDir: chain.motionDir });
      const system2 = makeRealSystem(chain, recoveredFs2, scheduler);
      const recovery2 = await system2.recoverRetrospectives(makeContext(chain, recoveredFs2) as any);
      expect(recovery2).toEqual({ failed: 0, recovered: 0, driven: 0, retired: 0 });
      expect(await chain.motionFs.read(`${RETIRED_DIR}/c1.json`)).toBe(retiredBytes);
      expect(await chain.motionFs.read(`${ORPHAN_OUTCOMES_DIR}/c1.json`)).toBe(outcomeBytes);
      // c1 只被调度一次，未因归档恢复被伪称重派成功。
      expect(chain.scheduled.filter(prepared => contractRefOf(prepared) === 'c1')).toHaveLength(1);
    } finally {
      await cleanupTempDir(chain.root);
    }
  }, PHASE2291_CHAIN_TEST_TIMEOUT_MS);

  it('C04 v6 migration does not replay archived history through the real callback', async () => {
    const chain = await createChain();
    try {
      const completedAt = '2026-12-01T00:00:00.000Z';
      await writeCompletedArchive(chain, CLAW_A, 'c1', completedAt);
      const v6 = {
        version: 6,
        lastCheckTs: 50,
        clawWatermarks: { [CLAW_A]: cursorOf('c1', completedAt) },
        bootstrapDone: true,
        completedWatermarks: { [CLAW_A]: cursorOf('c1', completedAt) },
        cancelledWatermarks: {},
        crashedWatermarks: {},
        reportedCorrupted: {},
        reportedActiveState: {},
      };
      await seedState(chain, v6);

      const assembled = await assembleChain(chain);
      await runObserverTick(chain, assembled.callback);

      expect(chain.scheduled).toHaveLength(0);
      expect(chain.notified).toHaveLength(0);
      expect(retroTriggered()).toHaveLength(0);
      expect(handlerFailures()).toHaveLength(0);
      const state = await readState(chain);
      expect(state.version).toBe(7);
      expect(state.retrospectiveWatermarks[CLAW_A]).toEqual(cursorOf('c1', completedAt));
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/c1.json`)).toBe(false);
    } finally {
      await cleanupTempDir(chain.root);
    }
  }, PHASE2291_CHAIN_TEST_TIMEOUT_MS);

  it('C04 no retrospective consumer keeps the existing observer watermark semantics', async () => {
    const chain = await createChain();
    try {
      const completedAt = '2026-12-01T00:00:00.000Z';
      await writeCompletedArchive(chain, CLAW_A, 'c1', completedAt);
      await seedState(chain, emptyState());

      const assembled = await assembleChain(chain);
      await runObserverTick(chain, undefined);

      const state = await readState(chain);
      expect(state.retrospectiveWatermarks[CLAW_A]).toBeUndefined();
      expect(state.clawWatermarks[CLAW_A]).toEqual(cursorOf('c1', completedAt));
      expect(state.completedWatermarks[CLAW_A]).toEqual(cursorOf('c1', completedAt));
      expect(chain.notified).toHaveLength(1);
      expect(chain.scheduled).toHaveLength(0);
      expect(await chain.motionFs.exists(`${SUBMITTED_DIR}/c1.json`)).toBe(false);
      expect(assembled.callback).toEqual(expect.any(Function));
    } finally {
      await cleanupTempDir(chain.root);
    }
  }, PHASE2291_CHAIN_TEST_TIMEOUT_MS);
});


describe('phase2295 — outbox summary owner registration', () => {
  const SUMMARY_TYPE = 'claw_outbox_summary';
  const STANDARD_SYSTEM = { kind: 'standard', presentation: 'system' } as const;
  const FIXED_NOW = Date.parse('2026-12-02T01:00:00.000Z');
  let realCreateInboxMessageTypeRegistry: typeof createInboxMessageTypeRegistry;
  let realRegisterInboxMessageTypes: typeof registerInboxMessageTypes;
  let factoryBefore: any;
  let helperBefore: any;
  let dateSpy: any;

  beforeAll(async () => {
    const real = await vi.importActual<typeof import('../../src/foundation/messaging/index.js')>(
      '../../src/foundation/messaging/index.js',
    );
    realCreateInboxMessageTypeRegistry = real.createInboxMessageTypeRegistry;
    realRegisterInboxMessageTypes = real.registerInboxMessageTypes;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    capturedRuntimeDeps.length = 0;
    factoryBefore = vi.mocked(createInboxMessageTypeRegistry).getMockImplementation();
    helperBefore = vi.mocked(registerInboxMessageTypes).getMockImplementation();
    dateSpy = vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    mockSnapshot.init.mockResolvedValue({ ok: true });
    mockSnapshot.commit.mockResolvedValue({ ok: true });
    mockSnapshot.maintain.mockResolvedValue({ kind: 'completed' });
    vi.mocked(createInboxMessageTypeRegistry).mockImplementation(realCreateInboxMessageTypeRegistry);
    vi.mocked(registerInboxMessageTypes).mockImplementation(realRegisterInboxMessageTypes);
  });

  afterEach(() => {
    vi.mocked(createInboxMessageTypeRegistry).mockImplementation(factoryBefore);
    vi.mocked(registerInboxMessageTypes).mockImplementation(helperBefore);
    dateSpy.mockRestore();
  });

  function makeRealRuntime(deps: any, audit: any) {
    return new RealRuntime({
      clawId: 'motion',
      clawDir: '/virtual/motion',
      idleTimeoutMs: 0,
      llmConfig: {
        primary: {
          name: 'mock', apiKey: 'k', model: 'm', maxTokens: 1,
          temperature: 0, timeoutMs: 1, apiFormat: 'anthropic',
        },
        maxAttempts: 1,
        retryDelayMs: 0,
      },
      dependencies: { ...deps, auditWriter: audit },
    });
  }

  async function setup(identity: 'motion' | 'claw' = 'motion') {
    await assemble({
      identity,
      clawId: identity === 'motion' ? 'motion' : 'clawA',
      clawDir: identity === 'motion' ? '/tmp/motion' : '/tmp/claws/clawA',
      clawConfig: identity === 'claw' ? {
        max_steps: 30,
        tool_profile: 'full',
        subagent_max_steps: 10,
        max_concurrent_tasks: 5,
      } : undefined,
      globalConfig: buildTestGlobalConfig({ cron: { enabled: false } }),
    }, undefined, {
      createSkillSystem: mockSkillFactory,
      createSkillVersions: mockCreateSkillVersions,
    }).catch((error: any) => { throw error.cause ?? error; });
    const deps = capturedRuntimeDeps.at(-1);
    expect(deps).toBeDefined();
    const audit = {
      write: vi.fn(),
      preview: (value: string) => value,
      message: (value: string) => value,
      summary: (value: string) => value,
    };
    const runtime = makeRealRuntime(deps, audit);
    return { deps, runtime, audit };
  }

  async function producedSummary(): Promise<InboxMessage> {
    let decoded: InboxMessage | undefined;
    await writeNewSummary({
      inboxWriter: {
        write: async (message: InboxMessage, extra: Record<string, string>) => {
          decoded = decodeInbox(encodeInbox(message, extra));
        },
      } as never,
      audit: { write: vi.fn() },
      now: () => Date.parse('2026-12-02T00:00:00.000Z'),
    }, {
      counts: { clawA: 3, clawB: 1 },
      total_claws: 2,
      total_msgs: 4,
      file_set: ['clawA:m1.md', 'clawA:m2.md', 'clawA:m3.md', 'clawB:m4.md'],
      hash: 'abc123def456',
      previews: { clawA: 'hello', clawB: 'world' },
      failed_claws: [],
      incomplete: false,
    });
    expect(decoded).toBeDefined();
    return decoded!;
  }

  function batchOf(message: InboxMessage): PreparedInboxBatch {
    return {
      entries: [{
        message,
        handle: {
          filePath: '/virtual/inflight/probe.md',
          originalFileName: 'probe.md',
        } as PreparedInboxBatch['entries'][number]['handle'],
      }],
    };
  }

  function auditEvents(audit: any, event: string): any[][] {
    return audit.write.mock.calls.filter((call: any[]) => call[0] === event);
  }

  function expectSummaryGuidance(content: string | undefined) {
    expect(content).toContain('chestnut claw clawA outbox --limit 3');
    expect(content).toContain('chestnut claw clawB outbox --limit 1');
    expect(content).not.toContain('outbox-skip');
  }

  it('F01 motion Assembly resolves the owner declaration as standard/system', async () => {
    const { deps } = await setup();
    expect(deps.formatterRegistry.resolve(SUMMARY_TYPE)).toEqual(STANDARD_SYSTEM);
  });

  it('F01/F06 ordinary claw resolves the declaration without gaining motion guidance', async () => {
    const { deps } = await setup('claw');
    expect(deps.formatterRegistry.resolve(SUMMARY_TYPE)).toEqual(STANDARD_SYSTEM);
    expect(deps.guidanceCompose).toBeUndefined();
  });

  it('F06 a cross-owner summary conflict is rejected without replacing the rendering', async () => {
    const { deps } = await setup();
    expect(() => deps.formatterRegistry.register({
      owner: 'conflicting-owner',
      type: SUMMARY_TYPE,
      rendering: STANDARD_SYSTEM,
    })).toThrow(/conflict: type="claw_outbox_summary" existingOwner="claw-topology" incomingOwner="conflicting-owner"/);
    expect(deps.formatterRegistry.resolve(SUMMARY_TYPE)).toEqual(STANDARD_SYSTEM);
  });

  for (const shape of ['v1', 'legacy'] as const) {
    it(`F02/F03 ${shape} final text and guidance are unchanged without unknown-type audit`, async () => {
      const { deps, runtime, audit } = await setup();
      const message = await producedSummary();
      if (shape === 'legacy') {
        delete message.metadata!.guidance_schema_version;
        Object.assign(message.metadata!, {
          hash: 'abc123def456',
          failed_claws: '[]',
          incomplete: 'false',
        });
      }

      const result = await runtime.formatPreparedInbox(batchOf(message));
      const content = result.injected[0]?.content;
      expect(result.infos[0]).toBe(message);
      expect(content).toContain(message.content);
      expectSummaryGuidance(content);
      expect(auditEvents(audit, RUNTIME_AUDIT_EVENTS.INBOX_UNKNOWN_TYPE)).toHaveLength(0);
      expect(auditEvents(audit, RUNTIME_AUDIT_EVENTS.GUIDANCE_COMPOSER_FAILED)).toHaveLength(0);

      // Independent fallback control: only its resolver is empty; the target registry is untouched.
      const controlRegistry = realCreateInboxMessageTypeRegistry();
      const controlAudit = {
        write: vi.fn(),
        preview: (value: string) => value,
        message: (value: string) => value,
        summary: (value: string) => value,
      };
      const controlRuntime = makeRealRuntime({ ...deps, formatterRegistry: controlRegistry }, controlAudit);
      const control = await controlRuntime.formatPreparedInbox(batchOf(message));
      expect(control.injected[0]?.content).toBe(content);
      expect(auditEvents(controlAudit, RUNTIME_AUDIT_EVENTS.INBOX_UNKNOWN_TYPE)).toHaveLength(1);
      expect(deps.formatterRegistry).not.toBe(controlRegistry);
      expect(deps.formatterRegistry.resolve(SUMMARY_TYPE)).toEqual(STANDARD_SYSTEM);
    });
  }

  it('F04 malformed metadata keeps the body and reports only the composer failure', async () => {
    const { runtime, audit } = await setup();
    const message = await producedSummary();
    message.metadata!.counts = 'broken-json';

    const result = await runtime.formatPreparedInbox(batchOf(message));
    const content = result.injected[0]?.content;
    expect(result.infos[0]).toBe(message);
    expect(content).toContain(message.content);
    expect(content).not.toContain('chestnut claw clawA outbox --limit');
    expect(content).not.toContain('chestnut claw clawB outbox --limit');
    const failures = auditEvents(audit, RUNTIME_AUDIT_EVENTS.GUIDANCE_COMPOSER_FAILED);
    expect(failures).toHaveLength(1);
    expect(failures[0].join(' ')).toMatch(/type=claw_outbox_summary.*reason=.*schema_invalid/);
    expect(auditEvents(audit, RUNTIME_AUDIT_EVENTS.INBOX_UNKNOWN_TYPE)).toHaveLength(0);
  });

  it('F05 a genuinely unknown type keeps fallback body and its explicit audit', async () => {
    const { runtime, audit } = await setup();
    const message = await producedSummary();
    message.type = 'phase2295_unregistered';

    const result = await runtime.formatPreparedInbox(batchOf(message));
    const content = result.injected[0]?.content;
    expect(result.infos[0]).toBe(message);
    expect(content).toContain(message.content);
    expect(content).not.toContain('chestnut claw clawA outbox --limit');
    expect(content).not.toContain('chestnut claw clawB outbox --limit');
    const unknown = auditEvents(audit, RUNTIME_AUDIT_EVENTS.INBOX_UNKNOWN_TYPE);
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toEqual([
      RUNTIME_AUDIT_EVENTS.INBOX_UNKNOWN_TYPE,
      'type=phase2295_unregistered',
      'from=system',
    ]);
    expect(auditEvents(audit, RUNTIME_AUDIT_EVENTS.GUIDANCE_COMPOSER_FAILED)).toHaveLength(0);
  });
});
