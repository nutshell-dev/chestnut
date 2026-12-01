/**
 * @module L2c.Tools.AgentAccess
 * Neutral, business-owner-independent effective access binding.
 */

declare const AccessSubjectBrand: unique symbol;
export type AccessSubject = string & { readonly [AccessSubjectBrand]: true };

export interface AgentAccessBinding {
  readonly schema_version: 1;
  readonly subject: AccessSubject;
  readonly scope: string;
  readonly policyRevision: string;
}

export interface AgentInvocationIdentity {
  readonly actorId: string;
  readonly access: AgentAccessBinding;
}

const BINDING_KEYS = ['policyRevision', 'schema_version', 'scope', 'subject'] as const;
const SHA256_HEX = /^[a-f0-9]{64}$/;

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

function invalid(reason: string): never {
  throw new TypeError(`decodeAgentAccessBinding: ${reason}`);
}

/**
 * Strictly decode a plain-JSON binding into an independently allocated, frozen value.
 * No unchecked constructor is exported: every branded subject crosses this boundary.
 */
export function decodeAgentAccessBinding(value: unknown): AgentAccessBinding {
  if (!isPlainJsonObject(value)) invalid('expected a plain JSON object');
  const keys = Reflect.ownKeys(value).sort();
  if (keys.length !== BINDING_KEYS.length || keys.some((key, index) => key !== BINDING_KEYS[index])) {
    invalid(`expected exact keys ${BINDING_KEYS.join(',')}`);
  }
  if (value.schema_version !== 1) invalid('unsupported schema_version');
  if (typeof value.subject !== 'string' || value.subject.length === 0) {
    invalid('subject must be a non-empty string');
  }
  if (typeof value.scope !== 'string' || !SHA256_HEX.test(value.scope)) {
    invalid('scope must be a lowercase SHA-256 hex digest');
  }
  if (typeof value.policyRevision !== 'string' || !SHA256_HEX.test(value.policyRevision)) {
    invalid('policyRevision must be a lowercase SHA-256 hex digest');
  }
  return Object.freeze({
    schema_version: 1 as const,
    subject: value.subject as AccessSubject,
    scope: value.scope,
    policyRevision: value.policyRevision,
  });
}

export function sameAgentAccess(a: AgentAccessBinding, b: AgentAccessBinding): boolean {
  return a.schema_version === b.schema_version &&
    a.subject === b.subject &&
    a.scope === b.scope &&
    a.policyRevision === b.policyRevision;
}
