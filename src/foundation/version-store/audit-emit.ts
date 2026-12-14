import type { AuditLog } from '../audit/index.js';
import type { FileSystem } from '../fs/index.js';
import { formatErr, newUuid } from '../node-utils/index.js';
import { VERSION_STORE_AUDIT_EVENTS } from './audit-events.js';
import {
  VersionStoreError,
  type VersionFailureContext,
} from './version-types.js';

const DIAGNOSTICS_DIR = '.git/version-store/diagnostics';

export interface VersionStoreAuditDiagnostic {
  event: string;
  /** 原始诊断输入；不得只保留 audit.message 的截断投影。 */
  detail: unknown;
}

interface ErrorDiagnostic {
  name?: string;
  message: string;
  stack?: string;
  kind?: unknown;
  context?: unknown;
  cause?: string;
  code?: unknown;
  exitCode?: unknown;
  signal?: unknown;
  killed?: unknown;
  termination?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  output?: unknown;
}

function serializeError(error: unknown): ErrorDiagnostic | string | null {
  if (error === undefined) return null;
  if (!(error instanceof Error) && (typeof error !== 'object' || error === null)) return formatErr(error);
  const e = error as Error & Record<string, unknown>;
  return {
    name: e.name,
    message: e.message,
    stack: e.stack,
    kind: e.kind,
    context: e.context,
    cause: e.cause === undefined ? undefined : formatErr(e.cause),
    code: e.code,
    exitCode: e.exitCode,
    signal: e.signal,
    killed: e.killed,
    termination: e.termination,
    stdout: e.stdout,
    stderr: e.stderr,
    output: e.output,
  };
}

/**
 * 审计介质失败时把原始事件、业务错误、提交事实和审计错误写入独立诊断。
 * 返回给调用方的错误始终保留审计原因；诊断介质也失败时以 AggregateError
 * 同时保留业务、审计、磁盘原因。非 durable 回执绝不视为已保全。
 */
export async function createVersionStoreAuditFailure(
  fs: FileSystem,
  diagnostic: VersionStoreAuditDiagnostic,
  context: VersionFailureContext,
  auditError: unknown,
  businessError?: unknown,
): Promise<VersionStoreError> {
  const diagnosticId = newUuid();
  const rel = `${DIAGNOSTICS_DIR}/${diagnosticId}.json`;
  let diskError: unknown;
  let receiptKind = 'durable';
  try {
    const body = JSON.stringify({
      schema: 1,
      diagnosticId,
      event: diagnostic.event,
      diagnostic: diagnostic.detail,
      originalStage: context.stage,
      operationId: context.operationId,
      commit: context.commit,
      businessError: serializeError(businessError),
      auditError: serializeError(auditError),
    }, null, 2);
    await fs.ensureDir(DIAGNOSTICS_DIR);
    const receipt = await fs.writeAtomic(rel, body);
    receiptKind = receipt.kind;
    if (receipt.kind !== 'durable') diskError = receipt.error;
  } catch (error) {
    // silent: 磁盘原因暂存，并与业务/审计原因经下方 AggregateError 结构化抛出。
    receiptKind = 'write_failed';
    diskError = error;
  }

  const reasons = [
    ...(businessError === undefined ? [] : [businessError]),
    auditError,
    ...(diskError === undefined ? [] : [diskError]),
  ];
  const cause = reasons.length === 1
    ? reasons[0]
    : new AggregateError(reasons, 'version-store business/audit/diagnostic preservation failure');
  return new VersionStoreError(
    diskError === undefined ? 'backend_failure' : 'persistence_unconfirmed',
    `version-store audit failed; diagnostic ${diagnosticId} ${receiptKind}`,
    {
      cause,
      context: {
        stage: 'audit',
        operationId: context.operationId,
        evidence: [
          ...context.evidence,
          `originalStage=${context.stage}`,
          `diagnosticId=${diagnosticId}`,
          `diagnosticPath=${rel}`,
          `diagnosticReceipt=${receiptKind}`,
        ],
        commit: context.commit,
      },
    },
  );
}

/** 所有 VersionStore 审计出口的检查边界；审计失败不得被成功结果静默吞掉。 */
export async function emitVersionStoreAuditChecked(
  fs: FileSystem,
  diagnostic: VersionStoreAuditDiagnostic,
  context: VersionFailureContext,
  write: () => void,
  businessError?: unknown,
): Promise<void> {
  try {
    write();
  } catch (auditError) {
    throw await createVersionStoreAuditFailure(fs, diagnostic, context, auditError, businessError);
  }
}

// === BACKEND_DIAGNOSTIC ===
// 成功 Git 调用的诊断（仅 dir/stderr；不写 argv/stdin/env）。
export function emitVersionStoreBackendDiagnostic(audit: AuditLog, opts: {
  dir: string;
  stderr: string;
}): void {
  audit.write(VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC, `dir=${opts.dir}`, `stderr=${opts.stderr}`);
}

// === VERSION_INIT_FAILED (phase 1918 Step B) ===
export function emitVersionStoreInitFailed(audit: AuditLog, opts: {
  dir: string;
  kind: string;
  reason?: string;
}): void {
  const cols: (string | number)[] = [`dir=${opts.dir}`, `kind=${opts.kind}`];
  if (opts.reason !== undefined) cols.push(`reason=${audit.message(opts.reason)}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.VERSION_INIT_FAILED, ...cols);
}

// === VERSION_WORKSPACE_BEGAN (phase 1918 Step B) ===
export function emitVersionStoreWorkspaceBegan(audit: AuditLog, opts: {
  dir: string;
  workspace: string;
  base: string;
  branch: string;
  operationId: string;
}): void {
  audit.write(
    VERSION_STORE_AUDIT_EVENTS.VERSION_WORKSPACE_BEGAN,
    `dir=${opts.dir}`,
    `workspace=${opts.workspace}`,
    `base=${opts.base}`,
    `branch=${opts.branch}`,
    `operationId=${audit.message(opts.operationId)}`,
  );
}

// === VERSION_SAVED (phase 1918 Step B) ===
export function emitVersionStoreSaved(audit: AuditLog, opts: {
  dir: string;
  workspace: string;
  version: string;
  operationId: string;
  outcome?: 'no_change';
}): void {
  const cols: (string | number)[] = [
    `dir=${opts.dir}`,
    `workspace=${opts.workspace}`,
    `version=${opts.version}`,
    `operationId=${audit.message(opts.operationId)}`,
  ];
  if (opts.outcome !== undefined) cols.push(`outcome=${opts.outcome}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.VERSION_SAVED, ...cols);
}

// === VERSION_SAVE_FAILED (phase 1918 Step B) ===
export function emitVersionStoreSaveFailed(audit: AuditLog, opts: {
  dir: string;
  reason: string;
  workspace?: string;
  operationId?: string;
}): void {
  const cols: (string | number)[] = [`dir=${opts.dir}`, `reason=${audit.message(opts.reason)}`];
  if (opts.workspace !== undefined) cols.push(`workspace=${opts.workspace}`);
  if (opts.operationId !== undefined) cols.push(`operationId=${audit.message(opts.operationId)}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.VERSION_SAVE_FAILED, ...cols);
}

// === VERSION_PUBLISHED (phase 1918 Step C) ===
export function emitVersionStorePublished(audit: AuditLog, opts: {
  dir: string;
  prefix?: string;
  version: string;
  operationId: string;
  operationKind?: 'root_publish';
  /** recovered = CAS 已成功但回执丢失，按 ref 历史识别已提交（未再次发布） */
  outcome?: 'recovered';
}): void {
  const cols: (string | number)[] = [`dir=${opts.dir}`];
  if (opts.prefix !== undefined) cols.push(`prefix=${opts.prefix}`);
  cols.push(`version=${opts.version}`, `operationId=${audit.message(opts.operationId)}`);
  if (opts.operationKind !== undefined) cols.push(`operationKind=${opts.operationKind}`);
  if (opts.outcome !== undefined) cols.push(`outcome=${opts.outcome}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISHED, ...cols);
}

// === VERSION_PUBLISH_CONFLICT (phase 1918 Step C) ===
export function emitVersionStorePublishConflict(audit: AuditLog, opts: {
  dir: string;
  prefix?: string;
  current: string;
  candidate: string;
  operationId: string;
  operationKind?: 'root_publish';
}): void {
  const cols: (string | number)[] = [`dir=${opts.dir}`];
  if (opts.prefix !== undefined) cols.push(`prefix=${opts.prefix}`);
  cols.push(
    `current=${opts.current}`,
    `candidate=${opts.candidate}`,
    `operationId=${audit.message(opts.operationId)}`,
  );
  if (opts.operationKind !== undefined) cols.push(`operationKind=${opts.operationKind}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISH_CONFLICT, ...cols);
}

// === VERSION_PUBLISH_BUSY (phase 1918 Step C) ===
export function emitVersionStorePublishBusy(audit: AuditLog, opts: {
  dir: string;
  prefix?: string;
  operationId: string;
  attempts: number;
  operationKind?: 'root_publish';
}): void {
  const cols: (string | number)[] = [`dir=${opts.dir}`];
  if (opts.prefix !== undefined) cols.push(`prefix=${opts.prefix}`);
  cols.push(`operationId=${audit.message(opts.operationId)}`, `attempts=${opts.attempts}`);
  if (opts.operationKind !== undefined) cols.push(`operationKind=${opts.operationKind}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISH_BUSY, ...cols);
}

// === VERSION_PUBLISH_FAILED (phase 1918 Step C) ===
export function emitVersionStorePublishFailed(audit: AuditLog, opts: {
  dir: string;
  reason: string;
  prefix?: string;
  operationId?: string;
  operationKind?: 'root_publish';
}): void {
  const cols: (string | number)[] = [`dir=${opts.dir}`, `reason=${audit.message(opts.reason)}`];
  if (opts.prefix !== undefined) cols.push(`prefix=${opts.prefix}`);
  if (opts.operationId !== undefined) cols.push(`operationId=${audit.message(opts.operationId)}`);
  if (opts.operationKind !== undefined) cols.push(`operationKind=${opts.operationKind}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISH_FAILED, ...cols);
}

// === VERSION_EXPORTED (phase 1918 Step D) ===
export function emitVersionStoreExported(audit: AuditLog, opts: {
  dir: string;
  version: string;
  prefix: string;
  destination: string;
}): void {
  audit.write(
    VERSION_STORE_AUDIT_EVENTS.VERSION_EXPORTED,
    `dir=${opts.dir}`,
    `version=${opts.version}`,
    `prefix=${opts.prefix}`,
    `destination=${opts.destination}`,
  );
}

// === VERSION_EXPORT_FAILED (phase 1918 Step D) ===
export function emitVersionStoreExportFailed(audit: AuditLog, opts: {
  dir: string;
  reason: string;
  version?: string;
  prefix?: string;
  destination?: string;
}): void {
  const cols: (string | number)[] = [`dir=${opts.dir}`, `reason=${audit.message(opts.reason)}`];
  if (opts.version !== undefined) cols.push(`version=${opts.version}`);
  if (opts.prefix !== undefined) cols.push(`prefix=${opts.prefix}`);
  if (opts.destination !== undefined) cols.push(`destination=${opts.destination}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.VERSION_EXPORT_FAILED, ...cols);
}

// === LIBRARY_DELETED (phase 2345 Step C) ===
export function emitVersionStoreLibraryDeleted(audit: AuditLog, opts: {
  libraryId: string;
}): void {
  audit.write(VERSION_STORE_AUDIT_EVENTS.LIBRARY_DELETED, `library=${opts.libraryId}`);
}

// === LIBRARY_DELETE_FAILED (phase 2345 Step C) ===
export function emitVersionStoreLibraryDeleteFailed(audit: AuditLog, opts: {
  libraryId: string;
  stage: string;
  reason: string;
  residue?: string;
}): void {
  const cols: (string | number)[] = [
    `library=${opts.libraryId}`,
    `stage=${opts.stage}`,
    `reason=${audit.message(opts.reason)}`,
  ];
  if (opts.residue !== undefined) cols.push(`residue=${opts.residue}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.LIBRARY_DELETE_FAILED, ...cols);
}
