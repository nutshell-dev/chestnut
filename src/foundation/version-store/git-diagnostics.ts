/**
 * VersionStore Git stderr 诊断观察（模块私有 helper）。
 *
 * 成功数据只消费 stdout；stderr 原文进入审计。审计失败时改用独立诊断 ID
 * 持久保存原文并 loud 失败，不能覆盖/伪装版本提交事实，也不再静默 fallback。
 */

import type { AuditLog } from '../audit/index.js';
import type { FileSystem } from '../fs/index.js';
import type { VersionFailureContext } from './version-types.js';
import {
  emitVersionStoreAuditChecked,
  emitVersionStoreBackendDiagnostic,
} from './audit-emit.js';
import { VERSION_STORE_AUDIT_EVENTS } from './audit-events.js';

export async function observeVersionStoreGitStderr(
  fs: FileSystem,
  audit: AuditLog,
  dir: string,
  stderr: string | undefined,
  context: VersionFailureContext,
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
  );
}
