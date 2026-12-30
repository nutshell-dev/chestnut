export type InterruptDecision = 'accepted' | 'already_accepted' | 'ended' | 'unknown';

/** Identifies one Esc submission, independently of later requests for the same turn. */
export interface InterruptRequest {
  readonly target: string;
  readonly generation: number;
}

export interface TurnTracker {
  /** A turn_start always starts a new visible generation. */
  begin(traceId?: string): void;
  /** An llm_start supplements the same visible turn without resetting a pending Esc. */
  llmStart(traceId?: string): void;
  end(traceId?: string): boolean;
  abort(traceId?: string): boolean;
  interrupted(traceId?: string): boolean;
  requestInterrupt(source: 'esc'): InterruptRequest | null;
  resolveInterrupt(request: InterruptRequest, decision: InterruptDecision): void;
  failInterrupt(request: InterruptRequest, error: unknown): void;
  currentTarget(): string | undefined;
  forceReset(traceId?: string): boolean;
  isActive(): boolean;
  getInterruptSource(): 'esc' | null;
  destroy(): void;
}
