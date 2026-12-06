/**
 * VersionStore 成功 Git 调用的 stderr 诊断观察（模块私有 helper）。
 *
 * 诊断不污染协议解析，也不静默丢弃。审计介质失败时 fallback 到进程 stderr；
 * fallback 自身失败则按终端 best-effort 放弃，绝不覆盖已完成的 Git 结果。
 * 事件只含 dir/stderr（经 audit.message 编码），不写 argv/stdin/env。
 */

import { formatErr } from '../node-utils/index.js';
import type { AuditLog } from '../audit/index.js';
import { emitVersionStoreBackendDiagnostic } from './audit-emit.js';

export function observeVersionStoreGitStderr(audit: AuditLog, dir: string, stderr: string | undefined): void {
  if (!stderr) return;
  try {
    emitVersionStoreBackendDiagnostic(audit, { dir, stderr: audit.message(stderr) });
  } catch (err) {
    try {
      process.stderr.write(
        JSON.stringify({ type: 'directory_version_backend_diagnostic_audit_failed', dir, stderr, error: formatErr(err) }) + '\n',
      );
    } catch {
      // silent: 诊断 fallback 是终端 best-effort 边界，不覆盖 Git 成功值。
    }
  }
}
