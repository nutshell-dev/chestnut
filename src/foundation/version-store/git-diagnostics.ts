/**
 * VersionStore Git stderr 诊断观察（模块私有 helper）。
 *
 * 成功数据只消费 stdout；stderr 原文进入审计。审计失败时改用独立诊断 ID
 * 持久保存原文并 loud 失败，不能覆盖/伪装版本提交事实，也不再静默 fallback。
 */

import type { AuditLog } from '../audit/index.js';
import type { FileSystem } from '../fs/index.js';
import { VersionStoreError, type VersionFailureContext } from './version-types.js';
import {
  emitVersionStoreAuditChecked,
  emitVersionStoreBackendDiagnostic,
} from './audit-emit.js';
import { VERSION_STORE_AUDIT_EVENTS } from './audit-events.js';

export type GitDiagnosticPolicy =
  | { kind: 'readonly' }
  | { kind: 'audit-only'; audit: AuditLog }
  | { kind: 'owned'; fs: FileSystem; audit: AuditLog };

/** Preserve the original stderr before any caller trims or classifies the result. */
export async function preserveGitDiagnostic(
  policy: GitDiagnosticPolicy,
  dir: string,
  stderr: string | undefined,
  context: VersionFailureContext,
  cause?: unknown,
): Promise<void> {
  if (stderr === undefined || stderr.length === 0) return;
  if (policy.kind === 'owned') {
    await observeVersionStoreGitStderr(policy.fs, policy.audit, dir, stderr, context, cause);
    return;
  }
  const diagnostic = new VersionStoreError('observation_failed',
    'Git diagnostic requires an observation channel', {
      cause,
      context: { ...context, evidence: [...context.evidence, `stderr=${stderr}`] },
    });
  if (policy.kind === 'readonly') throw diagnostic;
  try {
    await emitVersionStoreBackendDiagnostic(policy.audit,
      { dir, stderr: policy.audit.message(stderr) });
  } catch (cause) {
    throw new VersionStoreError('observation_failed',
      'Git diagnostic audit failed before repository write admission', {
        cause: new AggregateError([diagnostic, cause], 'diagnostic and audit failure'),
        context: diagnostic.context,
      });
  }
}

export async function observeVersionStoreGitStderr(
  fs: FileSystem,
  audit: AuditLog,
  dir: string,
  stderr: string | undefined,
  context: VersionFailureContext,
  cause?: unknown,
): Promise<void> {
  if (!stderr) return;
  await emitVersionStoreAuditChecked(
    fs,
    {
      event: VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC,
      detail: { dir, stderr },
    },
    context,
    () => emitVersionStoreBackendDiagnostic(audit, { dir, stderr: audit.message(stderr) }),
    cause,
  );
}
