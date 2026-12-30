import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { createTurnTracker } from '../../src/viewport/chat-viewport-turn-tracker.js';
import { createTuiInputHandler, type InputHandlerDeps } from '../../src/viewport/chat-viewport-input.js';
import type { DaemonInterruptResult } from '../../src/daemon/index.js';
import type { MainTurnUIController } from '../../src/viewport/main-turn-ui.js';
import { initOwnStateFromHistory } from '../../src/viewport/chat-viewport-init.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import {
  buildInterruptRuntimeChild,
  prepareInterruptRuntimeRoot,
  pressEscapeForVisibleTurn,
  startInterruptRuntimeChild,
  stopAllInterruptRuntimeChildren,
} from '../helpers/interrupt-runtime-driver.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';
import {
  TEST_ESBUILD_BUNDLE_SETUP_TIMEOUT_MS,
  TEST_INTERRUPT_CLEANUP_TIMEOUT_MS,
} from '../helpers/test-timeouts.js';

const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';
let cliBundleDir: string;
let cliChildBundle: string;

beforeAll(async () => {
  cliBundleDir = await createTrackedTempDir('interrupt-cli-child-build-');
  cliChildBundle = path.join(cliBundleDir, 'interrupt-runtime-child.mjs');
  buildInterruptRuntimeChild(cliChildBundle);
}, TEST_ESBUILD_BUNDLE_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await stopAllInterruptRuntimeChildren();
  await cleanupTempDir(cliBundleDir);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createMainUI() {
  return {
    enterPhase: vi.fn(),
    flushThinking: vi.fn(),
    flushStreaming: vi.fn(),
    flushStreamingNormal: vi.fn(),
    clearPreview: vi.fn(),
    appendToBuffer: vi.fn(),
  };
}

function createTracker(timeout = TEST_INTERRUPT_CLEANUP_TIMEOUT_MS) {
  const mainUI = createMainUI();
  const tracker = createTurnTracker({
    mainUI: mainUI as unknown as MainTurnUIController,
    INTERRUPT_CLEANUP_TIMEOUT_MS: timeout,
  });
  return { tracker, mainUI };
}

function inputFor(
  tracker: ReturnType<typeof createTracker>['tracker'],
  submit: (traceId: string) => Promise<DaemonInterruptResult>,
  mainUI: ReturnType<typeof createMainUI>,
) {
  return createTuiInputHandler({
    audit: { write: vi.fn() },
    turnTracker: tracker,
    mainUI: mainUI as unknown as MainTurnUIController,
    editor: { getText: () => 'draft remains', setText: vi.fn() },
    requestRender: vi.fn(),
    resolveExit: vi.fn(),
    setShutdownReason: vi.fn(),
    submitInterruptTarget: submit,
  } as InputHandlerDeps);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('visible-target Esc request generations', () => {
  it('drives the real submission function against a running production child', async () => {
    const root = await createTrackedTempDir('interrupt-cli-real-child-');
    const clawId = 'interrupt-cli-real';
    const scenario = { root, clawId } as const;
    const { clawDir } = await prepareInterruptRuntimeRoot(scenario, [{ id: 'A' }]);
    const child = startInterruptRuntimeChild(cliChildBundle, scenario);
    try {
      await child.waitFor('ready');
      const opened = await child.waitFor('target_open');
      await child.waitFor('provider_entered');
      const result = await pressEscapeForVisibleTurn(clawDir, clawId, String(opened.traceId));
      expect(result).toEqual({ target: String(opened.traceId), decision: 'accepted' });
      await child.waitFor('provider_aborted');
      await child.waitFor('inputs_done');
      expect(child.providerEvents()).toHaveLength(1);
    } finally {
      await child.stop();
      await cleanupTempDir(root);
    }
  });
  it('distinguishes pending and accepted without claiming the remote turn completed', async () => {
    const { tracker, mainUI } = createTracker();
    tracker.begin(A);
    const result = deferred<DaemonInterruptResult>();
    const input = inputFor(tracker, () => result.promise, mainUI);

    input('\x1b');
    expect(mainUI.enterPhase).toHaveBeenLastCalledWith('interrupting', 'Interrupt requested; awaiting confirmation…');
    expect(tracker.isActive()).toBe(true);

    result.resolve({ target: A, decision: 'accepted' });
    await result.promise;
    await vi.waitFor(() => expect(mainUI.enterPhase).toHaveBeenLastCalledWith(
      'interrupting',
      'Interrupt accepted; waiting for this turn to end…',
    ));
    expect(tracker.currentTarget()).toBe(A);
    expect(tracker.isActive()).toBe(true);
    expect(mainUI.appendToBuffer).not.toHaveBeenCalledWith(expect.stringContaining('completed'));
  });

  it.each([
    ['accepted', 'Interrupt accepted; waiting for this turn to end…'],
    ['already_accepted', 'Interrupt already accepted; waiting for this turn to end…'],
  ] as const)('keeps %s as accepted-but-not-ended', async (decision, label) => {
    const { tracker, mainUI } = createTracker();
    tracker.begin(A);
    const input = inputFor(tracker, async target => ({ target, decision }), mainUI);
    input('\x1b');
    await vi.waitFor(() => expect(mainUI.enterPhase).toHaveBeenLastCalledWith('interrupting', label));
    expect(tracker.currentTarget()).toBe(A);
  });

  it('ended clears only the completed target and restores an operable idle state', async () => {
    const { tracker, mainUI } = createTracker();
    tracker.begin(A);
    const input = inputFor(tracker, async target => ({ target, decision: 'ended' }), mainUI);
    input('\x1b');

    await vi.waitFor(() => expect(tracker.isActive()).toBe(false));
    expect(tracker.currentTarget()).toBeUndefined();
    expect(mainUI.appendToBuffer).toHaveBeenCalledWith('Turn already ended; no interrupt was accepted.');
  });

  it.each(['unknown', 'failure'] as const)('%s keeps the target for an explicit same-ID retry', async kind => {
    const { tracker, mainUI } = createTracker();
    tracker.begin(A);
    const input = inputFor(
      tracker,
      kind === 'unknown'
        ? async target => ({ target, decision: 'unknown' })
        : () => Promise.reject(new Error('disk unavailable')),
      mainUI,
    );
    input('\x1b');

    await vi.waitFor(() => expect(mainUI.appendToBuffer).toHaveBeenCalled());
    expect(tracker.isActive()).toBe(true);
    expect(tracker.currentTarget()).toBe(A);
    expect(mainUI.enterPhase).toHaveBeenLastCalledWith('idle');
    expect(mainUI.appendToBuffer).toHaveBeenCalledWith(expect.stringContaining(
      kind === 'unknown' ? 'not confirmed' : 'submission failed',
    ));
  });

  it('timeout means unknown, retains the target, and permits a new generation', () => {
    vi.useFakeTimers();
    const { tracker, mainUI } = createTracker(100);
    tracker.begin(A);
    const first = tracker.requestInterrupt('esc');
    expect(first).not.toBeNull();

    vi.advanceTimersByTime(100);
    expect(tracker.isActive()).toBe(true);
    expect(tracker.currentTarget()).toBe(A);
    expect(mainUI.appendToBuffer).toHaveBeenCalledWith(expect.stringContaining('not confirmed'));

    const second = tracker.requestInterrupt('esc');
    expect(second?.generation).toBeGreaterThan(first!.generation);
    tracker.resolveInterrupt(first!, 'accepted');
    expect(mainUI.enterPhase).toHaveBeenLastCalledWith('interrupting', 'Interrupt requested; awaiting confirmation…');
  });

  it('late A success, failure, terminal and timer cannot change visible B', async () => {
    vi.useFakeTimers();
    const { tracker, mainUI } = createTracker(100);
    const submissions = new Map<string, ReturnType<typeof deferred<DaemonInterruptResult>>>();
    const input = inputFor(tracker, target => {
      const pending = deferred<DaemonInterruptResult>();
      submissions.set(target, pending);
      return pending.promise;
    }, mainUI);

    tracker.begin(A);
    input('\x1b');
    tracker.begin(B);
    input('\x1b');
    const bPhaseCalls = mainUI.enterPhase.mock.calls.length;

    submissions.get(A)!.resolve({ target: A, decision: 'accepted' });
    await submissions.get(A)!.promise;
    await Promise.resolve();
    expect(tracker.currentTarget()).toBe(B);
    expect(mainUI.enterPhase.mock.calls.length).toBe(bPhaseCalls);
    expect(tracker.end(A)).toBe(false);
    expect(tracker.forceReset(A)).toBe(false);
    expect(tracker.currentTarget()).toBe(B);

    vi.advanceTimersByTime(100);
    expect(mainUI.appendToBuffer).toHaveBeenCalledWith(expect.stringContaining('not confirmed'));
    expect(tracker.currentTarget()).toBe(B);
    expect(tracker.isActive()).toBe(true);
  });

  it('llm_start for the same target supplements state without resetting interrupting', async () => {
    const { tracker, mainUI } = createTracker();
    tracker.begin(A);
    const result = deferred<DaemonInterruptResult>();
    const input = inputFor(tracker, () => result.promise, mainUI);
    input('\x1b');

    tracker.llmStart(A);
    result.resolve({ target: A, decision: 'accepted' });
    await vi.waitFor(() => expect(mainUI.enterPhase).toHaveBeenLastCalledWith(
      'interrupting',
      'Interrupt accepted; waiting for this turn to end…',
    ));
  });

  it('ordinary replay binds trace IDs and ignores an old terminal for a newer target', () => {
    const { tracker } = createTracker();
    const events = [
      { type: 'turn_start', trace_id: A },
      { type: 'llm_start', trace_id: A },
      { type: 'turn_start', trace_id: B },
      { type: 'turn_end', trace_id: A },
      { type: 'turn_error', error: 'late legacy terminal' },
    ];
    const raw = `${events.map(event => JSON.stringify(event)).join('\n')}\n`;
    const fs = {
      statSync: vi.fn(() => ({ size: Buffer.byteLength(raw) })),
      readBytesSync: vi.fn(() => Buffer.from(raw)),
    } as unknown as FileSystem;

    initOwnStateFromHistory({
      isMotion: false,
      fs,
      streamPath: '/agent/stream.jsonl',
      turnTracker: tracker,
      audit: { write: vi.fn() } as never,
    });

    expect(tracker.currentTarget()).toBe(B);
    expect(tracker.isActive()).toBe(true);
  });

  it('destroy invalidates callbacks and clears the old timer', async () => {
    vi.useFakeTimers();
    const { tracker, mainUI } = createTracker(100);
    tracker.begin(A);
    const result = deferred<DaemonInterruptResult>();
    const input = inputFor(tracker, () => result.promise, mainUI);
    input('\x1b');
    tracker.destroy();

    result.resolve({ target: A, decision: 'accepted' });
    await result.promise;
    vi.advanceTimersByTime(100);
    expect(tracker.currentTarget()).toBeUndefined();
    expect(tracker.isActive()).toBe(false);
    expect(mainUI.appendToBuffer).not.toHaveBeenCalled();
  });
});
