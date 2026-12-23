import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { REAL_VERSION_STORE_ACCESS, type VersionStoreAccess } from '../../src/core/evolution-system/version-store-access.js';
import {
  VersionStoreError,
  type EditWorkspace,
  type RootPublishInput,
  type VersionId,
  type VersionStore,
} from '../../src/foundation/version-store/index.js';
import { createVersionStoreWorld, type VersionStoreWorld } from '../core/evolution-system/doubles/version-store-world.js';
import { makeAudit } from '../helpers/audit.js';
import { createTrackedTempDir } from '../utils/temp.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from '../foundation/version-store/suite/helpers/time-budgets.js';

interface Subject {
  root: string;
  access: VersionStoreAccess;
  audit: AuditLog;
  world?: VersionStoreWorld;
  openStore(audit?: AuditLog, openMode?: 'existing' | 'create-if-absent'): Promise<VersionStore>;
}
async function makeSubject(kind: 'real' | 'double'): Promise<Subject> {
  const root = await createTrackedTempDir(`skill-version-contract-${kind}-`);
  const { audit } = makeAudit();
  const world = kind === 'double' ? createVersionStoreWorld() : undefined;
  const access = world?.access() ?? REAL_VERSION_STORE_ACCESS;
  return {
    root, access, audit, world,
    openStore: (override = audit, openMode = 'create-if-absent') => access.openStore({
      ownerRoot: root, libraryId: 'alpha', fsFactory: baseDir => new NodeFileSystem({ baseDir }),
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

describe.each(subjects)('VersionStore contract used by EvolutionSystem: $name', ({ make }) => {
  it('observes absence, creates a stable identity, and rejects an existing open of an absent repository', async () => {
    const s = await make();
    const inspect = () => s.access.inspectRepository({
      ownerRoot: s.root, libraryId: 'alpha', fsFactory: baseDir => new NodeFileSystem({ baseDir }),
    });
    await expect(inspect()).resolves.toEqual({ kind: 'absent' });
    await s.openStore();
    const first = await inspect();
    expect(first.kind).toBe('ready');
    await s.openStore(undefined, 'existing');
    expect(await inspect()).toEqual(first);
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);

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
    const destination = path.join(s.root, 'export');
    await store.exportVersion(published.result.version, 'content', destination);
    expect(await fs.readFile(path.join(destination, 'SKILL.md'), 'utf8')).toBe('# alpha\n');
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);

  it('returns the base for a no-change save and root publish without adding history', async () => {
    const s = await make();
    const store = await s.openStore();
    const base = await store.readPublished();
    const workspace = await store.begin({ operationId: 'no-change-begin', base });
    await expect(store.save({
      workspaceId: workspace.id, operationId: 'no-change-save', message: 'no change',
    })).resolves.toBe(base);
    await expect(store.history('content')).resolves.toEqual([]);
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);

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
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);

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
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);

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
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);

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
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);
});
