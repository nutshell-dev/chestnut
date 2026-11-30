/**
 * @module L2c.FileTool
 * write tool - Write or append to file.
 *
 * Features (MVP aligned):
 * - Auto-backups to clawDir/tasks/sync/ (turn-scoped / cleaned by Snapshot commit)
 * - Overwrite gate (phase 2281 Step C): uses `readFileState` Map (content hash + isFullRead).
 *   - L1 not-read / partial: reject "File not fully read; read it first before overwriting."
 *     (phase 1444: "fully read" = read covered every current line + no byte-cap truncation;
 *      explicit `limit >= totalLines` counts.)
 *   - L2 stale: reject after the current content hash differs from the recorded observation.
 */

import { z } from 'zod';
import type { Tool, ExecContext } from '../tools/index.js';
import { formatErr } from "../node-utils/index.js";
import type { ToolResult } from '../tool-protocol/index.js';
import { defineFileToolSchema } from './_zod-helper.js';

import { backupToSync } from './sync-backup.js';
import type { BackupDurabilityNotice } from './sync-backup.js';
import { resolveWorkspacePath } from './resolve-path.js';
import { recordWriteResult } from './file-state-manager.js';
import { FILE_TOOL_AUDIT_EVENTS } from './audit-events.js';
import { enforceFullReadGate } from './fullread-gate.js';
import { isFileToolAbortError, throwIfFileToolAborted } from './abort.js';

const WRITE_TOOL_NAME = 'write' as const;

const WriteInputSchema = z.object({
  path: z.string().describe(
    'File path (workspace-relative, "../" allowed for claw root access)'
  ),
  content: z.string().describe('Content to write'),
  append: z.boolean().optional().describe(
    'If true, add content to the end of the file instead of replacing it.'
  ),
}).strict();

type WriteInput = z.infer<typeof WriteInputSchema>;

export const writeTool: Tool = {
  name: WRITE_TOOL_NAME,
  profiles: ['full', 'subagent', 'miner'],
  description: 'Write a file. Path resolves against your clawspace; use "../" to access claw root (e.g. "../MEMORY.md", "../memory/notes.md"). Set append: true only to add content at the end. To overwrite an existing file, first read the whole file; the write is refused if its contents have changed.',
  schema: defineFileToolSchema(WriteInputSchema),
  readonly: false,
  idempotent: false,

  async execute(rawArgs: Record<string, unknown>, ctx: ExecContext): Promise<ToolResult> {
    let args: WriteInput;
    try {
      args = WriteInputSchema.parse(rawArgs);
    } catch (err) {
      // phase 695: 拆 tool + error 为两 col、与 phase 692 file-tool 同模式（write.ts 漏补）
      ctx.auditWriter?.write(
        FILE_TOOL_AUDIT_EVENTS.INPUT_VALIDATION_FAILED,
        `tool=write`,
        `error=${formatErr(err)}`,
      );
      return {
        success: false,
        content: `write tool input validation failed: ${(err as Error).message}`,
      };
    }

    throwIfFileToolAborted(ctx.signal);

    const { path: filePath, content, append: appendArg } = args;
    const append = appendArg === true;

    const resolved = resolveWorkspacePath(ctx, filePath);
    if (resolved.startsWith('..') || resolved.startsWith('/')) {
      return {
        success: false,
        content: `Error: Path escapes claw root: "${filePath}"`,
      };
    }

    // Phase430: claw-space boundary check — caller autonomy
    // Phase 1817: prepareWrite 绑定 canonical target——分类与后续 I/O 同一已验证目标
    const checker = ctx.permissionChecker;
    if (!checker) {
      throw new Error('FileTool.write: ctx.permissionChecker not injected (Assembly should inject via createClawPermissionChecker)');
    }
    const guarded = await checker.prepareWrite(resolved);

    // overwrite gate — full-read qualification + pure content-hash verification
    // phase 2093 Step B: 记录「覆盖前是否已存在」——用于区分备份结果 absent 的两种语义
    // （确定新建 vs 已确认存在但备份前消失）。
    let targetExistedBeforeBackup = false;
    if (!append) {
      const exists = await ctx.fs.exists(resolved);
      throwIfFileToolAborted(ctx.signal);
      targetExistedBeforeBackup = exists;
      if (exists) {
        const gate = await enforceFullReadGate(ctx, resolved, filePath);
        throwIfFileToolAborted(ctx.signal);
        if (!gate.ok) {
          // phase 695: 拆 path + reason 为两 col、与 phase 690-694 同模式
          ctx.auditWriter?.write(
            FILE_TOOL_AUDIT_EVENTS.OVERWRITE_GATE_REJECTED,
            `path=${resolved}`,
            `reason=${gate.reason}`,
          );
          return gate.result;
        }
      }
    }

    try {
      let backupPath: string | null = null;
      let backupNotice: BackupDurabilityNotice | null = null;
      if (!append) {
        const backup = await backupToSync(ctx, resolved, 'file_backup');
        throwIfFileToolAborted(ctx.signal);
        if (backup.kind === 'failed') {
          // phase 2093 Step B: 明确备份失败 → fail-closed，不进 guarded.write、
          // 不动 readFileState、不谎报成功（BACKUP_FAILED 已由 helper 审计）。
          return {
            success: false,
            content: `Error: Write to '${filePath}' refused because the pre-write backup failed (${backup.error}). This tool did not modify the original file.`,
          };
        }
        if (backup.kind === 'absent' && targetExistedBeforeBackup) {
          // 已确认存在却拿不到备份 → 目标在备份前消失；未获得可用备份，不重建覆盖。
          ctx.auditWriter?.write(
            FILE_TOOL_AUDIT_EVENTS.BACKUP_FAILED,
            `source=file_backup`,
            `path=${resolved}`,
            `reason=target_disappeared`,
          );
          return {
            success: false,
            content: `Error: Write to '${filePath}' refused because the target disappeared before the backup could be created. Re-read the file and retry.`,
          };
        }
        backupPath = backup.kind === 'created' ? backup.path : null;
        backupNotice = backup.kind === 'created' && backup.durability !== 'durable'
          ? { durability: backup.durability, error: backup.error }
          : null;
      }

      throwIfFileToolAborted(ctx.signal);
      if (append) {
        await guarded.append(content);
      } else {
        await guarded.write(content);
        // The explicitly submitted complete content is the new credential; no post-write stat.
        recordWriteResult(ctx, resolved, content);
      }

      const backupHint = backupPath ? ` (backup: ${backupPath})` : '';
      const durabilityHint = backupNotice
        ? ` [backup committed; durability ${backupNotice.durability}]`
        : '';
      return {
        success: true,
        content: `Written: ${filePath} (${content.length} chars)${backupHint}${durabilityHint}`,
        ...(backupNotice ? { metadata: { backup_notice: backupNotice } } : {}),
      };
    } catch (error) {
      if (isFileToolAbortError(error)) throw error;
      return {
        success: false,
        content: `Error writing file: ${formatErr(error)}`,
      };
    }
  },
};
