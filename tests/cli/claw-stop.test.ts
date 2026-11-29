/**
 * claw-stop command tests (phase 2280 C02: stop intent owns the operation).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stopCommand } from '../../src/cli/commands/claw-stop.js';
import { CliError } from '../../src/cli/errors.js';
import { getClawConfigPath, getChestnutRoot } from '../../src/foundation/claw-identity/index.js';
import { resolveClawDaemonDir } from '../../src/core/claw-topology/index.js';
import { createProcessManagerForCLI } from '../../src/foundation/process-manager/index.js';
import { makeClawCommandDeps, type FakeClawCommandDeps } from '../helpers/claw-command-deps.js';

const fsFactory = (baseDir: string) => ({
  writeAtomic: vi.fn(),
  delete: vi.fn(),
  existsSync: vi.fn(),
  statSync: vi.fn(),
  readBytesSync: vi.fn(),
} as any);

vi.mock('../../src/foundation/claw-identity/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/index.js')>();
  return {
    ...actual,
    getClawConfigPath: vi.fn(),
    getChestnutRoot: vi.fn(),
  };
});

vi.mock('../../src/core/claw-topology/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/claw-topology/index.js')>();
  return {
    ...actual,
    resolveClawDaemonDir: vi.fn(),
  };
});

vi.mock('../../src/foundation/process-manager/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/process-manager/index.js')>();
  return {
    ...actual,
    createProcessManagerForCLI: vi.fn(),
  };
});

const DAEMON_DIR = '/tmp/chestnut/claws/test-claw/daemon';

function committed(targetGenerationId: string | null) {
  return {
    kind: 'committed' as const,
    requestId: 'request-1',
    intent: { revision: 2, mode: 'stopped' as const, requestId: 'request-1' },
    targetGenerationId,
    evidenceId: 'intent:revision-2',
  };
}

function pmMock(input: {
  intent?: unknown;
  stop?: unknown;
}) {
  const stopGeneration = vi.fn().mockResolvedValue(
    input.stop ?? { kind: 'stopped', pid: 123, via: 'sigterm' },
  );
  const requestRunMode = vi.fn().mockResolvedValue(input.intent ?? committed('gen-1'));
  return { requestRunMode, stopGeneration };
}

describe('claw-stop', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let commandDeps: FakeClawCommandDeps;
  const mockAudit = {
    write: vi.fn(),
    preview: vi.fn((s: string) => s),
    message: vi.fn((s: string) => s),
    summary: vi.fn((s: string) => s),
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockAudit.write.mockClear();

    commandDeps = makeClawCommandDeps(fsFactory);
    vi.mocked(getClawConfigPath).mockReturnValue('/tmp/chestnut/claws/test-claw/config.yaml');
    vi.mocked(getChestnutRoot).mockReturnValue('/tmp/chestnut');
    vi.mocked(resolveClawDaemonDir).mockReturnValue(DAEMON_DIR);
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    vi.clearAllMocks();
  });

  it('commits stopped intent, stops the observed generation, and audits success', async () => {
    const pm = pmMock({});
    vi.mocked(createProcessManagerForCLI).mockReturnValue(pm as any);

    await stopCommand(commandDeps, 'test-claw', { audit: mockAudit as any });

    expect(pm.requestRunMode).toHaveBeenCalledWith(DAEMON_DIR, 'stopped');
    expect(pm.stopGeneration).toHaveBeenCalledWith(DAEMON_DIR, {
      expectedGeneration: 'gen-1',
      expectedIntentRevision: 2,
      cause: 'requested_stop',
    });
    expect(mockAudit.write).toHaveBeenCalledWith(
      'cli_claw_stop',
      'name=test-claw',
      'status=success',
    );
  });

  it('reports unconfirmed exit for intent_recorded instead of stopped', async () => {
    const pm = pmMock({ stop: { kind: 'intent_recorded' } });
    vi.mocked(createProcessManagerForCLI).mockReturnValue(pm as any);

    await stopCommand(commandDeps, 'test-claw', { audit: mockAudit as any });

    expect(mockAudit.write).toHaveBeenCalledWith(
      'cli_claw_stop',
      'name=test-claw',
      'status=intent_recorded',
    );
    expect(consoleLogSpy).toHaveBeenCalledWith(
      'Claw "test-claw" stop intent recorded; daemon exit not confirmed',
    );
    expect(consoleLogSpy).not.toHaveBeenCalledWith('✓ Stopped Claw "test-claw"');
  });

  it('refuses to stop when the intent commit is blocked', async () => {
    const pm = pmMock({
      intent: { kind: 'blocked', requestId: 'request-1', evidenceId: 'intent:unknown' },
    });
    vi.mocked(createProcessManagerForCLI).mockReturnValue(pm as any);

    await expect(stopCommand(commandDeps, 'test-claw', { audit: mockAudit as any }))
      .rejects.toBeInstanceOf(CliError);

    expect(pm.stopGeneration).not.toHaveBeenCalled();
    expect(mockAudit.write).toHaveBeenCalledWith(
      'cli_claw_stop',
      'name=test-claw',
      'status=intent_blocked',
      'evidence=intent:unknown',
    );
  });

  it('keeps the stopped intent explicit when termination fails', async () => {
    const pm = pmMock({
      stop: { kind: 'failed', stage: 'signal', reason: 'kill ESRCH' },
    });
    vi.mocked(createProcessManagerForCLI).mockReturnValue(pm as any);

    await expect(stopCommand(commandDeps, 'test-claw', { audit: mockAudit as any }))
      .rejects.toThrow(/intent committed as stopped; process not exited/);

    expect(mockAudit.write).toHaveBeenCalledWith(
      'cli_claw_stop',
      'name=test-claw',
      'status=failed',
      'stopped_intent=committed',
      'stage=signal',
      'reason=kill ESRCH',
    );
  });

  it('does not call stopGeneration when the commit observed no target generation', async () => {
    const pm = pmMock({ intent: committed(null) });
    vi.mocked(createProcessManagerForCLI).mockReturnValue(pm as any);

    await stopCommand(commandDeps, 'test-claw', { audit: mockAudit as any });

    expect(pm.stopGeneration).not.toHaveBeenCalled();
    expect(mockAudit.write).toHaveBeenCalledWith(
      'cli_claw_stop',
      'name=test-claw',
      'status=not_running',
    );
  });

  it('missing claw → existing CliError before ProcessManager construction', async () => {
    commandDeps.rootConfig.loadClaw.mockReturnValue(undefined);
    await expect(stopCommand(commandDeps, 'test-claw')).rejects.toThrow('Claw "test-claw" does not exist');
    expect(createProcessManagerForCLI).not.toHaveBeenCalled();
  });

  it('damaged global config does not affect stop and loadGlobal is not called', async () => {
    const sentinel = new Error('global config sentinel');
    commandDeps.rootConfig.loadGlobal.mockImplementation(() => { throw sentinel; });
    const pm = pmMock({});
    vi.mocked(createProcessManagerForCLI).mockReturnValue(pm as any);

    await expect(stopCommand(commandDeps, 'test-claw')).resolves.toBeUndefined();

    expect(commandDeps.rootConfig.loadGlobal).not.toHaveBeenCalled();
    expect(pm.stopGeneration).toHaveBeenCalledTimes(1);
  });

  it('claw config failure propagates the same instance', async () => {
    const sentinel = new Error('claw config sentinel');
    commandDeps.rootConfig.loadClaw.mockImplementation(() => { throw sentinel; });
    await expect(stopCommand(commandDeps, 'test-claw')).rejects.toBe(sentinel);
    expect(createProcessManagerForCLI).not.toHaveBeenCalled();
  });
});
