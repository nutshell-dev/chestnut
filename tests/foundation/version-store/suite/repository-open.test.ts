import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSystem } from '../../../../src/foundation/fs/index.js';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import {
  createVersionStore,
  VersionStoreError,
  type VersionStore,
} from '../../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../../helpers/audit.js';
import { createBarrier } from './helpers/barrier.js';
import { git, gitNoFsync } from './helpers/git-trace.js';
import {
  createRepositoryLayout,
  treeFact,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';
import { publishFiles } from './helpers/workspace-fixture.js';

const REAL_EXEC = realExec;
const DESCRIPTOR = '.version-store-repository.json';
const INIT_LOCK = '.version-store-init.lock';

type Exec = typeof realExec;

interface OpenOptions {
  openMode?: 'existing' | 'create-if-absent';
  exec?: Exec;
  fs?: FileSystem;
}

async function open(layout: RepositoryLayout, options: OpenOptions = {}): Promise<VersionStore> {
  if (options.exec !== undefined) vi.spyOn(processExec, 'exec').mockImplementation(options.exec);
  return createVersionStore({
    ownerRoot: layout.ownerRoot,
    libraryId: layout.libraryId,
    fsFactory: baseDir => options.fs ?? layout.fsFactory(baseDir),
    audit: makeAudit().audit,
    openMode: options.openMode ?? 'existing',
  });
}

function descriptor(repositoryDir: string): {
  repositoryId: string;
  state: string;
  storageFormat: number;
} {
  return JSON.parse(fsSync.readFileSync(path.join(repositoryDir, DESCRIPTOR), 'utf8')) as {
    repositoryId: string;
    state: string;
    storageFormat: number;
  };
}

describe('suite OPEN: explicit intent, revalidation and recoverable failure', () => {
  let layout: RepositoryLayout;

  beforeEach(async () => {
    layout = await createRepositoryLayout('version-suite-open-');
  });

  afterEach(async () => {
    await layout.cleanup();
  });

  it('existing + absent fails with repository_absent and creates nothing', async () => {
    fsSync.rmSync(layout.repositoryDir, { recursive: true });
    const before = treeFact(layout.root);

    const error = await open(layout).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({ kind: 'repository_absent', context: { stage: 'open' } });
    expect(treeFact(layout.root)).toBe(before);
    expect(fsSync.existsSync(layout.repositoryDir)).toBe(false);
  });

  it('create-if-absent creates an independent repository usable through the public protocol', async () => {
    gitNoFsync(layout.root, 'init');
    const store = await open(layout, { openMode: 'create-if-absent' });
    expect(git(layout.repositoryDir, 'rev-parse', '--show-toplevel'))
      .toBe(fsSync.realpathSync(layout.repositoryDir));

    const published = await publishFiles(store, 'open', 'skills/a', {
      'skills/a/SKILL.md': 'created through open\n',
    }, null);
    const reopened = await open(layout);
    await expect(reopened.readPublished()).resolves.toBe(published.version);
    await expect(reopened.history('skills/a')).resolves.toMatchObject([
      { version: published.version, operationId: 'open-publish' },
    ]);
  });

  it('Q: a foreign Git root installed after absent observation is revalidated, never adopted', async () => {
    const barrier = createBarrier();
    const fs = new Proxy(layout.fs, {
      get(target, property) {
        if (property === 'writeExclusive') {
          return async (relative: string, content: string): Promise<void> => {
            await target.writeExclusive(relative, content);
            if (relative === INIT_LOCK) {
              barrier.arrive();
              await barrier.released;
            }
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as FileSystem;
    const pending = open(layout, { openMode: 'create-if-absent', fs })
      .catch((error: unknown) => error);

    try {
      await barrier.waitUntilReached();
      barrier.assertReached();
      gitNoFsync(layout.repositoryDir, 'init');
      fsSync.writeFileSync(path.join(layout.repositoryDir, 'foreign.txt'), 'preserve me\n');
    } finally {
      if (barrier.reached()) barrier.release();
    }
    const error = await pending;

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({ kind: 'repository_incompatible' });
    expect(fsSync.existsSync(path.join(layout.repositoryDir, DESCRIPTOR))).toBe(false);
    expect(fsSync.readFileSync(path.join(layout.repositoryDir, 'foreign.txt'), 'utf8'))
      .toBe('preserve me\n');
    expect(fsSync.readFileSync(path.join(layout.repositoryDir, '.git', 'config'), 'utf8'))
      .not.toContain('chestnut.versionstore');
    expect(fsSync.existsSync(path.join(layout.repositoryDir, INIT_LOCK))).toBe(false);
  });

  it('initialization and lock-release failures retain both causes and the original identity can resume', async () => {
    const releaseError = Object.assign(new Error('suite release failed'), { code: 'EIO' });
    let failRelease = true;
    const fs = new Proxy(layout.fs, {
      get(target, property) {
        if (property === 'delete') {
          return async (relative: string): Promise<void> => {
            if (relative === INIT_LOCK && failRelease) throw releaseError;
            return target.delete(relative);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as FileSystem;
    let primaryHits = 0;
    const exec: Exec = async (file, args, options) => {
      if (primaryHits === 0 && args.includes('symbolic-ref') && args.includes('refs/version/published')) {
        primaryHits++;
        throw Object.assign(new Error('suite HEAD binding failed'), {
          exitCode: 1,
          output: 'suite HEAD binding failed',
        });
      }
      return REAL_EXEC(file, args, options);
    };

    const error = await open(layout, { openMode: 'create-if-absent', fs, exec })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({ kind: 'repo_init_failed' });
    expect(primaryHits).toBe(1);
    const aggregate = (error as VersionStoreError).cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    const causes = (aggregate as AggregateError).errors as unknown[];
    expect(causes).toHaveLength(2);
    expect(causes[0]).toBeInstanceOf(VersionStoreError);
    expect(causes[0]).toMatchObject({ kind: 'backend_failure' });
    expect(causes[1]).toBe(releaseError);
    expect(fsSync.existsSync(path.join(layout.repositoryDir, '.git'))).toBe(true);
    expect(fsSync.existsSync(path.join(layout.repositoryDir, INIT_LOCK))).toBe(true);
    const interrupted = descriptor(layout.repositoryDir);
    expect(interrupted.state).toBe('initializing');

    // The failed release is now an observed operator fact; remove only that known lock.
    fsSync.rmSync(path.join(layout.repositoryDir, INIT_LOCK));
    failRelease = false;
    const resumed = await open(layout, { fs, exec: REAL_EXEC });
    expect(await resumed.readPublished()).toMatch(/^[0-9a-f]{40}$/);
    expect(descriptor(layout.repositoryDir)).toMatchObject({
      repositoryId: interrupted.repositoryId,
      state: 'ready',
      storageFormat: 3,
    });
  });
});
