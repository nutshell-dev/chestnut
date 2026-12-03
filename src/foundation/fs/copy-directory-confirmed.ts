/**
 * @module L1.FileSystem.CopyDirectoryConfirmed
 * @layer L1
 *
 * 已确认耐久的文本目录复制（phase 2304 Step B：从 CLI copyDir 原样迁移）。
 * 逐文件经 FileSystem.writeAtomic 写入并确认 AtomicWriteResult=durable，
 * 目录项由 syncSync 持久化；不含技能名/安装布局等上层业务语义。
 *
 * 与 copyDirAbsolute（字节/链接/模式保真）是两份有意不同的合同：
 * 本机制继承原 CLI 文本读写语义，不承诺二进制或链接保真。
 */

import * as path from 'path';
import type { AtomicWriteResult, FileSystem } from './types.js';

export interface CopyStats {
  dirs: number;
  files: number;
  bytes: number;
}

/** A rename may be visible even when its directory durability is not proven. */
export class CopyDirDurabilityError extends Error {
  constructor(readonly path: string, readonly result: Exclude<AtomicWriteResult, { kind: 'durable' }>) {
    super(`Directory copy durability unavailable at ${path}: ${result.kind}`, { cause: result.error });
    this.name = 'CopyDirDurabilityError';
  }
}

/**
 * 递归复制 dir、stats 跟踪可选。
 */
export async function copyDirectoryConfirmed(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  src: string,
  dest: string,
  stats?: CopyStats,
): Promise<void> {
  const srcFs = deps.fsFactory(src);
  const destFs = deps.fsFactory(dest);
  await destFs.ensureDir('.');
  const entries = await srcFs.list('.', { includeDirs: true });
  for (const entry of entries) {
    if (entry.isDirectory) {
      if (stats) stats.dirs++;
      await copyDirectoryConfirmed(deps, path.join(src, entry.name), path.join(dest, entry.name), stats);
    } else {
      const content = await srcFs.read(entry.name);
      const result = await destFs.writeAtomic(entry.name, content);
      if (result.kind !== 'durable') throw new CopyDirDurabilityError(entry.name, result);
      if (stats) {
        stats.files++;
        stats.bytes += Buffer.byteLength(content, 'utf-8');
      }
    }
  }
  // Persist empty directories and newly-created child directory entries too.
  // Atomic file writes have already fsynced their immediate parent.
  destFs.syncSync('.');
}
