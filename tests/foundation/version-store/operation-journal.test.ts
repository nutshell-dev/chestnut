import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import type { OperationHead, OperationRecord } from '../../../src/foundation/version-store/operation-records.js';
import { GitOperationJournal, operationRef } from '../../../src/foundation/version-store/operation-journal.js';
import { VersionStoreError } from '../../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import type { VersionId, VersionStore } from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { makeOperationJournal, readOperationFact, versionGit } from './operation-test-helper.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
type Exec = typeof realExec;

function gitInput(repositoryDir: string, input: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repositoryDir, env: GIT_ENV, encoding: 'utf8', input }).trim();
}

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

const FS_WRITE_METHODS = new Set([
  'writeAtomic', 'writeAtomicExisting', 'writeAtomicSync', 'writeExclusive', 'writeExclusiveSync',
  'append', 'appendSync', 'delete', 'deleteSync', 'move', 'moveSync', 'moveDir', 'moveDirSync',
  'ensureDir', 'ensureDirSync', 'removeDir', 'removeDirSync', 'linkExclusiveSync', 'mkdirExclusiveSync',
  'chmodSync', 'utimes', 'utimesSync',
]);

function observedFileSystem(baseDir: string): { fs: FileSystem; counts: { writes: number; syncs: number } } {
  const target = new NodeFileSystem({ baseDir });
  const counts = { writes: 0, syncs: 0 };
  const fs = new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (property === 'syncSync') counts.syncs++;
        if (FS_WRITE_METHODS.has(String(property))) counts.writes++;
        return Reflect.apply(value, object, args) as unknown;
      };
    },
  });
  return { fs, counts };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function seedSaveOperation(repositoryDir: string, operationId: string): Promise<OperationHead> {
  const message = `record for ${operationId}`;
  const input = {
    kind: 'save' as const, operationId, workspaceId: 'ws-phase2319-j', message,
    messageSha256: createHash('sha256').update(message).digest('hex'),
  };
  return makeOperationJournal(repositoryDir).claim(input, {
    schema: 2, kind: 'save', operationId, input,
    data: {
      schema: 1, kind: 'save', operationId, workspaceId: input.workspaceId,
      messageSha256: input.messageSha256, status: 'prepared',
    },
  });
}

const CORRUPT_CASES = [
  { name: 'blob', kind: 'record_corrupt' },
  { name: 'tree', kind: 'record_corrupt' },
  { name: 'tag', kind: 'record_corrupt' },
  { name: 'symbolic-valid', kind: 'record_corrupt' },
  { name: 'symbolic-dangling', kind: 'record_corrupt' },
  { name: 'object-missing', kind: 'observation_failed' },
  { name: 'malformed', kind: 'observation_failed' },
  { name: 'multi-file', kind: 'record_corrupt' },
  { name: 'wrong-mode', kind: 'record_corrupt' },
  { name: 'bad-json', kind: 'record_corrupt' },
  { name: 'wrong-operation-id', kind: 'record_corrupt' },
] as const;
type CorruptCase = typeof CORRUPT_CASES[number]['name'];

const BACKUP_REF = 'refs/version/operation-journal-test/original';

function installCorruption(
  repositoryDir: string,
  operationId: string,
  head: OperationHead,
  name: CorruptCase,
): void {
  const ref = operationRef(operationId);
  versionGit(repositoryDir, 'update-ref', BACKUP_REF, head.revision);
  const recordBlob = () => versionGit(repositoryDir, 'rev-parse', `${head.revision}:record.json`);
  const update = (revision: string) => versionGit(repositoryDir, 'update-ref', ref, revision);
  const commit = (entries: string) => {
    const tree = gitInput(repositoryDir, entries, 'mktree');
    return versionGit(repositoryDir, 'commit-tree', tree, '-m', 'phase 2319 J corrupt operation record');
  };
  if (name === 'blob') {
    update(gitInput(repositoryDir, 'not an operation record\n', 'hash-object', '-w', '--stdin'));
  } else if (name === 'tree') {
    update(versionGit(repositoryDir, 'rev-parse', `${head.revision}^{tree}`));
  } else if (name === 'tag') {
    versionGit(repositoryDir, 'tag', '-a', 'phase2319-j-target', head.revision, '-m', 'operation tag');
    update(versionGit(repositoryDir, 'rev-parse', 'refs/tags/phase2319-j-target'));
  } else if (name === 'symbolic-valid') {
    versionGit(repositoryDir, 'symbolic-ref', ref, BACKUP_REF);
  } else if (name === 'symbolic-dangling') {
    versionGit(repositoryDir, 'symbolic-ref', ref, 'refs/version/operation-journal-test/missing');
  } else if (name === 'object-missing' || name === 'malformed') {
    const value = name === 'malformed'
      ? 'not-an-object-id'
      : createHash('sha256').update(`missing:${operationId}`).digest('hex');
    fsSync.writeFileSync(path.join(repositoryDir, '.git', ...ref.split('/')), `${value}\n`);
  } else {
    let blob = recordBlob();
    if (name === 'bad-json') blob = gitInput(repositoryDir, '{broken', 'hash-object', '-w', '--stdin');
    if (name === 'wrong-operation-id') {
      const raw = versionGit(repositoryDir, 'cat-file', 'blob', `${head.revision}:record.json`);
      const changed = raw.replaceAll(`"operationId":"${operationId}"`, '"operationId":"phase2319-wrong-id"');
      expect(changed).not.toBe(raw);
      blob = gitInput(repositoryDir, changed, 'hash-object', '-w', '--stdin');
    }
    const mode = name === 'wrong-mode' ? '100755' : '100644';
    const extra = name === 'multi-file'
      ? `100644 blob ${gitInput(repositoryDir, 'extra\n', 'hash-object', '-w', '--stdin')}\textra.txt\n`
      : '';
    update(commit(`${mode} blob ${blob}\trecord.json\n${extra}`));
  }
}

function isExpectedReadError(value: unknown, kind: string, cause?: unknown, diagnostic?: string): boolean {
  if (!(value instanceof VersionStoreError) || value.kind !== kind) return false;
  if (kind !== 'record_corrupt' && value.context.evidence.length === 0) return false;
  if (cause !== undefined && value.cause !== cause) return false;
  return diagnostic === undefined || value.context.evidence.some(line => line.includes(diagnostic));
}

describe.skipIf(!gitAvailable)('Phase 2319 F operation journal', () => {
  let tmpDir: string;
  beforeEach(async () => { tmpDir = await createTrackedTempDir('version-operation-journal-'); });
  afterEach(async () => { await cleanupTempDir(tmpDir); });

  const repositoryDir = () => path.join(tmpDir, 'repo');
  const workspaceParent = () => path.join(tmpDir, 'workspaces');
  async function makeStore(exec = realExec): Promise<VersionStore> {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    const { audit } = makeAudit();
    return createGitVersionStore({
      repositoryDir: repositoryDir(), workspaceParent: workspaceParent(),
      fs: new NodeFileSystem({ baseDir: repositoryDir() }), audit, openMode: 'create-if-absent',
    }, exec);
  }

  function makeReader(execute: Exec = realExec, fs?: FileSystem): GitOperationJournal {
    return new GitOperationJournal({
      repositoryDir: repositoryDir(), realGitDir: fsSync.realpathSync(path.join(repositoryDir(), '.git')),
      fs: fs ?? new NodeFileSystem({ baseDir: repositoryDir() }), audit: makeAudit().audit, execute,
    });
  }

  function expectReadUnchanged(before: string, counts: { writes: number; syncs: number }): void {
    expect(treeFact(repositoryDir())).toBe(before);
    expect(counts).toEqual({ writes: 0, syncs: 0 });
  }

  it('two independent stores converge identical claims and reject cross-kind reuse before business writes', async () => {
    const a = await makeStore();
    const b = await makeStore();
    const base = await a.readPublished();
    const [wa, wb] = await Promise.all([
      a.begin({ operationId: 'shared-begin', base }),
      b.begin({ operationId: 'shared-begin', base }),
    ]);
    expect(wa).toEqual(wb);
    const before = versionGit(repositoryDir(), 'rev-parse', `refs/version/workspaces/${wa.id}`);
    await expect(b.save({ workspaceId: wa.id, operationId: 'shared-begin', message: 'cross-kind' }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(versionGit(repositoryDir(), 'rev-parse', `refs/version/workspaces/${wa.id}`)).toBe(before);
  });

  it('different begin inputs have one winner and the loser creates no additional worktree', async () => {
    const a = await makeStore();
    const b = await makeStore();
    const base = await a.readPublished();
    const first = await a.begin({ operationId: 'source', base });
    fsSync.writeFileSync(path.join(first.path, 'other'), 'other');
    const other = await a.save({ workspaceId: first.id, operationId: 'source-save', message: 'other' });
    await Promise.allSettled([
      a.begin({ operationId: 'input-collision', base }),
      b.begin({ operationId: 'input-collision', base: other }),
    ]);
    const winner = await a.inspectOperation('input-collision');
    expect(winner.kind).toBe('workspace');
    await expect(b.begin({
      operationId: 'input-collision', base: winner.kind === 'workspace' && winner.base === base ? other : base,
    })).rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(fsSync.readdirSync(path.join(repositoryDir(), '.git', 'worktrees'))).toHaveLength(2);
  });

  it('a stale prepared revision cannot overwrite completed', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'stale-begin', base });
    const journalA = makeOperationJournal(repositoryDir());
    const journalB = makeOperationJournal(repositoryDir());
    const input = {
      kind: 'save' as const, operationId: 'stale-save', workspaceId: ws.id,
      message: 'm', messageSha256: createHash('sha256').update('m').digest('hex'),
    };
    const initial: OperationRecord = {
      schema: 2, kind: 'save', operationId: input.operationId, input,
      data: {
        schema: 1, kind: 'save', operationId: input.operationId, workspaceId: ws.id,
        messageSha256: input.messageSha256, status: 'prepared',
      },
    };
    const stale = await journalA.claim(input, initial);
    const winner = await journalB.claim(input, initial);
    const completed: OperationRecord = {
      ...initial, data: { ...initial.data, status: 'completed', version: base, noChange: true },
    };
    expect((await journalB.replace(winner, completed)).kind).toBe('written');
    const staleResult = await journalA.replace(stale, initial);
    expect(staleResult.kind).toBe('advanced');
    expect(staleResult.head.record.kind === 'save' && staleResult.head.record.data.status).toBe('completed');
    const persisted = await readOperationFact(repositoryDir(), input.operationId);
    expect(persisted.record).toMatchObject({ data: { status: 'completed', version: base } });
  });

  it('save-only inspection returns its persisted version and operation commits are not public versions', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'inspect-save-begin', base });
    const version = await store.save({ workspaceId: ws.id, operationId: 'inspect-save', message: 'm' });
    expect(await store.inspectOperation('inspect-save')).toEqual({
      kind: 'save', operationId: 'inspect-save', status: 'completed', workspaceId: ws.id, version,
    });
    const log = await readOperationFact(repositoryDir(), 'inspect-save');
    await expect(store.pathRevision(log.revision as VersionId, 'skills/a'))
      .rejects.toMatchObject({ kind: 'unknown_version' });
  });

  it('planned begin and journal read failures are loud observations', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const input = { kind: 'begin' as const, operationId: 'planned', base };
    await makeOperationJournal(repositoryDir()).claim(input, {
      schema: 2, kind: 'begin', operationId: 'planned', input,
      state: 'planned',
      workspaceId: `ws-${createHash('sha256').update('begin:planned').digest('hex').slice(0, 24)}`,
      path: path.join(workspaceParent(), 'planned'),
    });
    await expect(store.inspectOperation('planned')).rejects.toMatchObject({ kind: 'observation_failed' });

    const failing = (async (file: string, args: string[], options: unknown) => {
      if (args.includes('rev-parse') && args.includes(operationRef('planned'))) {
        throw new ProcessExecError({ message: 'read failed', output: 'read failed', exitCode: 128 });
      }
      return realExec(file as 'git', args, options as never);
    }) as typeof realExec;
    const injected = await makeStore(failing);
    await expect(injected.inspectOperation('planned')).rejects.toMatchObject({ kind: 'observation_failed' });
  });

  it('J: only an absent direct ref is null; loose and packed commits retain the same record with zero writes/syncs', async () => {
    await makeStore();
    const observed = observedFileSystem(repositoryDir());
    const reader = makeReader(realExec, observed.fs);
    let before = treeFact(repositoryDir());
    await expect(reader.read('phase2319-j-absent')).resolves.toBeNull();
    expectReadUnchanged(before, observed.counts);

    const operationId = 'phase2319-j-valid';
    const head = await seedSaveOperation(repositoryDir(), operationId);
    versionGit(repositoryDir(), 'update-ref', BACKUP_REF, head.revision);
    before = treeFact(repositoryDir());
    await expect(reader.read(operationId)).resolves.toEqual(head);
    expectReadUnchanged(before, observed.counts);
    expect(versionGit(repositoryDir(), 'rev-parse', BACKUP_REF)).toBe(head.revision);

    versionGit(repositoryDir(), 'pack-refs', '--all');
    expect(fsSync.existsSync(path.join(repositoryDir(), '.git', ...operationRef(operationId).split('/')))).toBe(false);
    before = treeFact(repositoryDir());
    await expect(reader.read(operationId)).resolves.toEqual(head);
    expectReadUnchanged(before, observed.counts);
    expect(versionGit(repositoryDir(), 'rev-parse', BACKUP_REF)).toBe(head.revision);
  });

  for (const item of CORRUPT_CASES) {
    it(`J: real ${item.name} operation ref is ${item.kind}, never absence, with zero writes/syncs`, async () => {
      await makeStore();
      const operationId = `phase2319-j-${item.name}`;
      const head = await seedSaveOperation(repositoryDir(), operationId);
      installCorruption(repositoryDir(), operationId, head, item.name);
      const observed = observedFileSystem(repositoryDir());
      const reader = makeReader(realExec, observed.fs);
      const before = treeFact(repositoryDir());
      await expect(reader.read(operationId)).rejects.toSatisfy(value => isExpectedReadError(value, item.kind));
      expectReadUnchanged(before, observed.counts);
      expect(versionGit(repositoryDir(), 'rev-parse', BACKUP_REF)).toBe(head.revision);
    });
  }

  it('J: findWorkspace validates the direct object type before extracting record.json', async () => {
    await makeStore();
    const operationId = 'phase2319-j-find-workspace-blob';
    const head = await seedSaveOperation(repositoryDir(), operationId);
    installCorruption(repositoryDir(), operationId, head, 'blob');
    const observed = observedFileSystem(repositoryDir());
    const reader = makeReader(realExec, observed.fs);
    const before = treeFact(repositoryDir());
    await expect(reader.findWorkspace('ws-phase2319-j')).rejects.toMatchObject({ kind: 'record_corrupt' });
    expectReadUnchanged(before, observed.counts);
    expect(versionGit(repositoryDir(), 'rev-parse', BACKUP_REF)).toBe(head.revision);
  });

  const faults = [
    { name: 'EACCES', command: 'rev-parse', kind: 'backend_failure' },
    { name: 'exit128', command: 'rev-parse', kind: 'observation_failed' },
    { name: 'exit1-diagnostic', command: 'rev-parse', kind: 'observation_failed' },
    { name: 'symbolic-exit1-diagnostic', command: 'symbolic-ref', kind: 'observation_failed' },
    { name: 'signal-with-exit1', command: 'rev-parse', kind: 'backend_failure' },
    { name: 'killed-with-exit1', command: 'rev-parse', kind: 'backend_failure' },
  ] as const;

  for (const fault of faults) {
    it(`J: injected ${fault.name} on the raw ref preserves its cause and is never absence`, async () => {
      await makeStore();
      const operationId = `phase2319-j-${fault.name}`;
      const head = await seedSaveOperation(repositoryDir(), operationId);
      versionGit(repositoryDir(), 'update-ref', BACKUP_REF, head.revision);
      const ref = operationRef(operationId);
      const diagnostic = `phase2319-${fault.name}-diagnostic`;
      const cause = new ProcessExecError({
        message: diagnostic, output: diagnostic, stderr: diagnostic,
        ...(fault.name === 'EACCES' ? { code: 'EACCES' } : { exitCode: fault.name === 'exit128' ? 128 : 1 }),
        ...(fault.name === 'signal-with-exit1' ? { signal: 'SIGTERM' } : {}),
        ...(fault.name === 'killed-with-exit1' ? { killed: true } : {}),
      });
      const entered = deferred();
      const release = deferred();
      let hits = 0;
      const refArgs: string[] = [];
      const failing: Exec = (async (file: string, args: string[], options: unknown) => {
        if (file === 'git' && (args.includes('symbolic-ref') || args.includes('rev-parse'))) {
          refArgs.push(...args.filter(value => value.startsWith('refs/version/operations/')));
          if (args.includes(fault.command) && args.includes(ref)) {
            hits++;
            entered.resolve();
            await release.promise;
            throw cause;
          }
        }
        return realExec(file as 'git', args, options as never);
      }) as Exec;
      const observed = observedFileSystem(repositoryDir());
      const reader = makeReader(failing, observed.fs);
      const before = treeFact(repositoryDir());
      const directCause = fault.name === 'EACCES' || fault.name === 'signal-with-exit1' ||
        fault.name === 'killed-with-exit1' ? cause : undefined;
      const rejection = expect(reader.read(operationId)).rejects.toSatisfy(
        value => isExpectedReadError(value, fault.kind, directCause, diagnostic),
      );
      try { await entered.promise; } finally { release.resolve(); }
      await rejection;
      expect(hits).toBe(1);
      expect(refArgs.length).toBeGreaterThan(0);
      expect(refArgs.every(value => value === ref)).toBe(true);
      expectReadUnchanged(before, observed.counts);
      expect(versionGit(repositoryDir(), 'rev-parse', BACKUP_REF)).toBe(head.revision);
    });
  }
});
