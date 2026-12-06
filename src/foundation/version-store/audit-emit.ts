import type { AuditLog } from '../audit/index.js';
import { VERSION_STORE_AUDIT_EVENTS } from './audit-events.js';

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
  prefix: string;
  version: string;
  operationId: string;
  /** recovered = CAS 已成功但回执丢失，按 ref 历史识别已提交（未再次发布） */
  outcome?: 'recovered';
}): void {
  const cols: (string | number)[] = [
    `dir=${opts.dir}`,
    `prefix=${opts.prefix}`,
    `version=${opts.version}`,
    `operationId=${audit.message(opts.operationId)}`,
  ];
  if (opts.outcome !== undefined) cols.push(`outcome=${opts.outcome}`);
  audit.write(VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISHED, ...cols);
}

// === VERSION_PUBLISH_CONFLICT (phase 1918 Step C) ===
export function emitVersionStorePublishConflict(audit: AuditLog, opts: {
  dir: string;
  prefix: string;
  current: string;
  candidate: string;
  operationId: string;
}): void {
  audit.write(
    VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISH_CONFLICT,
    `dir=${opts.dir}`,
    `prefix=${opts.prefix}`,
    `current=${opts.current}`,
    `candidate=${opts.candidate}`,
    `operationId=${audit.message(opts.operationId)}`,
  );
}

// === VERSION_PUBLISH_BUSY (phase 1918 Step C) ===
export function emitVersionStorePublishBusy(audit: AuditLog, opts: {
  dir: string;
  prefix: string;
  operationId: string;
  attempts: number;
}): void {
  audit.write(
    VERSION_STORE_AUDIT_EVENTS.VERSION_PUBLISH_BUSY,
    `dir=${opts.dir}`,
    `prefix=${opts.prefix}`,
    `operationId=${audit.message(opts.operationId)}`,
    `attempts=${opts.attempts}`,
  );
}

// === VERSION_PUBLISH_FAILED (phase 1918 Step C) ===
export function emitVersionStorePublishFailed(audit: AuditLog, opts: {
  dir: string;
  reason: string;
  prefix?: string;
  operationId?: string;
}): void {
  const cols: (string | number)[] = [`dir=${opts.dir}`, `reason=${audit.message(opts.reason)}`];
  if (opts.prefix !== undefined) cols.push(`prefix=${opts.prefix}`);
  if (opts.operationId !== undefined) cols.push(`operationId=${audit.message(opts.operationId)}`);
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
