/**
 * @module L3.SubAgent.ExecutionTypes
 * Persistent execution identity and observation contracts.
 *
 * Step C provides persistence and references; Step D connects owned execution
 * without transferring ATS/Shadow/Contract business ownership.
 */

import type { AtomicWriteResult, FileSystem } from '../../foundation/fs/index.js';
import type { AgentAccessBinding } from '../../foundation/tools/index.js';
import type {
  ProcessRef,
  ProcessRefCapture,
  ProcessRefObservation,
} from '../../foundation/process-exec/index.js';
import type { WatcherFactory } from '../../foundation/file-watcher/index.js';

export type SubagentJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly SubagentJsonValue[]
  | { readonly [key: string]: SubagentJsonValue };

export interface SubagentExecutionLocation {
  readonly runId: string;
  readonly resultDir: string;
}

export interface SubagentExecutionIdentity extends SubagentExecutionLocation {
  /** Opaque per-attempt value. Consumers must not parse or infer ordering from it. */
  readonly attemptId: string;
}

export interface SubagentExecutionQuery extends SubagentExecutionLocation {
  /** Omit to read the latest attempt; legacy observations have no attempt id. */
  readonly attemptId?: string;
}

export type SubagentExecutionState =
  | 'prepared'
  | 'running'
  | 'stopping'
  | 'settling'
  | 'settled'
  | 'recovery_required';

export type SubagentOutcomeKind = 'completed' | 'interrupted' | 'failed';
export type SubagentRecoveryFact = 'none' | 'shared_dependency' | 'uncertain_side_effect' | 'execution_context';
export type SubagentAccessBindingReason =
  | 'missing_binding'
  | 'invalid_binding'
  | 'unsupported_version'
  | 'subject_mismatch'
  | 'scope_mismatch'
  | 'policy_mismatch';

export interface SubagentExecutionWriteEvidence {
  readonly path: string;
  readonly kind: AtomicWriteResult['kind'] | 'failed' | 'unavailable' | 'unknown';
  readonly persisted: boolean;
  readonly durable: boolean;
  readonly error?: string;
}

export interface SubagentExecutionDegraded {
  readonly stage: 'event' | 'state' | 'outcome' | 'artifact';
  readonly artifact: string;
  readonly error: string;
}

export interface SubagentArtifactReference {
  readonly kind: string;
  readonly path: string;
}

export interface SubagentOutcomeDocument {
  readonly schema_version: 1;
  readonly runId: string;
  readonly resultDir: string;
  readonly attemptId: string;
  readonly ordinal: number;
  readonly sequence: number;
  readonly kind: SubagentOutcomeKind;
  /** Public text supplied by the driver; the default driver uses a valid capture for normal completion. */
  readonly content: string;
  readonly evidenceRef?: string;
  readonly rawResult?: SubagentJsonValue;
  readonly cause?: unknown;
  readonly recovery: SubagentRecoveryFact;
  readonly artifacts: readonly SubagentArtifactReference[];
  readonly degraded: readonly SubagentExecutionDegraded[];
  readonly committedAtMs: number;
}

export interface SubagentExecutionPersistence {
  readonly executionDir: string;
  readonly outcome: SubagentExecutionWriteEvidence;
  readonly state?: SubagentExecutionWriteEvidence;
  readonly events: readonly SubagentExecutionWriteEvidence[];
  readonly stops: readonly SubagentExecutionWriteEvidence[];
}

export interface SubagentFinalOutcome {
  readonly identity: SubagentExecutionIdentity;
  readonly kind: SubagentOutcomeKind;
  /** Driver-provided public text. For a normally completed default run this is the valid capture result. */
  readonly content: string;
  readonly evidenceRef?: string;
  readonly rawResult?: SubagentJsonValue;
  readonly cause?: unknown;
  readonly recovery: SubagentRecoveryFact;
  readonly artifacts: readonly SubagentArtifactReference[];
  readonly degraded: readonly SubagentExecutionDegraded[];
  readonly persistence: SubagentExecutionPersistence;
}

export interface SubagentExecutionView {
  readonly identity: SubagentExecutionIdentity;
  readonly ordinal: number;
  /** Monotonic within this attempt; also used to de-duplicate observer replay. */
  readonly sequence: number;
  readonly state: SubagentExecutionState;
  readonly reason?: unknown;
  readonly outcome?: SubagentFinalOutcome;
}

export interface SubagentStopReceipt {
  readonly identity: SubagentExecutionIdentity;
  readonly accepted: boolean;
  readonly state: SubagentExecutionState;
  readonly reason: unknown;
  readonly persisted: boolean;
  readonly durable: boolean;
  readonly persistence: SubagentExecutionWriteEvidence;
  readonly statePersistence?: SubagentExecutionWriteEvidence;
}

export interface SubagentExecutionRef {
  readonly identity: SubagentExecutionIdentity;
  readonly completion: Promise<SubagentFinalOutcome>;
  read(): Promise<SubagentExecutionView>;
  observe(listener: (view: SubagentExecutionView) => void): () => void;
  requestStop(reason: unknown): Promise<SubagentStopReceipt>;
}

export interface SubagentExecutionObserver {
  readonly identity: SubagentExecutionIdentity;
  read(): Promise<SubagentExecutionView>;
  observe(listener: (view: SubagentExecutionView) => void): () => void;
}

// ─── Phase 2302 Step B: persistent stop request for one exact attempt ────────

export interface SubagentStopRequest {
  readonly identity: SubagentExecutionIdentity;
  /** UUID chosen by the caller; retries must reuse the same value. */
  readonly requestId: string;
  readonly reason: SubagentJsonValue;
}

export interface SubagentStopQuery {
  readonly identity: SubagentExecutionIdentity;
  readonly requestId: string;
}

/** Observable durability of the request/ack/outcome record involved in an observation. */
export interface SubagentStopDurability {
  readonly path: string;
  readonly persisted: boolean;
  readonly durable: boolean;
  readonly error?: string;
}

export interface SubagentStopRequestFact {
  readonly requestId: string;
  readonly path: string;
  readonly requestedAtMs: number;
}

export interface SubagentStopAcknowledgementFact {
  readonly requestId: string;
  readonly path: string;
  readonly acknowledgedAtMs: number;
}

interface SubagentStopObservationBase {
  readonly identity: SubagentExecutionIdentity;
  readonly requestId: string;
}

export type SubagentStopObservationState =
  | 'requested'
  | 'applied'
  | 'settled'
  | 'blocked'
  | 'unknown'
  | 'not_found';

export type SubagentStopBlockedReason =
  | SubagentAccessBindingReason
  | 'fixed_capability_unavailable'
  | 'attempt_superseded'
  | 'identity_mismatch'
  | 'request_conflict';

/**
 * Named union for the persistent stop protocol. `requested` means the request
 * file and its parent were durably confirmed; `applied` means the original owner
 * has recorded its local stop attempt, which is still not completion. `settled`
 * carries only the original owner's real outcome.
 */
export type SubagentStopObservation =
  | (SubagentStopObservationBase & {
      readonly kind: 'requested';
      readonly request: SubagentStopRequestFact;
      readonly durability: SubagentStopDurability;
    })
  | (SubagentStopObservationBase & {
      readonly kind: 'applied';
      readonly request: SubagentStopRequestFact;
      readonly acknowledgement: SubagentStopAcknowledgementFact;
      readonly durability: SubagentStopDurability;
    })
  | (SubagentStopObservationBase & {
      readonly kind: 'settled';
      readonly request?: SubagentStopRequestFact;
      readonly outcome: SubagentFinalOutcome;
      readonly durability: SubagentStopDurability;
    })
  | (SubagentStopObservationBase & {
      readonly kind: 'blocked';
      readonly reason: SubagentStopBlockedReason;
      readonly evidence: SubagentJsonValue;
    })
  | (SubagentStopObservationBase & {
      readonly kind: 'unknown';
      readonly reason: string;
      readonly evidence: SubagentJsonValue;
    })
  | (SubagentStopObservationBase & { readonly kind: 'not_found' });

interface SubagentObservationBase {
  readonly runId: string;
  readonly resultDir: string;
}

export type SubagentObservation =
  | (SubagentObservationBase & {
      readonly kind: 'found';
      readonly identity: SubagentExecutionIdentity;
      readonly view: SubagentExecutionView;
      readonly ref: SubagentExecutionObserver;
      readonly owner: 'alive' | 'gone' | 'settled';
    })
  | (SubagentObservationBase & {
      readonly kind: 'owner_unavailable';
      readonly identity: SubagentExecutionIdentity;
      readonly view: SubagentExecutionView;
      readonly ref: SubagentExecutionObserver;
      readonly reason: string;
    })
  | (SubagentObservationBase & {
      readonly kind: 'legacy';
      readonly artifacts: readonly string[];
    })
  | (SubagentObservationBase & { readonly kind: 'not_found' })
  | (SubagentObservationBase & {
      readonly kind: 'corrupt';
      readonly path?: string;
      readonly reason: string;
    });

export interface SubagentStartRequest extends SubagentExecutionLocation {
  readonly input: unknown;
  readonly signal?: AbortSignal;
  /** Absolute total deadline. Existing attempts keep their original value on attach/resume. */
  readonly deadlineAtMs?: number;
}

export interface SubagentResumeRequest extends SubagentStartRequest {
  readonly previousAttemptId: string;
}

export type SubagentRecoveryReadiness =
  | { readonly kind: 'ready'; readonly previousAttemptId: string }
  | { readonly kind: 'blocked'; readonly reason: SubagentAccessBindingReason; readonly evidenceRef: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface SubagentRunner {
  start(request: SubagentStartRequest): Promise<SubagentExecutionRef>;
  /** Read/connect only. This method never acquires a claim or starts execution. */
  open(identity: SubagentExecutionQuery): Promise<SubagentObservation>;
  resume(request: SubagentResumeRequest): Promise<SubagentExecutionRef>;
  /** Compare the original input with fixed infrastructure; never executes or changes access. */
  inspectRecoveryReadiness(query: SubagentExecutionQuery): Promise<SubagentRecoveryReadiness>;
  /**
   * Phase 2302 Step B: persist a stop request for one exact attempt under the
   * fixed capability. The owner receiver is Step C; this method never executes,
   * starts, resumes, or acquires another attempt.
   */
  requestStop(request: SubagentStopRequest): Promise<SubagentStopObservation>;
  /** Pure read of the request/ack/outcome facts; never writes or confirms durability. */
  queryStop(query: SubagentStopQuery): Promise<SubagentStopObservation>;
}

export interface SubagentProcessCapability {
  captureCurrentProcessRef(): ProcessRefCapture;
  inspectProcessRef(ref: ProcessRef): ProcessRefObservation;
}

export interface SubagentExecutionAuditWriter {
  write(event: string, ...columns: unknown[]): void;
}

export interface SubagentExecutionOptions {
  readonly fs: FileSystem;
  readonly process?: SubagentProcessCapability;
  readonly auditWriter?: SubagentExecutionAuditWriter;
  readonly onObserverError?: (error: unknown, identity: SubagentExecutionIdentity) => void;
  /** Fixed capability used by owner-side recovery readiness checks; never supplied per query. */
  readonly boundAccess?: AgentAccessBinding;
  /** Step C: fixed watcher capability for the per-attempt stop receiver. */
  readonly createWatcher?: WatcherFactory;
  /** Optional recheck cadence override for the per-attempt stop receiver (defaults to STOP_REQUEST_RECHECK_MS). */
  readonly stopRequestRecheckMs?: number;
  /** Test/embedding seams; production defaults are UUID and wall-clock time. */
  readonly newAttemptId?: () => string;
  readonly now?: () => number;
}

export interface SubagentTransition {
  readonly state: Exclude<SubagentExecutionState, 'settled'>;
  readonly reason?: unknown;
}

export interface SubagentSettlementInput {
  readonly kind: SubagentOutcomeKind;
  readonly content: string;
  readonly evidenceRef?: string;
  readonly rawResult?: SubagentJsonValue;
  readonly cause?: unknown;
  readonly recovery?: SubagentRecoveryFact;
  readonly artifacts?: readonly SubagentArtifactReference[];
  readonly degraded?: readonly SubagentExecutionDegraded[];
}
