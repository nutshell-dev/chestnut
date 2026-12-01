/**
 * @module L2c.CommandTool.Env
 *
 * Agent invocation transport. This module deliberately stays independent of the
 * CommandTool executor so the CLI can capture its environment before argv parsing.
 */

import {
  decodeAgentAccessBinding,
  type AgentInvocationIdentity,
} from '../tools/index.js';

/** Real actor id (root claw id or subagent task id); retained for correlation. */
export const CALLER_AGENT_ID_ENV = 'CHESTNUT_CALLER_AGENT_ID';
export const SUBAGENT_TASK_ID_ENV = 'CHESTNUT_SUBAGENT_TASK_ID';
export const AGENT_INVOCATION_ENV = 'CHESTNUT_AGENT_INVOCATION';

const ENVELOPE_KEYS = ['access', 'actorId', 'schema_version'] as const;

export class AgentInvocationError extends TypeError {
  constructor(public readonly reason: string, options?: { cause?: unknown }) {
    super(`agent invocation transport: ${reason}`, options);
    this.name = 'AgentInvocationError';
  }
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) return false;
  }
  return true;
}

function validActorId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AgentInvocationError('invalid-actor');
  }
  return value;
}

/** Encode only trusted execution-context facts; no agent-facing argument reaches this function. */
export function encodeAgentInvocation(identity: AgentInvocationIdentity): string {
  try {
    return JSON.stringify({
      schema_version: 1,
      actorId: validActorId(identity.actorId),
      access: decodeAgentAccessBinding(identity.access),
    });
  } catch (error) {
    if (error instanceof AgentInvocationError) throw error;
    throw new AgentInvocationError('invalid-access', { cause: error });
  }
}

/** Strict versioned envelope decoder with exact keys and independently frozen output. */
export function decodeAgentInvocation(raw: string): AgentInvocationIdentity {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new AgentInvocationError('empty-envelope');
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new AgentInvocationError('invalid-json', { cause: error });
  }
  if (!isPlainJsonObject(value)) {
    throw new AgentInvocationError('invalid-envelope');
  }
  const keys = Reflect.ownKeys(value).sort();
  if (keys.length !== ENVELOPE_KEYS.length || keys.some((key, index) => key !== ENVELOPE_KEYS[index])) {
    throw new AgentInvocationError('invalid-envelope-keys');
  }
  if (value.schema_version !== 1) {
    throw new AgentInvocationError('unsupported-version');
  }
  const actorId = validActorId(value.actorId);
  try {
    return Object.freeze({
      actorId,
      access: decodeAgentAccessBinding(value.access),
    });
  } catch (error) {
    throw new AgentInvocationError('invalid-access', { cause: error });
  }
}
