/**
 * stop — owner-based daemon disposition (phase 2280 B06).
 *
 * The CLI no longer enumerates argv or sends daemon signals itself; each
 * resource's PM reconcile receipt is the only disposition authority.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const mockAuditState = vi.hoisted(() => {
  const events: Array<[string, ...(string | number)[]]> = [];
  return {
    events,
    clear: () => { events.length = 0; },
    write: (type: string, ...cols: (string | number)[]) => {
      events.push([type, ...cols]);
    },
  };
});

const mockReconcile = vi.hoisted(() => vi.fn());
const mockStop = vi.hoisted(() => vi.fn());
const mockStopWatchdog = vi.hoisted(() => vi.fn());
const mockMotionStop = vi.hoisted(() => vi.fn());
const mockCreateDirContext = vi.hoisted(() => vi.fn(() => ({
  fs: {},
  audit: {
    write: mockAuditState.write,
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  },
})));

vi.mock('../../src/foundation/claw-identity/instance-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/instance-paths.js')>();
  return {
    ...actual,
    getNamedSubrootDir: vi.fn(() => '/tmp/test/.chestnut/motion'),
  };
});
vi.mock('../../src/assembly/config/global-config-path.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/assembly/config/global-config-path.js')>();
  return {
    ...actual,
    getGlobalConfigPath: vi.fn(() => '/tmp/test/.chestnut/config.yaml'),
  };
});
vi.mock('../../src/watchdog/watchdog.js', () => ({
  stopCommand: vi.fn().mockResolvedValue(undefined),
  getWatchdogPid: vi.fn().mockReturnValue(null),
  inspectWatchdogLivenessForCli: vi.fn().mockReturnValue('not_running'),
  removeWatchdogPid: vi.fn(),
}));
vi.mock('../../src/watchdog/orphan-sweep.js', () => ({
  sweepOrphanWatchdogs: vi.fn().mockResolvedValue({ kind: 'clear', killed: [], skipped: [], failures: [] }),
}));
vi.mock('../../src/core/claw-topology/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/claw-topology/index.js')>();
  return {
    ...actual,
    enumerateOrdinaryClaws: vi.fn(() => ({ valid: ['claw-a'], invalid: [] })),
    resolveClawDaemonDir: vi.fn((name: unknown) => `/tmp/test/claws/${String(name)}`),
  };
});
vi.mock('../../src/cli/commands/motion.js', () => ({
  stopCommand: mockMotionStop,
}));
vi.mock('../../src/watchdog/watchdog-control.js', () => ({
  stopWatchdog: mockStopWatchdog,
}));
vi.mock('../../src/foundation/process-manager/factories.js', () => ({
  createProcessManagerForCLI: vi.fn(() => ({
    stop: mockStop,
    reconcileProcesses: mockReconcile,
    requestRunMode: vi.fn().mockResolvedValue({
      kind: 'committed',
      requestId: 'request-1',
      intent: { revision: 1, mode: 'stopped', requestId: 'request-1' },
      targetGenerationId: 'gen-1',
      evidenceId: 'intent:1',
    }),
    stopGeneration: vi.fn().mockResolvedValue({ kind: 'stopped', pid: 12345, via: 'already_dead' }),
  })),
}));
vi.mock('../../src/foundation/audit/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/audit/index.js')>();
  return {
    ...actual,
    createDirContext: mockCreateDirContext,
    createWorkspaceAudit: vi.fn(),
  };
});
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readdirSync: vi.fn().mockReturnValue([]),
    statSync: vi.fn().mockReturnValue({ isDirectory: () => true }),
    writeFileSync: vi.fn(),
    openSync: vi.fn().mockReturnValue(1),
    fsyncSync: vi.fn(),
    closeSync: vi.fn(),
    renameSync: vi.fn(),
    unlinkSync: vi.fn(),
    existsSync: vi.fn().mockReturnValue(true),
  };
});

import { stopAllCommand } from '../../src/cli/commands/stop.js';
import { enumerateOrdinaryClaws } from '../../src/core/claw-topology/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';

const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });
const stopDeps = { fsFactory };

function completeReceipt(): Record<string, unknown> {
  return { kind: 'complete', requestId: 'request-1', summary: 'disposed 0 owned target(s)', targets: [] };
}

function blockedReceipt(): Record<string, unknown> {
  return {
    kind: 'blocked',
    requestId: 'request-1',
    summary: 'owned targets incomplete: gen-orphan=unknown',
    targets: [{ generationId: 'gen-orphan', outcome: 'unknown', evidenceId: 'step_blocked' }],
  };
}

beforeEach(() => {
  mockAuditState.clear();
  vi.clearAllMocks();
  vi.mocked(fs.readdirSync).mockReset().mockReturnValue([]);
  vi.mocked(fs.statSync).mockReset().mockReturnValue({ isDirectory: () => true });
  vi.mocked(fs.writeFileSync).mockReset().mockImplementation(() => {});
  vi.mocked(fs.openSync).mockReset().mockReturnValue(1);
  vi.mocked(fs.fsyncSync).mockReset().mockImplementation(() => {});
  vi.mocked(fs.closeSync).mockReset().mockImplementation(() => {});
  vi.mocked(fs.renameSync).mockReset().mockImplementation(() => {});
  vi.mocked(fs.unlinkSync).mockReset().mockImplementation(() => {});
  vi.mocked(fs.existsSync).mockReset().mockReturnValue(true);

  mockStopWatchdog.mockReset().mockResolvedValue({ kind: 'not_running', reason: 'no_process' });
  mockMotionStop.mockReset().mockResolvedValue({ kind: 'stopped', pid: 12345, via: 'already_dead' });
  mockStop.mockReset().mockResolvedValue({ kind: 'stopped', pid: 12345, via: 'already_dead' });
  mockReconcile.mockReset().mockResolvedValue(completeReceipt());
  mockCreateDirContext.mockReset().mockImplementation(() => ({
    fs: {},
    audit: {
      write: mockAuditState.write,
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    },
  }));
});

describe('stop — owner-based daemon disposition', () => {
  it('reconciles every enumerated claw through the resource owner', async () => {
    await expect(stopAllCommand(stopDeps)).resolves.toBeUndefined();
    expect(mockReconcile).toHaveBeenCalledTimes(1);
    expect(mockReconcile).toHaveBeenCalledWith(
      expect.anything(),
      { cause: 'requested_stop', selection: 'retired' },
    );
    expect(mockAuditState.events.map(event => event[0])).toContain('cli_daemon_stop');
  });

  it('turns a blocked owner receipt into a terminal error with the receipt summary', async () => {
    mockReconcile.mockResolvedValue(blockedReceipt());
    await expect(stopAllCommand(stopDeps)).rejects.toThrow(
      /owner disposition blocked for .*owned targets incomplete: gen-orphan=unknown/,
    );
    expect(mockReconcile).toHaveBeenCalledTimes(1);
  });

  it('surfaces structured candidate-read evidence from the owner receipt', async () => {
    const source = '/tmp/test/claws/claw-a/status/process/retired';
    mockReconcile.mockResolvedValue({
      kind: 'blocked',
      requestId: 'request-2',
      summary: `candidate read failed: ${source}=list_failed`,
      targets: [],
      problems: [{
        source,
        reason: 'list_failed',
        evidenceId: `candidate:${source}:list_failed`,
        evidence: {
          version: 1,
          atMs: 1,
          facts: [{
            operation: 'candidate_read',
            outcome: 'list_failed',
            source,
            detail: { code: 'EACCES', syscall: 'stat', path: source },
          }],
        },
      }],
    });

    await expect(stopAllCommand(stopDeps)).rejects.toThrow(
      /owner disposition blocked for claw-a: candidate read failed: .*retired=list_failed/,
    );
    const blockedEvents = mockAuditState.events.filter(
      event => event[0] === 'cli_daemon_stop' && event.includes('owner_disposition=blocked'),
    );
    expect(blockedEvents).toHaveLength(1);
    expect(blockedEvents[0]).toEqual(expect.arrayContaining([
      `sources=${source}:list_failed`,
      expect.stringContaining('EACCES'),
    ]));
  });

  it('continues claw stop and reconcile when Motion fails', async () => {
    mockMotionStop.mockResolvedValue({
      kind: 'failed', stage: 'signal', reason: 'motion unavailable',
    });
    await expect(stopAllCommand(stopDeps)).rejects.toThrow(/motion failed: failed: signal: motion unavailable/);
    expect(mockReconcile).toHaveBeenCalledTimes(1);
  });

  it('keeps a non-ENOENT claw enumeration error terminal', async () => {
    vi.mocked(enumerateOrdinaryClaws).mockImplementationOnce(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    await expect(stopAllCommand(stopDeps)).rejects.toThrow(/claw enumeration/);
    expect(mockReconcile).not.toHaveBeenCalled();
  });
});
