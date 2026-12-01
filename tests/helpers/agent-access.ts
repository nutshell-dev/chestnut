import {
  createCanonicalToolManifestFromDefinitions,
  decodeAgentAccessBinding,
  type AgentAccessBinding,
} from '../../src/foundation/tools/index.js';
import type { PermissionChecker } from '../../src/foundation/tool-protocol/index.js';
import { createClawPermissionChecker } from '../../src/core/permissions/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import type { ConfirmedAuditLog } from '../../src/foundation/audit/index.js';
import { prepareSubagentInput } from '../../src/core/subagent/index.js';
import { SUBAGENT_SHORT_TIMEOUT_MS } from './test-timeouts.js';

/** Explicit ordinary test identity; Motion fixtures must opt into a different subject. */
export function makeTestAgentAccess(
  overrides: { subject?: string; scope?: string; policyRevision?: string } = {},
): AgentAccessBinding {
  return decodeAgentAccessBinding({
    schema_version: 1,
    subject: overrides.subject ?? 'test-claw',
    scope: overrides.scope ?? 'a'.repeat(64),
    policyRevision: overrides.policyRevision ?? 'b'.repeat(64),
  });
}

/** Functional ordinary-claw checker for execution fixtures; never a Motion capability. */
export function makeTestPermissionChecker(): PermissionChecker {
  return createClawPermissionChecker({
    clawDir: '/',
    strict: true,
    fs: new NodeFileSystem({ baseDir: '/' }),
    audit: makeTestConfirmedAudit(),
  });
}

export function makeTestConfirmedAudit(): ConfirmedAuditLog {
  return {
    write: () => ({ kind: 'durable' }),
    disposeWithOutcome: () => ({ observations: [] }),
    preview: String,
    message: String,
    summary: String,
  } as ConfirmedAuditLog;
}

export function makeTestPreparedSubagentInput(prompt = 'test task', timeoutMs = SUBAGENT_SHORT_TIMEOUT_MS) {
  return prepareSubagentInput({
    inheritedAccess: makeTestAgentAccess(),
    parentActorId: 'test-parent',
    prompt,
    tools: { manifest: createCanonicalToolManifestFromDefinitions([]) },
    budget: { timeoutMs },
  });
}
