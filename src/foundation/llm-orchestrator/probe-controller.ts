import { systemClock, type TimerHandle } from '../clock/index.js';
import { llmProviderAbort } from '../llm-provider/index.js';
const { makeExternalAbortError, withCombinedAbortSignal } = llmProviderAbort;
import { formatErr, newUuid } from '../node-utils/index.js';
import { DEFAULT_LLM_TIMEOUT_MS, LLM_PROVIDER_SELECTION_TTL_MS } from './defaults.js';
import {
  classifyLLMError,
  getQuotaResetAtMs,
  getRetryAfterSec,
  getUserActionHint,
} from './errors.js';
import { LLMOrchestratorClosedError } from './errors.js';
import type { ActiveViewReader } from './provider-runtime.js';
import type { BoundCandidate, ConfigurationView } from './configuration-view.js';
import type { RecoveryLedger, RecoveryLedgerSnapshot } from './recovery-ledger.js';
import { readSharedRecoveryDecision, type SharedRecoveryDecision } from './recovery.js';
import type {
  LLMCallOptions,
  LLMEventSink,
  LLMInstanceLifecycle,
  LLMProbeResult,
  ProbeTargetReason,
} from './types.js';
import { computeDynamicCallTimeoutMs } from './utils.js';
import { writeHostStderr } from '../process-exec/index.js';

export interface ProbeRecoveryLedger extends Pick<
  RecoveryLedger,
  'snapshot' | 'currentSchedule' | 'canProbe' | 'noteProviderSuccess' | 'noteFailure' | 'subscribeCommits'
> {}

export interface ProbeControllerDeps {
  runtime: ActiveViewReader;
  ledger: ProbeRecoveryLedger;
  events: LLMEventSink;
  mode: LLMInstanceLifecycle['mode'];
}

const selectionBrand = Symbol('probeSelection');

type ProbeTarget = Readonly<{
  [selectionBrand]: true;
  view: ConfigurationView;
  candidate: BoundCandidate;
  reason: ProbeTargetReason;
  nextCursor: number;
  previousFailureAt?: number;
}>;

type ProbeOutcome =
  | { readonly kind: 'success' }
  | { readonly kind: 'failure'; readonly error: Error };

/** Owns autonomous provider probes and their process-local lifecycle. */
export class LLMProbeController {
  private readonly runtime: ActiveViewReader;
  private readonly ledger: ProbeRecoveryLedger;
  private readonly events: LLMEventSink;
  private readonly mode: LLMInstanceLifecycle['mode'];
  private readonly unsubscribeCommits: () => void;
  private inflightProbe: Promise<LLMProbeResult> | null = null;
  private probeAbort: AbortController | null = null;
  private probeCursor = 0;
  private readyListeners = new Set<() => void>();
  private scheduleTimer?: TimerHandle;
  private scheduleGeneration = 0;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(deps: ProbeControllerDeps) {
    this.runtime = deps.runtime;
    this.ledger = deps.ledger;
    this.events = deps.events;
    this.mode = deps.mode;
    this.unsubscribeCommits = this.ledger.subscribeCommits(context => {
      if (context === 'noteFailure' && !this.closed) {
        this.scheduleAutonomousProbe(this.nextAutonomousProbeAt());
      }
    });
    this.scheduleAutonomousProbe(this.nextAutonomousProbeAt());
  }

  probe(): Promise<LLMProbeResult> {
    this.assertOpen();
    if (this.inflightProbe) return this.inflightProbe;
    this.inflightProbe = this.runProbe().finally(() => {
      this.inflightProbe = null;
    });
    return this.inflightProbe;
  }

  subscribeReady(listener: () => void): () => void {
    this.readyListeners.add(listener);
    return () => { this.readyListeners.delete(listener); };
  }

  scheduleProbe(atMs: number): void {
    if (this.closed) return;
    const decision = this.getSharedRecoveryDecision();
    const effectiveAtMs = decision.kind === 'at' ? Math.max(atMs, decision.nextProbeAt) : atMs;
    const generation = ++this.scheduleGeneration;
    if (this.scheduleTimer !== undefined) {
      this.scheduleTimer.cancel();
      this.scheduleTimer = undefined;
    }
    this.scheduleTimer = systemClock.scheduleAfter(Math.max(0, effectiveAtMs - Date.now()), () => {
      this.scheduleTimer = undefined;
      if (generation !== this.scheduleGeneration || this.closed) return;
      const fireGeneration = this.runtime.currentView().generation;
      const fireDecision = this.getSharedRecoveryDecision();
      if (fireDecision.kind === 'at' && fireDecision.nextProbeAt > Date.now()) {
        this.scheduleAutonomousProbe(fireDecision.nextProbeAt);
        return;
      }
      const mergedIntoInflight = this.inflightProbe !== null;
      void this.probe().then(() => {
        if (this.closed || mergedIntoInflight || fireGeneration !== this.runtime.currentView().generation) return;
        const current = this.getSharedRecoveryDecision();
        if (current.kind === 'ready') {
          for (const listener of this.readyListeners) {
            try { listener(); } catch (error) {
              writeHostStderr(`LLM ready listener failed: ${formatErr(error)}\n`); // console: listener 异常须 fail-soft 且保持可观察
            }
          }
          this.scheduleAutonomousProbe(this.nextAutonomousProbeAt());
        } else if (current.kind === 'at') {
          this.scheduleAutonomousProbe(current.nextProbeAt);
        }
      }).catch(error => {
        this.events.emit({ type: 'instance_state_write_failed', context: 'probe_timer', reason: formatErr(error) });
        if (!this.closed && fireGeneration === this.runtime.currentView().generation) {
          this.scheduleAutonomousProbe(this.nextAutonomousProbeAt());
        }
      });
    });
  }

  getSharedRecoveryDecision(): SharedRecoveryDecision {
    return readSharedRecoveryDecision(this.ledger);
  }

  reload(): void {
    if (this.closed) return;
    this.probeCursor = 0;
    this.scheduleGeneration += 1;
    if (this.scheduleTimer !== undefined) {
      this.scheduleTimer.cancel();
      this.scheduleTimer = undefined;
    }
    this.scheduleAutonomousProbe(this.nextAutonomousProbeAt());
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.scheduleGeneration += 1;
    if (this.scheduleTimer !== undefined) {
      this.scheduleTimer.cancel();
      this.scheduleTimer = undefined;
    }
    this.probeAbort?.abort();
    this.unsubscribeCommits();
    const inflight = this.inflightProbe;
    this.closePromise = inflight === null
      ? Promise.resolve()
      : inflight.then(() => undefined, () => undefined);
    return this.closePromise;
  }

  private assertOpen(): void {
    if (this.closed) throw new LLMOrchestratorClosedError();
  }

  private scheduleAutonomousProbe(atMs: number): void {
    if (this.mode !== 'durable') return;
    this.scheduleProbe(atMs);
  }

  private nextAutonomousProbeAt(): number {
    let nextFailureAt: number | undefined;
    const snapshot = this.ledger.snapshot();
    for (const candidate of this.runtime.currentView().candidates) {
      const providerId = candidate.providerId;
      const state = this.providerState(snapshot, providerId);
      if (state?.status !== 'waiting' || state.retryAt === undefined || !Number.isFinite(state.retryAt)) continue;
      nextFailureAt = nextFailureAt === undefined ? state.retryAt : Math.min(nextFailureAt, state.retryAt);
    }
    return nextFailureAt ?? Date.now() + LLM_PROVIDER_SELECTION_TTL_MS;
  }

  private pickProbeTarget(view: ConfigurationView, snapshot: RecoveryLedgerSnapshot): ProbeTarget | undefined {
    const entries = view.candidates.map(candidate => {
      const state = this.providerState(snapshot, candidate.providerId);
      return { candidate, failed: state?.status === 'waiting', state };
    });
    if (entries.length === 0) return undefined;
    const targetFor = (
      entry: typeof entries[number],
      reason: ProbeTargetReason,
      nextCursor: number,
    ): ProbeTarget => ({
      [selectionBrand]: true,
      view,
      candidate: entry.candidate,
      reason,
      nextCursor,
      previousFailureAt: entry.state?.lastError?.at,
    });
    if (!entries.some(entry => entry.failed)) {
      return targetFor(entries[0]!, 'default_primary', 1 % entries.length);
    }
    const nowMs = Date.now();
    const canProbe = (entry: typeof entries[number]): boolean =>
      this.ledger.canProbe(entry.candidate.providerId, nowMs);
    const start = this.probeCursor % entries.length;
    const ordered = [...entries.slice(start), ...entries.slice(0, start)];
    const primary = entries[0]!;
    const selected = primary.failed && canProbe(primary)
      ? primary
      : ordered.find(entry => entry.failed && canProbe(entry))
        ?? ordered.find(canProbe);
    if (!selected) return undefined;
    return targetFor(
      selected,
      selected.failed ? 'expired_failure' : 'fairness_rotation',
      (selected.candidate.ordinal + 1) % entries.length,
    );
  }

  private async runProbe(): Promise<LLMProbeResult> {
    const probedAtMs = Date.now();
    const view = this.runtime.currentView();
    const snapshot = this.ledger.snapshot();
    const target = this.pickProbeTarget(view, snapshot);
    if (!target) {
      return {
        ok: false,
        provider: 'none',
        probedAtMs,
        error: 'no provider is currently eligible for probe',
        reason: 'recovery_floor',
      };
    }
    const { candidate } = target;
    const probeId = newUuid();
    const identity = {
      probeId,
      viewId: view.viewId,
      providerId: candidate.providerId,
      provider: candidate.name,
      model: candidate.model,
    };
    this.probeCursor = target.nextCursor;
    this.events.emit({
      type: 'probe_target_selected',
      ...identity,
      reason: target.reason,
      nextCursor: target.nextCursor,
    });
    const probeInvocationId = `probe:${snapshot.instanceId}:${probedAtMs}:${candidate.ordinal}`;
    const configuredTimeoutMs = candidate.probeLimits.timeoutMs;
    const abort = new AbortController();
    this.probeAbort = abort;
    const dynamicTimeoutMs = computeDynamicCallTimeoutMs(configuredTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS, 0);
    const hardTimeoutMs = configuredTimeoutMs ?? dynamicTimeoutMs;
    const [hardSignal, cleanupSignal] = withCombinedAbortSignal(abort.signal, hardTimeoutMs);
    const probeOptions: LLMCallOptions = {
      messages: [{ role: 'user', content: 'ping' }],
      signal: hardSignal.signal,
      timeoutMs: dynamicTimeoutMs,
      ...(Object.keys(candidate.callDefaults).length > 0 ? { callDefaults: candidate.callDefaults } : {}),
      ...(candidate.probeLimits.maxTokens !== undefined
        ? { maxTokens: candidate.probeLimits.maxTokens }
        : {}),
    };
    try {
      let outcome: ProbeOutcome;
      try {
        await candidate.adapter.call(probeOptions);
        outcome = { kind: 'success' };
      } catch (cause) {
        const error = abort.signal.aborted
          ? makeExternalAbortError(abort.signal.reason)
          : cause instanceof Error ? cause : new Error(formatErr(cause), { cause });
        outcome = { kind: 'failure', error };
      } finally {
        cleanupSignal();
      }

      if (outcome.kind === 'success') {
        const viewStatus = this.runtime.currentView().viewId === view.viewId ? 'active' : 'retired';
        this.events.emit({ type: 'probe_result', ...identity, outcome: 'success', viewStatus });
        const canSettle = !this.closed && this.runtime.currentView().viewId === view.viewId;
        if (canSettle) {
          const currentFailureAt = this.providerState(this.ledger.snapshot(), candidate.providerId)?.lastError?.at;
          if (currentFailureAt === target.previousFailureAt) {
            this.ledger.noteProviderSuccess({ kind: 'management', view }, candidate.providerId, Date.now(), false);
          }
        }
        return { ok: true, provider: candidate.name, probedAtMs };
      }

      const observedAtMs = Date.now();
      const e = outcome.error;
      const errorClass = classifyLLMError(e);
      if (errorClass === 'context_exceeded') {
        this.events.emit({ type: 'context_exceeded_throwthrough', provider: candidate.name });
      } else if (!abort.signal.aborted && e.name !== 'AbortError') {
        this.events.emit({
          type: 'provider_attempt_failed',
          provider: candidate.name,
          attempt: 0,
          maxAttempts: 1,
          error: e.message,
          errorClass,
          userActionHint: getUserActionHint(e),
          ...(getRetryAfterSec(e) !== undefined ? { retryAfterSec: getRetryAfterSec(e) } : {}),
        });
        this.events.emit({ type: 'provider_exhausted', provider: candidate.name, error: e.message });
      }
      const viewStatus = this.runtime.currentView().viewId === view.viewId ? 'active' : 'retired';
      this.events.emit({
        type: 'probe_result',
        ...identity,
        outcome: errorClass === 'abort' ? 'aborted' : 'failure',
        errorClass,
        viewStatus,
      });
      const canSettle = !this.closed && this.runtime.currentView().viewId === view.viewId;
      if (canSettle && errorClass !== 'context_exceeded' && errorClass !== 'abort') {
        const currentFailureAt = this.providerState(this.ledger.snapshot(), candidate.providerId)?.lastError?.at;
        if (currentFailureAt === target.previousFailureAt) {
          this.ledger.noteFailure({ kind: 'management', view }, [{
            providerId: candidate.providerId,
            providerLabel: candidate.name,
            configRevision: view.generation,
            invocationId: probeInvocationId,
            attemptId: `${probeInvocationId}:attempt`,
            errorClass,
            message: e.message,
            occurredAtMs: observedAtMs,
            ...(getRetryAfterSec(e) !== undefined ? { retryAfterSec: getRetryAfterSec(e) } : {}),
            ...(getQuotaResetAtMs(e) !== undefined ? { resetAtMs: getQuotaResetAtMs(e) } : {}),
          }]);
        }
      }
      return this.failedProbeResult(candidate.name, probedAtMs, e);
    } finally {
      if (this.probeAbort === abort) this.probeAbort = null;
    }
  }

  private failedProbeResult(provider: string, probedAtMs: number, error: Error): LLMProbeResult {
    return {
      ok: false,
      provider,
      probedAtMs,
      error: formatErr(error),
      errorClass: classifyLLMError(error),
      ...(getRetryAfterSec(error) !== undefined ? { retryAfterSec: getRetryAfterSec(error) } : {}),
    };
  }

  private providerState(snapshot: RecoveryLedgerSnapshot, providerId: string) {
    return snapshot.providers.find(provider => provider.providerId === providerId);
  }
}
