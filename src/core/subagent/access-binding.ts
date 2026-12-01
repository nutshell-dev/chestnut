/**
 * @module L3.SubAgent.AccessBinding
 * Strict input admission and fixed-capability comparison. No policy is rebuilt here.
 */

import {
  decodeAgentAccessBinding,
  sameAgentAccess,
  type AgentAccessBinding,
} from '../../foundation/tools/index.js';
import { decodeStoredSubagentInput } from './execution-input.js';
import type { SubagentAccessBindingReason, SubagentJsonValue } from './execution-types.js';
export type { SubagentAccessBindingReason } from './execution-types.js';

export const SUBAGENT_ACCESS_ADMISSION_MESSAGE =
  'Subagent could not start because the system could not verify its inherited permissions. No task was accepted.' as const;
export const SUBAGENT_EXECUTION_CONTEXT_MESSAGE =
  'The accepted subagent task could not start because the system could not verify its inherited permissions. The task and diagnostic records have been preserved.' as const;
export const SUBAGENT_RECOVERY_BLOCKED_MESSAGE =
  'Subagent recovery is blocked because the system could not restore its inherited permissions. Its recorded progress has been preserved.' as const;

export type SubagentAccessBindingStage = 'creation' | 'input_admission';

export class SubagentAccessBindingError extends Error {
  readonly name = 'SubagentAccessBindingError';

  constructor(
    readonly reason: SubagentAccessBindingReason,
    readonly stage: SubagentAccessBindingStage,
    readonly diagnostics: Readonly<Record<string, SubagentJsonValue>>,
    options?: { cause?: unknown; resume?: boolean },
  ) {
    super(
      stage === 'creation'
        ? SUBAGENT_ACCESS_ADMISSION_MESSAGE
        : options?.resume === true ? SUBAGENT_RECOVERY_BLOCKED_MESSAGE : SUBAGENT_EXECUTION_CONTEXT_MESSAGE,
      options,
    );
  }

  get parentActorId(): string | undefined {
    const value = this.diagnostics.parentActorId;
    return typeof value === 'string' ? value : undefined;
  }
}

export interface SubagentInputInspectionAllowed {
  readonly kind: 'allowed';
  readonly fact: SubagentJsonValue;
}

export interface SubagentInputInspectionRejected {
  readonly kind: 'rejected';
  readonly fact: SubagentJsonValue;
  readonly error: SubagentAccessBindingError;
}

export type SubagentInputInspection = SubagentInputInspectionAllowed | SubagentInputInspectionRejected;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function versionReason(value: unknown): SubagentAccessBindingReason | undefined {
  if (!isRecord(value)) return 'invalid_binding';
  if (value.schema_version !== 1 && value.schema_version !== 2) return 'unsupported_version';
  return undefined;
}

function accessFact(input: {
  readonly code: SubagentAccessBindingReason | 'allowed';
  readonly expectedAccess: AgentAccessBinding;
  readonly actualAccess?: AgentAccessBinding;
  readonly parentActorId?: string;
}): Readonly<Record<string, SubagentJsonValue>> {
  return {
    code: input.code,
    stage: 'input_admission',
    expectedAccess: { ...input.expectedAccess },
    ...(input.actualAccess !== undefined
      ? { actualAccess: { ...input.actualAccess } }
      : { evidenceOfAbsence: 'actual_access_unavailable' }),
    ...(input.parentActorId !== undefined
      ? { parentActorId: input.parentActorId }
      : { evidenceOfParentAbsence: true }),
  };
}

function rejected(
  reason: SubagentAccessBindingReason,
  expectedAccess: AgentAccessBinding,
  actualAccess?: AgentAccessBinding,
  parentActorId?: string,
  cause?: unknown,
  resume = false,
): SubagentInputInspectionRejected {
  const fact = accessFact({ code: reason, expectedAccess, actualAccess, parentActorId });
  return {
    kind: 'rejected',
    fact,
    error: new SubagentAccessBindingError(reason, 'input_admission', fact, { cause, resume }),
  };
}

/** Validate the direct parent before any schedule/start side effect. */
export function requireSubagentParentAccess(
  parent: { readonly access: unknown; readonly clawId: string },
): AgentAccessBinding {
  if (parent.access === undefined || parent.access === null) {
    throw new SubagentAccessBindingError('missing_binding', 'creation', {
      code: 'missing_binding',
      parentActorId: parent.clawId,
      evidenceOfAbsence: 'parent_access_missing',
    });
  }
  try {
    return decodeAgentAccessBinding(parent.access);
  } catch (cause) {
    throw new SubagentAccessBindingError('invalid_binding', 'creation', {
      code: 'invalid_binding',
      parentActorId: parent.clawId,
      evidenceOfAbsence: 'parent_access_invalid',
    }, { cause });
  }
}

/** Decode stored declarations and compare every inherited field with fixed infrastructure. */
export function inspectSubagentInputAccess(
  input: unknown,
  boundAccess: AgentAccessBinding,
  options: { readonly resume?: boolean } = {},
): SubagentInputInspection {
  // Legacy declarations have no trustworthy inherited permission fact even on
  // their first attempted execution; that is recovery (M03), not a new M02 start.
  const resume = options.resume === true || (isRecord(input) && input.schema_version === 1);
  const reject = (
    reason: SubagentAccessBindingReason,
    actualAccess?: AgentAccessBinding,
    parentActorId?: string,
    cause?: unknown,
  ): SubagentInputInspectionRejected => rejected(reason, boundAccess, actualAccess, parentActorId, cause, resume);
  const unsupported = versionReason(input);
  if (unsupported === 'unsupported_version') return reject(unsupported);
  if (!isRecord(input)) return reject('invalid_binding');

  // Compatibility run_subagent_options uses the same two v2 identity fields.
  if (input.kind === 'run_subagent_options') {
    if (input.schema_version === 1) return reject('missing_binding');
    let actualAccess: AgentAccessBinding;
    try {
      actualAccess = decodeAgentAccessBinding(input.inheritedAccess);
      if (typeof input.parentActorId !== 'string' || input.parentActorId.length === 0) {
        return reject('missing_binding', actualAccess);
      }
    } catch (cause) {
      // silent: preserve the decoder failure as the typed rejection cause.
      return reject(
        input.inheritedAccess === undefined ? 'missing_binding' : 'invalid_binding',
        undefined,
        typeof input.parentActorId === 'string' ? input.parentActorId : undefined,
        cause,
      );
    }
    return compareAccess(actualAccess, input.parentActorId, boundAccess, resume);
  }

  if (input.schema_version === 1) return reject('missing_binding');
  let decoded: ReturnType<typeof decodeStoredSubagentInput>;
  try {
    decoded = decodeStoredSubagentInput(input);
  } catch (cause) {
    // silent: preserve the decoder failure as the typed rejection cause.
    return reject(
      isRecord(input) && input.inheritedAccess === undefined ? 'missing_binding' : 'invalid_binding',
      undefined,
      isRecord(input) && typeof input.parentActorId === 'string' ? input.parentActorId : undefined,
      cause,
    );
  }
  if (decoded.schema_version === 1) return reject('missing_binding');
  return compareAccess(decoded.inheritedAccess, decoded.parentActorId, boundAccess, resume);
}

function compareAccess(
  actualAccess: AgentAccessBinding,
  parentActorId: string,
  expectedAccess: AgentAccessBinding,
  resume: boolean,
): SubagentInputInspection {
  const mismatch: SubagentAccessBindingReason | undefined = actualAccess.subject !== expectedAccess.subject
    ? 'subject_mismatch'
    : actualAccess.scope !== expectedAccess.scope
      ? 'scope_mismatch'
      : actualAccess.policyRevision !== expectedAccess.policyRevision
        ? 'policy_mismatch'
        : undefined;
  if (mismatch !== undefined) {
    return rejected(mismatch, expectedAccess, actualAccess, parentActorId, undefined, resume);
  }
  if (!sameAgentAccess(actualAccess, expectedAccess)) {
    return rejected('invalid_binding', expectedAccess, actualAccess, parentActorId, undefined, resume);
  }
  return {
    kind: 'allowed',
    fact: accessFact({ code: 'allowed', expectedAccess, actualAccess, parentActorId }),
  };
}

export function isSubagentAccessBindingError(error: unknown): error is SubagentAccessBindingError {
  return error instanceof SubagentAccessBindingError;
}
