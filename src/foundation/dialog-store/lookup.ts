/**
 * @module L2b.DialogStore
 * DialogStore lookup helper (phase 147 Step B)
 *
 * 4 级降级路径查找 tool_use_id 对应的 content.
 * Owner: dialog-store (M#3: dialog content 归 dialog-store SoT).
 */

import { sha256ShortHex } from  '../node-utils/index.js';
import type { FileSystem } from '../fs/index.js';
import { isFileNotFound, hostPath } from '../fs/index.js';
import type { DialogStoreAuditSink } from './audit-sink.js';
import type { llmProviderProtocol } from '../llm-provider/index.js';
type ToolUseId = llmProviderProtocol.ToolUseId;
import { DIALOG_AUDIT_EVENTS } from './audit-events.js';
import { formatErr } from '../node-utils/index.js';
import { BlockIdIndex } from './block-id-index.js';
import { CURRENT_DIALOG_FILE, DIALOG_ARCHIVE_SUBDIR } from './dirs.js';
import { writeHostStderr } from '../process-exec/index.js';

/** Lookup result discriminated union (phase 147 / 4 级降级路径 + phase 985 io_error + phase 1850 corrupted). */
export type LookupResult =
  | { source: 'current'; content: string }
  | { source: 'archive'; content: string; archivedAt: string; degradationNotes?: [string, ...string[]] }
  | { source: 'archive'; content: string; archivedAt: string; hashVerified: true; degradationNotes?: [string, ...string[]] }
  | { source: 'unavailable'; reason: 'io_error'; detail: [string, ...string[]] }
  | { source: 'unavailable'; reason: 'corrupted'; detail: [string, ...string[]] }
  | { source: 'unavailable'; reason: 'not_in_current' | 'not_in_archive' | 'hash_mismatch' | 'all_failed' };

export interface LookupOptions {
  /** Optional sha8 hash for integrity verification (level 3 降级). */
  contentHash?: string;
  /** DialogStore constructor-injected active session filename. */
  filename?: string;
  /** DialogStore constructor-injected archive sub-directory. */
  archiveDir?: string;
}

/**
 * 4 级降级路径查找 tool_use_id 对应的 content（phase 136 §5.D + phase 147 Step B）.
 *
 * 1. current → 2. archive → 3. hash 核 → 4. unavailable
 *
 * @param fs - FileSystem 实例
 * @param dialogDir - 绝对路径 dialog 目录；文件和归档子目录由 options 注入
 * @param toolUseId - 目标 tool_use_id
 * @param options - 可选 contentHash 用于完整性核（level 3）
 */
export function lookupContentByToolUseId(
  fs: FileSystem,
  dialogDir: string,
  toolUseId: ToolUseId | string,
  options?: LookupOptions,
  audit?: DialogStoreAuditSink,
): LookupResult {
  const idStr = String(toolUseId);
  const filename = options?.filename ?? CURRENT_DIALOG_FILE;
  const archiveSubdir = options?.archiveDir ?? DIALOG_ARCHIVE_SUBDIR;

  // phase 987: existsSync itself can throw (EACCES on parent), treat as io_error
  let dialogExists: boolean;
  try {
    dialogExists = fs.existsSync(dialogDir);
  } catch (err) {
    audit?.write?.(
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'dir=dialog',
      `toolUseId=${idStr}`,
      `reason=${formatErr(err)}`,
    );
    return { source: 'unavailable', reason: 'io_error', detail: [formatErr(err)] };
  }

  if (!dialogExists) {
    return { source: 'unavailable', reason: 'all_failed' };
  }

  // Level 1: current
  const currentPath = hostPath.join(dialogDir, filename);
  let currentAccessible: boolean;
  try {
    currentAccessible = fs.existsSync(currentPath);
  } catch (err) {
    audit?.write?.(
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      `file=${filename}`,
      `toolUseId=${idStr}`,
      `reason=${formatErr(err)}`,
    );
    return { source: 'unavailable', reason: 'io_error', detail: [formatErr(err)] };
  }

  let currentResult: CurrentLookupResult | undefined;
  if (currentAccessible) {
    currentResult = lookupInCurrent(fs, currentPath, filename, idStr, audit);
    if (currentResult.found) {
      return { source: 'current', content: currentResult.content };
    }
  }

  // Level 2: archive 扫
  const archiveResult = lookupInArchive(fs, hostPath.join(dialogDir, archiveSubdir), archiveSubdir, idStr, audit);
  if (archiveResult.found) {
    // Level 3: hash 核（若提供 contentHash）
    if (options?.contentHash) {
      const hash = computeSha8(archiveResult.content);
      if (hash !== options.contentHash) {
        return { source: 'unavailable', reason: 'hash_mismatch' };
      }
      return {
        source: 'archive',
        content: archiveResult.content,
        archivedAt: archiveResult.archivedAt,
        hashVerified: true,
        degradationNotes: buildDegradationNotes(currentResult, filename),
      };
    }
    return {
      source: 'archive',
      content: archiveResult.content,
      archivedAt: archiveResult.archivedAt,
      degradationNotes: buildDegradationNotes(currentResult, filename),
    };
  }

  // Level 4: unavailable
  // phase 985: I/O fault takes precedence over generic not_found classifications.
  if (
    (currentResult !== undefined && !currentResult.found && currentResult.reason === 'io_error') ||
    (!archiveResult.found && archiveResult.ioError === true)
  ) {
    const details: string[] = [];
    if (currentResult !== undefined && !currentResult.found && currentResult.reason === 'io_error') {
      details.push(`current: ${currentResult.errorDetail}`);
    }
    if (!archiveResult.found && archiveResult.ioError === true) {
      details.push(`archive: ${archiveResult.ioErrorDetail}`);
    }
    return { source: 'unavailable', reason: 'io_error', detail: assertNonEmpty(details) };
  }
  // phase 1850 Step G: corruption (JSON parse 失败) 优先于 generic not_found 桶，
  // detail 列全部失败文件名（current parse_failed 或 archive parse 失败 ≥1）.
  const corruptedFiles: string[] = [];
  if (currentResult !== undefined && !currentResult.found && currentResult.reason === 'parse_failed') {
    corruptedFiles.push(filename);
  }
  if (!archiveResult.found) {
    corruptedFiles.push(...archiveResult.corruptedFiles);
  }
  if (corruptedFiles.length > 0) {
    return { source: 'unavailable', reason: 'corrupted', detail: assertNonEmpty(corruptedFiles) };
  }
  // phase 918: archive 目录读失败单独报告 not_in_archive
  if (archiveResult.inaccessible) {
    return { source: 'unavailable', reason: 'not_in_archive' };
  }
  // phase 919: current 不可访问（不存在）→ not_in_current；current 已解析但未命中 → all_failed
  // (parse 失败已归入上方 corrupted)
  if (!currentAccessible) {
    return { source: 'unavailable', reason: 'not_in_current' };
  }
  return { source: 'unavailable', reason: 'all_failed' };
}

type CurrentLookupResult =
  | { found: true; content: string }
  | { found: false; reason: 'missing' | 'parse_failed' | 'not_found' }
  | { found: false; reason: 'io_error'; errorDetail: string };

function lookupInCurrent(
  fs: FileSystem,
  currentPath: string,
  filename: string,
  toolUseId: string,
  audit?: DialogStoreAuditSink,
): CurrentLookupResult {
  // Phase 987: read→parse separation. Read faults (except ENOENT) are io_error;
  // parse failures are parse_failed.
  let raw: string;
  try {
    raw = fs.readSync(currentPath);
  } catch (err) {
    if (isFileNotFound(err)) {
      // ENOENT → missing
      return { found: false, reason: 'missing' };
    }
    // Phase 990: any non-ENOENT read fault is an I/O error.
    audit?.write?.(
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      `file=${filename}`,
      `toolUseId=${toolUseId}`,
      `reason=${formatErr(err)}`,
    );
    return { found: false, reason: 'io_error', errorDetail: formatErr(err) };
  }

  try {
    const session = JSON.parse(raw);
    // phase 521 (review-round4 Foundation M): shape guard、防 session=null/null-prototype/array
    // 致 session.messages 访问抛错被外 catch silent 吞、有效线索可观察
    if (typeof session !== 'object' || session === null || Array.isArray(session)) {
      return { found: false, reason: 'parse_failed' };
    }
    const content = findContentInMessages(session.messages ?? [], toolUseId);
    return content !== null ? { found: true, content } : { found: false, reason: 'not_found' };
  } catch (err) {
    // phase 1850 Step G: owner 事件为唯一结构化通道（stderr 通道移除）
    audit?.write?.(
      DIALOG_AUDIT_EVENTS.LOOKUP_CORRUPTION,
      `file=${filename}`,
      `toolUseId=${toolUseId}`,
      `reason=${formatErr(err)}`,
    );
    return { found: false, reason: 'parse_failed' };
  }
}

type ArchiveLookupResult =
  | { found: true; content: string; archivedAt: string; inaccessible: false }
  | { found: false; inaccessible: false; ioError: false; corruptedFiles: string[] }
  | { found: false; inaccessible: true; ioError: false; corruptedFiles: string[] }
  | { found: false; inaccessible: true; ioError: true; ioErrorDetail: string; corruptedFiles: string[] };

function lookupInArchive(
  fs: FileSystem,
  archiveDir: string,
  archiveLabel: string,
  toolUseId: string,
  audit?: DialogStoreAuditSink,
): ArchiveLookupResult {
  let archiveExists: boolean;
  try {
    archiveExists = fs.existsSync(archiveDir);
  } catch (err) {
    audit?.write?.(
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      `dir=${archiveLabel}`,
      `toolUseId=${toolUseId}`,
      `reason=${formatErr(err)}`,
    );
    return { found: false, inaccessible: true, ioError: true, ioErrorDetail: formatErr(err), corruptedFiles: [] };
  }
  if (!archiveExists) return { found: false, inaccessible: false, ioError: false, corruptedFiles: [] };

  let entries;
  try {
    entries = fs.listSync(archiveDir);
  } catch (err) {
    if (isFileNotFound(err)) {
      writeHostStderr(`[dialog-lookup] archive list failed: ${err}\n`); // silent: fallback log, non-critical
      return { found: false, inaccessible: true, ioError: false, corruptedFiles: [] };
    }
    // Phase 990: any non-ENOENT list fault is an I/O error.
    audit?.write?.(
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      `dir=${archiveLabel}`,
      `toolUseId=${toolUseId}`,
      `reason=${formatErr(err)}`,
    );
    return { found: false, inaccessible: true, ioError: true, ioErrorDetail: formatErr(err), corruptedFiles: [] };
  }

  // archive entries 形态：`<timestamp>_<uuid>.json` 文件（store.ts archive() 生成）
  // 按 timestamp 降序扫（最新的优先）
  const sorted = entries
    .filter(e => e.isFile && e.name.endsWith('.json'))
    .sort((a, b) => {
      const ta = parseArchiveTs(a.name);
      const tb = parseArchiveTs(b.name);
      return tb - ta;
    });

  const corruptedFiles: string[] = [];
  for (const entry of sorted) {
    const sessionPath = `${archiveDir}/${entry.name}`;

    let raw: string;
    try {
      raw = fs.readSync(sessionPath);
    } catch (err) {
      if (isFileNotFound(err)) {
        writeHostStderr(`[dialog-lookup] archive ${entry.name} read failed: ${err}\n`);
        continue;
      }
      // Phase 990: any non-ENOENT read fault is an I/O error.
      audit?.write?.(
        DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
        `file=${entry.name}`,
        `toolUseId=${toolUseId}`,
        `reason=${formatErr(err)}`,
      );
      return { found: false, inaccessible: true, ioError: true, ioErrorDetail: formatErr(err), corruptedFiles };
    }

    try {
      const session = JSON.parse(raw);
      // phase 521 (review-round4 Foundation M): shape guard、同 lookupInCurrent
      if (typeof session !== 'object' || session === null || Array.isArray(session)) continue;
      const content = findContentInMessages(session.messages ?? [], toolUseId);
      if (content !== null) {
        const archivedAt = String(parseArchiveTs(entry.name));
        return { found: true, content, archivedAt, inaccessible: false };
      }
    } catch (err) {
      // phase 1850 Step G: owner 事件为唯一结构化通道（stderr 通道移除）
      audit?.write?.(
        DIALOG_AUDIT_EVENTS.LOOKUP_CORRUPTION,
        `file=${entry.name}`,
        `toolUseId=${toolUseId}`,
        `reason=${formatErr(err)}`,
      );
      corruptedFiles.push(entry.name);
      continue;
    }
  }

  return { found: false, inaccessible: false, ioError: false, corruptedFiles };
}

function parseArchiveTs(name: string): number {
  const idx = name.indexOf('_');
  if (idx === -1) return 0;
  const n = parseInt(name.slice(0, idx), 10);
  return Number.isFinite(n) ? n : 0;
}

function findContentInMessages(messages: unknown[], toolUseId: string): string | null {
  for (const msg of messages) {
    const m = msg as Record<string, unknown>;
    if (typeof m.content === 'string') continue;
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content) {
      const b = block as Record<string, unknown>;
      if (b?.type === 'tool_result' && b?.tool_use_id === toolUseId) {
        const c = b.content;
        return typeof c === 'string' ? c : JSON.stringify(c);
      }
    }
  }
  return null;
}

function buildDegradationNotes(currentResult: CurrentLookupResult | undefined, filename: string): [string, ...string[]] | undefined {
  if (currentResult && !currentResult.found) {
    const detail = currentResult.reason === 'io_error' ? ` (${currentResult.errorDetail})` : '';
    return [`${filename}: ${currentResult.reason}${detail}`];
  }
  return undefined;
}

function assertNonEmpty(arr: string[]): [string, ...string[]] {
  const [first, ...rest] = arr;
  if (first === undefined) throw new Error('Diagnostic array must not be empty');
  return [first, ...rest];
}

function computeSha8(content: string): string {
  return sha256ShortHex(content, 8);
}

// ─── phase 1185: block-id lookup ───

export type BlockIdLookupResult =
  | { source: 'archive'; content: string; blockType: string; toolUseId?: string; archivedAt: string; blockId: string }
  | { source: 'unavailable'; reason: 'corrupted'; detail: [string, ...string[]] }
  | { source: 'unavailable'; reason: 'not_found' | 'io_error'; detail?: string };

export function lookupContentByBlockId(
  fs: FileSystem,
  dialogDir: string,
  shortBlockId: string,
  blockIdIndex: BlockIdIndex,
  audit?: DialogStoreAuditSink,
  options?: Pick<LookupOptions, 'archiveDir'>,
): BlockIdLookupResult {
  let dialogExists: boolean;
  try {
    dialogExists = fs.existsSync(dialogDir);
  } catch (err) {
    audit?.write?.(
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      'dir=dialog',
      `blockId=${shortBlockId}`,
      `reason=${formatErr(err)}`,
    );
    return { source: 'unavailable', reason: 'io_error', detail: formatErr(err) };
  }

  if (!dialogExists) {
    return { source: 'unavailable', reason: 'not_found' };
  }

  // Resolve short → full UUID via BlockIdIndex
  const fullBlockId = blockIdIndex.resolve(shortBlockId);
  if (!fullBlockId) {
    return { source: 'unavailable', reason: 'not_found' };
  }

  // Archive-first lookup (current.json holds collapsed placeholders, not original content).
  const archiveSubdir = options?.archiveDir ?? DIALOG_ARCHIVE_SUBDIR;
  const archiveResult = lookupBlockIdInArchive(
    fs,
    hostPath.join(dialogDir, archiveSubdir),
    archiveSubdir,
    fullBlockId,
    audit,
  );
  if (archiveResult.found) {
    return {
      source: 'archive',
      content: archiveResult.content,
      blockType: archiveResult.blockType,
      toolUseId: archiveResult.toolUseId,
      archivedAt: archiveResult.archivedAt,
      blockId: archiveResult.blockId,
    };
  }
  if (archiveResult.ioError) {
    return { source: 'unavailable', reason: 'io_error', detail: archiveResult.ioErrorDetail };
  }
  // phase 1850 Step G: archive parse 失败 ≥1 → corrupted（detail 列全部失败文件名）
  if (archiveResult.corruptedFiles.length > 0) {
    return { source: 'unavailable', reason: 'corrupted', detail: assertNonEmpty(archiveResult.corruptedFiles) };
  }

  return { source: 'unavailable', reason: 'not_found' };
}

type BlockIdArchiveLookupResult =
  | { found: true; content: string; blockType: string; toolUseId?: string; blockId: string; archivedAt: string; ioError: false }
  | { found: false; ioError: false; corruptedFiles: string[] }
  | { found: false; ioError: true; ioErrorDetail: string; corruptedFiles: string[] };

function lookupBlockIdInArchive(
  fs: FileSystem,
  archiveDir: string,
  archiveLabel: string,
  fullBlockId: string,
  audit?: DialogStoreAuditSink,
): BlockIdArchiveLookupResult {
  let archiveExists: boolean;
  try {
    archiveExists = fs.existsSync(archiveDir);
  } catch (err) {
    audit?.write?.(
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      `dir=${archiveLabel}`,
      `blockId=${fullBlockId}`,
      `reason=${formatErr(err)}`,
    );
    return { found: false, ioError: true, ioErrorDetail: formatErr(err), corruptedFiles: [] };
  }
  if (!archiveExists) return { found: false, ioError: false, corruptedFiles: [] };

  let entries;
  try {
    entries = fs.listSync(archiveDir);
  } catch (err) {
    if (isFileNotFound(err)) {
      writeHostStderr(`[dialog-lookup] archive list failed: ${err}\n`);
      return { found: false, ioError: false, corruptedFiles: [] };
    }
    audit?.write?.(
      DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
      `dir=${archiveLabel}`,
      `blockId=${fullBlockId}`,
      `reason=${formatErr(err)}`,
    );
    return { found: false, ioError: true, ioErrorDetail: formatErr(err), corruptedFiles: [] };
  }

  const sorted = entries
    .filter(e => e.isFile && e.name.endsWith('.json'))
    .sort((a, b) => {
      const ta = parseArchiveTs(a.name);
      const tb = parseArchiveTs(b.name);
      return tb - ta;
    });

  const corruptedFiles: string[] = [];
  for (const entry of sorted) {
    const sessionPath = `${archiveDir}/${entry.name}`;

    let raw: string;
    try {
      raw = fs.readSync(sessionPath);
    } catch (err) {
      if (isFileNotFound(err)) {
        writeHostStderr(`[dialog-lookup] archive ${entry.name} read failed: ${err}\n`);
        continue;
      }
      audit?.write?.(
        DIALOG_AUDIT_EVENTS.LOOKUP_IO_ERROR,
        `file=${entry.name}`,
        `blockId=${fullBlockId}`,
        `reason=${formatErr(err)}`,
      );
      return { found: false, ioError: true, ioErrorDetail: formatErr(err), corruptedFiles };
    }

    try {
      const session = JSON.parse(raw);
      if (typeof session !== 'object' || session === null || Array.isArray(session)) continue;
      const result = findBlockByFullId(session.messages ?? [], fullBlockId);
      if (result !== null) {
        const archivedAt = String(parseArchiveTs(entry.name));
        return { found: true, ...result, archivedAt, ioError: false };
      }
    } catch (err) {
      // phase 1850 Step G: owner 事件为唯一结构化通道（stderr 通道移除）
      audit?.write?.(
        DIALOG_AUDIT_EVENTS.LOOKUP_CORRUPTION,
        `file=${entry.name}`,
        `blockId=${fullBlockId}`,
        `reason=${formatErr(err)}`,
      );
      corruptedFiles.push(entry.name);
      continue;
    }
  }

  return { found: false, ioError: false, corruptedFiles };
}

function findBlockByFullId(
  messages: unknown[],
  fullBlockId: string,
): { content: string; blockType: string; toolUseId?: string; blockId: string } | null {
  for (const msg of messages) {
    const m = msg as Record<string, unknown>;
    if (typeof m.content === 'string') continue;
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content) {
      const b = block as Record<string, unknown>;
      if (b.blockId === fullBlockId) {
        return extractBlockContent(b);
      }
    }
  }
  return null;
}

function extractBlockContent(b: Record<string, unknown>): { content: string; blockType: string; toolUseId?: string; blockId: string } | null {
  const blockType = b.type as string;
  const blockId = b.blockId as string;
  if (blockType === 'tool_result' && typeof b.content === 'string') {
    return { content: b.content, blockType, toolUseId: b.tool_use_id as string | undefined, blockId };
  }
  if (blockType === 'text' && typeof b.text === 'string') {
    return { content: b.text, blockType, blockId };
  }
  if (blockType === 'thinking' && typeof b.thinking === 'string') {
    return { content: b.thinking, blockType, blockId };
  }
  if (blockType === 'tool_use') {
    const input = (b as { input: Record<string, unknown> }).input;
    return { content: input ? JSON.stringify(input) : '{}', blockType, toolUseId: b.id as string | undefined, blockId };
  }
  return null;
}
