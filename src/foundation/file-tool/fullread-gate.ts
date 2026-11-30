/**
 * @module L2c.FileTool
 * Shared content-hash gate for destructive file operations.
 *
 * Used by write overwrite, edit replaceAll, and multi_edit with any replaceAll.
 * An existing full-read observation is necessary but not sufficient: every gated
 * operation re-reads the current UTF-8 text and compares its SHA-256 credential.
 * Stat/mtime never participates in this decision.
 */

import type { ExecContext } from '../tools/index.js';
import type { ToolResult } from '../tool-protocol/index.js';
import { formatErr } from '../node-utils/index.js';
import { isFileToolAbortError, throwIfFileToolAborted } from './abort.js';
import { computeContentHash } from './file-hash.js';

type GateRejectReason = 'not-read' | 'partial' | 'stale' | 'verify-failed';

type GateResult =
  | { ok: true }
  | { ok: false; reason: GateRejectReason; result: ToolResult };

export async function enforceFullReadGate(
  ctx: ExecContext,
  resolved: string,
  filePath: string,
): Promise<GateResult> {
  const state = ctx.readFileState.get(resolved);
  const p = JSON.stringify(filePath);
  const readRequired = `Error: This operation did not modify ${p}. Read the whole file with read before retrying; for local changes, use edit or multi_edit without replaceAll.`;
  if (!state) {
    return {
      ok: false,
      reason: 'not-read',
      result: { success: false, content: readRequired },
    };
  }
  if (state.isFullRead !== true) {
    return {
      ok: false,
      reason: 'partial',
      result: { success: false, content: readRequired },
    };
  }

  let current: string;
  try {
    current = await ctx.fs.read(resolved);
  } catch (error) {
    if (isFileToolAbortError(error)) throw error;
    throwIfFileToolAborted(ctx.signal);
    const e = JSON.stringify(formatErr(error));
    return {
      ok: false,
      reason: 'verify-failed',
      result: {
        success: false,
        content: `Error: Could not read ${p} to check for changes. This operation did not modify the file. Cause: ${e}`,
      },
    };
  }
  throwIfFileToolAborted(ctx.signal);
  if (computeContentHash(current) !== state.hash) {
    return {
      ok: false,
      reason: 'stale',
      result: {
        success: false,
        content: `Error: The contents of ${p} have changed. This operation did not modify the file. Read the whole file again with read before retrying.`,
      },
    };
  }
  return { ok: true };
}
