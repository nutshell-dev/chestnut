/**
 * @module L2a.ProcessManager.OperationTypes
 *
 * PM-private operation session types (phase 2280 E03).
 *
 * These types are deliberately absent from the PM barrel. A held-operation
 * token is minted only by the session layer after its on-disk verification;
 * holder code cannot fabricate one and no higher-level callback is embedded.
 */

const heldOperation = Symbol('pm.held-operation');

export interface HeldOperationIdentity {
  readonly resourceId: string;
  readonly requestId: string;
  readonly seq: number;
  readonly epoch: number;
}

export type HeldOperation = Readonly<HeldOperationIdentity & {
  readonly [heldOperation]: true;
}>;

/** Session-layer only: call after the resource and claim chain are verified. */
export function mintHeldOperation(identity: HeldOperationIdentity): HeldOperation {
  return { ...identity, [heldOperation]: true };
}

export function heldOperationIdentity(held: HeldOperation): HeldOperationIdentity {
  return {
    resourceId: held.resourceId,
    requestId: held.requestId,
    seq: held.seq,
    epoch: held.epoch,
  };
}

export type OperationSessionEvidenceStage = 'resource' | 'records' | 'authority' | 'completion';

export interface OperationSessionEvidence {
  readonly stage: OperationSessionEvidenceStage;
  readonly evidenceId: string;
  readonly cause?: unknown;
  readonly visible?: boolean;
}

export type SessionResult =
  | {
      readonly kind: 'held';
      readonly authority: HeldOperation;
      readonly recovered: boolean;
      readonly evidenceId: string;
    }
  | { readonly kind: 'blocked'; readonly evidence: OperationSessionEvidence };

export type CompleteSessionResult =
  | { readonly kind: 'completed'; readonly evidenceId: string }
  | { readonly kind: 'blocked'; readonly evidence: OperationSessionEvidence };

export type LifecycleActionKind =
  | 'set_intent'
  | 'stop_generation'
  | 'spawn'
  | 'activate'
  | 'retire'
  | 'update_fact';

export interface LifecycleSpawnPayload {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly logFile: string;
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Closed owner-owned business actions (phase 2280 E04). Payloads are frozen on
 * disk; no caller-supplied executor or committer callback is accepted.
 * `spawn.generationId` is null when the action creates the generation itself
 * (`newProcessGeneration` owns the id); recovery verifies the persisted fact.
 */
export type LifecycleAction =
  | {
      readonly kind: 'set_intent';
      readonly mode: 'running' | 'stopped';
      readonly onlyIf?: 'never_requested';
    }
  | {
      readonly kind: 'stop_generation';
      readonly generationId: string | null;
      readonly intentRevision: number;
      readonly cause: 'replace' | 'failed_start' | 'requested_stop';
    }
  | {
      readonly kind: 'spawn';
      readonly generationId: string | null;
      readonly intentRevision: number;
      readonly options: LifecycleSpawnPayload;
    }
  | {
      readonly kind: 'activate';
      readonly generationId: string;
      readonly intentRevision: number;
      /** Caller-frozen child PID; must match the spawning pid fact. */
      readonly pid?: number;
    }
  | {
      readonly kind: 'retire';
      readonly generationId: string;
      readonly intentRevision: number;
      /** Spawn-failure cleanup records this reason before retiring spawning. */
      readonly failureReason?: string;
    }
  | {
      readonly kind: 'update_fact';
      readonly generationId: string;
      readonly intentRevision: number;
      readonly fact: string;
      /** Caller-frozen active PID; must match the persisted pid fact. */
      readonly pid?: number;
    };

export interface LifecycleIntentProjection {
  readonly revision: number;
  readonly mode: 'running' | 'stopped';
  readonly requestId: string;
  readonly targetGenerationId: string | null;
}

export type LifecycleEffectKind =
  | 'intent_projection'
  | 'spawn_os'
  | 'terminate'
  | 'activate_move'
  | 'retire_move'
  | 'business_fact';

export type LifecycleStopResult =
  | 'gone'
  | 'already_gone'
  | 'no_target'
  | 'not_started'
  | 'no_current_generation'
  | 'still_alive'
  | 'unknown'
  | 'stale';

export type LifecycleOutcome =
  | {
      readonly kind: 'intent';
      readonly revision: number;
      readonly mode: 'running' | 'stopped';
      readonly targetGenerationId: string | null;
    }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'spawn'; readonly pid: number; readonly generationId: string }
  | {
      readonly kind: 'spawn_skipped';
      readonly reason: 'revision_mismatch' | 'mode_not_running' | 'stop_intent';
    }
  | {
      readonly kind: 'stop';
      readonly result: LifecycleStopResult;
      readonly pid?: number;
      readonly via?: 'sigterm' | 'sigkill' | 'already_dead' | 'confirmed_gone';
    }
  | { readonly kind: 'activate'; readonly generationId: string }
  | {
      readonly kind: 'retire';
      readonly generationId: string;
      readonly result: 'retired' | 'already_retired' | 'no_generation';
    }
  | {
      readonly kind: 'fact';
      readonly generationId: string;
      readonly result: 'written' | 'already_applied';
      /** Opaque previous fact, preserved for the daemon's identity comparison. */
      readonly previousRaw?: string;
    };

/** Durable, JSON-safe receipt association stored before session completion. */
export interface LifecycleReceiptPayload {
  readonly receiptKind: 'committed' | 'unchanged' | 'completed' | 'pending' | 'blocked';
  readonly actionKind: LifecycleActionKind;
  readonly requestId: string;
  readonly evidenceId: string;
  readonly intent?: LifecycleIntentProjection;
  readonly outcome?: LifecycleOutcome;
  readonly causeText?: string;
}

const ACTION_KINDS: readonly LifecycleActionKind[] = [
  'set_intent', 'stop_generation', 'spawn', 'activate', 'retire', 'update_fact',
];
const EFFECT_KINDS: readonly LifecycleEffectKind[] = [
  'intent_projection', 'spawn_os', 'terminate', 'activate_move', 'retire_move', 'business_fact',
];
const RECEIPT_KINDS: readonly LifecycleReceiptPayload['receiptKind'][] = [
  'committed', 'unchanged', 'completed', 'pending', 'blocked',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function validateSpawnPayload(value: unknown): string | undefined {
  if (!isRecord(value)) return 'spawn options must be an object';
  if (!hasOnlyKeys(value, ['command', 'args', 'cwd', 'logFile', 'env'])) {
    return 'spawn options have unknown keys';
  }
  if (!isNonEmpty(value.command) || !isNonEmpty(value.logFile)) {
    return 'spawn command and logFile are required';
  }
  if (!Array.isArray(value.args) || !value.args.every(entry => typeof entry === 'string')) {
    return 'spawn args must be strings';
  }
  if (value.cwd !== undefined && typeof value.cwd !== 'string') return 'spawn cwd must be a string';
  if (value.env !== undefined) {
    if (!isRecord(value.env) || !Object.values(value.env).every(entry => typeof entry === 'string')) {
      return 'spawn env must map to strings';
    }
  }
  return undefined;
}

export function validateLifecycleAction(value: unknown): string | undefined {
  if (!isRecord(value)) return 'action must be an object';
  switch (value.kind) {
    case 'set_intent': {
      if (!hasOnlyKeys(value, ['kind', 'mode', 'onlyIf'])) return 'set_intent has unknown keys';
      if (value.mode !== 'running' && value.mode !== 'stopped') return 'set_intent mode is invalid';
      if (value.onlyIf !== undefined && value.onlyIf !== 'never_requested') {
        return 'set_intent condition is invalid';
      }
      return undefined;
    }
    case 'stop_generation': {
      if (!hasOnlyKeys(value, ['kind', 'generationId', 'intentRevision', 'cause'])) {
        return 'stop_generation has unknown keys';
      }
      if (value.generationId !== null && !isNonEmpty(value.generationId)) {
        return 'stop_generation target is invalid';
      }
      if (!isSafeCount(value.intentRevision)) return 'stop_generation revision is invalid';
      if (value.cause !== 'replace' && value.cause !== 'failed_start'
        && value.cause !== 'requested_stop') {
        return 'stop_generation cause is invalid';
      }
      return undefined;
    }
    case 'spawn': {
      if (!hasOnlyKeys(value, ['kind', 'generationId', 'intentRevision', 'options'])) {
        return 'spawn has unknown keys';
      }
      if (value.generationId !== null && !isNonEmpty(value.generationId)) {
        return 'spawn generationId is invalid';
      }
      if (!isSafeCount(value.intentRevision)) return 'spawn revision is invalid';
      return validateSpawnPayload(value.options);
    }
    case 'activate': {
      if (!hasOnlyKeys(value, ['kind', 'generationId', 'intentRevision', 'pid'])) {
        return 'activate has unknown keys';
      }
      if (!isNonEmpty(value.generationId)) return 'generationId is required';
      if (!isSafeCount(value.intentRevision)) return 'intentRevision is invalid';
      if (value.pid !== undefined
        && (typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0)) {
        return 'activate pid is invalid';
      }
      return undefined;
    }
    case 'retire': {
      if (!hasOnlyKeys(value, ['kind', 'generationId', 'intentRevision', 'failureReason'])) {
        return 'retire has unknown keys';
      }
      if (!isNonEmpty(value.generationId)) return 'generationId is required';
      if (!isSafeCount(value.intentRevision)) return 'intentRevision is invalid';
      if (value.failureReason !== undefined && typeof value.failureReason !== 'string') {
        return 'retire failureReason must be a string';
      }
      return undefined;
    }
    case 'update_fact': {
      if (!hasOnlyKeys(value, ['kind', 'generationId', 'intentRevision', 'fact', 'pid'])) {
        return 'update_fact has unknown keys';
      }
      if (!isNonEmpty(value.generationId)) return 'generationId is required';
      if (!isSafeCount(value.intentRevision)) return 'intentRevision is invalid';
      if (typeof value.fact !== 'string') return 'fact must be a string';
      if (value.pid !== undefined
        && (typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0)) {
        return 'update_fact pid is invalid';
      }
      return undefined;
    }
    default:
      return 'action kind is not supported';
  }
}

function validateIntentProjection(value: unknown): string | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value,
    ['revision', 'mode', 'requestId', 'targetGenerationId'])) {
    return 'intent projection is invalid';
  }
  if (!isSafeCount(value.revision) || value.revision < 1) return 'intent revision is invalid';
  if (value.mode !== 'running' && value.mode !== 'stopped') return 'intent mode is invalid';
  if (!isNonEmpty(value.requestId)) return 'intent requestId is required';
  if (value.targetGenerationId !== null && !isNonEmpty(value.targetGenerationId)) {
    return 'intent target is invalid';
  }
  return undefined;
}

function validateOutcome(value: unknown): string | undefined {
  if (!isRecord(value)) return 'outcome must be an object';
  switch (value.kind) {
    case 'intent': {
      if (!hasOnlyKeys(value, ['kind', 'revision', 'mode', 'targetGenerationId'])) {
        return 'intent outcome has unknown keys';
      }
      if (!isSafeCount(value.revision) || value.revision < 1) return 'intent outcome revision is invalid';
      if (value.mode !== 'running' && value.mode !== 'stopped') return 'intent outcome mode is invalid';
      if (value.targetGenerationId !== null && !isNonEmpty(value.targetGenerationId)) {
        return 'intent outcome target is invalid';
      }
      return undefined;
    }
    case 'unchanged':
      return hasOnlyKeys(value, ['kind']) ? undefined : 'unchanged outcome has unknown keys';
    case 'spawn_skipped': {
      if (!hasOnlyKeys(value, ['kind', 'reason'])) return 'spawn_skipped outcome has unknown keys';
      if (value.reason !== 'revision_mismatch' && value.reason !== 'mode_not_running'
        && value.reason !== 'stop_intent') {
        return 'spawn_skipped reason is invalid';
      }
      return undefined;
    }
    case 'spawn': {
      if (!hasOnlyKeys(value, ['kind', 'pid', 'generationId'])) return 'spawn outcome has unknown keys';
      if (typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0) {
        return 'spawn outcome pid is invalid';
      }
      if (!isNonEmpty(value.generationId)) return 'spawn outcome generationId is required';
      return undefined;
    }
    case 'stop': {
      if (!hasOnlyKeys(value, ['kind', 'result', 'pid', 'via'])) {
        return 'stop outcome has unknown keys';
      }
      const results = ['gone', 'already_gone', 'no_target', 'not_started',
        'no_current_generation', 'still_alive', 'unknown', 'stale'];
      if (typeof value.result !== 'string' || !results.includes(value.result)) {
        return 'stop outcome result is invalid';
      }
      if (value.pid !== undefined
        && (typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0)) {
        return 'stop outcome pid is invalid';
      }
      if (value.via !== undefined && value.via !== 'sigterm' && value.via !== 'sigkill'
        && value.via !== 'already_dead' && value.via !== 'confirmed_gone') {
        return 'stop outcome via is invalid';
      }
      return undefined;
    }
    case 'activate': {
      if (!hasOnlyKeys(value, ['kind', 'generationId']) || !isNonEmpty(value.generationId)) {
        return 'activate outcome is invalid';
      }
      return undefined;
    }
    case 'retire': {
      if (!hasOnlyKeys(value, ['kind', 'generationId', 'result']) || !isNonEmpty(value.generationId)) {
        return 'retire outcome is invalid';
      }
      if (value.result !== 'retired' && value.result !== 'already_retired'
        && value.result !== 'no_generation') {
        return 'retire outcome result is invalid';
      }
      return undefined;
    }
    case 'fact': {
      if (!hasOnlyKeys(value, ['kind', 'generationId', 'result', 'previousRaw'])
        || !isNonEmpty(value.generationId)) {
        return 'fact outcome is invalid';
      }
      if (value.result !== 'written' && value.result !== 'already_applied') {
        return 'fact outcome result is invalid';
      }
      if (value.previousRaw !== undefined && typeof value.previousRaw !== 'string') {
        return 'fact outcome previousRaw must be a string';
      }
      return undefined;
    }
    default:
      return 'outcome kind is not supported';
  }
}

export function validateLifecycleReceiptPayload(value: unknown): string | undefined {
  if (!isRecord(value)) return 'receipt must be an object';
  if (!hasOnlyKeys(value, ['receiptKind', 'actionKind', 'requestId', 'evidenceId',
    'intent', 'outcome', 'causeText'])) {
    return 'receipt has unknown keys';
  }
  if (typeof value.receiptKind !== 'string'
    || !RECEIPT_KINDS.includes(value.receiptKind as LifecycleReceiptPayload['receiptKind'])) {
    return 'receipt kind is invalid';
  }
  if (typeof value.actionKind !== 'string'
    || !ACTION_KINDS.includes(value.actionKind as LifecycleActionKind)) {
    return 'receipt action kind is invalid';
  }
  if (!isNonEmpty(value.requestId) || !isNonEmpty(value.evidenceId)) {
    return 'receipt request/evidence are required';
  }
  if (value.intent !== undefined) {
    const invalid = validateIntentProjection(value.intent);
    if (invalid !== undefined) return invalid;
  }
  if (value.outcome !== undefined) {
    const invalid = validateOutcome(value.outcome);
    if (invalid !== undefined) return invalid;
  }
  if (value.causeText !== undefined && typeof value.causeText !== 'string') {
    return 'receipt causeText must be a string';
  }
  return undefined;
}

export function isLifecycleEffectKind(value: unknown): value is LifecycleEffectKind {
  return typeof value === 'string' && EFFECT_KINDS.includes(value as LifecycleEffectKind);
}

