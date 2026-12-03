/**
 * @module L6.CLI.Utils.CopyDir
 * @layer L6
 *
 * Phase 2304 Step B：目录复制算法已归属 FileSystem（L1
 * `copyDirectoryConfirmed`），本文件只保留 CLI 内部旧名字的薄转发，
 * 既有 motion / claw-import / skill 消费者行为不变。
 */

export { copyDirectoryConfirmed as copyDir, CopyDirDurabilityError } from '../../foundation/fs/index.js';
export type { CopyStats } from '../../foundation/fs/index.js';
