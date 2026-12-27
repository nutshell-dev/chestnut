import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FileSystem } from '../../../../src/foundation/fs/index.js';
import { VersionStoreError } from '../../../../src/foundation/version-store/index.js';
import { createBarrier } from './helpers/barrier.js';
import { injectEngineFault } from './helpers/fault-injection.js';
import { createRepositoryLayout, openRepository, treeFact, type RepositoryLayout } from './helpers/repository-fixture.js';
import { publishFiles } from './helpers/workspace-fixture.js';

const DESCRIPTOR = '.version-store-repository.json';
const INIT_LOCK = '.init.lock';

function descriptor(repositoryDir: string): { repositoryId: string; state: string } {
  return JSON.parse(fsSync.readFileSync(path.join(repositoryDir, DESCRIPTOR), 'utf8')) as {
    repositoryId: string;
    state: string;
  };
}

describe('OPEN: explicit intent, revalidation and recoverable failure', () => {
  let layout: RepositoryLayout;
  beforeEach(async () => {
    layout = await createRepositoryLayout('version-suite-open-');
  });
  afterEach(async () => {
    await layout.cleanup();
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('existing + absent fails with repository_absent and creates nothing', async () => {
    fsSync.rmSync(layout.repositoryDir, { recursive: true });
    const libraryParent = path.join(layout.root, 'version-store');
    const before = treeFact(libraryParent);
    const error = await openRepository(layout).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({ kind: 'repository_absent', context: { stage: 'open' } });
    expect(treeFact(libraryParent)).toBe(before);
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('create-if-absent creates an independent library usable through the public protocol', async () => {
    const { store } = await openRepository(layout, { openMode: 'create-if-absent' });
    const published = await publishFiles(store, 'open', { 'skills/a/SKILL.md': 'created through open\n' });
    const reopened = await openRepository(layout);
    await expect(reopened.store.readPublished()).resolves.toBe(published.version);
    await expect(reopened.store.history()).resolves.toMatchObject([
      { version: published.version, operationId: 'open-publish' },
    ]);
    expect(fsSync.statSync(layout.storeDir).isDirectory()).toBe(true);
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('foreign content installed after absent observation is revalidated, never adopted', async () => {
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
    const pending = openRepository(layout, { openMode: 'create-if-absent', fs }).catch((error: unknown) => error);
    try {
      await barrier.waitUntilReached();
      fsSync.writeFileSync(path.join(layout.repositoryDir, 'foreign.txt'), 'preserve me\n');
    } finally {
      if (barrier.reached()) barrier.release();
    }
    const error = await pending;
    expect(error).toMatchObject({ kind: 'repository_incompatible' });
    expect(fsSync.readFileSync(path.join(layout.repositoryDir, 'foreign.txt'), 'utf8')).toBe('preserve me\n');
    expect(fsSync.existsSync(path.join(layout.repositoryDir, DESCRIPTOR))).toBe(false);
    expect(fsSync.existsSync(path.join(layout.repositoryDir, INIT_LOCK))).toBe(false);
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('initialization and lock-release failures retain both causes and the original identity resumes', async () => {
    const releaseError = Object.assign(new Error('release failed'), { code: 'EIO' });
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
    const primary = new Error('injected initial append failure');
    const injected = injectEngineFault(layout.engineProvider, 'appendVersion', () => true, primary);
    const error = await openRepository(layout, {
      openMode: 'create-if-absent', fs, engineProvider: injected.engineProvider,
    }).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ kind: 'init_failed' });
    expect(injected.faultHit()).toBe(true);
    const aggregate = (error as VersionStoreError).cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect((aggregate as AggregateError).errors).toHaveLength(2);
    expect((aggregate as AggregateError).errors[1]).toBe(releaseError);
    const interrupted = descriptor(layout.repositoryDir);
    expect(interrupted.state).toBe('initializing');
    expect(fsSync.existsSync(path.join(layout.repositoryDir, INIT_LOCK))).toBe(true);

    fsSync.rmSync(path.join(layout.repositoryDir, INIT_LOCK));
    failRelease = false;
    const resumed = await openRepository(layout, { openMode: 'create-if-absent', fs });
    expect(await resumed.store.readPublished()).toBeTruthy();
    expect(descriptor(layout.repositoryDir)).toEqual({
      repositoryId: interrupted.repositoryId,
      state: 'ready',
      schema: 1,
      backend: 'version-engine',
    });
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('ready reopen is read-only and concurrent creators converge on one repository', async () => {
    const first = await openRepository(layout, { openMode: 'create-if-absent' });
    const identity = descriptor(layout.repositoryDir).repositoryId;
    const published = await first.store.readPublished();
    const before = treeFact(layout.repositoryDir);
    const reopened = await openRepository(layout);
    expect(await reopened.store.readPublished()).toBe(published);
    expect(treeFact(layout.repositoryDir)).toBe(before);

    const concurrentLayout = await createRepositoryLayout('version-suite-open-concurrent-');
    try {
      const [a, b] = await Promise.all([
        openRepository(concurrentLayout, { openMode: 'create-if-absent' }),
        openRepository(concurrentLayout, { openMode: 'create-if-absent' }),
      ]);
      expect(await a.store.readPublished()).toBe(await b.store.readPublished());
      expect(descriptor(concurrentLayout.repositoryDir).state).toBe('ready');
    } finally {
      await concurrentLayout.cleanup();
    }
    expect(descriptor(layout.repositoryDir).repositoryId).toBe(identity);
  });
});
