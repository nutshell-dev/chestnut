import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  FileNotFoundError,
  NodeFileSystem,
  PathGuardError,
  type FileSystem,
} from '../../src/foundation/fs/index.js';
import { cleanupTempDir, createTrackedTempDir } from './temp.js';
import { createNoFsyncFileSystem } from './no-fsync-fs.js';

let root: string;
let testFs: FileSystem;
const cleanupRoots: string[] = [];

beforeEach(async () => {
  root = await createTrackedTempDir('no-fsync-fs-');
  cleanupRoots.push(root);
  testFs = createNoFsyncFileSystem(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanupRoots.length > 0) await cleanupTempDir(cleanupRoots.pop()!);
});

describe('NoFsyncFileSystem path guards', () => {
  it('rejects parent traversal without creating an escaped file', async () => {
    const escapedName = `${path.basename(root)}-escape.txt`;
    await expect(testFs.writeAtomic(`../${escapedName}`, 'x')).rejects.toBeInstanceOf(PathGuardError);
    await expect(fs.access(path.join(path.dirname(root), escapedName))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a symlink that escapes the base directory', async () => {
    const outside = await createTrackedTempDir('no-fsync-outside-');
    cleanupRoots.push(outside);
    await fs.symlink(outside, path.join(root, 'escape'), 'dir');

    await expect(testFs.writeAtomic('escape/pwned.txt', 'x')).rejects.toBeInstanceOf(PathGuardError);
    await expect(fs.access(path.join(outside, 'pwned.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('NoFsyncFileSystem write contracts', () => {
  it('keeps async and sync atomic writes visible and removes temporary files', async () => {
    await expect(testFs.writeAtomic('nested/async.txt', 'async-content')).resolves.toEqual({ kind: 'durable' });
    expect(testFs.writeAtomicSync('nested/sync.txt', 'sync-content')).toEqual({ kind: 'durable' });

    await expect(testFs.read('nested/async.txt')).resolves.toBe('async-content');
    expect(testFs.readSync('nested/sync.txt')).toBe('sync-content');
    expect((await fs.readdir(path.join(root, 'nested'))).filter(name => name.startsWith('.tmp_'))).toEqual([]);
  });

  it('writes through an existing parent and rejects a missing parent', async () => {
    await testFs.ensureDir('existing');
    await expect(testFs.writeAtomicExisting('existing/file.txt', 'content')).resolves.toEqual({ kind: 'durable' });
    await expect(testFs.writeAtomicExisting('missing/file.txt', 'content')).rejects.toBeInstanceOf(FileNotFoundError);
  });

  it('preserves exclusive-create semantics for async and sync writes', async () => {
    await testFs.writeExclusive('exclusive/async.txt', 'first');
    await expect(testFs.writeExclusive('exclusive/async.txt', 'second')).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(testFs.read('exclusive/async.txt')).resolves.toBe('first');

    testFs.writeExclusiveSync('exclusive/sync.txt', 'first');
    expect(() => testFs.writeExclusiveSync('exclusive/sync.txt', 'second')).toThrow(
      expect.objectContaining({ code: 'EEXIST' }),
    );
    expect(testFs.readSync('exclusive/sync.txt')).toBe('first');
  });

  it('keeps syncSync existence checks for files and directories', async () => {
    await testFs.writeAtomic('file.txt', 'content');
    expect(() => testFs.syncSync('file.txt')).not.toThrow();
    expect(() => testFs.syncSync('.')).not.toThrow();
    expect(() => testFs.syncSync('missing.txt')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it.skipIf(process.getuid?.() === 0)('matches NodeFileSystem read-only directory errors', async () => {
    const realRoot = await createTrackedTempDir('no-fsync-real-');
    cleanupRoots.push(realRoot);
    const realFs = new NodeFileSystem({ baseDir: realRoot });
    await Promise.all([
      fs.mkdir(path.join(root, 'readonly')),
      fs.mkdir(path.join(realRoot, 'readonly')),
    ]);
    await Promise.all([
      fs.chmod(path.join(root, 'readonly'), 0o555),
      fs.chmod(path.join(realRoot, 'readonly'), 0o555),
    ]);

    try {
      const [light, real] = await Promise.allSettled([
        testFs.writeAtomicExisting('readonly/file.txt', 'x'),
        realFs.writeAtomicExisting('readonly/file.txt', 'x'),
      ]);
      expect(light.status).toBe('rejected');
      expect(real.status).toBe('rejected');
      if (light.status === 'rejected' && real.status === 'rejected') {
        expect((light.reason as NodeJS.ErrnoException).code).toBe('EACCES');
        expect((real.reason as NodeJS.ErrnoException).code).toBe((light.reason as NodeJS.ErrnoException).code);
      }
    } finally {
      await Promise.all([
        fs.chmod(path.join(root, 'readonly'), 0o755),
        fs.chmod(path.join(realRoot, 'readonly'), 0o755),
      ]);
    }
  });

  it('never calls fsyncSync in the synchronous no-fsync operations', async () => {
    const fsyncSpy = vi.spyOn(fsSync, 'fsyncSync');
    testFs.writeAtomicSync('atomic.txt', 'atomic');
    testFs.writeExclusiveSync('exclusive.txt', 'exclusive');
    testFs.syncSync('atomic.txt');
    testFs.syncSync('.');
    await Promise.resolve();

    expect(fsyncSpy).not.toHaveBeenCalled();
  });
});
