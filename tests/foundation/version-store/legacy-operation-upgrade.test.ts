import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'child_process';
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
    expect(descriptor().storageFormat).toBe(2);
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
    expect(descriptor()).toMatchObject({ state: 'ready', storageFormat: 2 });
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
