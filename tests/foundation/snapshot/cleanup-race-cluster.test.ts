import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { SNAPSHOT_AUDIT_EVENTS } from '../../../src/foundation/snapshot/audit-events.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { createSnapshotFixture, type SnapshotFixture } from './helpers/fixture.js';

describe('Snapshot cleanup race/safety with memory VersionEngine', () => {
  let fixture: SnapshotFixture;

  beforeEach(async () => {
    fixture = await createSnapshotFixture('snap-race-test-');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture.cleanup();
  });

  // @verifies Snapshot-POST-COMMIT-CLEANUP
  it('preserves the cleanup directory itself', async () => {
    const baseFs = createNoFsyncFileSystem(fixture.dir);
    const fs = Object.create(baseFs) as typeof baseFs;
    const scratchDir = path.join(fixture.dir, 'tasks', 'sync', 'exec');
    const subDir = path.join(scratchDir, 'nested');
    await baseFs.ensureDir(subDir);
    await fsp.writeFile(path.join(scratchDir, 'old.md'), 'old');
    await fsp.writeFile(path.join(subDir, 'nested.md'), 'nested');
    const snapshot = fixture.makeSnapshot({ fs, syncCleanupDirs: [scratchDir] });
    await snapshot.init();
    const removeDirSpy = vi.spyOn(fs, 'removeDir');
    const ensureDirSpy = vi.spyOn(fs, 'ensureDir');
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    expect((await snapshot.commit('test-h1')).ok).toBe(true);
    const relScratch = path.relative(fixture.dir, scratchDir);
    expect(removeDirSpy).not.toHaveBeenCalledWith(relScratch);
    expect(ensureDirSpy).not.toHaveBeenCalledWith(relScratch);
    expect(fsSync.existsSync(scratchDir)).toBe(true);
  });

  // @verifies Snapshot-POST-COMMIT-CLEANUP
  it('sorts cleanup directories deepest first', async () => {
    const baseFs = createNoFsyncFileSystem(fixture.dir);
    const fs = Object.create(baseFs) as typeof baseFs;
    const parentDir = path.join(fixture.dir, 'parent');
    const childDir = path.join(fixture.dir, 'parent', 'sub');
    await baseFs.ensureDir(childDir);
    await fsp.writeFile(path.join(parentDir, 'parent-file.md'), 'parent');
    await fsp.writeFile(path.join(childDir, 'child-file.md'), 'child');
    const snapshot = fixture.makeSnapshot({ fs, syncCleanupDirs: [parentDir, childDir] });
    await snapshot.init();
    const listCalls: string[] = [];
    const originalList = baseFs.list.bind(baseFs);
    fs.list = vi.fn().mockImplementation(async (dir: string, options?: object) => {
      listCalls.push(dir);
      return originalList(dir, options);
    });
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    expect((await snapshot.commit('test-h2')).ok).toBe(true);
    expect(listCalls.slice(0, 2)).toEqual(['parent/sub', 'parent']);
  });

  // @verifies Snapshot-POST-COMMIT-CLEANUP
  // @verifies Snapshot-CLEANUP-AUDIT
  // @verifies Snapshot-COMMIT-FINALITY
  it('rejects and audits a symlink cleanup dir escaping the Snapshot root', async () => {
    const baseFs = createNoFsyncFileSystem(fixture.dir);
    const fs = Object.create(baseFs) as typeof baseFs;
    const outsideDir = await createTrackedTempDir('snap-outside-');
    try {
      const symlinkDir = path.join(fixture.dir, 'symlink-cleanup');
      await fsp.symlink(outsideDir, symlinkDir, 'dir');
      await fsp.writeFile(path.join(outsideDir, 'marker.txt'), 'do-not-delete');
      fs.realpath = vi.fn().mockResolvedValue(outsideDir);
      const snapshot = fixture.makeSnapshot({
        fs,
        ignorePatterns: ['symlink-cleanup'],
        syncCleanupDirs: [symlinkDir],
      });
      await snapshot.init();
      await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
      expect((await snapshot.commit('test-h3')).ok).toBe(true);
      expect(fsSync.existsSync(path.join(outsideDir, 'marker.txt'))).toBe(true);
      expect((await fixture.readEvents()).some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.SYNC_CLEAN_FAILED
        && event.includes('context=symlink_traversal')
        && event.includes(`cleanupDir=${symlinkDir}`))).toBe(true);
    } finally {
      await cleanupTempDir(outsideDir);
    }
  });
});
