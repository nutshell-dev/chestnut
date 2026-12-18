import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import {
  createTrackedTempDir,
  createTrackedTempDirSync,
  cleanupTempDir,
  cleanupTempDirSync,
  getTrackedDirs,
  untrackTempDir,
} from './temp.js';

async function finishOwned(dir: string): Promise<void> {
  await cleanupTempDir(dir);
  expect(fs.existsSync(dir)).toBe(false);
  expect(getTrackedDirs().has(dir)).toBe(false);
}

describe('temp.ts tracked temp dir API', () => {
  it('createTrackedTempDir registers the directory', async context => {
    const dir = await createTrackedTempDir('tracked-async-');
    context.onTestFinished(() => finishOwned(dir));
    expect(fs.existsSync(dir)).toBe(true);
    expect(getTrackedDirs().has(dir)).toBe(true);
  });

  it('createTrackedTempDirSync registers the directory', context => {
    const dir = createTrackedTempDirSync('tracked-sync-');
    context.onTestFinished(() => finishOwned(dir));
    expect(fs.existsSync(dir)).toBe(true);
    expect(getTrackedDirs().has(dir)).toBe(true);
  });

  it('cleanupTempDir removes directory and untracks', async context => {
    const dir = await createTrackedTempDir('tracked-cleanup-');
    context.onTestFinished(() => finishOwned(dir));
    await cleanupTempDir(dir);
    expect(fs.existsSync(dir)).toBe(false);
    expect(getTrackedDirs().has(dir)).toBe(false);
  });

  it('cleanupTempDirSync removes directory and untracks', context => {
    const dir = createTrackedTempDirSync('tracked-cleanup-sync-');
    context.onTestFinished(() => finishOwned(dir));
    cleanupTempDirSync(dir);
    expect(fs.existsSync(dir)).toBe(false);
    expect(getTrackedDirs().has(dir)).toBe(false);
  });

  it('untrackTempDir removes from tracked set without deleting dir', async context => {
    const dir = await createTrackedTempDir('tracked-untrack-');
    context.onTestFinished(() => finishOwned(dir));
    untrackTempDir(dir);
    expect(fs.existsSync(dir)).toBe(true);
    expect(getTrackedDirs().has(dir)).toBe(false);
  });

  it('cleanupTempDir ignores ENOENT and untracks', async context => {
    const dir = await createTrackedTempDir('tracked-enoent-');
    context.onTestFinished(() => finishOwned(dir));
    fs.rmSync(dir, { recursive: true, force: true });
    await cleanupTempDir(dir);
    expect(getTrackedDirs().has(dir)).toBe(false);
  });

  it('cleanupTempDir ignores EINVAL and untracks', async context => {
    const dir = await createTrackedTempDir('tracked-einval-');
    context.onTestFinished(() => finishOwned(dir));
    const spy = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(
      Object.assign(new Error('EINVAL'), { code: 'EINVAL' }),
    );
    try {
      await cleanupTempDir(dir);
      expect(spy).toHaveBeenCalledWith(dir, { recursive: true, force: true });
      expect(getTrackedDirs().has(dir)).toBe(false);
      expect(fs.existsSync(dir)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
