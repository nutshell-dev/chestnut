/**
 * @module L2c.FileTool
 * FileState manager — single authority for mutating `ctx.readFileState` Map (phase 1439 V3).
 *
 * Centralizes the overwrite-gate state mutations that were previously scattered across
 * read.ts / write.ts / edit.ts / multi_edit.ts. Each tool now calls exactly one helper
 * with semantics declared by the function name; the helper handles hash + map.set + any
 * prev-state inheritance rules + audit emission.
 *
 * Design constraint (per phase 1437): edit/multi_edit must NOT promote `isFullRead` —
 * the tool's internal full-file read is private; claw only saw what `read` returned.
 * This rule is encapsulated in `recordEditResult` and not duplicated at call sites.
 *
 * Phase 1229 Step A: Map mutation is synchronous and provisional within a step.
 * Runtime calls FileTool's persistence primitive once after a complete step's
 * dialog snapshot has been saved. No fire-and-forget persist or Promise-chain
 * lives in this file.
 */

import type { ExecContext } from '../tools/index.js';
import { computeContentHash } from './file-hash.js';
import { FILE_TOOL_AUDIT_EVENTS } from './audit-events.js';

/**
 * Record a `read` tool invocation result into the gate state map.
 *
 * Caller is responsible for computing `isFullRead` from the 4 conditions
 * (offset+limit absent, no line cap, no byte cap, same-target read).
 *
 * MUST NOT be called for cross-target reads (per §7.A.invariant 2: target claw's path
 * does not belong to caller claw's write-gate authority).
 */
export function recordReadResult(
  ctx: ExecContext,
  resolvedPath: string,
  fullFileContent: string,
  isFullRead: boolean,
): void {
  const hash = computeContentHash(fullFileContent);
  ctx.readFileState.set(resolvedPath, { hash, isFullRead });
  // phase 694: 拆 op + path + isFullRead/reason 为各自 col、延续 phase 690-693
  ctx.auditWriter?.write(
    FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_RECORDED,
    `op=read`,
    `path=${resolvedPath}`,
    `hash=${hash}`,
    `isFullRead=${isFullRead}`,
  );
}

/**
 * Record a `write` tool overwrite success into the gate state map.
 *
 * `isFullRead: true` — claw provided the new content explicitly, so by definition claw
 * has now "seen" the whole file (they authored it).
 */
export function recordWriteResult(
  ctx: ExecContext,
  resolvedPath: string,
  newContent: string,
): void {
  const hash = computeContentHash(newContent);
  ctx.readFileState.set(resolvedPath, { hash, isFullRead: true });
  // phase 694: 拆 op + path + isFullRead/reason 为各自 col、延续 phase 690-693
  ctx.auditWriter?.write(
    FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_RECORDED,
    `op=write`,
    `path=${resolvedPath}`,
    `hash=${hash}`,
    `isFullRead=true`,
  );
}

/**
 * Record an `edit` / `multi_edit` write success into the gate state map.
 *
 * phase 1437 invariant: `isFullRead` is INHERITED from prevState (false if no prev).
 * The tool's internal full-file read is a private implementation detail; claw only
 * explicitly committed to an `old_string → new_string` substitution. Promoting to
 * `isFullRead: true` would let a never-read-or-partial-read claw bypass the overwrite
 * gate (silent X data loss).
 */
export function recordEditResult(
  ctx: ExecContext,
  resolvedPath: string,
  newContent: string,
): void {
  const prev = ctx.readFileState.get(resolvedPath);
  const isFullRead = prev?.isFullRead ?? false;
  const hash = computeContentHash(newContent);
  ctx.readFileState.set(resolvedPath, { hash, isFullRead });
  // phase 694: 拆 op + path + isFullRead/reason 为各自 col、延续 phase 690-693
  ctx.auditWriter?.write(
    FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_RECORDED,
    `op=edit`,
    `path=${resolvedPath}`,
    `hash=${hash}`,
    `isFullRead=${isFullRead}`,
  );
}
