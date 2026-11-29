/**
 * watchdog-cli stop: owner-less candidates are diagnostic only (phase 2280 B08).
 *
 * A missing/malformed/legacy owner record must never be replaced by an argv or
 * pid scan, and must never produce a signal.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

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

const mockKill = vi.hoisted(() => vi.fn());
const mockInspectWatchdogOwner = vi.hoisted(() => vi.fn(() => ({ kind: 'none' })));
const mockRemoveWatchdogPid = vi.hoisted(() => vi.fn());

vi.mock('../../src/foundation/claw-identity/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/index.js')>();
  return {
    ...actual,
    getChestnutRoot: vi.fn(() => '/tmp/test/.chestnut'),
  };
});

vi.mock('../../src/foundation/process-exec/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/process-exec/index.js')>();
  return { ...actual, kill: mockKill };
});

vi.mock('../../src/watchdog/watchdog-context.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/watchdog/watchdog-context.js')>();
  return {
    ...actual,
    getAuditWriter: vi.fn(() => ({
      write: mockAuditState.write,
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
    })),
  };
});

vi.mock('../../src/watchdog/watchdog-pid.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/watchdog/watchdog-pid.js')>();
  return {
    ...actual,
    inspectWatchdogOwner: mockInspectWatchdogOwner,
    removeWatchdogPid: mockRemoveWatchdogPid,
  };
});

import { stopCommand } from '../../src/cli/commands/watchdog-cli.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';

const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });

beforeEach(() => {
  mockAuditState.clear();
  vi.clearAllMocks();
  mockKill.mockImplementation(() => {});
  mockInspectWatchdogOwner.mockReturnValue({ kind: 'none' });
});

describe('watchdog-cli stop — owner-less candidates are diagnostic', () => {
  it('reports not running when no owner fact exists and never signals a discovered pid', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await stopCommand(fsFactory);

    expect(consoleSpy).toHaveBeenCalledWith('Watchdog is not running');
    expect(mockKill).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('rejects a malformed owner record without adopting a replacement', async () => {
    mockInspectWatchdogOwner.mockReturnValue({
      kind: 'malformed', source: 'active', cause: new Error('broken owner record'),
    });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(stopCommand(fsFactory)).rejects.toThrow(/stop was not confirmed/);
    expect(mockKill).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('rejects a legacy live owner record instead of synthesizing a stepwise identity', async () => {
    mockInspectWatchdogOwner.mockReturnValue({
      kind: 'alive',
      pid: 8888,
      source: 'legacy',
      workspaceRoot: '/tmp/test',
      owner: {
        schema_version: 1,
        attempt_id: 'legacy-attempt',
        owner_token: 'legacy-token',
        pid: 8888,
        process_start_time: 'Tue Nov 10 13:27:59 2026',
        workspace_root: '/tmp/test',
        created_at: '2026-11-29T00:00:00.000Z',
      },
      decoded: { kind: 'decoded', value: '{}' },
      observation: { kind: 'alive', evidence: { version: 1, atMs: 0, facts: [] } },
    });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(stopCommand(fsFactory)).rejects.toThrow(/stop was not confirmed/);
    expect(mockKill).not.toHaveBeenCalled();
    expect(mockRemoveWatchdogPid).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
