import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import * as processExec from '../../../src/foundation/process-exec/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { operationRef } from '../../../src/foundation/version-store/operation-journal.js';
import type { OperationRecord } from '../../../src/foundation/version-store/operation-records.js';
import {
  inspectVersionRepository,
  VersionStoreError,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { VERSION_STORE_AUDIT_EVENTS } from '../../../src/foundation/version-store/audit-events.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import {
  convertOperationsToLegacyFixture,
  corruptLegacySave,
  importOneLegacyFact,
  readOperationFact,
  replaceOperationFact,
  decodeRefCommands,
  versionGit,
  deterministicGate,
  expectRawSignalFailure,
  injectGitFaultOnce,
  makeSignalFailure,
} from './operation-test-helper.js';

const realExec = processExec.exec;
type Exec = typeof realExec;

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

function treeFact(root: string): string {
  const lines: string[] = [];
  function visit(abs: string, rel: string): void {
    const stat = fsSync.lstatSync(abs);
    if (stat.isDirectory()) {
      lines.push(`d:${rel}:${stat.mtimeMs}`);
      for (const name of fsSync.readdirSync(abs).sort()) visit(path.join(abs, name), `${rel}/${name}`);
    } else if (stat.isSymbolicLink()) {
      lines.push(`l:${rel}:${stat.mtimeMs}:${fsSync.readlinkSync(abs)}`);
    } else {
      lines.push(`f:${rel}:${stat.mtimeMs}:${createHash('sha256').update(fsSync.readFileSync(abs)).digest('hex')}`);
    }
  }
  visit(root, '.');
  return lines.join('\n');
}

function nestedCauses(error: unknown): unknown[] {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return [error];
  const cause = (error as { cause?: unknown }).cause;
  return [
    error,
    ...(error instanceof AggregateError ? error.errors.flatMap(nestedCauses) : []),
    ...(cause === undefined ? [] : nestedCauses(cause)),
  ];
}

describe.skipIf(!gitAvailable)('Phase 2319 F legacy operation upgrade', () => {
  let tmpDir: string;
  beforeEach(async () => { tmpDir = await createTrackedTempDir('version-legacy-upgrade-'); });
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tmpDir);
  });

  const repositoryDir = () => path.join(tmpDir, 'repo');
  const workspaceParent = () => path.join(tmpDir, 'workspaces');
  async function makeStore(exec: Exec = realExec, audit = makeAudit().audit, fs?: FileSystem): Promise<VersionStore> {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    return createGitVersionStore({
      repositoryDir: repositoryDir(), workspaceParent: workspaceParent(),
      fs: fs ?? new NodeFileSystem({ baseDir: repositoryDir() }), audit, openMode: 'create-if-absent',
    }, exec);
  }
  function descriptor(): Record<string, unknown> {
    return JSON.parse(fsSync.readFileSync(path.join(repositoryDir(), '.version-store-repository.json'), 'utf8'));
  }

  function beginWorkspaceId(operationId: string): string {
    return `ws-${createHash('sha256').update(`begin:${operationId}`).digest('hex').slice(0, 24)}`;
  }

  function cloneReadyBegin(template: OperationRecord, operationId: string): OperationRecord {
    if (template.kind !== 'begin' || template.state !== 'ready') throw new Error('ready begin template expected');
    const workspaceId = beginWorkspaceId(operationId);
    return {
      ...template, operationId, input: { ...template.input, operationId },
      data: {
        ...template.data, operationId, workspaceId,
        branch: `refs/version/workspaces/${workspaceId}`,
        path: path.join(workspaceParent(), workspaceId),
      },
    };
  }

  function completedSaveFixture(operationId: string, workspaceId: string, base: string): OperationRecord {
    const message = 'partition-fixture';
    const messageSha256 = createHash('sha256').update(message).digest('hex');
    return { schema: 2, kind: 'save', operationId,
      input: { kind: 'save', operationId, workspaceId, message, messageSha256 },
      data: { schema: 1, kind: 'save', operationId, workspaceId, messageSha256,
        status: 'completed', version: base, noChange: true } };
  }

  function writeOperationFixtures(records: readonly OperationRecord[]): Map<string, string> {
    const input = records.map(record => {
      const json = JSON.stringify(record);
      return `commit ${operationRef(record.operationId)}\n` +
        'committer Chestnut <chestnut@example.invalid> 0 +0000\ndata 0\n' +
        `M 100644 inline record.json\ndata ${Buffer.byteLength(json)}\n${json}\n`;
    }).join('\n');
    execFileSync('git', ['fast-import', '--quiet'], {
      cwd: repositoryDir(), env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }, input,
    });
    return new Map(operationSnapshot().split('\n').filter(Boolean).map(line => {
      const [ref, revision] = line.split(' ');
      return [ref.slice('refs/version/operations/'.length), revision];
    }).map(([ref, revision]) => {
      const operationId = records.find(record => operationRef(record.operationId) ===
        `refs/version/operations/${ref}`)?.operationId;
      if (operationId === undefined || revision === undefined) throw new Error('fixture revision missing');
      return [operationId, revision];
    }));
  }

  function deleteRefs(prefix: string): void {
    const refs = versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', prefix)
      .split('\n').filter(Boolean);
    for (const ref of refs) versionGit(repositoryDir(), 'update-ref', '-d', ref);
  }

  function operationSnapshot(): string {
    return versionGit(
      repositoryDir(), 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/version/operations/',
    );
  }

  function locatorSnapshot(): Map<string, string> {
    return new Map(versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname) %(objectname)',
      'refs/version/workspace-records/').split('\n').filter(Boolean).map(line => {
      const match = /^(refs\/version\/workspace-records\/ws-[0-9a-f]{24}) ([0-9a-f]{40})$/.exec(line);
      if (match === null) throw new Error(`invalid locator fixture observation: ${line}`);
      return [match[1], match[2]];
    }));
  }

  function partitionFs(): FileSystem {
    const target = new NodeFileSystem({ baseDir: repositoryDir() });
    return new Proxy(target, {
      get(object, property, receiver) {
        // Partition enumeration is under test here; real durability interruption is covered separately.
        if (property === 'syncSync') return () => undefined;
        const value = Reflect.get(object, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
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

  it('D: format 2 locator conversion resumes without replacing existing identities', async () => {
    const facts = await completedFacts();
    const descriptorFile = path.join(repositoryDir(), '.version-store-repository.json');
    const old = { ...descriptor(), storageFormat: 2 };
    fsSync.writeFileSync(descriptorFile, JSON.stringify(old));
    const locator = `refs/version/workspace-records/${facts.ws.id}`;
    versionGit(repositoryDir(), 'update-ref', '-d', locator);
    const creation = versionGit(repositoryDir(), 'rev-parse', operationRef('legacy-begin'));
    let hits = 0;
    const failLocator: Exec = async (file, args, options) => {
      if (args.includes('update-ref') && options?.stdin?.includes('update refs/version/workspace-records/')) {
        hits++;
        throw new Error('injected locator migration interruption');
      }
      return realExec(file, args, options);
    };
    await expect(makeStore(failLocator)).rejects.toBeDefined();
    expect(hits).toBeGreaterThan(0);
    expect(descriptor()).toMatchObject({
      state: 'initializing', storageFormat: 2, repositoryId: old.repositoryId,
    });
    const recovered = await makeStore();
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 3, repositoryId: old.repositoryId });
    expect(await recovered.begin({ operationId: 'legacy-begin', base: facts.ws.base })).toEqual(facts.ws);
    expect(await recovered.save({
      workspaceId: facts.ws.id, operationId: 'legacy-save', message: 'legacy message',
    })).toBe(facts.version);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef('legacy-begin'))).toBe(creation);
    expect(versionGit(repositoryDir(), 'rev-parse', locator)).toBe(creation);
  });

  it.each([0, 1, 64])('D: locator conversion covers a %i-record leaf partition', async count => {
    const store = await makeStore();
    const base = await store.readPublished();
    await store.begin({ operationId: 'partition-template', base });
    const template = (await readOperationFact(repositoryDir(), 'partition-template')).record;
    deleteRefs('refs/version/operations/');
    deleteRefs('refs/version/workspace-records/');
    const sortedIds = Array.from({ length: count }, (_, index) => `partition-${index}`)
      .sort((a, b) => operationRef(a).localeCompare(operationRef(b)));
    const records = sortedIds.map((id, index) => index === 0 || index === count - 1
      ? cloneReadyBegin(template, id)
      : completedSaveFixture(id, beginWorkspaceId('partition-template'), base));
    const revisions = writeOperationFixtures(records);
    fsSync.writeFileSync(path.join(repositoryDir(), '.version-store-repository.json'), JSON.stringify({
      ...descriptor(), state: 'ready', storageFormat: 2,
    }));
    const before = operationSnapshot();
    const patterns: string[] = [];
    const reads = new Set<string>();
    const exec: Exec = async (file, args, options) => {
      if (args.includes('ls-tree') && args.includes('-z')) reads.add(args.at(-1) ?? '');
      if (args.includes('for-each-ref') && args.includes('--count=65')) patterns.push(args.at(-1) ?? '');
      return realExec(file, args, options);
    };
    await makeStore(exec, makeAudit().audit, partitionFs());
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 3 });
    expect(operationSnapshot()).toBe(before);
    expect(patterns).toEqual(['refs/version/operations/*']);
    expect(reads).toEqual(new Set(revisions.values()));
    const locators = locatorSnapshot();
    expect(locators.size).toBe(Math.min(count, 2));
    for (const record of records) {
      if (record.kind !== 'begin' || record.state !== 'ready') continue;
      expect(locators.get(`refs/version/workspace-records/${record.data.workspaceId}`))
        .toBe(revisions.get(record.operationId));
    }
  });

  it('D: 65 records recurse through deep partitions and resume after a later partition fails', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    await store.begin({ operationId: 'mixed-template', base });
    const beginTemplate = (await readOperationFact(repositoryDir(), 'mixed-template')).record;
    const messageSha256 = createHash('sha256').update('fixture').digest('hex');
    const saveTemplate: OperationRecord = {
      schema: 2, kind: 'save', operationId: 'save-template',
      input: {
        kind: 'save', operationId: 'save-template', workspaceId: beginWorkspaceId('mixed-template'),
        message: 'fixture', messageSha256,
      },
      data: {
        schema: 1, kind: 'save', operationId: 'save-template', workspaceId: beginWorkspaceId('mixed-template'),
        messageSha256, status: 'completed', version: base, noChange: true,
      },
    };
    const metadataSha256 = createHash('sha256').update('').digest('hex');
    const publishTemplate: OperationRecord = {
      schema: 2, kind: 'publish', operationId: 'publish-template',
      input: {
        kind: 'publish', operationId: 'publish-template', candidate: base, prefix: 'skills/a',
        expectedPathRevision: null, metadata: null, metadataSha256,
      },
      data: {
        schema: 1, kind: 'publish', operationId: 'publish-template', candidate: base, prefix: 'skills/a',
        expectedPathRevision: null, metadataSha256, metadata: null, status: 'completed', attempts: [],
        result: { kind: 'conflict', current: base, retainedCandidate: base },
      },
    };
    deleteRefs('refs/version/operations/');
    deleteRefs('refs/version/workspace-records/');
    let sequence = 0;
    const nextId = (tag: string, prefix = 'ab'): string => {
      for (;;) {
        const id = `D05-${tag}-${sequence++}`;
        if (operationRef(id).startsWith(`refs/version/operations/${prefix}`)) return id;
      }
    };
    const begins = Array.from({ length: 2 }, (_, index) =>
      cloneReadyBegin(beginTemplate, nextId(`begin-${index}`, index === 0 ? 'ab0' : index === 1 ? 'abf' : 'ab')));
    const saves = Array.from({ length: 62 }, (_, index): OperationRecord => {
      if (saveTemplate.kind !== 'save') throw new Error('save template expected');
      const operationId = nextId(`save-${index}`);
      return {
        ...saveTemplate, operationId,
        input: { ...saveTemplate.input, operationId },
        data: { ...saveTemplate.data, operationId },
      };
    });
    if (publishTemplate.kind !== 'publish') throw new Error('publish template expected');
    const publishId = nextId('publish');
    const publish: OperationRecord = {
      ...publishTemplate, operationId: publishId,
      input: { ...publishTemplate.input, operationId: publishId },
      data: { ...publishTemplate.data, operationId: publishId },
    };
    const records = [...begins, ...saves, publish];
    const revisions = writeOperationFixtures(records);
    expect(records).toHaveLength(65);
    fsSync.writeFileSync(path.join(repositoryDir(), '.version-store-repository.json'), JSON.stringify({
      ...descriptor(), state: 'ready', storageFormat: 2,
    }));
    const before = operationSnapshot();
    const patterns: string[] = [];
    let failLaterPartition = true;
    let failureHits = 0;
    const reads = new Set<string>();
    const exec: Exec = async (file, args, options) => {
      if (args.includes('for-each-ref') && args.includes('--count=65')) {
        const pattern = args.at(-1) ?? '';
        patterns.push(pattern);
        if (failLaterPartition && pattern === 'refs/version/operations/abf*') {
          failureHits++;
          throw new Error('injected later migration partition failure');
        }
      }
      return realExec(file, args, options);
    };
    await expect(makeStore(exec, makeAudit().audit, partitionFs())).rejects.toBeDefined();
    expect(failureHits).toBe(1);
    expect(descriptor()).toMatchObject({
      state: 'initializing', storageFormat: 2, repositoryId: descriptor().repositoryId,
    });
    expect(operationSnapshot()).toBe(before);
    const first = begins[0];
    const later = begins[1];
    if (first.kind !== 'begin' || first.state !== 'ready' ||
        later.kind !== 'begin' || later.state !== 'ready') throw new Error('begin fixtures expected');
    const firstLocator = `refs/version/workspace-records/${first.data.workspaceId}`;
    const laterLocator = `refs/version/workspace-records/${later.data.workspaceId}`;
    expect(versionGit(repositoryDir(), 'rev-parse', firstLocator)).toBe(revisions.get(first.operationId));
    expect(versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', laterLocator)).toBe('');

    failLaterPartition = false;
    const resumedUpdates: string[] = [];
    const resumeExec: Exec = async (file, args, options) => {
      if (args.includes('ls-tree') && args.includes('-z')) reads.add(args.at(-1) ?? '');
      if (args.includes('for-each-ref') && args.includes('--count=65')) patterns.push(args.at(-1) ?? '');
      for (const command of decodeRefCommands(args, options?.stdin)) {
        if (command.kind === 'update' && command.ref.startsWith('refs/version/workspace-records/')) {
          resumedUpdates.push(command.ref);
        }
      }
      return realExec(file, args, options);
    };
    await makeStore(resumeExec, makeAudit().audit, partitionFs());
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 3 });
    expect(operationSnapshot()).toBe(before);
    expect(resumedUpdates).not.toContain(firstLocator);
    expect(reads).toEqual(new Set(revisions.values()));
    const locators = locatorSnapshot();
    expect(locators.size).toBe(begins.length);
    for (const record of begins) {
      if (record.kind !== 'begin' || record.state !== 'ready') throw new Error('begin fixture expected');
      expect(locators.get(`refs/version/workspace-records/${record.data.workspaceId}`))
        .toBe(revisions.get(record.operationId));
    }
    expect(patterns).toContain('refs/version/operations/a*');
    expect(patterns).toContain('refs/version/operations/ab*');
    for (const digit of '0123456789abcdef') {
      expect(patterns).toContain(`refs/version/operations/ab${digit}*`);
    }
  });

  it('upgrades a repository with no legacy records to format 3', async () => {
    await makeStore();
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 3 });
  });

  it('imports old save without status and publish without metadata, retaining legacy evidence', async () => {
    const facts = await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir(), { saveWithoutStatus: true, publishWithoutMetadata: true });
    const reopened = await makeStore();
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 3 });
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
    const imported = await readOperationFact(repositoryDir(), 'legacy-save');
    expect(imported.record.kind === 'save' && imported.record.input.message).toBeNull();
    expect(await reopened.save({
      workspaceId: facts.ws.id, operationId: 'legacy-save', message: 'legacy message',
    })).toBe(facts.version);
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
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 3 });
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
    expect(descriptor().storageFormat).toBe(3);
    expect((await reopened.inspectOperation('legacy-save')).kind).toBe('save');
    const after = versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/operations/')
      .split('\n').filter(Boolean);
    expect(after).toHaveLength(3);
  });

  it('L: create-only import of an existing record re-confirms it across reopened upgrades', async () => {
    await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir());
    await importOneLegacyFact(repositoryDir());
    const ref = versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/operations/').trim();
    const revision = versionGit(repositoryDir(), 'rev-parse', ref);
    const existing = JSON.parse(versionGit(repositoryDir(), 'cat-file', 'blob', `${revision}:record.json`)) as OperationRecord;
    const operationId = existing.operationId;
    const durabilityError = Object.assign(new Error('injected existing legacy import fsync failure'), { code: 'EIO' });
    const state = { enabled: true, hits: 0 };
    const target = new NodeFileSystem({ baseDir: repositoryDir() });
    const refPath = path.join('.git', ...operationRef(operationId).split('/'));
    const fs = new Proxy(target, {
      get(object, property, receiver) {
        if (property === 'syncSync') {
          return (rel: string): void => {
            if (state.enabled && rel === refPath) {
              state.hits++;
              throw durabilityError;
            }
            object.syncSync(rel);
          };
        }
        const value = Reflect.get(object, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });

    const firstError = await makeStore(realExec, makeAudit().audit, fs).catch((caught: unknown) => caught);
    expect(firstError).toMatchObject({
      kind: 'persistence_unconfirmed', cause: durabilityError, context: { operationId },
    });
    expect(state.hits).toBe(1);
    expect(descriptor().storageFormat).toBe(1);
    expect(versionGit(repositoryDir(), 'rev-parse', ref)).toBe(revision);

    const mutations = { hashObject: 0, mktree: 0, commitTree: 0, updateRef: 0 };
    const replayExec: Exec = async (file, args, options) => {
      if (args.includes('hash-object')) mutations.hashObject++;
      if (args.includes('mktree')) mutations.mktree++;
      if (args.includes('commit-tree')) mutations.commitTree++;
      if (args.includes('update-ref')) mutations.updateRef++;
      return realExec(file, args, options);
    };
    const secondError = await makeStore(replayExec, makeAudit().audit, fs).catch((caught: unknown) => caught);
    expect(secondError).toMatchObject({
      kind: 'persistence_unconfirmed', cause: durabilityError, context: { operationId },
    });
    expect(state.hits).toBe(2);
    expect(mutations).toEqual({ hashObject: 0, mktree: 0, commitTree: 0, updateRef: 0 });
    expect(descriptor().storageFormat).toBe(1);
    expect(versionGit(repositoryDir(), 'rev-parse', ref)).toBe(revision);

    state.enabled = false;
    await makeStore(realExec, makeAudit().audit, fs);
    expect(descriptor().storageFormat).toBe(3);
    expect(versionGit(repositoryDir(), 'rev-parse', ref)).toBe(revision);
  });

  it('corrupt legacy JSON fails before import or format switching', async () => {
    await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir());
    const corrupt = corruptLegacySave(repositoryDir());
    await expect(makeStore()).rejects.toMatchObject({ kind: 'repository_incompatible' });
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
    await expect(makeStore()).rejects.toMatchObject({ kind: 'repository_incompatible' });
    expect(descriptor().storageFormat).toBe(1);
    expect(versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/operations/')).toBe('');
  });

  it('K: legacy cat-file 成功 warning 经 factory audit-only 收录且升级完成', async () => {
    const facts = await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir());
    const warning = 'warning: legacy-cat-file-factory-unique\n';
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('cat-file') && args.includes(facts.version), gate, { warning },
    );
    const { audit, events } = makeAudit();

    const pending = makeStore(injected.execute, audit);
    try { await gate.entered; } finally { gate.release(); }
    await expect(pending).resolves.toBeDefined();

    expect(injected.hits()).toBe(1);
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 3 });
    expect(events.some(event => event[0] === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC &&
      event[2] === `stderr=${warning}`)).toBe(true);
  });

  it('K: public inspect 的 legacy cat-file warning 抛 observation_failed 原文且零写', async () => {
    const facts = await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir());
    const warning = 'warning: legacy-cat-file-public-unique\n';
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('cat-file') && args.includes(facts.version), gate, { warning },
    );
    vi.spyOn(processExec, 'exec').mockImplementation(injected.execute);
    const before = treeFact(repositoryDir());

    const pending = inspectVersionRepository({
      repositoryDir: repositoryDir(),
      fs: new NodeFileSystem({ baseDir: repositoryDir() }),
    }).catch((cause: unknown) => cause);
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending;

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'observation_failed',
      context: { stage: 'observe', commit: { kind: 'unknown' } },
    });
    expect((error as VersionStoreError).context.evidence).toContain(`stderr=${warning}`);
    expect(injected.hits()).toBe(1);
    expect(treeFact(repositoryDir())).toBe(before);
  });

  it('B: legacy cat-file 普通非零+audit 失败保留原 ProcessExec 两原因且准入前零写', async () => {
    const facts = await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir());
    const fields = {
      message: 'legacy-cat-file-nonzero-message',
      stdout: 'legacy-cat-file-nonzero-stdout',
      stderr: 'legacy-cat-file-nonzero-stderr',
      output: 'legacy-cat-file-nonzero-output',
    };
    const cause = new processExec.ProcessExecError({
      message: fields.message, exitCode: 128, stderr: fields.stderr, output: fields.output,
    }) as processExec.ProcessExecError & { stdout?: string };
    cause.stdout = fields.stdout;
    const auditError = new Error('legacy cat-file diagnostic audit unavailable');
    let auditHits = 0;
    const { audit } = makeAudit();
    const failingAudit = {
      ...audit,
      write: (type: string, ...cols: (string | number)[]) => {
        if (type === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC) {
          auditHits++;
          throw auditError;
        }
        audit.write(type, ...cols);
      },
    };
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('cat-file') && args.includes(facts.version), gate, { cause },
    );
    const before = treeFact(repositoryDir());

    const pending = makeStore(injected.execute, failingAudit).catch((caught: unknown) => caught);
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending;

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'observation_failed', context: { stage: 'open', commit: { kind: 'unknown' } },
    });
    const aggregate = (error as VersionStoreError).cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect((aggregate as AggregateError).errors).toHaveLength(2);
    const retained = nestedCauses(error).find(candidate => candidate === cause);
    expect(retained).toBe(cause);
    expect(retained).toMatchObject({ ...fields, exitCode: 128 });
    expect(nestedCauses(error)).toContain(auditError);
    expect(injected.hits()).toBe(1);
    expect(auditHits).toBe(1);
    expect(treeFact(repositoryDir())).toBe(before);
    expect(descriptor().storageFormat).toBe(1);
    expect(versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/operations/')).toBe('');
  });

  it.each(['objectType', 'refValue', 'isAncestor'] as const)(
    'K: legacy %s 普通非零是 observation_failed，绝不吞成无效对象、缺席或 false',
    async pathUnderTest => {
      const facts = await completedFacts();
      convertOperationsToLegacyFixture(repositoryDir());
      const diagnostic = `legacy-${pathUnderTest}-nonzero-diagnostic`;
      const cause = new processExec.ProcessExecError({
        message: `injected legacy ${pathUnderTest} failure`,
        exitCode: 128,
        output: `output:${diagnostic}`,
        stderr: `stderr:${diagnostic}`,
      }) as processExec.ProcessExecError & { stdout?: string };
      cause.stdout = `stdout:${diagnostic}`;
      const gate = deterministicGate();
      const injected = injectGitFaultOnce(args => {
        if (pathUnderTest === 'objectType') return args.includes('cat-file') && args.includes(facts.version);
        if (pathUnderTest === 'refValue') {
          return args.includes('rev-parse') && args.includes(`refs/version/workspaces/${facts.ws.id}^{commit}`);
        }
        return args.includes('merge-base') && args.includes(facts.version);
      }, gate, { cause });
      const { audit, events } = makeAudit();

      const pending = makeStore(injected.execute, audit).catch((error: unknown) => error);
      try { await gate.entered; } finally { gate.release(); }
      const error = await pending;

      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({ kind: 'observation_failed', cause });
      const evidence = (error as VersionStoreError).context.evidence.join('\n');
      expect(evidence).toContain('exitCode=128');
      expect(evidence).toContain(`stdout=stdout:${diagnostic}`);
      expect(evidence).toContain(`stderr=stderr:${diagnostic}`);
      expect(evidence).toContain(`output=output:${diagnostic}`);
      expect(events.some(event => event[0] === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC &&
        event[2] === `stderr=stderr:${diagnostic}`)).toBe(true);
      expect(injected.hits()).toBe(1);
      expect(descriptor().storageFormat).toBe(1);
      expect(versionGit(repositoryDir(), 'for-each-ref', '--format=%(refname)', 'refs/version/operations/')).toBe('');
    },
  );

  it('K: legacy signal+exitCode 保留完整 stdout/stderr/output，不缩成 message 头', async () => {
    const facts = await completedFacts();
    convertOperationsToLegacyFixture(repositoryDir());
    const failure = makeSignalFailure('legacy-wrapper-signal');
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('cat-file') && args.includes(facts.version), gate, { cause: failure.cause },
    );

    const pending = makeStore(injected.execute).catch((cause: unknown) => cause);
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending;

    expect(error).toMatchObject({ kind: 'observation_failed', context: { stage: 'observe' } });
    expectRawSignalFailure(error, failure);
    expect(injected.hits()).toBe(1);
  });
});
