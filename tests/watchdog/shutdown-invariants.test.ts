/**
 * shutdown invariants — mechanical merge of the following source files
 * (no assertion logic changed):
 *  - watchdog-shutdown-guard.test.ts
 *  - handler-idempotent-install.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { _resetShutdownGuard, runWatchdogLoop } from '../../src/watchdog/watchdog.js';
import { createProcessManagerForCLI } from '../../src/foundation/process-manager/factories.js';
import { getNamedSubrootDir } from '../../src/foundation/claw-identity/index.js';
import { readWorkspaceWatchdogConfig } from '../../src/watchdog/workspace-config.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { setTimeout as setTimeoutP } from 'timers/promises';
import { aliveLiveness } from '../helpers/liveness-fixtures.js';
import { aliveWatchdogProcessDeps, lifecycleForLiveness } from '../helpers/watchdog-loop.js';

vi.mock('../../src/foundation/claw-identity/instance-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/instance-paths.js')>();
  return {
    ...actual,
    getNamedSubrootDir: vi.fn(),
  };
});

vi.mock('../../src/foundation/config-store/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/config-store/index.js')>();
  return {
    ...actual,
  };
});

vi.mock('../../src/assembly/config/config-load.js', async () => ({
  loadGlobalConfig: vi.fn(),
  isInitialized: vi.fn(),
  saveGlobalConfig: vi.fn(),
  loadClawConfig: vi.fn(),
  patchGlobalConfigPrimary: vi.fn(),
  saveClawConfig: vi.fn(),
  clawExists: vi.fn(() => true),
}));

// Phase 1289 Step C: watchdog runtime 消费自家 workspace config store
vi.mock('../../src/watchdog/workspace-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/watchdog/workspace-config.js')>();
  return {
    ...actual,
    readWorkspaceWatchdogConfig: vi.fn(),
  };
});

vi.mock('../../src/foundation/process-manager/factories.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/process-manager/factories.js')>();
  return {
    ...actual,
    createProcessManagerForCLI: vi.fn(),
  };
});

vi.mock('timers/promises', () => ({
  setTimeout: vi.fn().mockResolvedValue(undefined),
}));

describe('watchdog-shutdown-guard', () => {
  const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });

  describe('watchdog signal handler lifecycle (phase 994 A.1)', () => {
    let tmpDir: string;

    beforeEach(() => {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      tmpDir = path.join(tmpdir(), `wd-sig-${randomUUID()}`);
      const chestnutDir = path.join(tmpDir, '.chestnut');
      fs.mkdirSync(path.join(chestnutDir, 'motion', 'logs'), { recursive: true });
      fs.mkdirSync(path.join(chestnutDir, 'logs'), { recursive: true });
      vi.mocked(getNamedSubrootDir).mockReturnValue(path.join(chestnutDir, 'motion'));
      vi.mocked(readWorkspaceWatchdogConfig).mockReturnValue({
        interval_ms: 100,
      });

      const mockPm = {
        liveness: vi.fn().mockReturnValue(aliveLiveness()),
        isAlive: vi.fn().mockReturnValue(true),
        spawn: vi.fn().mockResolvedValue(9999),
        stop: vi.fn().mockResolvedValue(undefined),
        inspectLifecycle: vi.fn(() => lifecycleForLiveness(aliveLiveness())),
      } as unknown as import('../../src/foundation/process-manager/index.js').ProcessManager;
      vi.mocked(createProcessManagerForCLI).mockReturnValue(mockPm);

      _resetShutdownGuard();
    });

    afterEach(() => {
      _resetShutdownGuard();
      vi.clearAllMocks();
      vi.restoreAllMocks();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function runLoopForOneTick(): Promise<void> {
      const originalSetTimeout = vi.mocked(setTimeoutP);
      originalSetTimeout.mockImplementationOnce(async () => {
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
        process.emit('SIGTERM');
        exitSpy.mockRestore();
      });
      try {
        await runWatchdogLoop(fsFactory, aliveWatchdogProcessDeps());
      } catch {
        // process.exit mock may throw — expected
      }
    }

    it('runWatchdogLoop + _resetShutdownGuard does not accumulate listeners', async () => {
      const initialSigterm = process.listenerCount('SIGTERM');
      const initialSigint = process.listenerCount('SIGINT');

      await runLoopForOneTick();
      expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1);
      expect(process.listenerCount('SIGINT')).toBe(initialSigint + 1);

      _resetShutdownGuard();
      expect(process.listenerCount('SIGTERM')).toBe(initialSigterm);
      expect(process.listenerCount('SIGINT')).toBe(initialSigint);

      await runLoopForOneTick();
      expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1);
      expect(process.listenerCount('SIGINT')).toBe(initialSigint + 1);

      _resetShutdownGuard();
      expect(process.listenerCount('SIGTERM')).toBe(initialSigterm);
      expect(process.listenerCount('SIGINT')).toBe(initialSigint);
    });
  });
});

describe('handler-idempotent-install', () => {
  const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });

  describe('watchdog handler idempotent install (phase 1034 / audit-2026-05-17 NEW.P1 A.1)', () => {
    let tmpDir: string;

    beforeEach(() => {
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      tmpDir = path.join(tmpdir(), `wd-idem-${randomUUID()}`);
      const chestnutDir = path.join(tmpDir, '.chestnut');
      fs.mkdirSync(path.join(chestnutDir, 'motion', 'logs'), { recursive: true });
      fs.mkdirSync(path.join(chestnutDir, 'logs'), { recursive: true });
      vi.mocked(getNamedSubrootDir).mockReturnValue(path.join(chestnutDir, 'motion'));
      vi.mocked(readWorkspaceWatchdogConfig).mockReturnValue({
        interval_ms: 100,
      });

      const mockPm = {
        liveness: vi.fn().mockReturnValue(aliveLiveness()),
        isAlive: vi.fn().mockReturnValue(true),
        spawn: vi.fn().mockResolvedValue(9999),
        stop: vi.fn().mockResolvedValue(undefined),
        inspectLifecycle: vi.fn(() => lifecycleForLiveness(aliveLiveness())),
      } as unknown as import('../../src/foundation/process-manager/index.js').ProcessManager;
      vi.mocked(createProcessManagerForCLI).mockReturnValue(mockPm);

      _resetShutdownGuard();
    });

    afterEach(() => {
      _resetShutdownGuard();
      vi.clearAllMocks();
      vi.restoreAllMocks();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function runLoopForOneTick(): Promise<void> {
      const originalSetTimeout = vi.mocked(setTimeoutP);
      originalSetTimeout.mockImplementationOnce(async () => {
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
        process.emit('SIGTERM');
        exitSpy.mockRestore();
      });
      try {
        await runWatchdogLoop(fsFactory, aliveWatchdogProcessDeps());
      } catch {
        // process.exit mock may throw — expected
      }
    }

    it('single runWatchdogLoop install → SIGTERM/SIGINT listener count each === 1', async () => {
      const initialSigterm = process.listenerCount('SIGTERM');
      const initialSigint = process.listenerCount('SIGINT');

      await runLoopForOneTick();

      expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1);
      expect(process.listenerCount('SIGINT')).toBe(initialSigint + 1);
    });

    // Reverse invariant: removeListener defense is verified by the assertion below
    // (duringLoop2Sigterm === initialSigterm + 1, not + 2).
    // phase 1217 r131 C.4: removed empty placeholder it() block (隐绿 anti-pattern)
    it('re-entry (no _resetShutdownGuard between) → listener count remains === 1 each (idempotent)', async () => {
      const initialSigterm = process.listenerCount('SIGTERM');
      const initialSigint = process.listenerCount('SIGINT');

      // Loop 1
      await runLoopForOneTick();
      expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1);
      expect(process.listenerCount('SIGINT')).toBe(initialSigint + 1);

      // Intentionally skip _resetShutdownGuard to simulate re-entry without cleanup

      // Loop 2 — idempotent install should clean up prior handlers
      // Need to mock setTimeout so loop2 exits after SIGTERM
      const originalSetTimeout = vi.mocked(setTimeoutP);
      originalSetTimeout.mockImplementationOnce(async () => {
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
        process.emit('SIGTERM');
        exitSpy.mockRestore();
      });

      const loop2 = runWatchdogLoop(fsFactory, aliveWatchdogProcessDeps());
      await new Promise((resolve) => setImmediate(resolve));
      const duringLoop2Sigterm = process.listenerCount('SIGTERM');
      const duringLoop2Sigint = process.listenerCount('SIGINT');
      try { await loop2; } catch { /* expected */ }

      expect(duringLoop2Sigterm).toBe(initialSigterm + 1);
      expect(duringLoop2Sigint).toBe(initialSigint + 1);
    });

  });
});
