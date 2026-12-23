import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMotionAddons } from '../../src/assembly/motion-addons.js';
import { createAssemblyRollback } from '../../src/assembly/rollback.js';
import type { CoreInfraOutput } from '../../src/assembly/core-infrastructure.js';
import { assembleConfigApplication } from '../../src/assembly/llm-orchestrator-config.js';
import { snapshotLLMDurableConfig } from '../../src/core/llm-configuration/index.js';
import type { BusinessSysOutput } from '../../src/assembly/business-systems.js';
import { createClawTopology } from '../../src/core/claw-topology/topology.js';
import { CONTRACT_ACTIVE_DIR } from '../../src/core/contract/dirs.js';
import { EXECUTION_INACTIVITY_TIMEOUT_MS } from '../../src/core/event-loop/constants.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { CronRunner, type CronJob } from '../../src/foundation/cron/runner.js';
import { createToolRegistry } from '../../src/foundation/tools/index.js';
import type { ProcessManager, SpawnOptions } from '../../src/foundation/process-manager/index.js';
import type { Runtime } from '../../src/core/runtime/index.js';
import { aliveLiveness } from '../helpers/liveness-fixtures.js';
import { buildTestGlobalConfig } from '../helpers/global-config.js';
import { createTrackedTempDirSync } from '../utils/temp.js';

function llmApplication(fs: NodeFileSystem) {
  const raw = {
    primary: {
      entry_id: '7f0b9273-38f2-4d5b-9f82-4a32853d228e',
      provider_id: 'custom:anthropic',
      api_format: 'anthropic',
      auth_profile: 'api_key',
      api_key: 'unused',
      model: 'mock',
      base_url: 'https://provider.example.test',
    },
    retry_attempts: 1,
    retry_delay_ms: 0,
  } as const;
  const global = buildTestGlobalConfig({ llm: raw });
  const snapshot = snapshotLLMDurableConfig({
    ...global,
    raw,
    revision: { id: '1', revision: 1 },
  });
  return assembleConfigApplication(snapshot, {
    events: { emit: () => {} },
    providerFactory: { create: () => { throw new Error('unused'); } },
    lifecycle: { mode: 'durable', fs },
  });
}

describe('Phase 2262 Step B: Assembly executor-supervisor bindings', () => {
  let workspaceDir: string;
  let previousRoot: string | undefined;

  beforeEach(() => {
    workspaceDir = createTrackedTempDirSync('executor-supervisor-bindings-');
    previousRoot = process.env.CHESTNUT_ROOT;
    process.env.CHESTNUT_ROOT = workspaceDir;
  });

  afterEach(() => {
    if (previousRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = previousRoot;
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('真实 createMotionAddons 分别绑定 stop/ensure，Contract 拥有重启顺序与 spawn 参数', async () => {
    const chestnutRoot = path.join(workspaceDir, '.chestnut');
    const motionDir = path.join(chestnutRoot, 'motion');
    const clawDir = path.join(chestnutRoot, 'claws', 'clawA');
    const active = path.join(clawDir, CONTRACT_ACTIVE_DIR, 'contract-1');
    fs.mkdirSync(active, { recursive: true });
    fs.writeFileSync(path.join(active, 'contract.yaml'), 'title: bindings\n');

    const fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });
    const topology = createClawTopology({
      fs: fsFactory(chestnutRoot),
      chestnutRoot,
      motionDir: 'motion',
    });
    const calls: string[] = [];
    const runningIntent = {
      kind: 'known' as const,
      value: { revision: 1, mode: 'running' as const, requestId: 'request-1' },
    };
    const processManager = {
      liveness: vi.fn(() => aliveLiveness(4242, 'start', 'generation')),
      inspectLifecycle: vi.fn(() => ({
        observedAt: new Date().toISOString(),
        revision: 1,
        intent: runningIntent,
        process: { kind: 'ready' as const, generationId: 'generation', evidenceId: 'ready:generation' },
        admission: { kind: 'waiting' as const, evidenceId: 'intent:1' },
      })),
      requestRunMode: vi.fn(async () => ({
        kind: 'unchanged' as const,
        requestId: 'request-1',
        intent: runningIntent,
        evidenceId: 'intent:1',
      })),
      stop: vi.fn(async () => {
        throw new Error('legacy stop must not be used for a known generation');
      }),
      stopGeneration: vi.fn(async (daemonDir: string, _target: unknown) => {
        calls.push(`stop:${daemonDir}`);
        return { kind: 'failed' as const, stage: 'signal' as const, reason: 'kill EPERM' };
      }),
      ensureRunning: vi.fn(async (daemonDir: string, _options: SpawnOptions) => {
        calls.push(`ensure:${daemonDir}`);
        return { kind: 'spawned' as const, pid: 4343 };
      }),
    } as unknown as ProcessManager;
    const spawnInputs: Array<{ clawId: string; agentDir: string; chestnutRoot: string }> = [];
    // Fix the stale timestamp BEFORE the supervisor captures observedAt. The
    // production check is strict `observedAt - hb.ts > 180_000`; computing
    // `Date.now() - 180_001` inside readHeartbeat only races a 1ms margin and
    // becomes non-stale whenever the read itself takes >=1ms.
    const staleHeartbeatTs = Date.now() - EXECUTION_INACTIVITY_TIMEOUT_MS;
    const executorDaemonProtocol = {
      createSpawnOptions: (input: { clawId: string; agentDir: string; chestnutRoot: string }): SpawnOptions => {
        spawnInputs.push(input);
        return { command: 'node', args: ['daemon.js'], logFile: path.join(motionDir, 'executor.log') };
      },
      readHeartbeat: () => ({
        kind: 'ok' as const,
        ts: staleHeartbeatTs,
        pid: 4242,
        generationId: 'generation',
        startTime: 'start',
      }),
    };
    const auditWriter = { write: vi.fn() };
    const core = {
      systemFs: fsFactory(motionDir),
      parentFs: fsFactory(chestnutRoot),
      auditWriter,
      llmApplication: llmApplication(fsFactory(motionDir)),
      llm: {},
      toolTimeoutMs: 30_000, // time-fixture: CoreInfraOutput payload, not an independent wait budget
      toolRegistry: createToolRegistry(),
      fsFactory,
      processManager,
      topology,
      chestnutRoot,
    } as unknown as CoreInfraOutput;
    const business = {
      inboxReader: {},
      taskSystem: {},
      prepareSubagentInput: vi.fn(),
      selfInbox: {},
    } as unknown as BusinessSysOutput;
    const runtime = { abort: vi.fn() } as unknown as Runtime;
    const rollback = createAssemblyRollback(() => {});
    const captured: { jobs?: CronJob[] } = {};
    vi.spyOn(CronRunner.prototype, 'start').mockImplementation(function (this: CronRunner) {
      captured.jobs = (this as unknown as { jobs: CronJob[] }).jobs;
    });

    const addons = await createMotionAddons({
      core,
      business,
      runtime,
      config: {
        identity: 'motion',
        clawId: 'motion',
        clawDir: motionDir,
        executorDaemonProtocol,
        globalConfig: buildTestGlobalConfig({
          cron: { enabled: true, tick_interval_ms: 60_000 },
          motion: { heartbeat_interval_ms: 0 },
        }),
      },
      streamWriter: {} as never,
      snapshot: {} as never,
      rollback,
    });

    try {
      const supervisor = captured.jobs?.find(job => job.name === 'executor-supervisor');
      expect(supervisor).toBeDefined();
      await expect(supervisor!.handler()).resolves.toBeUndefined();

      expect(calls).toEqual([`stop:${clawDir}`, `ensure:${clawDir}`]);
      expect(processManager.requestRunMode).toHaveBeenCalledWith(
        clawDir,
        'running',
        { onlyIf: 'never_requested' },
      );
      expect(processManager.stopGeneration).toHaveBeenCalledWith(clawDir, {
        expectedGeneration: 'generation',
        expectedIntentRevision: 1,
        cause: 'replace',
      });
      expect(processManager.stop).not.toHaveBeenCalled();
      expect(processManager.ensureRunning).toHaveBeenCalledTimes(1);
      expect(spawnInputs).toEqual([{
        clawId: 'clawA',
        agentDir: clawDir,
        chestnutRoot,
      }]);
      const spawnOptions = vi.mocked(processManager.ensureRunning).mock.calls[0]?.[1];
      expect(spawnOptions).toEqual({ command: 'node', args: ['daemon.js'], logFile: path.join(motionDir, 'executor.log') });
    } finally {
      await addons.gateway?.stop();
      await addons.cronRunner?.requestStop().completion;
    }
  });
});
