/**
 * Phase 2280 C02: explicit CLI start/stop submits the PM run intent.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  pm: {
    requestRunMode: vi.fn(),
    stopGeneration: vi.fn(),
    ensureRunning: vi.fn(),
    reconcileProcesses: vi.fn(),
  },
  loadClaw: vi.fn(() => ({})),
  resolveClawDaemonDir: vi.fn((_root: unknown, id: unknown) => `/tmp/chestnut/claws/${String(id)}`),
}));

vi.mock('../../src/foundation/claw-identity/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/index.js')>();
  return {
    ...actual,
    getChestnutRoot: () => '/tmp/chestnut',
    getClawConfigPath: (name: string) => `/tmp/chestnut/claws/${name}/config.yaml`,
  };
});

vi.mock('../../src/core/claw-topology/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/claw-topology/index.js')>();
  return {
    ...actual,
    resolveClawDaemonDir: mocks.resolveClawDaemonDir,
  };
});

vi.mock('../../src/foundation/process-manager/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/process-manager/index.js')>();
  return {
    ...actual,
    createProcessManagerForCLI: () => mocks.pm,
    createAgentProcessManager: () => mocks.pm,
  };
});

import { clawDaemonCommand } from '../../src/cli/commands/claw-daemon.js';
import { stopCommand } from '../../src/cli/commands/claw-stop.js';
import type { ClawCommandDeps } from '../../src/cli/commands/claw-command-deps.js';

const DAEMON_DIR = '/tmp/chestnut/claws/claw-a';

function deps(): ClawCommandDeps {
  return {
    fsFactory: () => ({}) as never,
    rootConfig: {
      loadGlobal: () => ({}) as never,
      loadClaw: mocks.loadClaw as never,
    },
  } as unknown as ClawCommandDeps;
}

function committed(input: {
  mode: 'running' | 'stopped';
  revision: number;
  targetGenerationId: string | null;
}) {
  return {
    kind: 'committed' as const,
    requestId: 'request-1',
    intent: { revision: input.revision, mode: input.mode, requestId: 'request-1' },
    targetGenerationId: input.targetGenerationId,
    evidenceId: `intent:${input.revision}`,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveClawDaemonDir.mockImplementation((_root: unknown, id: unknown) => `/tmp/chestnut/claws/${String(id)}`);
  mocks.loadClaw.mockReturnValue({});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('phase 2280 C02: explicit CLI start/stop run intent', () => {
  it('commits running before ensuring the daemon', async () => {
    mocks.pm.requestRunMode.mockResolvedValue(committed({
      mode: 'running', revision: 1, targetGenerationId: null,
    }));
    mocks.pm.ensureRunning.mockResolvedValue({ kind: 'spawned', pid: 4242 });

    await clawDaemonCommand(deps(), 'claw-a');

    expect(mocks.pm.requestRunMode).toHaveBeenCalledWith(DAEMON_DIR, 'running');
    expect(mocks.pm.ensureRunning).toHaveBeenCalledTimes(1);
    expect(mocks.pm.requestRunMode.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.pm.ensureRunning.mock.invocationCallOrder[0]);
  });

  it('refuses to spawn when the running intent commit is blocked', async () => {
    mocks.pm.requestRunMode.mockResolvedValue({
      kind: 'blocked', requestId: 'request-1', evidenceId: 'intent:unknown',
    });

    await expect(clawDaemonCommand(deps(), 'claw-a'))
      .rejects.toThrow(/Failed to commit running intent/);
    expect(mocks.pm.ensureRunning).not.toHaveBeenCalled();
  });

  it('commits stopped and stops exactly the observed generation + revision', async () => {
    mocks.pm.requestRunMode.mockResolvedValue(committed({
      mode: 'stopped', revision: 2, targetGenerationId: 'generation-1',
    }));
    mocks.pm.stopGeneration.mockResolvedValue({ kind: 'stopped', pid: 123, via: 'sigterm' });

    await stopCommand(deps(), 'claw-a');

    expect(mocks.pm.requestRunMode).toHaveBeenCalledWith(DAEMON_DIR, 'stopped');
    expect(mocks.pm.stopGeneration).toHaveBeenCalledWith(DAEMON_DIR, {
      expectedGeneration: 'generation-1',
      expectedIntentRevision: 2,
      cause: 'requested_stop',
    });
    expect(mocks.pm.requestRunMode.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.pm.stopGeneration.mock.invocationCallOrder[0]);
  });

  it('does not stop a target when the stopped commit observed no generation', async () => {
    mocks.pm.requestRunMode.mockResolvedValue(committed({
      mode: 'stopped', revision: 2, targetGenerationId: null,
    }));

    await stopCommand(deps(), 'claw-a');

    expect(mocks.pm.stopGeneration).not.toHaveBeenCalled();
  });
});
