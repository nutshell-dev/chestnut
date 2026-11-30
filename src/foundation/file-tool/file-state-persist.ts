/**
 * @module L2c.FileTool
 * readFileState persistence — strict v2 codec, fail-safe load, and evidence-preserving upgrade.
 *
 * Runtime owns when this module is called; FileTool owns the schema, content-addressed
 * history, and all read-state.json I/O. There is deliberately no background writer.
 */

import * as nodePath from 'path';
import type { FileSystem } from '../fs/index.js';
import { isFileNotFound } from '../fs/index.js';
import type { AuditLog } from '../audit/index.js';
import type { ExecContext, FileState } from '../tools/index.js';
import { formatErr } from '../node-utils/index.js';
import { FILE_TOOL_AUDIT_EVENTS } from './audit-events.js';
import { computeContentHash } from './file-hash.js';

/** Relative-to-fs-baseDir path of the persistence file. */
export const READ_STATE_FILE = 'read-state.json';
export const READ_STATE_HISTORY_DIR = 'read-state-history';

interface PersistFormatV2 {
  version: 2;
  /** Save time is diagnostic only; it is never a file-version credential. */
  updated_at: string;
  entries: Record<string, FileState>;
}

type DecodedState =
  | { kind: 'valid'; map: Map<string, FileState> }
  | {
      kind: 'invalid';
      result: 'parse_failed' | 'skipped_schema_invalid' | 'skipped_entry_invalid' | 'skipped_unknown_version';
      version?: unknown;
      path?: string;
      reason: string;
    };

function invalid(
  result: Extract<DecodedState, { kind: 'invalid' }>['result'],
  reason: string,
  extra: { version?: unknown; path?: string } = {},
): DecodedState {
  return { kind: 'invalid', result, reason, ...extra };
}

/** Only canonical, claw-root-relative file keys produced by resolveWorkspacePath are trusted. */
function isValidStatePath(value: string): boolean {
  if (value.length === 0 || value.includes('\0')) return false;
  if (nodePath.posix.isAbsolute(value) || nodePath.win32.isAbsolute(value)) return false;
  const portable = value.replace(/\\/g, '/');
  const normalized = nodePath.posix.normalize(portable);
  return normalized === portable
    && normalized !== '.'
    && normalized !== '..'
    && !normalized.startsWith('../');
}

/** Decode untrusted JSON without asserting it to PersistFormatV2. */
function decodeState(raw: string): DecodedState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return invalid('parse_failed', formatErr(error));
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return invalid('skipped_schema_invalid', 'root_must_be_an_object');
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 2) {
    return invalid('skipped_unknown_version', 'unsupported_version', { version: obj.version });
  }
  if (typeof obj.updated_at !== 'string') {
    return invalid('skipped_schema_invalid', 'updated_at_must_be_a_string', { version: 2 });
  }
  if (typeof obj.entries !== 'object' || obj.entries === null || Array.isArray(obj.entries)) {
    return invalid('skipped_schema_invalid', 'entries_must_be_an_object', { version: 2 });
  }

  const map = new Map<string, FileState>();
  for (const [entryPath, value] of Object.entries(obj.entries)) {
    if (!isValidStatePath(entryPath)) {
      return invalid('skipped_entry_invalid', 'invalid_path', { version: 2, path: entryPath });
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return invalid('skipped_entry_invalid', 'entry_must_be_an_object', { version: 2, path: entryPath });
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.hash !== 'string' || !/^[a-f0-9]{64}$/.test(entry.hash)) {
      return invalid('skipped_entry_invalid', 'invalid_hash', { version: 2, path: entryPath });
    }
    if (typeof entry.isFullRead !== 'boolean') {
      return invalid('skipped_entry_invalid', 'isFullRead_must_be_a_boolean', { version: 2, path: entryPath });
    }
    map.set(entryPath, { hash: entry.hash, isFullRead: entry.isFullRead });
  }
  return { kind: 'valid', map };
}

function auditDecodedState(audit: AuditLog | undefined, decoded: DecodedState): void {
  if (decoded.kind === 'valid') {
    audit?.write(
      FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_LOADED,
      'result=ok',
      'version=2',
      `entry_count=${decoded.map.size}`,
    );
    return;
  }
  audit?.write(
    FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_LOADED,
    `result=${decoded.result}`,
    `version=${String(decoded.version ?? 'unknown')}`,
    ...(decoded.path === undefined ? [] : [`path=${decoded.path}`]),
    `reason=${decoded.reason}`,
  );
}

function auditPersistFailure(
  ctx: ExecContext,
  op: 'read_existing' | 'archive_before_upgrade' | 'write',
  stage: 'read' | 'archive' | 'durability' | 'write',
  reason: unknown,
  commit: string,
  archivePath?: string,
): void {
  ctx.auditWriter?.write(
    FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_PERSIST_FAILED,
    `op=${op}`,
    `stage=${stage}`,
    `path=${READ_STATE_FILE}`,
    ...(archivePath === undefined ? [] : [`archive_path=${archivePath}`]),
    `reason=${formatErr(reason)}`,
    `commit=${commit}`,
  );
}

async function archiveBeforeUpgrade(ctx: ExecContext, rawText: string): Promise<boolean> {
  const archivePath = `${READ_STATE_HISTORY_DIR}/${computeContentHash(rawText)}.json`;
  try {
    const archived = await ctx.fs.writeAtomic(archivePath, rawText);
    if (archived.kind === 'durable') return true;
    // The archive may be visible, but without durable evidence the old main file stays authoritative.
    auditPersistFailure(
      ctx,
      'archive_before_upgrade',
      'durability',
      archived.error,
      archived.kind,
      archivePath,
    );
    return false;
  } catch (error) {
    auditPersistFailure(ctx, 'archive_before_upgrade', 'archive', error, 'failed', archivePath);
    return false;
  }
}

async function doPersistReadFileState(ctx: ExecContext): Promise<void> {
  let existingRaw: string | undefined;
  try {
    existingRaw = await ctx.fs.read(READ_STATE_FILE);
  } catch (error) {
    if (!isFileNotFound(error)) {
      // An unreadable source is not absence: never overwrite unknown evidence.
      auditPersistFailure(ctx, 'read_existing', 'read', error, 'not_attempted');
      return;
    }
  }

  if (existingRaw !== undefined && decodeState(existingRaw).kind !== 'valid') {
    if (!await archiveBeforeUpgrade(ctx, existingRaw)) return;
  }

  const payload: PersistFormatV2 = {
    version: 2,
    updated_at: new Date().toISOString(),
    entries: Object.fromEntries(ctx.readFileState),
  };
  try {
    const written = await ctx.fs.writeAtomic(READ_STATE_FILE, JSON.stringify(payload, null, 2));
    if (written.kind !== 'durable') {
      // Rename already committed. Report its real state; never delete or blindly retry it.
      auditPersistFailure(ctx, 'write', 'durability', written.error, written.kind);
    }
  } catch (error) {
    auditPersistFailure(ctx, 'write', 'write', error, 'failed');
  }
}

/**
 * Persist the current step snapshot. Failures remain best-effort and never mutate the Map.
 * Non-v2 source text is archived verbatim and must be durable before v2 may replace it.
 */
export async function persistReadFileState(ctx: ExecContext): Promise<void> {
  if (!ctx.persistReadFileState) return;
  await doPersistReadFileState(ctx);
}

/**
 * Load only a wholly valid v2 document. Legacy, unknown, corrupt, and mixed-validity
 * documents return an empty Map and leave their source bytes untouched.
 */
export async function loadReadFileState(
  fs: FileSystem,
  audit?: AuditLog,
): Promise<Map<string, FileState>> {
  let raw: string;
  try {
    raw = await fs.read(READ_STATE_FILE);
  } catch (error) {
    if (isFileNotFound(error)) return new Map();
    audit?.write(
      FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_LOADED,
      'result=failed',
      `path=${READ_STATE_FILE}`,
      `reason=${formatErr(error)}`,
    );
    return new Map();
  }

  const decoded = decodeState(raw);
  auditDecodedState(audit, decoded);
  return decoded.kind === 'valid' ? decoded.map : new Map();
}

/** Clear in-memory state and delete the current persistence file; history is retained. */
export async function clearReadFileState(ctx: ExecContext): Promise<void> {
  // Defensive: partially initialized test fixtures may omit the context or Map.
  if (!ctx) return;
  if (ctx.readFileState && typeof ctx.readFileState.clear === 'function') {
    ctx.readFileState.clear();
  }
  if (!ctx.persistReadFileState) return;
  try {
    await ctx.fs.delete(READ_STATE_FILE);
  } catch (error) {
    if (isFileNotFound(error)) return;
    ctx.auditWriter?.write(
      FILE_TOOL_AUDIT_EVENTS.READ_FILE_STATE_PERSIST_FAILED,
      'op=clear',
      'stage=clear',
      `path=${READ_STATE_FILE}`,
      `reason=${formatErr(error)}`,
      'commit=failed',
    );
  }
}
