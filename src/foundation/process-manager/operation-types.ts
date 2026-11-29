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
