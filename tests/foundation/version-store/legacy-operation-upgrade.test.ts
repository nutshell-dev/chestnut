import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { exec as realExec } from '../../../src/foundation/process-exec/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import type { VersionStore } from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import {
  convertOperationsToLegacyFixture,
  corruptLegacySave,
  importOneLegacyFact,
  readOperationFact,
  replaceOperationFact,
  versionGit,
} from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

describe.skipIf(!gitAvailable)('Phase 2319 F legacy operation upgrade', () => {
  let tmpDir: string;
  beforeEach(async () => { tmpDir = await createTrackedTempDir('version-legacy-upgrade-'); });
  afterEach(async () => { await cleanupTempDir(tmpDir); });

  const repositoryDir = () => path.join(tmpDir, 'repo');
  const workspaceParent = () => path.join(tmpDir, 'workspaces');
  async function makeStore(): Promise<VersionStore> {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    const { audit } = makeAudit();
    return createGitVersionStore({
      repositoryDir: repositoryDir(), workspaceParent: workspaceParent(),
      fs: new NodeFileSystem({ baseDir: repositoryDir() }), audit, openMode: 'create-if-absent',
    }, realExec);
  }
  function descriptor(): Record<string, unknown> {
    return JSON.parse(fsSync.readFileSync(path.join(repositoryDir(), '.version-store-repository.json'), 'utf8'));
  }

  async function completedFacts() {
    const store = await makeStore();
    const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'legacy-begin', base });
    fsSync.mkdirSync(path.join(ws.path, 'skills/a'), { recursive: true });
    fsSync.writeFileSync(path.join(ws.path, 'skills/a/SKILL.md'), 'legacy');
    const version = await store.save({ workspaceId: ws.id, operationId: 'legacy-save', message: 'legacy message' });
    const published = await store.publish({
      operationId: 'legacy-publish', candidate: version, prefix: 'skills/a',
      expectedPathRevision: null, metadata: 'legacy metadata',
    });
    expect(published.kind).toBe('published');
    return { store, ws, version, published };
  }

  it('upgrades a repository with no legacy records to format 2', async () => {
    await makeStore();
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 2 });
  });

  it('imports old save without status and publish without metadata, retaining legacy evidence', async () => {
    const facts = await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir(), { saveWithoutStatus: true, publishWithoutMetadata: true });
    const reopened = await makeStore();
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 2 });
    expect(await reopened.inspectOperation('legacy-save')).toEqual({
      kind: 'save', operationId: 'legacy-save', status: 'completed',
      workspaceId: facts.ws.id, version: facts.version,
    });
    const publish = await reopened.inspectOperation('legacy-publish');
    expect(publish.kind).toBe('publish');
    expect(publish.kind === 'publish' && publish.metadata).toBe(null);
    expect(publish.kind === 'publish' && publish.result).toEqual(facts.published);
    expect(fsSync.existsSync(path.join(repositoryDir(), '.git', 'version-store', 'saves', facts.ws.id))).toBe(true);
    expect(fsSync.existsSync(path.join(repositoryDir(), '.git', 'version-store', 'publishes'))).toBe(true);
  });

  it('imports prepared save and publish phases without inventing completion', async () => {
    await completedFacts();
    const save = await readOperationFact(repositoryDir(), 'legacy-save');
    if (save.record.kind !== 'save') throw new Error('save fixture expected');
    await replaceOperationFact(repositoryDir(), save, {
      ...save.record,
      data: {
        ...save.record.data, status: 'prepared', candidate: undefined, version: undefined, noChange: undefined,
      },
    });
    const publish = await readOperationFact(repositoryDir(), 'legacy-publish');
    if (publish.record.kind !== 'publish') throw new Error('publish fixture expected');
    await replaceOperationFact(repositoryDir(), publish, {
      ...publish.record,
      data: { ...publish.record.data, status: 'prepared', attempts: [], result: undefined },
    });
    convertOperationsToLegacyFixture(repositoryDir());
    const reopened = await makeStore();
    expect(await reopened.inspectOperation('legacy-save')).toMatchObject({
      kind: 'save', status: 'prepared', version: null,
    });
    expect(await reopened.inspectOperation('legacy-publish')).toMatchObject({
      kind: 'publish', status: 'prepared',
    });
  });

  it('resumes a create-only import interrupted before the format switch', async () => {
    await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir());
    await importOneLegacyFact(repositoryDir());
    expect(descriptor().storageFormat).toBe(1);
    const before = versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/operations/')
      .split('\n').filter(Boolean);
    expect(before).toHaveLength(1);
    const reopened = await makeStore();
    expect(descriptor().storageFormat).toBe(2);
    expect((await reopened.inspectOperation('legacy-save')).kind).toBe('save');
    const after = versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/operations/')
      .split('\n').filter(Boolean);
    expect(after).toHaveLength(3);
  });

  it('corrupt legacy JSON fails before import or format switching', async () => {
    await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir());
    const corrupt = corruptLegacySave(repositoryDir());
    await expect(makeStore()).rejects.toMatchObject({ kind: 'repo_init_failed' });
    expect(descriptor().storageFormat).toBe(1);
    expect(versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/operations/')).toBe('');
    expect(fsSync.existsSync(corrupt)).toBe(true);
  });

  it('cross-kind operationId collision is not resolved by choosing either record', async () => {
    const facts = await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir());
    const saveDir = path.join(repositoryDir(), '.git', 'version-store', 'saves', facts.ws.id);
    const oldName = fsSync.readdirSync(saveDir)[0];
    const oldPath = path.join(saveDir, oldName);
    const save = JSON.parse(fsSync.readFileSync(oldPath, 'utf8')) as Record<string, unknown>;
    save.operationId = 'legacy-begin';
    const collisionName = `${createHash('sha256').update(`save:${facts.ws.id}:legacy-begin`).digest('hex')}.json`;
    fsSync.renameSync(oldPath, path.join(saveDir, collisionName));
    fsSync.writeFileSync(path.join(saveDir, collisionName), JSON.stringify(save));
    await expect(makeStore()).rejects.toMatchObject({ kind: 'repo_init_failed' });
    expect(descriptor().storageFormat).toBe(1);
    expect(versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/operations/')).toBe('');
  });
});
