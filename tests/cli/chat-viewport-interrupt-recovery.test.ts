/** Recovered motion Esc targets the recovered trace through the real Daemon entry. */
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  DAEMON_HEARTBEAT_FILE,
  DAEMON_TURN_STATE_FILE,
  submitInterruptTarget,
} from '../../src/daemon/index.js';
import { createInterruptTargetStore } from '../../src/daemon/interrupt-target.js';
import { createInterruptTargetWatcher } from '../../src/daemon/interrupt-watcher.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { WatchEvent, WatcherFactory } from '../../src/foundation/file-watcher/index.js';
import { createTuiInputHandler, type InputHandlerDeps } from '../../src/viewport/chat-viewport-input.js';
import { recoverMotionTurnState } from '../../src/viewport/chat-viewport-turn-recovery.js';
import { cleanupTempDirSync, createTrackedTempDirSync } from '../utils/temp.js';

const TRACE = '0123456789abcdef';

describe('chat viewport recovered-turn Esc integration', () => {
  it('submits the recovered trace and wakes targeted reconciliation without a legacy file', async () => {
    const agentDir = createTrackedTempDirSync('viewport-esc-recovery-');
    try {
      const now = 1_000_000;
      const agentFs = new NodeFileSystem({ baseDir: agentDir });
      const store = createInterruptTargetStore({ fs: agentFs, clawId: 'motion' });
      await store.open(TRACE, 'v1:test-selection');
      agentFs.writeAtomicSync(DAEMON_TURN_STATE_FILE, JSON.stringify({
        schema_version: 1,
        phase: 'active',
        revision: 1,
        updatedAtMs: now - 1_000,
        startedAtMs: now - 2_000,
        clawId: 'motion',
        daemonPid: 4242,
        traceId: TRACE,
      }));
      agentFs.writeAtomicSync(DAEMON_HEARTBEAT_FILE, JSON.stringify({
        schema_version: 2,
        ts: now - 1_000,
        pid: 4242,
        generation_id: 'generation-current',
        start_time: 'start-current',
      }));

      let active = false;
      let visibleTarget: string | undefined;
      const turnTracker = {
        begin: vi.fn((traceId?: string) => { active = true; visibleTarget = traceId; }),
        forceReset: vi.fn(() => { active = false; visibleTarget = undefined; }),
        isActive: () => active,
        currentTarget: () => visibleTarget,
        requestInterrupt: vi.fn(() => ({ target: TRACE, generation: 1 })),
        resolveInterrupt: vi.fn(),
        failInterrupt: vi.fn(),
      };
      const audit = { write: vi.fn() };
      recoverMotionTurnState({
        fs: agentFs,
        clawId: 'motion',
        turnTracker,
        audit,
        now: () => now,
      });
      expect(visibleTarget).toBe(TRACE);

      const signalInterrupt = vi.fn();
      const onError = vi.fn();
      let watchCallback: (event: WatchEvent) => void = () => {
        throw new Error('watcher callback not captured');
      };
      const createWatcher: WatcherFactory = (_path, callback) => {
        watchCallback = callback;
        return {
          close: vi.fn(() => Promise.resolve()),
          isActive: () => true,
          getPath: () => path.join(agentDir, 'system', 'interrupts'),
        };
      };
      createInterruptTargetWatcher({
        agentDir,
        onTargets: () => {
          if (store.accepted(TRACE)) signalInterrupt(TRACE);
        },
        onError,
        createWatcher,
      });

      const input = createTuiInputHandler({
        audit: audit as unknown as InputHandlerDeps['audit'],
        turnTracker: turnTracker as unknown as InputHandlerDeps['turnTracker'],
        mainUI: {
          enterPhase: vi.fn(),
          clearPreview: vi.fn(),
          appendToBuffer: vi.fn(),
          flushStreamingNormal: vi.fn(),
        } as unknown as InputHandlerDeps['mainUI'],
        editor: { getText: () => '', setText: vi.fn() },
        requestRender: vi.fn(),
        resolveExit: vi.fn(),
        setShutdownReason: vi.fn(),
        submitInterruptTarget: traceId => submitInterruptTarget({
          fs: agentFs,
          clawId: 'motion',
          traceId,
        }),
      });

      expect(input('\x1b')).toEqual({ consume: true });
      await vi.waitFor(() => expect(turnTracker.resolveInterrupt).toHaveBeenCalledWith(
        { target: TRACE, generation: 1 },
        'accepted',
      ));
      expect(fs.existsSync(path.join(agentDir, 'interrupt'))).toBe(false);
      expect(store.accepted(TRACE)).toBe(true);

      watchCallback({
        type: 'addDir',
        path: path.join(agentDir, 'system', 'interrupts', `stop-${TRACE}`),
      });

      expect(signalInterrupt).toHaveBeenCalledExactlyOnceWith(TRACE);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      cleanupTempDirSync(agentDir);
    }
  });
});
