/**
 * @module L4.ClawTopology.MotionAccess
 *
 * Caller-scoped access to Motion topology. The CLI owns one-time transport
 * capture; this module owns effective-subject admission and typed capabilities.
 */

import {
  sameAgentAccess,
  type AgentAccessBinding,
  type AgentInvocationIdentity,
} from '../../foundation/tools/index.js';
import { MOTION_CLAW_ID } from './motion-claw-id.js';

export type MotionCaller =
  | { readonly kind: 'system'; readonly source: 'internal' }
  | { readonly kind: 'user'; readonly source: 'terminal' }
  /** agentId is the effective subject; actorId is the real executing actor. */
  | { readonly kind: 'motion-agent'; readonly agentId: typeof MOTION_CLAW_ID; readonly actorId: string }
  /** agentId is the effective subject; actorId is the real executing actor. */
  | { readonly kind: 'agent'; readonly agentId: string; readonly actorId: string };

export type MotionOperation = 'read' | 'configure' | 'start' | 'stop' | 'dispatch' | 'audit';

export type MotionAccessCapability = Readonly<{
  caller: MotionCaller;
  operation: MotionOperation;
  evidence: 'captured-agent-invocation' | 'internal-system' | 'user-terminal';
}>;

const ISSUED_CAPABILITIES = new WeakSet<MotionAccessCapability>();

function issueMotionAccess(capability: MotionAccessCapability): MotionAccessCapability {
  Object.freeze(capability.caller);
  const issued = Object.freeze(capability);
  ISSUED_CAPABILITIES.add(issued);
  return issued;
}

export class AgentAccessMismatchError extends Error {
  constructor(
    public readonly actorId: string,
    public readonly operation: MotionOperation,
    public readonly reason = 'access-mismatch',
  ) {
    super(`captured agent access mismatch: operation=${operation} reason=${reason}`);
    this.name = 'AgentAccessMismatchError';
  }
}

export class MotionAccessDeniedError extends Error {
  constructor(
    public readonly callerKind: MotionCaller['kind'] | 'missing',
    public readonly operation: MotionOperation,
    public readonly commandName: string,
    reason: 'missing-capability' | 'untrusted-capability' | 'operation-mismatch' | 'caller-not-allowed',
    public readonly actorId?: string,
    public readonly subject?: string,
  ) {
    super(
      `motion access denied: caller=${callerKind} operation=${operation} ` +
      `command=${commandName} reason=${reason}`,
    );
    this.name = 'MotionAccessDeniedError';
  }
}

/** Re-verify binding equality and issue an operation-scoped effective-subject capability. */
export function createCapturedAgentMotionAccess(
  identity: AgentInvocationIdentity,
  expectedAccess: AgentAccessBinding,
  operation: MotionOperation,
): MotionAccessCapability {
  if (!sameAgentAccess(identity.access, expectedAccess)) {
    throw new AgentAccessMismatchError(identity.actorId, operation);
  }
  const subject: string = identity.access.subject;
  const caller: MotionCaller = subject === MOTION_CLAW_ID
    ? { kind: 'motion-agent', agentId: MOTION_CLAW_ID, actorId: identity.actorId }
    : { kind: 'agent', agentId: subject, actorId: identity.actorId };
  return issueMotionAccess({ caller, operation, evidence: 'captured-agent-invocation' });
}

export function createUserMotionAccess(operation: MotionOperation): MotionAccessCapability {
  return issueMotionAccess({
    caller: { kind: 'user', source: 'terminal' },
    operation,
    evidence: 'user-terminal',
  });
}

/**
 * The only system-caller constructor. Callers are restricted by the source
 * architecture guard; argv/env capture can never produce this capability.
 */
export function createInternalSystemMotionAccess(operation: MotionOperation): MotionAccessCapability {
  return issueMotionAccess({
    caller: { kind: 'system', source: 'internal' },
    operation,
    evidence: 'internal-system',
  });
}

export function requireMotionAccess(
  capability: MotionAccessCapability | undefined,
  operation: MotionOperation,
  commandName = 'motion-resolver',
): void {
  if (!capability) {
    throw new MotionAccessDeniedError('missing', operation, commandName, 'missing-capability');
  }
  if (!ISSUED_CAPABILITIES.has(capability)) {
    throw new MotionAccessDeniedError(
      capability.caller.kind,
      operation,
      commandName,
      'untrusted-capability',
    );
  }
  if (capability.operation !== operation) {
    throw new MotionAccessDeniedError(
      capability.caller.kind,
      operation,
      commandName,
      'operation-mismatch',
    );
  }
  if (capability.caller.kind === 'agent') {
    throw new MotionAccessDeniedError(
      capability.caller.kind,
      operation,
      commandName,
      'caller-not-allowed',
      capability.caller.actorId,
      capability.caller.agentId,
    );
  }
}
