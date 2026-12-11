import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { REAL_VERSION_STORE_ACCESS, type VersionStoreAccess } from '../../src/foundation/skill-system/version-store-access.js';
import {
  VersionStoreError,
  type EditWorkspace,
  type RootPublishInput,
  type VersionId,
  type VersionStore,
} from '../../src/foundation/version-store/index.js';
import { createVersionStoreWorld, type VersionStoreWorld } from '../foundation/skill-system/doubles/version-store-world.js';
import { makeAudit } from '../helpers/audit.js';
import { createTrackedTempDir } from '../utils/temp.js';

const TIMEOUT_MS = 30_000;
interface Subject {
  root: string;
  repositoryDir: string;
  workspaceParent: string;
  access: VersionStoreAccess;
  audit: AuditLog;
  world?: VersionStoreWorld;
  openStore(audit?: AuditLog, openMode?: 'existing' | 'create-if-absent'): Promise<VersionStore>;
}
async function makeSubject(kind: 'real' | 'double'): Promise<Subject> {
  const root = await createTrackedTempDir(`skill-version-contract-${kind}-`);
  const repositoryDir = path.join(root, 'repository');
  const workspaceParent = path.join(root, 'workspaces');
  const { audit } = makeAudit();
  const world = kind === 'double' ? createVersionStoreWorld() : undefined;
  const access = world?.access() ?? REAL_VERSION_STORE_ACCESS;
  return {
    root, repositoryDir, workspaceParent, access, audit, world,
    openStore: (override = audit, openMode = 'create-if-absent') => access.openStore({
      repositoryDir, workspaceParent, fs: new NodeFileSystem({ baseDir: repositoryDir }),
      audit: override, openMode,
    }),
  };
}
async function saveText(
  store: VersionStore,
  operationId: string,
  body: string,
  base?: VersionId,
): Promise<{ workspace: EditWorkspace; candidate: VersionId }> {
  const baseVersion = base ?? await store.readPublished();
  const workspace = await store.begin({ operationId: `${operationId}-begin`, base: baseVersion });
  const file = path.join(workspace.path, 'content', 'SKILL.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body);
  const candidate = await store.save({
    workspaceId: workspace.id, operationId: `${operationId}-save`, message: `save ${operationId}`,
  });
  return { workspace, candidate };
}
function publishInput(operationId: string, candidate: VersionId, expected: VersionId, metadata = `metadata ${operationId}`): RootPublishInput {
  return { operationId: `${operationId}-publish`, candidate, expected, metadata };
}
async function publishText(store: VersionStore, operationId: string, body: string) {
  const expected = await store.readPublished();
  const saved = await saveText(store, operationId, body, expected);
  const input = publishInput(operationId, saved.candidate, expected);
  const result = await store.publishRoot(input);
  return { ...saved, expected, input, result };
}
function caught(error: unknown): VersionStoreError {
  expect(error).toBeInstanceOf(VersionStoreError);
  return error as VersionStoreError;
}

const subjects = [
  { name: 'real', make: () => makeSubject('real') },
  { name: 'double', make: () => makeSubject('double') },
] as const;

describe.each(subjects)('VersionStore contract used by SkillSystem: $name', ({ make }) => {
  it('observes absence, creates a stable identity, and rejects an existing open of an absent repository', async () => {
    const s = await make();
    const inspect = () => s.access.inspectRepository({
      repositoryDir: s.repositoryDir, fs: new NodeFileSystem({ baseDir: s.repositoryDir }),
    });
    await expect(inspect()).resolves.toEqual({ kind: 'absent' });
    const absent = caught(await s.openStore(undefined, 'existing').catch((error: unknown) => error));
    expect(absent.kind).toBe('repository_absent');
    await s.openStore();
    const first = await inspect();
    expect(first.kind).toBe('ready');
    await s.openStore(undefined, 'existing');
    expect(await inspect()).toEqual(first);
  }, TIMEOUT_MS);

  it('runs begin/save/root publish and exposes the published content and attribution', async () => {
    const s = await make();
    const store = await s.openStore();
    const published = await publishText(store, 'main', '# alpha\n');
    expect(published.result.kind).toBe('published');
    if (published.result.kind !== 'published') throw new Error('expected published result');
    expect(published.result.version).not.toBe(published.candidate);
    await expect(store.readPublished()).resolves.toBe(published.result.version);
    await expect(store.history('content')).resolves.toMatchObject([
      { version: published.result.version, operationId: published.input.operationId },
    ]);
    expect(await store.listPrefixes(published.result.version)).toEqual(['content']);
    expect(await store.pathRevision(published.result.version, 'content')).not.toBeNull();
    const destination = path.join(s.root, 'export');
    await store.exportVersion(published.result.version, 'content', destination);
    expect(await fs.readFile(path.join(destination, 'SKILL.md'), 'utf8')).toBe('# alpha\n');
  }, TIMEOUT_MS);

  it('returns the base for a no-change save and root publish without adding history', async () => {
    const s = await make();
    const store = await s.openStore();
    const base = await store.readPublished();
    const workspace = await store.begin({ operationId: 'no-change-begin', base });
    await expect(store.save({
      workspaceId: workspace.id, operationId: 'no-change-save', message: 'no change',
    })).resolves.toBe(base);
    await expect(store.publishRoot({
      operationId: 'no-change-publish', candidate: base, expected: base, metadata: 'no change',
    })).resolves.toEqual({ kind: 'published', version: base });
    await expect(store.history('content')).resolves.toEqual([]);
  }, TIMEOUT_MS);

  it('rejects a stale candidate whose parent is not the expected latest generation', async () => {
    const s = await make();
    const store = await s.openStore();
    const base = await store.readPublished();
    const stale = await saveText(store, 'stale', '# stale\n', base);
    const latest = await publishText(store, 'latest', '# latest\n');
    expect(latest.result.kind).toBe('published');
    if (latest.result.kind !== 'published') throw new Error('expected latest publication');
    const error = caught(await store.publishRoot(
      publishInput('stale', stale.candidate, latest.result.version),
    ).catch((value: unknown) => value));
    expect(error.kind).toBe('invalid_argument');
    await expect(store.readPublished()).resolves.toBe(latest.result.version);
  }, TIMEOUT_MS);

  it('returns a conflict with the current head and retained candidate', async () => {
    const s = await make();
    const store = await s.openStore();
    const base = await store.readPublished();
    const first = await saveText(store, 'first', '# first\n', base);
    const second = await saveText(store, 'second', '# second\n', base);
    const won = await store.publishRoot(publishInput('first', first.candidate, base));
    expect(won.kind).toBe('published');
    if (won.kind !== 'published') throw new Error('expected first publication');
    await expect(store.publishRoot(publishInput('second', second.candidate, base))).resolves.toEqual({
      kind: 'conflict', current: won.version, retainedCandidate: second.candidate,
    });
  }, TIMEOUT_MS);

  it('replays root publish exactly and rejects metadata drift or cross-kind operation reuse', async () => {
    const s = await make();
    const store = await s.openStore();
    const published = await publishText(store, 'idempotent', '# stable\n');
    const before = await store.history('content');
    await expect(store.publishRoot(published.input)).resolves.toEqual(published.result);
    await expect(store.history('content')).resolves.toEqual(before);
    const drift = caught(await store.publishRoot({ ...published.input, metadata: 'drifted' })
      .catch((error: unknown) => error));
    expect(drift.kind).toBe('invalid_argument');
    const crossKind = caught(await store.publishRoot({
      ...published.input, operationId: 'idempotent-begin',
    }).catch((error: unknown) => error));
    expect(crossKind.kind).toBe('invalid_argument');
  }, TIMEOUT_MS);

  it('reports workspace, save, root publish and unknown operation facts', async () => {
    const s = await make();
    const store = await s.openStore();
    const published = await publishText(store, 'observation', '# observed\n');
    await expect(store.inspectOperation('observation-begin')).resolves.toEqual({
      kind: 'workspace', operationId: 'observation-begin', workspaceId: published.workspace.id,
      path: published.workspace.path, base: published.expected,
    });
    await expect(store.inspectOperation('observation-save')).resolves.toEqual({
      kind: 'save', operationId: 'observation-save', status: 'completed',
      workspaceId: published.workspace.id, version: published.candidate,
    });
    await expect(store.inspectOperation('observation-publish')).resolves.toEqual({
      kind: 'root_publish', operationId: 'observation-publish', status: 'completed',
      result: published.result, metadata: published.input.metadata,
    });
    await expect(store.inspectOperation('never-seen')).resolves.toEqual({
      kind: 'unknown', operationId: 'never-seen',
    });
  }, TIMEOUT_MS);

  it('exposes an applied commit when the publish receipt fails, then replays without another version', async () => {
    const s = await make();
    const initial = await s.openStore();
    const expected = await initial.readPublished();
    const saved = await saveText(initial, 'receipt', '# applied\n', expected);
    const input = publishInput('receipt', saved.candidate, expected);
    let fired = false;
    const failingAudit: AuditLog = {
      ...s.audit,
      write(type, ...columns) {
        s.audit.write(type, ...columns);
        if (!fired && type === 'snapshot_version_published') {
          fired = true;
          throw new Error('injected publish receipt failure after apply');
        }
      },
    };
    if (s.world !== undefined) {
      s.world.faults.failAfterApply('publishRoot', applied => new VersionStoreError(
        'backend_failure', 'injected publish receipt failure after apply', {
          context: {
            stage: 'publish_receipt', operationId: input.operationId, evidence: [],
            commit: { kind: 'applied', version: applied.version },
          },
        },
      ));
    }
    const faulty = await s.openStore(failingAudit);
    const error = caught(await faulty.publishRoot(input).catch((value: unknown) => value));
    expect(error.context.commit.kind).toBe('applied');
    if (error.context.commit.kind !== 'applied') throw new Error('expected an applied commit fact');
    if (s.world !== undefined) s.world.assertNoPendingFaults();
    const observer = await s.openStore();
    await expect(observer.readPublished()).resolves.toBe(error.context.commit.version);
    await expect(observer.inspectOperation(input.operationId)).resolves.toMatchObject({
      kind: 'root_publish', status: 'completed',
    });
    const history = await observer.history('content');
    await expect(observer.publishRoot(input)).resolves.toEqual({
      kind: 'published', version: error.context.commit.version,
    });
    await expect(observer.history('content')).resolves.toEqual(history);
  }, TIMEOUT_MS);

  it('opens a preserved rename as a zero-write archive with identical read facts', async () => {
    const s = await make();
    const store = await s.openStore();
    const published = await publishText(store, 'archive', '# archived\n');
    if (published.result.kind !== 'published') throw new Error('expected archive publication');
    const before = {
      published: await store.readPublished(),
      revision: await store.pathRevision(published.result.version, 'content'),
      prefixes: await store.listPrefixes(published.result.version),
      history: await store.history('content'),
      operation: await store.inspectOperation(published.input.operationId),
    };
    const archiveDir = path.join(s.root, 'repository-archive');
    await fs.rename(s.repositoryDir, archiveDir);
    const scratchDir = path.join(s.root, 'scratch');
    await fs.mkdir(scratchDir);
    const archive = await s.access.openArchive({
      repositoryDir: archiveDir,
      originalRepositoryDir: s.repositoryDir,
      scratchDir,
      fs: new NodeFileSystem({ baseDir: archiveDir }),
      audit: s.audit,
    });
    await expect(archive.readPublished()).resolves.toEqual(before.published);
    await expect(archive.pathRevision(before.published, 'content')).resolves.toEqual(before.revision);
    await expect(archive.listPrefixes(before.published)).resolves.toEqual(before.prefixes);
    await expect(archive.history('content')).resolves.toEqual(before.history);
    await expect(archive.inspectOperation(published.input.operationId)).resolves.toEqual(before.operation);
    expect('begin' in archive).toBe(false);
    expect('save' in archive).toBe(false);
    expect('publishRoot' in archive).toBe(false);
    const destination = path.join(s.root, 'archive-export');
    await archive.exportVersion(before.published, 'content', destination);
    expect(await fs.readFile(path.join(destination, 'SKILL.md'), 'utf8')).toBe('# archived\n');
    await expect(s.access.inspectRepository({
      repositoryDir: archiveDir, fs: new NodeFileSystem({ baseDir: archiveDir }),
    })).resolves.toMatchObject({ kind: 'ready' });
  }, TIMEOUT_MS);

  it('rejects export of an absent prefix with the public not-found error', async () => {
    const s = await make();
    const store = await s.openStore();
    const published = await publishText(store, 'missing-prefix', '# content\n');
    if (published.result.kind !== 'published') throw new Error('expected publication');
    const error = caught(await store.exportVersion(
      published.result.version, 'absent', path.join(s.root, 'absent-export'),
    ).catch((value: unknown) => value));
    expect(error.kind).toBe('not_found');
  }, TIMEOUT_MS);
});
