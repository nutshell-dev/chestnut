import * as fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { newUuid } from '../../src/foundation/node-utils/index.js';
import {
  FileNotFoundError,
  IGNORE_PATTERN,
  NodeFileSystem,
  type AtomicWriteResult,
  type FileEntry,
  type FileStatOptions,
  type FileSystem,
  type StatInfo,
} from '../../src/foundation/fs/index.js';

async function wrapENOENT<T>(relativePath: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FileNotFoundError(relativePath);
    }
    throw error;
  }
}

async function writeAtomicNoFsync(filePath: string, content: string): Promise<AtomicWriteResult> {
  const dir = path.dirname(filePath);
  const tmpFile = path.join(dir, `${IGNORE_PATTERN}${newUuid()}`);
  try {
    await fs.writeFile(tmpFile, content, { encoding: 'utf-8', mode: 0o644 });
    await fs.rename(tmpFile, filePath);
    return { kind: 'durable' };
  } catch (error) {
    try {
      await fs.unlink(tmpFile);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AggregateError(
          [error, cleanupError],
          `Atomic write failed and temp cleanup failed: ${tmpFile}`,
          { cause: error },
        );
      }
    }
    throw error;
  }
}

/**
 * L6 Test 底层重操作轻量替代：满足 L1 FileSystem 公开接口。
 *
 * 完整保留真实目录读写、NodeFileSystem 路径与符号链接守卫、temp+rename 原子替换、
 * O_EXCL 独占创建及错误类型契约，仅跳过物理硬件 fsync 系统调用。
 * 严禁用于集成测试或专门验证磁盘耐久/fsync 失败分支的测试。
 */
export class NoFsyncFileSystem implements FileSystem {
  private readonly delegate: NodeFileSystem;

  constructor(options: { baseDir: string }) {
    this.delegate = new NodeFileSystem(options);
  }

  // ---- 6 个跳过物理 fsync 的方法 ----

  async writeAtomic(relativePath: string, content: string): Promise<AtomicWriteResult> {
    const absolute = this.delegate.resolve(relativePath);
    await fs.mkdir(path.dirname(absolute), { recursive: true, mode: 0o755 });
    return writeAtomicNoFsync(absolute, content);
  }

  async writeAtomicExisting(relativePath: string, content: string): Promise<AtomicWriteResult> {
    const absolute = this.delegate.resolve(relativePath);
    return wrapENOENT(relativePath, () => writeAtomicNoFsync(absolute, content));
  }

  writeAtomicSync(relativePath: string, content: string): AtomicWriteResult {
    const absolute = this.delegate.resolve(relativePath);
    const dir = path.dirname(absolute);
    fsSync.mkdirSync(dir, { recursive: true });
    const tmpFile = path.join(dir, `${IGNORE_PATTERN}${newUuid()}`);
    try {
      fsSync.writeFileSync(tmpFile, content, { encoding: 'utf-8', mode: 0o644 });
      fsSync.renameSync(tmpFile, absolute);
      return { kind: 'durable' };
    } catch (error) {
      try { fsSync.unlinkSync(tmpFile); } catch { /* best-effort tmp cleanup before rethrow */ }
      throw error;
    }
  }

  writeExclusiveSync(relativePath: string, content: string): void {
    const absolute = this.delegate.resolve(relativePath);
    fsSync.mkdirSync(path.dirname(absolute), { recursive: true });
    const fd = fsSync.openSync(absolute, 'wx');
    try {
      if (content) fsSync.writeFileSync(fd, content, { encoding: 'utf-8' });
    } finally {
      fsSync.closeSync(fd);
    }
  }

  async writeExclusive(relativePath: string, content: string): Promise<void> {
    const absolute = this.delegate.resolve(relativePath);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    const fh = await fs.open(absolute, 'wx');
    try {
      if (content) await fh.writeFile(content, { encoding: 'utf-8' });
    } finally {
      await fh.close();
    }
  }

  syncSync(relativePath: string): void {
    const absolute = this.delegate.resolve(relativePath);
    // 保留路径存在与可读校验（ENOENT/EACCES 与真实 openSync('r') 一致），仅跳过硬件 fsyncSync。
    fsSync.accessSync(absolute, fsSync.constants.R_OK);
  }

  // ---- 其余 34 个非刷盘方法全部直通真实 NodeFileSystem ----

  read(p: string): Promise<string> { return this.delegate.read(p); }
  append(p: string, c: string): Promise<void> { return this.delegate.append(p, c); }
  delete(p: string): Promise<void> { return this.delegate.delete(p); }
  move(a: string, b: string): Promise<void> { return this.delegate.move(a, b); }
  ensureDir(p: string): Promise<void> { return this.delegate.ensureDir(p); }
  removeDir(p: string): Promise<void> { return this.delegate.removeDir(p); }
  moveDir(a: string, b: string): Promise<void> { return this.delegate.moveDir(a, b); }
  moveDirAtomic(a: string, b: string): Promise<void> { return this.delegate.moveDirAtomic(a, b); }
  list(p: string, o?: { recursive?: boolean; includeDirs?: boolean; pattern?: string }): Promise<FileEntry[]> { return this.delegate.list(p, o); }
  realpath(p: string): Promise<string> { return this.delegate.realpath(p); }
  exists(p: string): Promise<boolean> { return this.delegate.exists(p); }
  isDirectory(p: string): Promise<boolean> { return this.delegate.isDirectory(p); }
  stat(p: string, o?: FileStatOptions): Promise<StatInfo> { return this.delegate.stat(p, o); }
  statFs(p: string): Promise<{ availableBytes: number }> { return this.delegate.statFs(p); }
  utimes(p: string, a: Date, m: Date): Promise<void> { return this.delegate.utimes(p, a, m); }
  readSync(p: string): string { return this.delegate.readSync(p); }
  readBytesSync(p: string, s: number, e: number): Uint8Array { return this.delegate.readBytesSync(p, s, e); }
  readlinkSync(p: string): string { return this.delegate.readlinkSync(p); }
  appendSync(p: string, c: string): void { return this.delegate.appendSync(p, c); }
  statSync(p: string, o?: FileStatOptions): StatInfo { return this.delegate.statSync(p, o); }
  moveSync(a: string, b: string): void { return this.delegate.moveSync(a, b); }
  existsSync(p: string): boolean { return this.delegate.existsSync(p); }
  ensureDirSync(p: string): void { return this.delegate.ensureDirSync(p); }
  linkExclusiveSync(a: string, b: string): void { return this.delegate.linkExclusiveSync(a, b); }
  mkdirExclusiveSync(p: string): string { return this.delegate.mkdirExclusiveSync(p); }
  listSync(p: string, o?: { recursive?: boolean; includeDirs?: boolean; pattern?: string }): FileEntry[] { return this.delegate.listSync(p, o); }
  removeDirSync(p: string): void { return this.delegate.removeDirSync(p); }
  moveDirSync(a: string, b: string): void { return this.delegate.moveDirSync(a, b); }
  realpathSync(p: string): string { return this.delegate.realpathSync(p); }
  isDirectorySync(p: string): boolean { return this.delegate.isDirectorySync(p); }
  utimesSync(p: string, a: Date, m: Date): void { return this.delegate.utimesSync(p, a, m); }
  deleteSync(p: string): void { return this.delegate.deleteSync(p); }
  chmodSync(p: string, m: number): void { return this.delegate.chmodSync(p, m); }
  resolve(p: string): string { return this.delegate.resolve(p); }
}

export function createNoFsyncFileSystem(baseDir: string): FileSystem {
  return new NoFsyncFileSystem({ baseDir });
}
