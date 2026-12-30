/**
 * Visible-turn identity and Esc submission state.
 *
 * A request is valid only for the target and generation captured at key time.
 * Terminal events for an older trace cannot clear a newer visible turn.
 */
import { formatErr } from '../foundation/node-utils/index.js';
import type {
  InterruptDecision,
  InterruptRequest,
  TurnTracker,
} from './chat-viewport-types.js';

interface TurnTrackerDeps {
  mainUI: {
    enterPhase(phase: string, label?: string): void;
    flushThinking(): void;
    flushStreaming(): void;
    flushStreamingNormal(): void;
    clearPreview(): void;
    appendToBuffer(text: string): unknown;
  };
  INTERRUPT_CLEANUP_TIMEOUT_MS: number;
}

export function createTurnTracker(deps: TurnTrackerDeps): TurnTracker {
  const { mainUI, INTERRUPT_CLEANUP_TIMEOUT_MS } = deps;
  type TurnPhase = 'idle' | 'active' | 'interrupting';
  let phase: TurnPhase = 'idle';
  let target: string | undefined;
  let interruptSource: 'esc' | null = null;
  let generation = 0;
  let pending: InterruptRequest | null = null;
  let escTimeoutId: ReturnType<typeof setTimeout> | null = null;

  const clearEscTimeout = (): void => {
    if (escTimeoutId) {
      clearTimeout(escTimeoutId);
      escTimeoutId = null;
    }
  };

  const cleanupUI = (): void => {
    mainUI.enterPhase('idle');
    mainUI.flushThinking();
    mainUI.flushStreaming();
    mainUI.clearPreview();
  };

  const notice = (text: string): void => {
    mainUI.appendToBuffer(text);
    mainUI.flushStreamingNormal();
  };

  // A terminal without identity cannot prove that it belongs to the visible
  // targeted turn. Legacy target-less turns can still be reset for display.
  const matches = (traceId?: string): boolean => !target || target === traceId;

  const reset = (cleanup: boolean): boolean => {
    clearEscTimeout();
    pending = null;
    target = undefined;
    interruptSource = null;
    phase = 'idle';
    if (cleanup) cleanupUI();
    return true;
  };

  const isCurrent = (request: InterruptRequest): boolean => pending === request
    && request.target === target
    && request.generation === generation
    && phase !== 'idle';

  const restoreUnconfirmed = (text: string): void => {
    clearEscTimeout();
    pending = null;
    interruptSource = null;
    phase = 'active';
    cleanupUI();
    notice(text);
  };

  return {
    begin(traceId) {
      clearEscTimeout();
      pending = null;
      interruptSource = null;
      target = traceId;
      phase = 'active';
    },

    llmStart(traceId) {
      if (target && (!traceId || traceId === target)) {
        if (phase === 'idle') phase = 'active';
        return;
      }
      if (!target && !traceId && phase !== 'idle') return;
      clearEscTimeout();
      pending = null;
      interruptSource = null;
      target = traceId;
      phase = 'active';
    },

    end(traceId) {
      if (!matches(traceId)) return false;
      return reset(true);
    },

    abort(traceId) {
      // daemon-dead calls abort() without an event argument and must always
      // reset; stream handlers pass trace_id explicitly, including undefined.
      if (arguments.length > 0 && !matches(traceId)) return false;
      return reset(true);
    },

    interrupted(traceId) {
      if (!matches(traceId)) return false;
      return reset(true);
    },

    requestInterrupt(source) {
      if (!target || phase === 'idle') return null;
      clearEscTimeout();
      const request: InterruptRequest = { target, generation: ++generation };
      pending = request;
      phase = 'interrupting';
      interruptSource = source;
      mainUI.enterPhase('interrupting', 'Interrupt requested; awaiting confirmation…');
      escTimeoutId = setTimeout(() => {
        escTimeoutId = null;
        if (!isCurrent(request)) return;
        restoreUnconfirmed('Interrupt was not confirmed; this turn may still be running. Press Esc to retry.');
      }, INTERRUPT_CLEANUP_TIMEOUT_MS);
      return request;
    },

    resolveInterrupt(request, decision: InterruptDecision) {
      if (!isCurrent(request)) return;
      clearEscTimeout();
      if (decision === 'accepted' || decision === 'already_accepted') {
        phase = 'interrupting';
        mainUI.enterPhase(
          'interrupting',
          decision === 'accepted'
            ? 'Interrupt accepted; waiting for this turn to end…'
            : 'Interrupt already accepted; waiting for this turn to end…',
        );
        return;
      }
      if (decision === 'ended') {
        reset(true);
        notice('Turn already ended; no interrupt was accepted.');
        return;
      }
      restoreUnconfirmed('Interrupt was not confirmed; this turn may still be running. Press Esc to retry.');
    },

    failInterrupt(request, error) {
      if (!isCurrent(request)) return;
      restoreUnconfirmed(`Interrupt submission failed: ${formatErr(error)}. The turn was not confirmed interrupted.`);
    },

    currentTarget() { return target; },

    forceReset(traceId) {
      if (arguments.length > 0 && !matches(traceId)) return false;
      return reset(false);
    },

    isActive() { return phase !== 'idle'; },
    getInterruptSource() { return interruptSource; },

    destroy() {
      clearEscTimeout();
      pending = null;
      target = undefined;
      interruptSource = null;
      phase = 'idle';
    },
  };
}
