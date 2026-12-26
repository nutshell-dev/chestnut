import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { FileNotFoundError, PathGuardError } from '../../../src/foundation/fs/types.js';

describe('fs/types.ts: sync/async parity', () => {
  it('NodeFileSystem implements removeDirSync correctly', async () => {
    const tmpDir = fs.realpathSync(await createTrackedTempDir('fs-parity-test-'));
    const nodeFs = new NodeFileSystem({ baseDir: tmpDir });

    fs.mkdirSync(path.join(tmpDir, 'subdir'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'subdir', 'file.txt'), 'hello');

    nodeFs.removeDirSync('subdir');
    expect(fs.existsSync(path.join(tmpDir, 'subdir'))).toBe(false);

    await cleanupTempDir(tmpDir);
  });

  it('removeDir async/sync report the same typed missing error', async () => {
    const tmpDir = fs.realpathSync(await createTrackedTempDir('fs-parity-test-'));
    const nodeFs = new NodeFileSystem({ baseDir: tmpDir });

    const asyncError = await nodeFs.removeDir('missing-dir').then(
      () => undefined,
      (error: unknown) => error,
    );
    let syncError: unknown;
    try {
      nodeFs.removeDirSync('missing-dir');
    } catch (error) {
      syncError = error;
    }

    expect(asyncError).toBeInstanceOf(FileNotFoundError);
    expect(syncError).toBeInstanceOf(FileNotFoundError);
    expect(asyncError).toMatchObject({
      code: 'FS_NOT_FOUND',
      context: { path: 'missing-dir' },
    });
    expect(syncError).toMatchObject({
      code: 'FS_NOT_FOUND',
      context: { path: 'missing-dir' },
    });

    await cleanupTempDir(tmpDir);
  });

  it('removeDir async/sync preserve non-ENOENT failures', async () => {
    const tmpDir = fs.realpathSync(await createTrackedTempDir('fs-parity-test-'));
    const nodeFs = new NodeFileSystem({ baseDir: tmpDir });
    fs.writeFileSync(path.join(tmpDir, 'not-a-directory'), 'file');

    const asyncError = await nodeFs.removeDir('not-a-directory/child').then(
      () => undefined,
      (error: unknown) => error,
    );
    let syncError: unknown;
    try {
      nodeFs.removeDirSync('not-a-directory/child');
    } catch (error) {
      syncError = error;
    }

    expect(asyncError).not.toBeInstanceOf(FileNotFoundError);
    expect(syncError).not.toBeInstanceOf(FileNotFoundError);
    expect(asyncError).toMatchObject({ code: 'ENOTDIR' });
    expect(syncError).toMatchObject({ code: 'ENOTDIR' });

    await cleanupTempDir(tmpDir);
  });

  it('removeDir async/sync apply the path guard before I/O', async () => {
    const tmpDir = fs.realpathSync(await createTrackedTempDir('fs-parity-test-'));
    const nodeFs = new NodeFileSystem({ baseDir: tmpDir });

    await expect(nodeFs.removeDir('../outside')).rejects.toBeInstanceOf(PathGuardError);
    expect(() => nodeFs.removeDirSync('../outside')).toThrow(PathGuardError);

    await cleanupTempDir(tmpDir);
  });

  it('NodeFileSystem implements realpathSync correctly', async () => {
    const tmpDir = fs.realpathSync(await createTrackedTempDir('fs-parity-test-'));
    const nodeFs = new NodeFileSystem({ baseDir: tmpDir });

    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'hello');
    fs.symlinkSync(path.join(tmpDir, 'file.txt'), path.join(tmpDir, 'link.txt'));

    const resolved = nodeFs.realpathSync('link.txt');
    expect(resolved).toBe(path.join(tmpDir, 'file.txt'));

    await cleanupTempDir(tmpDir);
  });

  it('NodeFileSystem implements isDirectorySync correctly', async () => {
    const tmpDir = fs.realpathSync(await createTrackedTempDir('fs-parity-test-'));
    const nodeFs = new NodeFileSystem({ baseDir: tmpDir });

    fs.mkdirSync(path.join(tmpDir, 'dir'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'hello');

    expect(nodeFs.isDirectorySync('dir')).toBe(true);
    expect(nodeFs.isDirectorySync('file.txt')).toBe(false);
    expect(nodeFs.isDirectorySync('missing')).toBe(false);

    await cleanupTempDir(tmpDir);
  });

  it('stat preserves default following and observes the final entry when requested', async () => {
    const root = fs.realpathSync(await createTrackedTempDir('stat-entry-'));
    const api = new NodeFileSystem({ baseDir: root });
    try {
      fs.writeFileSync(path.join(root, 'target'), 'payload');
      fs.symlinkSync('target', path.join(root, 'live'));
      fs.symlinkSync('missing', path.join(root, 'dangling'));
      expect((await api.stat('live')).isFile).toBe(true);
      expect((await api.stat('live', { followSymlinks: true })).isFile).toBe(true);
      expect(api.statSync('live').isFile).toBe(true);
      expect(api.statSync('live', { followSymlinks: true }).isFile).toBe(true);
      expect((await api.stat('target', { followSymlinks: false })).isFile).toBe(true);
      expect(api.statSync('target', { followSymlinks: false }).isFile).toBe(true);
      for (const name of ['live', 'dangling']) {
        expect((await api.stat(name, { followSymlinks: false })).mode & 0o170000).toBe(0o120000);
        expect(api.statSync(name, { followSymlinks: false }).mode & 0o170000).toBe(0o120000);
      }
      await expect(api.stat('dangling')).rejects.toBeInstanceOf(FileNotFoundError);
      expect(() => api.statSync('dangling')).toThrow(FileNotFoundError);
      await expect(api.stat('missing', { followSymlinks: false })).rejects.toBeInstanceOf(FileNotFoundError);
      expect(() => api.statSync('missing', { followSymlinks: false })).toThrow(FileNotFoundError);
      fs.symlinkSync(path.dirname(root), path.join(root, 'outside'));
      await expect(api.stat('outside', { followSymlinks: false })).rejects.toBeInstanceOf(PathGuardError);
      expect(() => api.statSync('outside', { followSymlinks: false })).toThrow(PathGuardError);
    } finally {
      await cleanupTempDir(root);
    }
  });

  it('stat async/sync preserve non-ENOENT I/O errors such as ENOTDIR', async () => {
    const root = fs.realpathSync(await createTrackedTempDir('stat-enotdir-'));
    const api = new NodeFileSystem({ baseDir: root });
    try {
      fs.writeFileSync(path.join(root, 'not-a-directory'), 'file');
      const asyncDefault = await api.stat('not-a-directory/child').then(
        () => undefined,
        (error: unknown) => error,
      );
      const asyncNoFollow = await api.stat('not-a-directory/child', { followSymlinks: false }).then(
        () => undefined,
        (error: unknown) => error,
      );
      for (const error of [asyncDefault, asyncNoFollow]) {
        expect(error).toBeDefined();
        expect(error).not.toBeInstanceOf(FileNotFoundError);
        expect(error).toMatchObject({ code: 'ENOTDIR' });
      }
      for (const options of [undefined, { followSymlinks: false }] as const) {
        try {
          api.statSync('not-a-directory/child', options);
          expect.unreachable('statSync should reject with ENOTDIR');
        } catch (error) {
          expect(error).not.toBeInstanceOf(FileNotFoundError);
          expect(error).toMatchObject({ code: 'ENOTDIR' });
        }
      }
    } finally {
      await cleanupTempDir(root);
    }
  });
});
