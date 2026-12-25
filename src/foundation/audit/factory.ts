import { hostPath } from '../fs/index.js';
import type { FileSystem } from '../fs/index.js';
import { AuditWriter, AUDIT_FILE } from './writer.js';
import { DispatchingAuditWriter } from './dispatching-writer.js';
import type { AuditFileName, AuditFilePolicy, ConfirmedAuditLog } from './types.js';

export function createSystemAudit(
  fs: FileSystem,
  baseDir: string,
  options?: {
    typeToFile?: ReadonlyMap<string, AuditFileName>;
    maxSizeMb?: number | null;
    tickRetentionDays?: number | null;
    filePolicies?: ReadonlyMap<string, AuditFilePolicy>;
  },
): ConfirmedAuditLog {
  if (options?.typeToFile && options.typeToFile.size > 0) {
    return new DispatchingAuditWriter(fs, baseDir, options.typeToFile, {
      maxSizeMb: options.maxSizeMb,
      tickRetentionDays: options.tickRetentionDays,
      filePolicies: options.filePolicies,
    });
  }
  // 向后兼容：无 spec → 单 AuditWriter to audit.tsv
  return new AuditWriter(fs, hostPath.join(baseDir, AUDIT_FILE), options?.maxSizeMb);
}

export function createAuditWriter(
  fs: FileSystem,
  filePath: string,
  maxSizeMb?: number | null,
): ConfirmedAuditLog {
  return new AuditWriter(fs, filePath, maxSizeMb);
}
