/**
 * @module L6.CLI.MotionCliGuard
 *
 * The sole CLI entry captures all three agent markers before argv parsing and
 * immediately deletes them. Every later admission decision consumes only this
 * captured state and the current instance's read-only access description.
 */

import type { Command } from 'commander';
import {
  AGENT_INVOCATION_ENV,
  CALLER_AGENT_ID_ENV,
  SUBAGENT_TASK_ID_ENV,
  AgentInvocationError,
  decodeAgentInvocation,
} from '../foundation/command-tool/index.js';
import {
  sameAgentAccess,
  type AgentAccessBinding,
  type AgentInvocationIdentity,
} from '../foundation/tools/index.js';
import {
  createCapturedAgentMotionAccess,
  createUserMotionAccess,
  MotionAccessDeniedError,
  requireMotionAccess,
  type MotionAccessCapability,
  type MotionOperation,
} from '../core/claw-topology/index.js';
import { CliError } from './errors.js';
import { withCliErrorHandling } from './with-cli-error-handling.js';
import { classifyMotionCliCommand } from './motion-cli-command-registry.js';

export const AGENT_COMMAND_CONTEXT_INVALID_MESSAGE =
  'Agent command context is invalid. The command was not executed.';
export const AGENT_COMMAND_CONTEXT_MISMATCH_MESSAGE =
  'Agent command context does not match this Chestnut instance or its current access policy. The command was not executed.';

export type CapturedInvocation =
  | { readonly kind: 'terminal' }
  | { readonly kind: 'agent'; readonly identity: AgentInvocationIdentity }
  | {
      readonly kind: 'invalid';
      readonly reason: string;
      readonly raw: Readonly<Record<string, string | undefined>>;
    };

type DescribeAgentAccess = (clawId: string) => AgentAccessBinding;

let capturedInvocation: CapturedInvocation = { kind: 'terminal' };
let capturedSubagentTaskId: string | undefined;
let validatedAgentAccess: AgentAccessBinding | undefined;
let configuredDescribeAgentAccess: DescribeAgentAccess | undefined;

function invalidCapture(
  reason: string,
  raw: Readonly<Record<string, string | undefined>>,
): CapturedInvocation {
  return { kind: 'invalid', reason, raw };
}

/** Capture exactly once at the CLI boundary, then remove every inherited marker. */
export function captureCliCallerIdentity(): void {
  const hasActor = Object.hasOwn(process.env, CALLER_AGENT_ID_ENV);
  const hasEnvelope = Object.hasOwn(process.env, AGENT_INVOCATION_ENV);
  const hasTask = Object.hasOwn(process.env, SUBAGENT_TASK_ID_ENV);
  const raw = {
    actorId: hasActor ? process.env[CALLER_AGENT_ID_ENV] : undefined,
    envelope: hasEnvelope ? process.env[AGENT_INVOCATION_ENV] : undefined,
    subagentTaskId: hasTask ? process.env[SUBAGENT_TASK_ID_ENV] : undefined,
  } as const;
  delete process.env[CALLER_AGENT_ID_ENV];
  delete process.env[AGENT_INVOCATION_ENV];
  delete process.env[SUBAGENT_TASK_ID_ENV];

  capturedSubagentTaskId = undefined;
  validatedAgentAccess = undefined;
  if (!hasActor && !hasEnvelope && !hasTask) {
    capturedInvocation = { kind: 'terminal' };
    return;
  }
  if (!hasEnvelope) {
    capturedInvocation = invalidCapture('missing-envelope', raw);
    return;
  }
  if (!hasActor) {
    capturedInvocation = invalidCapture('missing-legacy-actor', raw);
    return;
  }
  if (hasTask && raw.subagentTaskId === '') {
    capturedInvocation = invalidCapture('empty-subagent-task-id', raw);
    return;
  }

  let identity: AgentInvocationIdentity;
  try {
    identity = decodeAgentInvocation(raw.envelope ?? '');
  } catch (error) {
    capturedInvocation = invalidCapture(
      error instanceof AgentInvocationError ? error.reason : 'invalid-envelope',
      raw,
    );
    return;
  }
  if (raw.actorId !== identity.actorId) {
    capturedInvocation = invalidCapture('legacy-actor-mismatch', raw);
    return;
  }
  capturedSubagentTaskId = raw.subagentTaskId;
  capturedInvocation = { kind: 'agent', identity };
}

function contextError(message: string, actor: string, operation: string, reason: string, cause?: unknown): CliError {
  return new CliError(
    `${message}\nagent command context: actor=${JSON.stringify(actor)} operation=${operation} reason=${reason}`,
    cause === undefined ? undefined : { cause },
  );
}

function accessMismatchReason(actual: AgentAccessBinding, expected: AgentAccessBinding): string {
  if (actual.schema_version !== expected.schema_version) return 'schema-version-mismatch';
  if (actual.subject !== expected.subject) return 'subject-mismatch';
  if (actual.scope !== expected.scope) return 'scope-mismatch';
  if (actual.policyRevision !== expected.policyRevision) return 'policy-mismatch';
  return 'access-mismatch';
}

function validateCapturedInvocation(
  operation: string,
  describeAccess = configuredDescribeAgentAccess,
): Exclude<CapturedInvocation, { readonly kind: 'invalid' }> {
  if (capturedInvocation.kind === 'terminal') return capturedInvocation;
  if (capturedInvocation.kind === 'invalid') {
    throw contextError(
      AGENT_COMMAND_CONTEXT_INVALID_MESSAGE,
      capturedInvocation.raw.actorId ?? '<missing>',
      operation,
      capturedInvocation.reason,
    );
  }
  if (validatedAgentAccess !== undefined) return capturedInvocation;
  if (describeAccess === undefined) {
    throw new Error('CLI agent access description is not configured');
  }

  const identity = capturedInvocation.identity;
  let expectedAccess: AgentAccessBinding;
  try {
    expectedAccess = describeAccess(identity.access.subject);
  } catch (error) {
    throw contextError(
      AGENT_COMMAND_CONTEXT_MISMATCH_MESSAGE,
      identity.actorId,
      operation,
      'scope-description-failed',
      error,
    );
  }
  if (!sameAgentAccess(identity.access, expectedAccess)) {
    throw contextError(
      AGENT_COMMAND_CONTEXT_MISMATCH_MESSAGE,
      identity.actorId,
      operation,
      accessMismatchReason(identity.access, expectedAccess),
    );
  }
  validatedAgentAccess = expectedAccess;
  return capturedInvocation;
}

/** Commands consume only this operation-scoped capability, never raw environment. */
export function getCapturedCliMotionAccess(operation: MotionOperation): MotionAccessCapability {
  const captured = validateCapturedInvocation(operation);
  if (captured.kind === 'terminal') return createUserMotionAccess(operation);
  return createCapturedAgentMotionAccess(captured.identity, validatedAgentAccess!, operation);
}

/** Correlation-only task id; unlike the old implementation this never re-reads env. */
export function getCapturedCliSubagentTaskId(): string | undefined {
  validateCapturedInvocation('subagent-task');
  return capturedInvocation.kind === 'agent' ? capturedSubagentTaskId : undefined;
}

interface MotionCliGuardDeps {
  /** Rebuild expected access for the actual operation instance without starting Runtime. */
  describeAccess?: DescribeAgentAccess;
  /** Denial audit is wired by the composition root; tests can observe it without FS. */
  onDenied?: (error: MotionAccessDeniedError) => void;
}

/** Register the global preAction hook before action/supervision/audit scope. */
export function registerMotionCliGuard(program: Command, deps: MotionCliGuardDeps = {}): void {
  configuredDescribeAgentAccess = deps.describeAccess ?? configuredDescribeAgentAccess;
  validatedAgentAccess = undefined;
  program.hook('preAction', withCliErrorHandling((_thisCommand, actionCommand) => {
    assertMotionCliAccessAllowed(actionCommand, deps);
  }));
}

export function assertMotionCliAccessAllowed(command: Command, deps: MotionCliGuardDeps = {}): void {
  try {
    // Transport and expected-binding validation are deliberately independent of
    // Motion classification: peer and otherwise unclassified actions cannot bypass them.
    validateCapturedInvocation('preAction', deps.describeAccess ?? configuredDescribeAgentAccess);
    const classification = classifyMotionCliCommand(command);
    if (!classification) return;
    requireMotionAccess(
      getCapturedCliMotionAccess(classification.operation),
      classification.operation,
      classification.commandName,
    );
  } catch (error) {
    if (error instanceof MotionAccessDeniedError) {
      try {
        deps.onDenied?.(error);
      } catch (auditError) {
        console.error(`Motion access denial audit failed: ${String(auditError)}`);
      }
      throw new CliError(error.message);
    }
    throw error;
  }
}
