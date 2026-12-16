import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import {
  inspectVersionRepository,
  VersionStoreError,
} from '../../../../src/foundation/version-store/index.js';
import { createBarrier } from './helpers/barrier.js';
import {
  expectRawSignalFailure,
  injectGitFault,
  makeSignalFailure,
} from './helpers/fault-injection.js';
import { gitNoFsync, traceGit } from './helpers/git-trace.js';
import {
  createRepositoryLayout,
  openRepository,
  publishedRef,
  treeFact,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';

const DESCRIPTOR = '.version-store-repository.json';
const INIT_LOCK = '.version-store-init.lock';

function descriptor(repositoryDir: string): { repositoryId: string } {
  return JSON.parse(fsSync.readFileSync(path.join(repositoryDir, DESCRIPTOR), 'utf8')) as {
    repositoryId: string;
  };
}

function isGitWrite(args: readonly string[]): boolean {
  return args.includes('init') || args.includes('update-ref') ||
    (args.includes('config') && !args.includes('--get') && !args.includes('--get-regexp')) ||
    (args.includes('symbolic-ref') && args.includes('refs/version/published'));
}

describe('suite OBSERVATION: neutral four-state repository facts', () => {
  let layout: RepositoryLayout;

  beforeEach(async () => {
    layout = await createRepositoryLayout('version-suite-observation-');
  });

  afterEach(async () => {
    await layout.cleanup();
  });

  it('absent is read-only and does not create the repository root', async () => {
    fsSync.rmSync(layout.repositoryDir, { recursive: true });
    const before = treeFact(layout.root);
    const trace = traceGit();
    vi.spyOn(processExec, 'exec').mockImplementation(trace.execute);

    await expect(inspectVersionRepository({
      ownerRoot: layout.ownerRoot,
      libraryId: layout.libraryId,
      fsFactory: layout.fsFactory,
    })).resolves.toEqual({ kind: 'absent' });

    expect(trace.calls).toEqual([]);
    expect(treeFact(layout.root)).toBe(before);
    expect(fsSync.existsSync(layout.repositoryDir)).toBe(false);
  });

  it('ready returns the persisted repositoryId and preserves bytes, listing and mtimes', async () => {
    const { store } = await openRepository(layout, { openMode: 'create-if-absent' });
    const published = await store.readPublished();
    const identity = descriptor(layout.repositoryDir).repositoryId;
    fsSync.writeFileSync(path.join(layout.repositoryDir, 'ordinary.txt'), 'unchanged\n');
    const before = treeFact(layout.repositoryDir);
    const trace = traceGit();
    vi.spyOn(processExec, 'exec').mockImplementation(trace.execute);

    await expect(inspectVersionRepository({
      ownerRoot: layout.ownerRoot,
      libraryId: layout.libraryId,
      fsFactory: layout.fsFactory,
    })).resolves.toEqual({ kind: 'ready', repositoryId: identity });

    expect(publishedRef(layout.repositoryDir)).toBe(published);
    expect(trace.calls.filter(call => isGitWrite(call.args))).toEqual([]);
    expect(treeFact(layout.repositoryDir)).toBe(before);
  });

  it('incomplete initialization and its residual lock are observed without repair', async () => {
    fsSync.writeFileSync(path.join(layout.repositoryDir, DESCRIPTOR), JSON.stringify({
      schema: 1,
      repositoryId: 'interrupted-identity',
      backend: 'git',
      state: 'initializing',
      storageFormat: 1,
    }));
    fsSync.writeFileSync(path.join(layout.repositoryDir, INIT_LOCK), '4242');
    const before = treeFact(layout.repositoryDir);

    await expect(inspectVersionRepository({
      ownerRoot: layout.ownerRoot,
      libraryId: layout.libraryId,
      fsFactory: layout.fsFactory,
    })).resolves.toEqual({
      kind: 'incomplete',
      evidence: ['initializing-repository-descriptor', 'initialization-lock-present'],
    });

    expect(treeFact(layout.repositoryDir)).toBe(before);
  });

  it('incompatible foreign Git is not adopted or given ownership metadata', async () => {
    gitNoFsync(layout.repositoryDir, 'init');
    fsSync.writeFileSync(path.join(layout.repositoryDir, 'foreign.txt'), 'foreign\n');
    const before = treeFact(layout.repositoryDir);

    const result = await inspectVersionRepository({
      ownerRoot: layout.ownerRoot,
      libraryId: layout.libraryId,
      fsFactory: layout.fsFactory,
    });

    expect(result.kind).toBe('incompatible');
    if (result.kind === 'incompatible') {
      expect(result.evidence).toContain('foreign-git-repository');
    }
    expect(fsSync.existsSync(path.join(layout.repositoryDir, DESCRIPTOR))).toBe(false);
    expect(fsSync.readFileSync(path.join(layout.repositoryDir, '.git', 'config'), 'utf8'))
      .not.toContain('chestnut.versionstore');
    expect(treeFact(layout.repositoryDir)).toBe(before);
  });

  it('an injected observation failure remains observation_failed, never absent, with zero writes', async () => {
    await openRepository(layout, { openMode: 'create-if-absent' });
    const failure = makeSignalFailure('suite-observation');
    const barrier = createBarrier();
    const injected = injectGitFault(
      args => args.includes('rev-parse') && args.includes('--git-dir'),
      { cause: failure.cause },
      barrier,
    );
    vi.spyOn(processExec, 'exec').mockImplementation(injected.execute);
    const before = treeFact(layout.repositoryDir);
    const pending = inspectVersionRepository({
      ownerRoot: layout.ownerRoot,
      libraryId: layout.libraryId,
      fsFactory: layout.fsFactory,
    }).catch((error: unknown) => error);

    try {
      await barrier.waitUntilReached();
      barrier.assertReached();
    } finally {
      if (barrier.reached()) barrier.release();
    }
    const error = await pending;

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'observation_failed',
      context: { stage: 'observe', commit: { kind: 'not_applied' } },
    });
    expectRawSignalFailure(error, failure);
    expect(injected.faultHit()).toBe(true);
    expect(treeFact(layout.repositoryDir)).toBe(before);
  });
});
