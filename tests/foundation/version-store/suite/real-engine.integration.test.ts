import { afterEach, describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../../src/foundation/fs/node-fs.js';
import {
  inspectVersionStore,
  openReadonlyVersionEngine,
  openVersionEngine,
  type VersionEngine,
} from '../../../../src/foundation/version-engine/index.js';
import {
  createVersionStore,
  deleteVersionStoreLibrary,
  inspectVersionRepository,
  type VersionEngineProvider,
} from '../../../../src/foundation/version-store/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../../utils/temp.js';
import { createRealAudit, type RealAuditHarness } from './helpers/repository-fixture.js';
import { expectBytes, writeFiles } from './helpers/workspace-fixture.js';

const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
const realProvider: VersionEngineProvider = {
  inspectVersionStore,
  openVersionEngine,
  openReadonlyVersionEngine,
};

interface RealLayout {
  root: string;
  repositoryDir: string;
  storeDir: string;
  workspaceParent: string;
  audit: RealAuditHarness;
}

const layouts: RealLayout[] = [];
async function makeLayout(prefix: string): Promise<RealLayout> {
  const root = await createTrackedTempDir(prefix);
  const repositoryDir = path.join(root, 'version-store', 'library');
  const layout: RealLayout = {
    root,
    repositoryDir,
    storeDir: path.join(repositoryDir, 'store'),
    workspaceParent: path.join(repositoryDir, 'workspaces'),
    audit: createRealAudit(root, 'real'),
  };
  layouts.push(layout);
  return layout;
}

afterEach(async () => {
  for (const layout of layouts.splice(0).reverse()) {
    layout.audit.dispose();
    await cleanupTempDir(layout.root);
  }
});

function open(layout: RealLayout, openMode: 'existing' | 'create-if-absent' = 'existing', engineProvider?: VersionEngineProvider) {
  return createVersionStore({
    ownerRoot: layout.root,
    libraryId: 'library',
    fsFactory,
    audit: layout.audit.audit,
    openMode,
    ...(engineProvider === undefined ? {} : { engineProvider }),
  });
}

function inspect(layout: RealLayout) {
  return inspectVersionRepository({
    ownerRoot: layout.root,
    libraryId: 'library',
    fsFactory,
  });
}

describe('VersionStore real L1 physical integration closure', () => {
  // @verifies VersionStore-FIXED-READ-AND-EXPORT
  // @verifies VersionStore-EXPORT-SUBTREE
  // @verifies VersionStore-PUBLICATION-HISTORY
  // @verifies VersionStore-OPERATION-OBSERVATION
  // @verifies VersionStore-AUDIT-AND-REAL-ENGINE
  it('closes the complete lifecycle with fixed bytes, operation facts and real audit events', async () => {
    const layout = await makeLayout('vs-real-lifecycle-');
    await expect(inspect(layout)).resolves.toEqual({ kind: 'absent' });
    const store = await open(layout, 'create-if-absent');
    await expect(inspect(layout)).resolves.toMatchObject({ kind: 'ready' });
    const base = await store.readPublished();
    const beginInput = { operationId: 'real-life-begin', base };
    const workspace = await store.begin(beginInput);
    const binary = Buffer.from([0, 1, 0xfe, 0xff, 10]);
    writeFiles(workspace.path, {
      'skills/a/SKILL.md': 'real lifecycle\n',
      'skills/a/nested/data.bin': binary,
      'skills/b/other.txt': 'other root\n',
    });
    const saveInput = { workspaceId: workspace.id, operationId: 'real-life-save', message: 'real lifecycle save' };
    const candidate = await store.save(saveInput);
    const publishInput = {
      operationId: 'real-life-publish', candidate, expected: base, metadata: 'real metadata\n原文',
    } as const;
    const published = await store.publish(publishInput);
    expect(published.kind).toBe('published');
    if (published.kind !== 'published') throw new Error('real publish required');

    const reopened = await open(layout);
    expect(await reopened.readPublished()).toBe(published.version);
    expectBytes(await reopened.readFiles(published.version, [
      'skills/a/SKILL.md', 'skills/a/nested/data.bin', 'skills/b/other.txt',
    ]), {
      'skills/a/SKILL.md': 'real lifecycle\n',
      'skills/a/nested/data.bin': Array.from(binary),
      'skills/b/other.txt': 'other root\n',
    });
    const destination = path.join(layout.root, 'real-export');
    await reopened.exportVersion(published.version, 'skills/a', destination);
    expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe('real lifecycle\n');
    expect(fsSync.readFileSync(path.join(destination, 'nested/data.bin'))).toEqual(binary);
    expect(await reopened.history()).toEqual([
      { version: published.version, operationId: publishInput.operationId, committedAt: expect.any(String) },
    ]);
    await expect(reopened.inspectOperation(beginInput.operationId)).resolves.toEqual({
      kind: 'workspace', operationId: beginInput.operationId, workspaceId: workspace.id,
      path: workspace.path, base,
    });
    await expect(reopened.inspectOperation(saveInput.operationId)).resolves.toEqual({
      kind: 'save', operationId: saveInput.operationId, status: 'completed',
      workspaceId: workspace.id, version: candidate,
    });
    await expect(reopened.inspectOperation(publishInput.operationId)).resolves.toEqual({
      kind: 'publish', operationId: publishInput.operationId, status: 'completed',
      result: published, metadata: publishInput.metadata,
    });
    const eventTypes = (await layout.audit.readEvents()).map(([type]) => type);
    expect(eventTypes).toEqual(expect.arrayContaining([
      'snapshot_version_workspace_began', 'snapshot_version_saved',
      'snapshot_version_published', 'snapshot_version_exported',
    ]));
  });

  // @verifies VersionStore-OPEN-LIBRARY
  it('coordinates two real create-if-absent callers into one initialized library', async () => {
    const layout = await makeLayout('vs-real-init-');
    const [first, second] = await Promise.all([
      open(layout, 'create-if-absent'),
      open(layout, 'create-if-absent'),
    ]);
    expect(await first.readPublished()).toBe(await second.readPublished());
    const observed = await inspect(layout);
    expect(observed.kind).toBe('ready');
    expect(fsSync.existsSync(path.join(layout.repositoryDir, '.init.lock'))).toBe(false);
    const firstCandidate = await first.save({
      workspaceId: (await first.begin({ operationId: 'real-init-a-begin', base: await first.readPublished() })).id,
      operationId: 'real-init-a-save', message: 'first writer',
    });
    expect(firstCandidate).toMatch(/^cand-/);
    expect(await second.readPublished()).toBe(await first.readPublished());
  });

  // @verifies VersionStore-ROOT-PUBLICATION-CAS
  // @verifies VersionStore-CANDIDATE-RETENTION
  it('enforces real concurrent publish CAS and retains the conflict candidate through maintain', async () => {
    const layout = await makeLayout('vs-real-cas-');
    const first = await open(layout, 'create-if-absent');
    const second = await open(layout);
    const base = await first.readPublished();
    const workspaceA = await first.begin({ operationId: 'real-cas-a-begin', base });
    const workspaceB = await second.begin({ operationId: 'real-cas-b-begin', base });
    writeFiles(workspaceA.path, { 'skills/a/SKILL.md': 'writer A\n' });
    writeFiles(workspaceB.path, { 'skills/a/SKILL.md': 'writer B\n' });
    const candidateA = await first.save({ workspaceId: workspaceA.id, operationId: 'real-cas-a-save', message: 'A' });
    const candidateB = await second.save({ workspaceId: workspaceB.id, operationId: 'real-cas-b-save', message: 'B' });
    const [resultA, resultB] = await Promise.all([
      first.publish({ operationId: 'real-cas-a-publish', candidate: candidateA, expected: base, metadata: 'A' }),
      second.publish({ operationId: 'real-cas-b-publish', candidate: candidateB, expected: base, metadata: 'B' }),
    ]);
    const published = [resultA, resultB].filter(result => result.kind === 'published');
    const conflicts = [resultA, resultB].filter(result => result.kind === 'conflict');
    expect(published).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    const winner = published[0];
    const conflict = conflicts[0];
    if (winner?.kind !== 'published' || conflict?.kind !== 'conflict') {
      throw new Error('exactly one winner and one conflict required');
    }
    expect(conflict.current).toBe(winner.version);
    expect(conflict.retainedCandidate).toBe(resultA.kind === 'conflict' ? candidateA : candidateB);
    const retained = conflict.retainedCandidate;
    const engine = await openVersionEngine({
      storeDir: layout.storeDir,
      fs: fsFactory(layout.root),
      mode: 'existing',
    });
    expect((await engine.maintain()).kind).toBe('completed');
    expectBytes(await first.readFiles(retained, ['skills/a/SKILL.md']), {
      'skills/a/SKILL.md': retained === candidateA ? 'writer A\n' : 'writer B\n',
    });
    const destination = path.join(layout.root, 'real-conflict-export');
    await second.exportVersion(retained, 'skills/a', destination);
    expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'), 'utf8'))
      .toBe(retained === candidateA ? 'writer A\n' : 'writer B\n');
    expect(await first.readPublished()).toBe(winner.version);
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('replays the exact applied version after a real post-CAS receipt failure', async () => {
    const layout = await makeLayout('vs-real-recovery-');
    const setup = await open(layout, 'create-if-absent');
    const base = await setup.readPublished();
    const workspace = await setup.begin({ operationId: 'real-recovery-begin', base });
    writeFiles(workspace.path, { 'skills/a/SKILL.md': 'recover once\n' });
    const candidate = await setup.save({
      workspaceId: workspace.id, operationId: 'real-recovery-save', message: 'recover once',
    });
    const input = {
      operationId: 'real-recovery-publish', candidate, expected: base, metadata: 'recovery metadata',
    } as const;
    const cause = new Error('injected post-CAS receipt failure');
    let hits = 0;
    const faultProvider: VersionEngineProvider = {
      ...realProvider,
      openVersionEngine: async options => {
        const engine: VersionEngine = await realProvider.openVersionEngine(options);
        return new Proxy(engine, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver) as unknown;
            if (property !== 'compareAndSwapSlot' || typeof value !== 'function') {
              return typeof value === 'function' ? value.bind(target) : value;
            }
            return async (casInput: Parameters<VersionEngine['compareAndSwapSlot']>[0]) => {
              const result = await target.compareAndSwapSlot(casInput);
              const payload = new TextDecoder().decode(casInput.nextPayload);
              if (hits === 0 && casInput.slot === `op:${input.operationId}` && payload.includes('"status":"completed"')) {
                hits++;
                throw cause;
              }
              return result;
            };
          },
        });
      },
    };
    const interrupted = await open(layout, 'existing', faultProvider);
    const error = await interrupted.publish(input).catch((caught: unknown) => caught);
    const applied = await setup.readPublished();
    expect(applied).not.toBe(base);
    expect(hits).toBe(1);
    expect(error).toMatchObject({
      kind: 'engine_failure', cause,
      context: { stage: 'publish_receipt', operationId: input.operationId, commit: { kind: 'applied', version: applied } },
    });
    const historyBefore = await setup.history();
    const recovering = await open(layout);
    await expect(recovering.publish(input)).resolves.toEqual({ kind: 'published', version: applied });
    expect(await recovering.readPublished()).toBe(applied);
    expect(await recovering.history()).toEqual(historyBefore);
    expectBytes(await recovering.readFiles(applied, ['skills/a/SKILL.md']), {
      'skills/a/SKILL.md': 'recover once\n',
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('deletes the real library, its L1 store and all ordinary workspaces', async () => {
    const layout = await makeLayout('vs-real-delete-');
    const store = await open(layout, 'create-if-absent');
    const base = await store.readPublished();
    const workspace = await store.begin({ operationId: 'real-delete-begin', base });
    writeFiles(workspace.path, { 'skills/a/SKILL.md': 'delete me\n' });
    const candidate = await store.save({ workspaceId: workspace.id, operationId: 'real-delete-save', message: 'delete me' });
    const published = await store.publish({
      operationId: 'real-delete-publish', candidate, expected: base, metadata: 'delete me',
    });
    expect(published.kind).toBe('published');
    expect(fsSync.existsSync(layout.storeDir)).toBe(true);
    expect(fsSync.existsSync(workspace.path)).toBe(true);
    await deleteVersionStoreLibrary({
      ownerRoot: layout.root,
      libraryId: 'library',
      fsFactory,
      audit: layout.audit.audit,
    });
    expect(fsSync.existsSync(layout.repositoryDir)).toBe(false);
    expect(fsSync.existsSync(layout.storeDir)).toBe(false);
    expect(fsSync.existsSync(layout.workspaceParent)).toBe(false);
    expect(fsSync.existsSync(path.join(layout.root, 'version-store', '.deleting', 'library'))).toBe(false);
    await expect(inspect(layout)).resolves.toEqual({ kind: 'absent' });
    expect((await layout.audit.readEvents()).filter(([type]) => type === 'directory_version_library_deleted'))
      .toEqual([['directory_version_library_deleted', 'library=library']]);
  });
});
