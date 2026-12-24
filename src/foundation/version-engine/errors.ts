export type VersionEngineErrorKind =
  | 'invalid_input'
  | 'store_absent'
  | 'store_incomplete'
  | 'store_incompatible'
  | 'unknown_id'
  | 'unsafe_path'
  | 'unsupported_entry'
  | 'durability_unconfirmed'
  | 'engine_failure';

export type VersionEngineCommitOutcome = 'not_applied' | 'applied' | 'unknown';

export interface VersionEngineErrorOptions {
  readonly stage: string;
  readonly outcome?: VersionEngineCommitOutcome;
  readonly appliedId?: string;
  readonly cause?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
}

export class VersionEngineError extends Error {
  readonly kind: VersionEngineErrorKind;
  readonly stage: string;
  readonly outcome: VersionEngineCommitOutcome;
  readonly appliedId?: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(kind: VersionEngineErrorKind, message: string, options: VersionEngineErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'VersionEngineError';
    this.kind = kind;
    this.stage = options.stage;
    this.outcome = options.outcome ?? 'not_applied';
    this.appliedId = options.appliedId;
    this.details = options.details;
  }
}
