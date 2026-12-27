import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectVersionRepository, VersionStoreError } from '../../../../src/foundation/version-store/index.js';
import { createRepositoryLayout, openRepository, treeFact, type RepositoryLayout } from './helpers/repository-fixture.js';

const DESCRIPTOR = '.version-store-repository.json';
const INIT_LOCK = '.init.lock';

function descriptor(repositoryDir: string): { repositoryId: string } {
  return JSON.parse(fsSync.readFileSync(path.join(repositoryDir, DESCRIPTOR), 'utf8')) as { repositoryId: string };
}

describe('OBSERVATION: neutral four-state repository facts', () => {
  let layout: RepositoryLayout;
  beforeEach(async () => {
    layout = await createRepositoryLayout('version-suite-observation-');
  });
  afterEach(async () => {
    await layout.cleanup();
  });

  function inspect(engineProvider = layout.engineProvider) {
    return inspectVersionRepository({
      ownerRoot: layout.ownerRoot,
      libraryId: layout.libraryId,
      fsFactory: layout.fsFactory,
      engineProvider,
    });
  }

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('absent is read-only and does not create the repository root', async () => {
    fsSync.rmSync(layout.repositoryDir, { recursive: true });
    const before = treeFact(layout.root);
    await expect(inspect()).resolves.toEqual({ kind: 'absent' });
    expect(treeFact(layout.root)).toBe(before);
    expect(fsSync.existsSync(layout.repositoryDir)).toBe(false);
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('ready returns the persisted repositoryId without changing bytes, listing or mtimes', async () => {
    const { store } = await openRepository(layout, { openMode: 'create-if-absent' });
    expect(await store.readPublished()).toBeTruthy();
    const identity = descriptor(layout.repositoryDir).repositoryId;
    const before = treeFact(layout.repositoryDir);
    await expect(inspect()).resolves.toEqual({ kind: 'ready', repositoryId: identity });
    expect(treeFact(layout.repositoryDir)).toBe(before);
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('incomplete initialization and its residual lock are observed without repair', async () => {
    fsSync.writeFileSync(path.join(layout.repositoryDir, DESCRIPTOR), JSON.stringify({
      schema: 1,
      repositoryId: 'interrupted-identity',
      backend: 'version-engine',
      state: 'initializing',
    }));
    fsSync.writeFileSync(path.join(layout.repositoryDir, INIT_LOCK), '4242');
    const before = treeFact(layout.repositoryDir);
    await expect(inspect()).resolves.toEqual({
      kind: 'incomplete',
      evidence: ['initializing-library-descriptor', 'initialization-lock-present'],
    });
    expect(treeFact(layout.repositoryDir)).toBe(before);
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('treats an atomic descriptor temporary file as transient only while initialization is locked', async () => {
    const temporary = path.join(layout.repositoryDir, '.tmp_descriptor-write');
    const lock = path.join(layout.repositoryDir, INIT_LOCK);
    fsSync.writeFileSync(lock, '4242');
    fsSync.writeFileSync(temporary, 'partial');
    const before = treeFact(layout.repositoryDir);
    await expect(inspect()).resolves.toEqual({
      kind: 'incomplete',
      evidence: ['initialization-atomic-write-in-progress', 'initialization-lock-present'],
    });
    expect(treeFact(layout.repositoryDir)).toBe(before);
    fsSync.rmSync(lock);
    const unlockedBefore = treeFact(layout.repositoryDir);
    await expect(inspect()).resolves.toEqual({
      kind: 'incompatible',
      reason: 'library contains foreign entries',
      evidence: ['.tmp_descriptor-write'],
    });
    expect(treeFact(layout.repositoryDir)).toBe(unlockedBefore);
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('incompatible foreign content is not adopted or given ownership metadata', async () => {
    fsSync.writeFileSync(path.join(layout.repositoryDir, 'foreign.txt'), 'foreign\n');
    const before = treeFact(layout.repositoryDir);
    const result = await inspect();
    expect(result).toEqual({
      kind: 'incompatible',
      reason: 'library contains foreign entries',
      evidence: ['foreign.txt'],
    });
    expect(fsSync.existsSync(path.join(layout.repositoryDir, DESCRIPTOR))).toBe(false);
    expect(treeFact(layout.repositoryDir)).toBe(before);
  });

  // @verifies VersionStore-INSPECT-AND-OPEN
  it('an injected observation failure stays loud, never absent, with zero writes', async () => {
    await openRepository(layout, { openMode: 'create-if-absent' });
    const cause = new Error('injected L1 inspection failure');
    let hits = 0;
    const before = treeFact(layout.repositoryDir);
    const error = await inspect({
      ...layout.engineProvider,
      inspectVersionStore: async () => { hits++; throw cause; },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'engine_failure', cause,
      context: { stage: 'observe', commit: { kind: 'not_applied' } },
    });
    expect(hits).toBe(1);
    expect(treeFact(layout.repositoryDir)).toBe(before);
  });
});
