/**
 * @module L6.Assembly.AgentAccess
 * Lightweight composition of owner-verified effective agent access.
 */

import { sha256Hex } from '../foundation/node-utils/index.js';
import type { FileSystem } from '../foundation/fs/index.js';
import {
  decodeAgentAccessBinding,
  TOOL_EXECUTION_JOURNAL_ROOT,
  type AgentAccessBinding,
} from '../foundation/tools/index.js';
import { TASKS_SYNC_EXEC_DIR } from '../foundation/command-tool/index.js';
import { TASKS_SYNC_WRITE_DIR } from '../foundation/file-tool/index.js';
import { TASKS_SYNC_SUBAGENT_DIR } from '../core/subagent/index.js';
import { TASKS_SYNC_SPAWN_DIR } from '../core/spawn-system/index.js';
import { TASKS_SYNC_SHADOW_DIR } from '../core/shadow-system/index.js';
import { describeAgentAccessOwner } from '../core/claw-topology/index.js';
import {
  describeClawPermissionPolicy,
  type ClawPermissionPolicyOptions,
} from '../core/permissions/index.js';

/** The exact policy configuration used by the root production checker. */
export function rootPermissionOptions(clawDir: string): ClawPermissionPolicyOptions {
  return {
    clawDir,
    strict: true,
    taskSyncDirs: [
      TASKS_SYNC_EXEC_DIR,
      TASKS_SYNC_WRITE_DIR,
      TASKS_SYNC_SUBAGENT_DIR,
      TASKS_SYNC_SPAWN_DIR,
      TASKS_SYNC_SHADOW_DIR,
      TOOL_EXECUTION_JOURNAL_ROOT,
    ],
  };
}

export function describeAgentExecutionAccess(input: {
  readonly chestnutRoot: string;
  readonly clawId: string;
  readonly clawDir: string;
  readonly fs: Pick<FileSystem, 'realpathSync'>;
}): AgentAccessBinding {
  const owner = describeAgentAccessOwner(input);
  const permission = describeClawPermissionPolicy(rootPermissionOptions(input.clawDir));
  return decodeAgentAccessBinding({
    schema_version: 1,
    subject: owner.subject,
    scope: sha256Hex(JSON.stringify([
      'chestnut-agent-scope-v1',
      owner.canonicalRoot,
      owner.canonicalOwner,
    ])),
    policyRevision: sha256Hex(JSON.stringify([
      'chestnut-agent-policy-v1',
      permission.revision,
      owner.topologyRevision,
    ])),
  });
}
