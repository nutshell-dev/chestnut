/**
 * Phase 2304 Step B：FileSystem 拥有的「已确认耐久」文本目录复制。
 *
 * - 真实 NodeFileSystem 复制中文文件、嵌套目录与空目录，stats 按实际 UTF-8 字节计；
 * - 单次 writeAtomic 返回非 durable：立即抛 CopyDirDurabilityError，result/cause
 *   保持原对象，且不继续宣称复制完成；
 * - 空目录的 syncSync 失败同样交付，不吞掉；
 * - CLI 旧名字只是同一实现的薄转发（无第二份递归实现）。
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  copyDirectoryConfirmed,
  CopyDirDurabilityError,
  type CopyStats,
  type FileSystem,
  type AtomicWriteResult,
} from '../../../src/foundation/fs/index.js';
import { copyDir } from '../../../src/cli/utils/copy-dir.js';

const UTF8_FILE = '说明.md';
const UTF8_CONTENT = '# 中文技能\n内容行\n';

describe('phase 2304 Step B: confirmed directory copy owned by FileSystem', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase2304-copy-'));
    tempDirs.push(dir);
    return dir;
  }

  const deps = { fsFactory: (baseDir: string): FileSystem => new NodeFileSystem({ baseDir }) };

  function seedSource(root: string): void {
    fs.mkdirSync(path.join(root, 'nested', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
    fs.writeFileSync(path.join(root, 'SKILL.md'), '# skill\n');
    fs.writeFileSync(path.join(root, UTF8_FILE), UTF8_CONTENT);
    fs.writeFileSync(path.join(root, 'nested', 'deep', 'leaf.txt'), 'leaf\n');
  }

  it('copies nested/empty dirs and UTF-8 bytes with exact stats', async () => {
    const tmp = makeTempDir();
    const src = path.join(tmp, 'src');
    const dest = path.join(tmp, 'dest');
    seedSource(src);

    const stats: CopyStats = { dirs: 0, files: 0, bytes: 0 };
    await copyDirectoryConfirmed(deps, src, dest, stats);

    expect(fs.readFileSync(path.join(dest, UTF8_FILE), 'utf-8')).toBe(UTF8_CONTENT);
    expect(fs.readFileSync(path.join(dest, 'nested', 'deep', 'leaf.txt'), 'utf-8')).toBe('leaf\n');
    expect(fs.statSync(path.join(dest, 'empty')).isDirectory()).toBe(true);
    expect(stats.dirs).toBe(3);
    expect(stats.files).toBe(3);
    const expectedBytes = Buffer.byteLength('# skill\n', 'utf-8')
      + Buffer.byteLength(UTF8_CONTENT, 'utf-8')
      + Buffer.byteLength('leaf\n', 'utf-8');
    expect(stats.bytes).toBe(expectedBytes);
  });

  it('throws on non-durable write with original result and cause objects', async () => {
    const tmp = makeTempDir();
    const src = path.join(tmp, 'src');
    const dest = path.join(tmp, 'dest');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), '# skill\n');

    const cause = Object.assign(new Error('simulated directory fsync failure'), { code: 'EIO' });
    const injected: AtomicWriteResult = { kind: 'committed_durability_unknown', error: cause };
    let hits = 0;
    const injectedCommittedAt = 'SKILL.md';
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) !== path.resolve(dest)) return real;
      return {
        ...real,
        ensureDir: real.ensureDir.bind(real),
        list: real.list.bind(real),
        read: real.read.bind(real),
        syncSync: real.syncSync.bind(real),
        writeAtomic: async (rel: string) => {
          if (rel === injectedCommittedAt) {
            hits++;
            return injected;
          }
          return real.writeAtomic(rel, '');
        },
      } as FileSystem;
    };

    let failure: unknown;
    try {
      await copyDirectoryConfirmed({ fsFactory: factory }, src, dest);
    } catch (err) {
      failure = err;
    }
    expect(hits).toBe(1);
    expect(failure).toBeInstanceOf(CopyDirDurabilityError);
    const typed = failure as CopyDirDurabilityError;
    expect(typed.result).toBe(injected);
    expect(typed.cause).toBe(cause);
    expect(typed.path).toBe(injectedCommittedAt);
  });

  it('surfaces empty-directory sync failure instead of swallowing it', async () => {
    const tmp = makeTempDir();
    const src = path.join(tmp, 'src');
    const dest = path.join(tmp, 'dest');
    fs.mkdirSync(src, { recursive: true });

    const syncError = Object.assign(new Error('simulated sync failure'), { code: 'EIO' });
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) !== path.resolve(dest)) return real;
      return {
        ...real,
        ensureDir: real.ensureDir.bind(real),
        list: real.list.bind(real),
        read: real.read.bind(real),
        writeAtomic: real.writeAtomic.bind(real),
        syncSync: () => { throw syncError; },
      } as FileSystem;
    };

    await expect(copyDirectoryConfirmed({ fsFactory: factory }, src, dest)).rejects.toBe(syncError);
  });

  it('CLI legacy name is the same implementation, not a second recursion', () => {
    expect(copyDir).toBe(copyDirectoryConfirmed);
  });
});
