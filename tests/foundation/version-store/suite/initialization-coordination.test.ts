import * as fsSync from 'node:fs';
import * as path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { FileSystem } from '../../../../src/foundation/fs/index.js';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import {
  createVersionStore,
  type VersionStore,
} from '../../../../src/foundation/version-store/index.js';
import { createBarrier } from './helpers/barrier.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';
import { git } from './helpers/git-trace.js';
import {
  createRepositoryLayout,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';

const REAL_EXEC = realExec;
const DESCRIPTOR = '.version-store-repository.json';
const INIT_LOCK = '.version-store-init.lock';
type Exec = typeof realExec;

interface OpenOptions {
  exec?: Exec;
  fs?: FileSystem;
}

async function open(layout: RepositoryLayout, options: OpenOptions = {}): Promise<VersionStore> {
  if (options.exec !== undefined) vi.spyOn(processExec, 'exec').mockImplementation(options.exec);
  return createVersionStore({
    ownerRoot: layout.ownerRoot,
    libraryId: layout.libraryId,
    fsFactory: baseDir => options.fs ?? layout.fsFactory(baseDir),
    audit: layout.createAudit().audit,
    openMode: 'create-if-absent',
  });
}

interface FsHooks {
  onLockAcquired?: () => void | Promise<void>;
  onLockEexist?: () => void;
  onLockStat?: () => void;
  lockReleaseError?: () => Error | undefined;
}

function controlledFs(base: FileSystem, hooks: FsHooks = {}) {
  let attempts = 0;
  let acquisitions = 0;
  let eexists = 0;
  const fs = new Proxy(base, {
    get(target, property) {
      if (property === 'writeExclusive') {
        return async (relative: string, content: string): Promise<void> => {
          if (relative === INIT_LOCK) attempts++;
          try {
            await target.writeExclusive(relative, content);
          } catch (error) {
            if (relative === INIT_LOCK && (error as NodeJS.ErrnoException).code === 'EEXIST') {
              eexists++;
              hooks.onLockEexist?.();
            }
            throw error;
          }
          if (relative === INIT_LOCK) {
            acquisitions++;
            await hooks.onLockAcquired?.();
          }
        };
      }
      if (property === 'stat') {
        return async (relative: string) => {
          if (relative === INIT_LOCK) hooks.onLockStat?.();
          return target.stat(relative);
        };
      }
      if (property === 'delete') {
        return async (relative: string): Promise<void> => {
          const injected = relative === INIT_LOCK ? hooks.lockReleaseError?.() : undefined;
          if (injected !== undefined) throw injected;
          return target.delete(relative);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as FileSystem;
  return {
    fs,
    lockAttempts: () => attempts,
    lockAcquisitions: () => acquisitions,
    eexistCount: () => eexists,
  };
}

function expectConsistentRepo(layout: RepositoryLayout): void {
  const dir = layout.repositoryDir;
  expect(git(dir, 'config', 'user.name')).toBe('chestnut');
  expect(git(dir, 'config', 'user.email')).toBe('chestnut@local');
  expect(git(dir, 'config', 'core.fsync')).toBe('all');
  expect(git(dir, 'config', 'core.fsyncMethod')).toBe('fsync');
  expect(git(dir, 'symbolic-ref', 'HEAD')).toBe('refs/version/published');
  const value = JSON.parse(fsSync.readFileSync(path.join(dir, DESCRIPTOR), 'utf8')) as {
    repositoryId: string;
  };
  expect(value.repositoryId).toMatch(/^[0-9a-f-]{36}$/);
  const published = git(dir, 'rev-parse', 'refs/version/published');
  expect(git(dir, 'cat-file', '-t', published)).toBe('commit');
  expect(git(dir, 'rev-list', '--count', published)).toBe('1');
  expect(fsSync.existsSync(path.join(dir, INIT_LOCK))).toBe(false);
}

describe('suite INITIALIZATION-COORDINATION: real overlapping openers', () => {
  let layout: RepositoryLayout;

  beforeEach(async () => {
    layout = await createRepositoryLayout('version-suite-coordination-', { durability: 'real' });
  });

  afterEach(async () => {
    await layout.cleanup();
  });

  it('Q: EEXIST keeps the follower outside every initialization write until the leader proceeds', async () => {
    const leaderWindow = createBarrier();
    let leaderHits = 0;
    const leaderExec: Exec = async (file, args, options) => {
      if (leaderHits === 0 && args.includes('config') && args.includes('user.name') && args.includes('chestnut')) {
        leaderHits++;
        leaderWindow.arrive();
        await leaderWindow.released;
      }
      return REAL_EXEC(file, args, options);
    };
    const leader = open(layout, { exec: leaderExec });
    const followerWindow = createBarrier();
    let follower: Promise<VersionStore> | undefined;
    try {
      await leaderWindow.waitUntilReached();
      leaderWindow.assertReached();
      expect(fsSync.existsSync(path.join(layout.repositoryDir, INIT_LOCK))).toBe(true);

      const followerCalls: string[][] = [];
      const control = controlledFs(layout.fs, {
        onLockEexist: () => {
          if (!followerWindow.reached()) followerWindow.arrive();
        },
      });
      follower = open(layout, {
        fs: control.fs,
        exec: async (file, args, options) => {
          followerCalls.push([...args]);
          return REAL_EXEC(file, args, options);
        },
      });
      const reached = await Promise.race([
        followerWindow.entered.then(() => 'eexist' as const),
        follower.then(() => 'finished' as const, () => 'failed' as const),
      ]);
      expect(reached).toBe('eexist');
      followerWindow.assertReached();
      expect(followerCalls.filter(args =>
        args.includes('init') || args.includes('update-ref') ||
        (args.includes('config') && !args.includes('--get') && !args.includes('--get-regexp')) ||
        (args.includes('symbolic-ref') && args.includes('refs/version/published')))).toEqual([]);
      expect(fsSync.existsSync(path.join(layout.repositoryDir, INIT_LOCK))).toBe(true);

      leaderWindow.release();
      await Promise.all([leader, follower]);
      expect(leaderHits).toBe(1);
      expect(control.eexistCount()).toBeGreaterThanOrEqual(1);
      expect(control.lockAcquisitions()).toBe(1);
      expectConsistentRepo(layout);
    } finally {
      if (leaderWindow.reached()) leaderWindow.release();
      await Promise.allSettled([leader, ...(follower === undefined ? [] : [follower])]);
    }
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);

  it('Q: a lock holder before its descriptor makes the follower wait read-only without taking the lock', async () => {
    const leaderWindow = createBarrier();
    const leaderControl = controlledFs(layout.fs, {
      onLockAcquired: async () => {
        leaderWindow.arrive();
        await leaderWindow.released;
      },
    });
    const leader = open(layout, { fs: leaderControl.fs });
    const followerWindow = createBarrier();
    let follower: Promise<VersionStore> | undefined;
    try {
      await leaderWindow.waitUntilReached();
      leaderWindow.assertReached();
      expect(fsSync.existsSync(path.join(layout.repositoryDir, DESCRIPTOR))).toBe(false);

      let announced = false;
      const followerCalls: string[][] = [];
      const followerControl = controlledFs(layout.fs, {
        onLockStat: () => {
          if (!announced) {
            announced = true;
            followerWindow.arrive();
          }
        },
      });
      follower = open(layout, {
        fs: followerControl.fs,
        exec: async (file, args, options) => {
          followerCalls.push([...args]);
          return REAL_EXEC(file, args, options);
        },
      });
      await followerWindow.waitUntilReached();
      followerWindow.assertReached();
      expect(followerControl.lockAttempts()).toBe(0);
      expect(followerCalls).toEqual([]);
      expect(fsSync.existsSync(path.join(layout.repositoryDir, DESCRIPTOR))).toBe(false);
      expect(fsSync.existsSync(path.join(layout.repositoryDir, INIT_LOCK))).toBe(true);

      leaderWindow.release();
      const [first, second] = await Promise.all([leader, follower]);
      await expect(first.readPublished()).resolves.toBe(await second.readPublished());
      expectConsistentRepo(layout);
    } finally {
      if (leaderWindow.reached()) leaderWindow.release();
      await Promise.allSettled([leader, ...(follower === undefined ? [] : [follower])]);
    }
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);
});
