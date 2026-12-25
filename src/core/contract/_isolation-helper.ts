/**
 * @module L4.ContractSystem.IsolationHelper
 * phase 66: schema corruption 隔离共用 helper
 *
 * 3 文件（lock.ts / manager.ts / persistence.ts）共用 — 共同流程：
 *   1. 计算 corruptedDir = <contract_dir>/corrupted/
 *   2. ensureDir corruptedDir
 *   3. backupPath = <corruptedDir>/<Date.now()>_<basename>
 *   4. fs.move 原文件 → backupPath
 *   5. emit CONTRACT_FILE_ISOLATED audit
 *
 * phase 1121 Step C: 返回相对 Contract 根的 evidence reference，目录 move 后仍稳定解析。
 *
 * 失败时返 null（move 失败 = 文件可能已被消费者删 / perm denied、不阻塞主流程）。
 */

import { hostPath } from '../../foundation/fs/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import type { ContractId } from './types.js';
import { formatErr, newShortUuid } from '../../foundation/node-utils/index.js';
import { CONTRACT_AUDIT_EVENTS } from './audit-events.js';

const CORRUPTED_SUBDIR = 'corrupted';
/** Sub-directory name for isolated corrupt artifacts */

/** Maximum UUID collision retries before giving up on a unique backup hostPath. */
const MAX_BACKUP_RETRIES = 3;

interface IsolationArgs {
  contractId: ContractId;
  contractDir: string;
  filename: string;        // e.g. 'contract.yaml' | 'progress.json' | 'progress.lock'
  /** 隔离 audit reason——经 corruption.ts isolationReasonFor 单一映射（勿手写散点）。 */
  reason: string;
  /** Optional clock seam for deterministic backup timestamp tests; defaults to Date.now. */
  readonly now?: () => number;
  /** Optional short-UUID seam for deterministic collision-retry tests; defaults to newShortUuid. */
  readonly generateUuid?: () => string;
}

interface IsolationResult {
  /** Absolute path on this filesystem (useful for immediate fs operations). */
  backupPath: string;
  /** Path relative to the Contract root; stable after archive move. */
  relativePath: string;
}

export async function isolateCorruptedFile(
  fs: FileSystem,
  audit: AuditLog,
  args: IsolationArgs,
): Promise<IsolationResult | null> {
  const corruptedDir = hostPath.join(args.contractDir, CORRUPTED_SUBDIR);
  try {
    await fs.ensureDir(corruptedDir);
    const ts = (args.now ?? Date.now)();
    const nextUuid = args.generateUuid ?? newShortUuid;
    const srcPath = hostPath.join(args.contractDir, args.filename);

    // phase 959: never overwrite an existing backup; retry with fresh UUIDs.
    for (let attempt = 0; attempt < MAX_BACKUP_RETRIES; attempt++) {
      const uuid = nextUuid();
      const backupBasename = `${ts}_${uuid}_${args.filename}`;
      const backupPath = hostPath.join(corruptedDir, backupBasename);
      const relativePath = hostPath.join(CORRUPTED_SUBDIR, backupBasename);
      if (fs.existsSync(backupPath)) continue;
      try {
        await fs.move(srcPath, backupPath);
        audit.write(
          CONTRACT_AUDIT_EVENTS.CONTRACT_FILE_ISOLATED,
          `contractId=${args.contractId}`,
          `filename=${args.filename}`,
          `reason=${args.reason}`,
          `backupPath=${relativePath}`,
        );
        return { backupPath, relativePath };
      } catch (moveErr) {
        // move failed (race / perm denied). Retry on collision, otherwise audit + fail.
        if (attempt < MAX_BACKUP_RETRIES - 1) continue;
        audit.write(
          CONTRACT_AUDIT_EVENTS.CONTRACT_FILE_ISOLATION_FAILED,
          `contractId=${args.contractId}`,
          `filename=${args.filename}`,
          `reason=${formatErr(moveErr)}`,
        );
        return null;
      }
    }
    // All retries hit existing backup paths (extremely unlikely).
    audit.write(
      CONTRACT_AUDIT_EVENTS.CONTRACT_FILE_ISOLATION_FAILED,
      `contractId=${args.contractId}`,
      `filename=${args.filename}`,
      `reason=backup_path_collision_exhausted`,
    );
    return null;
  } catch (err) {
    // 隔离失败（race / perm denied）→ audit + return null、不阻塞 markCorrupted
    audit.write(
      CONTRACT_AUDIT_EVENTS.CONTRACT_FILE_ISOLATION_FAILED,
      `contractId=${args.contractId}`,
      `filename=${args.filename}`,
      `reason=${formatErr(err)}`,
    );
    return null;
  }
}
