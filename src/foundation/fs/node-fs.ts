/**
 * NodeFileSystem - FileSystem implementation using Node.js fs/promises
 *
 * Atomic operations + path guarding (OS-level base-dir traversal + symlink)
 * Zero business policy — claw-space boundary is caller-owned (L4).
 */

import * as path from 'path';
import { newUuid } from  '../node-utils/index.js';
import { promises as fs, realpathSync } from 'fs';
import * as fsSync from 'fs';
import type {
  FileSystem,
  FileEntry,
  StatInfo,
  FileStatOptions,
  AtomicWriteResult,
} from './types.js';
import {
  readFile,
  writeAtomic,
  appendFile,
  ensureDir,
  deleteFile,
  removeDir,
  moveFile,
  moveDir,
  exists,
  stat,
  isDirectory,
  IGNORE_PATTERN,
  classifyDirFsyncError,
} from './atomic.js';
import { FileNotFoundError, PathGuardError } from './types.js';

async function wrapENOENT<T>(
  relativePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FileNotFoundError(relativePath);
    }
    throw error;
  }
}

function wrapENOENTSync<T>(
  relativePath: string,
  fn: () => T,
): T {
  try {
    return fn();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FileNotFoundError(relativePath);
    }
    throw error;
  }
}

/**
 * Recursively compute the total byte size of all regular files under a directory.
 */
function dirTotalSizeSync(dirPath: string): number {
  let total = 0;
  for (const entry of fsSync.readdirSync(dirPath, { withFileTypes: true })) {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += dirTotalSizeSync(entryPath);
    } else if (entry.isFile()) {
      total += fsSync.statSync(entryPath).size;
    }
  }
  return total;
}

/** Options owned by the NodeFileSystem implementation. */
interface FileSystemOptions {
  /** Base directory for all operations. */
  baseDir: string;
}

/**
 * Node.js FileSystem implementation
 */
export class NodeFileSystem implements FileSystem {
  constructor(
    options: FileSystemOptions,
  ) {
    // Save a copy with normalized absolute baseDir so the caller's object is not
    // mutated. This prevents frozen-options TypeError and cross-instance CWD leakage.
    this.options = {
      ...options,
      baseDir: path.resolve(options.baseDir),
    };
  }

  private readonly options: FileSystemOptions;
  
  // ========================================================================
  // Path utilities
  // ========================================================================
  
  /**
   * Resolve relative path to absolute, with base-dir traversal guard
   */
  private resolveAndCheck(relativePath: string): string {
    // Resolve symlinks to prevent traversal via symlinks (OS-level guard)

    // Unconditionally check baseDir ancestry for symlinks using lstat (does NOT
    // follow symlinks). This runs regardless of whether baseDir exists, closing
    // the gap where baseDir is a symlink to outside but already exists on disk.
    const literalBase = this.options.baseDir;
    {
      const segments = literalBase.split(path.sep);
      let currentPath = '';
      for (const seg of segments) {
        if (!seg) continue; // skip empty (root-slash)
        currentPath = currentPath ? path.join(currentPath, seg) : path.sep + seg;
        try {
          const stat = fsSync.lstatSync(currentPath);
          if (stat.isSymbolicLink()) {
            // This segment is a symlink — resolve it and verify containment.
            // Direct children of the filesystem root are skipped to avoid false
            // positives on system symlinks such as /tmp or /var on macOS.
            if (path.dirname(currentPath) === path.sep) continue;
            const realTarget = realpathSync(currentPath);
            const parentPath = path.dirname(currentPath);
            const realParent = realpathSync(parentPath);
            const expectedPath = path.join(realParent, seg);
            if (realTarget !== expectedPath) {
              throw new PathGuardError(
                `Symlink traversal detected in base directory path: "${currentPath}" ` +
                `resolves to "${realTarget}" outside expected location "${expectedPath}"`,
                relativePath
              );
            }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            // Segment doesn't exist yet — legitimate, continue
            break;
          }
          if (err instanceof PathGuardError) throw err;
          throw err; // EACCES, EIO — propagate
        }
      }
    }

    let realBase: string = this.options.baseDir;
    try {
      realBase = realpathSync(this.options.baseDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // baseDir doesn't exist — compute a canonical root by finding the
        // longest existing prefix, resolving its real path, and appending the
        // unresolved suffix. This catches sibling-symlink escapes where the
        // symlink target stays under the same parent and would otherwise be
        // mistaken for the base root (P0 hardening: phase 980).
        const literalBase = this.options.baseDir;
        const segments = literalBase.split(path.sep);
        for (let i = segments.length; i > 0; i--) {
          const prefix = segments.slice(0, i).join(path.sep) || path.sep;
          try {
            const realPrefix = realpathSync(prefix);
            const unresolved = segments.slice(i).join(path.sep);
            realBase = unresolved ? path.join(realPrefix, unresolved) : realPrefix;
            // Detect symlink traversal at the longest existing prefix. A prefix
            // whose real path differs from its expected literal location is a
            // symlink that displaces the base root. Direct children of the
            // filesystem root are skipped to avoid false positives on system
            // symlinks such as /tmp on macOS.
            if (path.dirname(prefix) !== path.sep) {
              const parentPrefix = path.dirname(prefix);
              const realParentPrefix = realpathSync(parentPrefix);
              const expectedPrefix = path.join(realParentPrefix, path.basename(prefix));
              if (realPrefix !== expectedPrefix) {
                throw new PathGuardError(
                  `Symlink traversal detected in base directory path: resolves outside base root`,
                  relativePath
                );
              }
            }
            break;
          } catch (prefixErr) {
            if ((prefixErr as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw prefixErr; // EACCES, EIO, etc. — propagate
            }
            // ENOENT: try shorter prefix
          }
        }
        // If no existing prefix was found, realBase keeps the literal baseDir.
      } else {
        throw err; // EACCES, EIO, etc. — 不可恢复，应 propagate
      }
    }

    // P0 hardening (phase 611): absolute path 显式 reject if outside baseDir
    // path.normalize 不 strip 前缀 '/' / 依赖后续 realpath check 在 read+missing 路径有 fall-through gap
    if (path.isAbsolute(relativePath)) {
      const resolved = path.resolve(this.options.baseDir, relativePath);
      const resolvedBase = path.resolve(this.options.baseDir);
      const basePrefix = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
      const withinBase =
        resolved === resolvedBase ||
        resolved.startsWith(basePrefix);
      if (!withinBase) {
        throw new PathGuardError(
          `Path "${relativePath}" is absolute; paths must be relative to base directory`,
          relativePath
        );
      }
      // Absolute path within baseDir: convert to relative for consistent resolution
      relativePath = path.relative(this.options.baseDir, resolved);
      if (relativePath === '') relativePath = '.';
    }

    // Normalize path to prevent directory traversal
    const normalized = path.normalize(relativePath);

    // phase 521 (review-round4 Foundation M): startsWith('..') 误拒 `..foo` `..config` 合法名
    // 改用 exact `..` 匹配或 `'..' + sep` 前缀、严格只拦目录穿越
    if (normalized === '..' || normalized.startsWith('..' + path.sep) || normalized.startsWith('../')) {
      throw new PathGuardError(
        `Path "${relativePath}" attempts to escape base root`,
        relativePath
      );
    }
    
    const absolute = path.resolve(this.options.baseDir, normalized);

    // phase 1395: 当 relPath 操作 baseDir 自身（'.' 或空），符号链接 escape 检查
    // 退化为 "caller 选了 baseDir、自负" 语义 — 此场景下 realTarget 与 realBase
    // 的 ENOENT-fallback 不一致并不构成真实威胁（无 relPath 路径段可被 symlink 解析）。
    // 不跳过会假阳性: baseDir 不存在 + parent 存在 → realTarget 落 parent real path
    // / realBase 落 literal baseDir → within-base 比较失败 → throw（实测 task acfddf0f
    // skill install / 9 site cluster 同型）。
    if (normalized === '.' || normalized === '') {
      return absolute;
    }

    let realTarget: string | null = null;
    try {
      realTarget = realpathSync(absolute);
    } catch (err) {
      const errnoCode = (err as NodeJS.ErrnoException).code;
      if (errnoCode === 'ENOENT') {
        // Walk up ancestors until we find one that exists, checking containment
        // at each step. This catches mid-path symlinks where the tail does not
        // exist yet (P0: symlink containment bypass via deep ENOENT parents).
        const baseDir = this.options.baseDir;
        const baseParent = path.dirname(baseDir);
        let ancestor = path.dirname(absolute);
        while (ancestor !== baseDir && ancestor !== baseParent) {
          try {
            const realAncestor = realpathSync(ancestor);
            const basePrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
            const withinBase =
              realAncestor === realBase ||
              realAncestor.startsWith(basePrefix);
            if (!withinBase) {
              throw new PathGuardError(
                `Symlink traversal detected at "${path.relative(baseDir, ancestor)}": resolves outside base root`,
                relativePath
              );
            }
            break; // found existing ancestor within base — safe
          } catch (ancErr) {
            if ((ancErr as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw ancErr; // EACCES, EIO — propagate
            }
            // ENOENT: go one level up
            ancestor = path.dirname(ancestor);
          }
        }
        // If we reached baseDir's parent without finding an existing ancestor,
        // the target is under a non-existent base path and cannot escape via symlink.
      } else {
        throw err; // EACCES, EIO — propagate
      }
    }

    if (realTarget !== null) {
      const basePrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
      const withinBase =
        realTarget === realBase ||
        realTarget.startsWith(basePrefix);
      if (!withinBase) {
        throw new PathGuardError(
          `Symlink traversal detected: "${relativePath}" resolves outside base root`,
          relativePath
        );
      }
    }

    return absolute;
  }
  
  // ========================================================================
  // Basic File Operations
  // ========================================================================
  
  async read(relativePath: string): Promise<string> {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENT(relativePath, () => readFile(absolute));
  }

  async writeAtomic(relativePath: string, content: string): Promise<AtomicWriteResult> {
    const absolute = this.resolveAndCheck(relativePath);
    
    // Ensure parent directory exists
    const dir = path.dirname(absolute);
    await ensureDir(dir);
    
    return await writeAtomic(absolute, content);
  }

  /**
   * Phase 1201 Step E: existing-parent atomic write。
   *
   * 与 writeAtomic 相同 temp+rename+fsync 协议，但不调 ensureDir：parent
   * 不存在时 temp 创建即 ENOENT → FileNotFoundError。temp 写在 target 同目录，
   * 与目录 rename 的交错天然安全（terminal rename 先胜出 → ENOENT；temp 先创建
   * → 随目录移动、旧路径 rename 失败，不复活旧 parent）。
   */
  async writeAtomicExisting(relativePath: string, content: string): Promise<AtomicWriteResult> {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENT(relativePath, () => writeAtomic(absolute, content));
  }
  
  async append(relativePath: string, content: string): Promise<void> {
    const absolute = this.resolveAndCheck(relativePath);
    
    // Ensure parent directory exists
    const dir = path.dirname(absolute);
    await ensureDir(dir);
    
    await appendFile(absolute, content);
  }
  
  async delete(relativePath: string): Promise<void> {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENT(relativePath, () => deleteFile(absolute));
  }
  
  // ========================================================================
  // Directory Operations
  // ========================================================================
  
  async ensureDir(relativePath: string): Promise<void> {
    const absolute = this.resolveAndCheck(relativePath);
    await ensureDir(absolute);
  }
  
  async removeDir(relativePath: string): Promise<void> {
    const absolute = this.resolveAndCheck(relativePath);
    await wrapENOENT(relativePath, () => removeDir(absolute));
  }
  
  async list(
    relativePath: string,
    options?: {
      recursive?: boolean;
      includeDirs?: boolean;
      pattern?: string;
    }
  ): Promise<FileEntry[]> {
    const absolute = this.resolveAndCheck(relativePath);
    
    if (!(await isDirectory(absolute))) {
      throw new FileNotFoundError(relativePath);
    }
    
    const entries: FileEntry[] = [];
    const fsBaseDir = this.options.baseDir; // fs 根目录
    
    async function scan(dir: string, listedDir: string): Promise<void> {
      // Use simple readdir for listing
      const dirents = await fs.readdir(dir, { withFileTypes: true });
      const items = dirents.filter(item => {
        if (!options?.pattern) return true;
        return new RegExp(options.pattern).test(item.name);
      });
      
      for (const item of items) {
        const fullPath = path.join(dir, item.name);
        // entry.path 应该相对于 fs 根目录，而非被列举目录
        const relativeToFsRoot = path.relative(fsBaseDir, fullPath);
        
        if (item.isDirectory()) {
          if (options?.includeDirs) {
            const stats = await stat(fullPath);
            entries.push({
              name: item.name,
              path: relativeToFsRoot,
              isDirectory: true,
              isFile: false,
              size: 0,
              mtime: stats.mtime,
            });
          }
          
          if (options?.recursive) {
            await scan(fullPath, listedDir);
          }
        } else if (item.isFile()) {
          const stats = await stat(fullPath);
          entries.push({
            name: item.name,
            path: relativeToFsRoot,
            isDirectory: false,
            isFile: true,
            size: stats.size,
            mtime: stats.mtime,
          });
        }
      }
    }
    
    await scan(absolute, absolute);
    
    return entries;
  }
  
  // ========================================================================
  // Path Queries
  // ========================================================================
  
  async realpath(relativePath: string): Promise<string> {
    const absolute = this.resolveAndCheck(relativePath);
    return await fs.realpath(absolute);
  }

  async exists(relativePath: string): Promise<boolean> {
    // phase 1751: 解析失败不再折叠为 false — 系统 I/O 失败不能伪装成目标不存在。
    // 唯一 false 来源是底层 probe 的 ENOENT（已证明缺失）。
    const absolute = this.resolveAndCheck(relativePath);
    return await exists(absolute);
  }
  
  async isDirectory(relativePath: string): Promise<boolean> {
    const absolute = this.resolveAndCheck(relativePath);
    return await isDirectory(absolute);
  }
  
  async stat(relativePath: string, options?: FileStatOptions): Promise<StatInfo> {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENT(relativePath, () => stat(absolute, options));
  }

  async statFs(relativePath: string): Promise<{ availableBytes: number }> {
    const absolute = this.resolveAndCheck(relativePath);
    const stats = await wrapENOENT(relativePath, () => fs.statfs(absolute));
    return { availableBytes: Number(stats.bavail) * Number(stats.bsize) };
  }

  async utimes(relativePath: string, atime: Date, mtime: Date): Promise<void> {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENT(relativePath, () => fs.utimes(absolute, atime, mtime));
  }

  async move(fromPath: string, toPath: string): Promise<void> {
    const fromAbsolute = this.resolveAndCheck(fromPath);
    const toAbsolute = this.resolveAndCheck(toPath);

    // Ensure destination directory exists
    await ensureDir(path.dirname(toAbsolute));

    return wrapENOENT(fromPath, () => moveFile(fromAbsolute, toAbsolute));
  }

  async moveDir(fromPath: string, toPath: string): Promise<void> {
    const fromAbsolute = this.resolveAndCheck(fromPath);
    const toAbsolute = this.resolveAndCheck(toPath);

    // Ensure destination directory exists
    await ensureDir(path.dirname(toAbsolute));

    return wrapENOENT(fromPath, () => moveDir(fromAbsolute, toAbsolute));
  }

  async moveDirAtomic(fromPath: string, toPath: string): Promise<void> {
    const fromAbsolute = this.resolveAndCheck(fromPath);
    const toAbsolute = this.resolveAndCheck(toPath);

    await ensureDir(path.dirname(toAbsolute));

    return wrapENOENT(fromPath, () => fs.rename(fromAbsolute, toAbsolute));
  }

  resolve(relativePath: string): string {
    return this.resolveAndCheck(relativePath);
  }

  readlinkSync(relativePath: string): string {
    return fsSync.readlinkSync(this.resolveAndCheck(relativePath));
  }

  // ========================================================================
  // Synchronous Operations
  // ========================================================================

  writeAtomicSync(relativePath: string, content: string): AtomicWriteResult {
    const absolute = this.resolveAndCheck(relativePath);
    const dir = path.dirname(absolute);
    fsSync.mkdirSync(dir, { recursive: true });
    const tmpFile = path.join(dir, `${IGNORE_PATTERN}${newUuid()}`);

    try {
      fsSync.writeFileSync(tmpFile, content, { encoding: 'utf-8', mode: 0o644 });
      // fsync for durability
      const fd = fsSync.openSync(tmpFile, 'r+');
      try { fsSync.fsyncSync(fd); } finally { fsSync.closeSync(fd); }
      fsSync.renameSync(tmpFile, absolute);

      // phase 369 §4 (review-2026-06-13): fsync parent dir 保 rename 持久。
      // ext4 default / btrfs / ZFS rename 可能仅 page cache、crash 丢 rename。
      // phase 1753: 错误不再静默 — 与 async writeAtomic 对称的三态
      // AtomicWriteResult（rename 已提交事实 + 原始错误证据交付调用方）。
      try {
        const dirFd = fsSync.openSync(dir, 'r');
        try { fsSync.fsyncSync(dirFd); } finally { fsSync.closeSync(dirFd); }
        return { kind: 'durable' };
      } catch (err) {
        return classifyDirFsyncError(err);
      }
    } catch (error) {
      try { fsSync.unlinkSync(tmpFile); } catch { /* by-design: best-effort tmpFile cleanup post-rename; original error propagates via throw (L345); phase 166 ratify */ }
      throw error;
    }
  }

  writeExclusiveSync(relativePath: string, content: string): void {
    const absolute = this.resolveAndCheck(relativePath);
    const dir = path.dirname(absolute);
    fsSync.mkdirSync(dir, { recursive: true }); // phase 948: mirror writeAtomicSync 对称 invariant（防 latent ENOENT 跨 caller）
    // 'wx' = write + exclusive, throws EEXIST if file exists
    const fd = fsSync.openSync(absolute, 'wx');
    try {
      if (content) {
        fsSync.writeFileSync(fd, content, { encoding: 'utf-8' });
      }
      // fsync for durability (lock file crash-safe / align with writeAtomicSync line 295 / phase 610)
      fsSync.fsyncSync(fd);
    } finally {
      fsSync.closeSync(fd);
    }
  }

  async writeExclusive(relativePath: string, content: string): Promise<void> {
    const absolute = this.resolveAndCheck(relativePath);
    const dir = path.dirname(absolute);
    await fs.mkdir(dir, { recursive: true });  // phase 446: 对称 writeExclusiveSync L366
    // 'wx' = write + exclusive, throws EEXIST if file exists
    const fh = await fs.open(absolute, 'wx');
    try {
      if (content) {
        await fh.writeFile(content, { encoding: 'utf-8' });
      }
      // fsync for durability、对称 writeExclusiveSync L374
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  readSync(relativePath: string): string {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENTSync(relativePath, () => fsSync.readFileSync(absolute, 'utf-8'));
  }

  readBytesSync(relativePath: string, start: number, end: number): Uint8Array {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENTSync(relativePath, () => {
      const fd = fsSync.openSync(absolute, 'r');
      try {
        const length = end - start;
        if (length <= 0) return Buffer.alloc(0);
        const buf = Buffer.alloc(length);
        const bytesRead = fsSync.readSync(fd, buf, 0, length, start);
        return bytesRead === length ? buf : buf.subarray(0, bytesRead);
      } finally {
        fsSync.closeSync(fd);
      }
    });
  }

  appendSync(relativePath: string, content: string): void {
    const absolute = this.resolveAndCheck(relativePath);
    const dir = path.dirname(absolute);
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.appendFileSync(absolute, content, 'utf-8');
  }

  moveSync(fromPath: string, toPath: string): void {
    return wrapENOENTSync(fromPath, () => {
      const fromAbsolute = this.resolveAndCheck(fromPath);
      const toAbsolute = this.resolveAndCheck(toPath);
      fsSync.mkdirSync(path.dirname(toAbsolute), { recursive: true });
      try {
        fsSync.renameSync(fromAbsolute, toAbsolute);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
        // single-file semantics: directories should use moveDirSync(); copyFile on a directory
        // throws EISDIR with a misleading message, so reject early with a clear guide.
        const srcStat = fsSync.statSync(fromAbsolute);
        if (srcStat.isDirectory()) {
          throw new Error(`moveSync only supports files; use moveDirSync() for directories: ${fromAbsolute}`);
        }
        // phase 289 Step B: cross-filesystem fallback (mirror `mv` behavior)
        // phase 1314: mirror async moveFile fallback with fsync + size verify to prevent
        // partial-copy-then-unlink data loss across filesystems.
        fsSync.copyFileSync(fromAbsolute, toAbsolute);
        const fd = fsSync.openSync(toAbsolute, 'r+');
        try { fsSync.fsyncSync(fd); } finally { fsSync.closeSync(fd); }
        const dstStat = fsSync.statSync(toAbsolute);
        if (srcStat.size !== dstStat.size) {
          // size mismatch: do not unlink src (preserve data) and let caller decide
          throw new Error(`moveSync EXDEV size mismatch: src=${fromAbsolute} (${srcStat.size}) dst=${toAbsolute} (${dstStat.size})`);
        }
        fsSync.unlinkSync(fromAbsolute);
      }
    });
  }

  moveDirSync(fromPath: string, toPath: string): void {
    return wrapENOENTSync(fromPath, () => {
      const fromAbsolute = this.resolveAndCheck(fromPath);
      const toAbsolute = this.resolveAndCheck(toPath);
      fsSync.mkdirSync(path.dirname(toAbsolute), { recursive: true });
      try {
        fsSync.renameSync(fromAbsolute, toAbsolute);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
        fsSync.cpSync(fromAbsolute, toAbsolute, { recursive: true });
        const srcSize = dirTotalSizeSync(fromAbsolute);
        const dstSize = dirTotalSizeSync(toAbsolute);
        if (srcSize !== dstSize) {
          // size mismatch: do not unlink src (preserve data) and let caller decide
          throw new Error(`moveDirSync EXDEV size mismatch: src=${fromAbsolute} (${srcSize}) dst=${toAbsolute} (${dstSize})`);
        }
        fsSync.rmSync(fromAbsolute, { recursive: true });
      }
    });
  }

  existsSync(relativePath: string): boolean {
    const absolute = this.resolveAndCheck(relativePath);
    return fsSync.existsSync(absolute);
  }

  ensureDirSync(relativePath: string): void {
    const absolute = this.resolveAndCheck(relativePath);
    fsSync.mkdirSync(absolute, { recursive: true });
  }

  mkdirExclusiveSync(relativePath: string): string {
    const absolute = this.resolveAndCheck(relativePath);
    // 对称 writeExclusiveSync 的父目录 invariant
    const firstCreated = fsSync.mkdirSync(path.dirname(absolute), { recursive: true });
    fsSync.mkdirSync(absolute); // 无 recursive：目标已存在（含空目录）→ EEXIST 原样上抛
    const created = firstCreated ?? absolute;
    return path.isAbsolute(relativePath) ? created : path.relative(this.options.baseDir, created);
  }

  linkExclusiveSync(fromRelative: string, toRelative: string): void {
    const fromAbsolute = this.resolveAndCheck(fromRelative);
    const toAbsolute = this.resolveAndCheck(toRelative);
    fsSync.mkdirSync(path.dirname(toAbsolute), { recursive: true }); // 对称 writeExclusiveSync 的父目录 invariant
    // hard link = 原子 no-replace 发布：目标已存在 → EEXIST 原样上抛，绝不替换既有字节
    fsSync.linkSync(fromAbsolute, toAbsolute);
  }

  listSync(relativePath: string, options?: {
    recursive?: boolean;
    includeDirs?: boolean;
    pattern?: string;
  }): FileEntry[] {
    const absolute = this.resolveAndCheck(relativePath);
    let stat: fsSync.Stats;
    try {
      stat = fsSync.statSync(absolute);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FileNotFoundError(relativePath);
      }
      throw err;
    }
    if (!stat.isDirectory()) {
      throw new FileNotFoundError(relativePath);
    }

    const entries: FileEntry[] = [];
    const fsBaseDir = this.options.baseDir;

    function scan(dir: string): void {
      const dirents = fsSync.readdirSync(dir, { withFileTypes: true });
      const items = dirents.filter(item => {
        if (!options?.pattern) return true;
        return new RegExp(options.pattern).test(item.name);
      });

      for (const item of items) {
        const fullPath = path.join(dir, item.name);
        // path relative to fs root (align with list async line 193 / phase 610 P1.1)
        const relativeToFsRoot = path.relative(fsBaseDir, fullPath);

        if (item.isDirectory()) {
          if (options?.includeDirs) {
            const stats = fsSync.statSync(fullPath);
            entries.push({
              name: item.name,
              path: relativeToFsRoot,
              isDirectory: true,
              isFile: false,
              size: 0,
              mtime: stats.mtime,
            });
          }
          if (options?.recursive) {
            scan(fullPath);
          }
        } else if (item.isFile()) {
          const stats = fsSync.statSync(fullPath);
          entries.push({
            name: item.name,
            path: relativeToFsRoot,
            isDirectory: false,
            isFile: true,
            size: stats.size,
            mtime: stats.mtime,
          });
        }
      }
    }

    scan(absolute);
    return entries;
  }

  statSync(relativePath: string, options?: FileStatOptions): StatInfo {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENTSync(relativePath, () => {
      const s = options?.followSymlinks === false ? fsSync.lstatSync(absolute) : fsSync.statSync(absolute);
      return {
        size: s.size,
        mtime: s.mtime,
        ctime: s.ctime,
        isFile: s.isFile(),
        isDirectory: s.isDirectory(),
        mode: s.mode,
      };
    });
  }

  deleteSync(relativePath: string): void {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENTSync(relativePath, () => fsSync.unlinkSync(absolute));
  }

  removeDirSync(relativePath: string): void {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENTSync(relativePath, () =>
      fsSync.rmSync(absolute, { recursive: true }),
    );
  }

  realpathSync(relativePath: string): string {
    const absolute = this.resolveAndCheck(relativePath);
    return fsSync.realpathSync(absolute);
  }

  isDirectorySync(relativePath: string): boolean {
    try {
      const absolute = this.resolveAndCheck(relativePath);
      return fsSync.statSync(absolute).isDirectory();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  utimesSync(relativePath: string, atime: Date, mtime: Date): void {
    const absolute = this.resolveAndCheck(relativePath);
    return wrapENOENTSync(relativePath, () => fsSync.utimesSync(absolute, atime, mtime));
  }

  syncSync(relativePath: string): void {
    const absolute = this.resolveAndCheck(relativePath);
    const fd = fsSync.openSync(absolute, 'r');
    try {
      fsSync.fsyncSync(fd);
    } finally {
      fsSync.closeSync(fd);
    }
  }

  chmodSync(relativePath: string, mode: number): void {
    const absolute = this.resolveAndCheck(relativePath);
    fsSync.chmodSync(absolute, mode);
  }
}
