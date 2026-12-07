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
import { decodeRefCommands, makeOperationJournal, readOperationFact, versionGit } from './operation-test-helper.js';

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

function observedFileSystem(
  baseDir: string,
  beforeSync?: (path: string) => void,
): { fs: FileSystem; counts: { writes: number; syncs: number } } {
  const target = new NodeFileSystem({ baseDir });
  const counts = { writes: 0, syncs: 0 };
  const fs = new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (property === 'syncSync') {
          counts.syncs++;
          beforeSync?.(args[0] as string);
        }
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

async function seedPublishOperation(
  repositoryDir: string,
  operationId: string,
  version: string,
): Promise<{ prepared: OperationHead; completed: OperationRecord }> {
  const metadata = `metadata for ${operationId}`;
  const metadataSha256 = createHash('sha256').update(metadata).digest('hex');
  const input = {
    kind: 'publish' as const, operationId, candidate: version, prefix: 'skills/a',
    expectedPathRevision: null, metadata, metadataSha256,
  };
  const prepared = await makeOperationJournal(repositoryDir).claim(input, {
    schema: 2, kind: 'publish', operationId, input,
    data: {
      schema: 1, kind: 'publish', operationId, candidate: version, prefix: input.prefix,
      expectedPathRevision: null, metadataSha256, metadata, status: 'prepared', attempts: [],
    },
  });
  if (prepared.record.kind !== 'publish') throw new Error('publish fixture expected');
  const completed: OperationRecord = {
    ...prepared.record,
    data: {
      ...prepared.record.data, status: 'completed',
      result: { kind: 'conflict', current: version, retainedCandidate: version },
    },
  };
  return { prepared, completed };
}

async function seedCompletedSaveOperation(
  repositoryDir: string,
  operationId: string,
  version: string,
): Promise<{ prepared: OperationHead; completed: OperationRecord; head: OperationHead }> {
  const prepared = await seedSaveOperation(repositoryDir, operationId);
  if (prepared.record.kind !== 'save') throw new Error('save fixture expected');
  const completed: OperationRecord = {
    ...prepared.record,
    data: { ...prepared.record.data, status: 'completed', version, noChange: true },
  };
  const result = await makeOperationJournal(repositoryDir).replace(prepared, completed);
  if (result.kind !== 'written') throw new Error('completed save fixture was not written');
  return { prepared, completed, head: result.head };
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

function expectReconciliationObservation(error: unknown, cause: unknown): void {
  const aggregate = (error as VersionStoreError).cause;
  expect(aggregate).toBeInstanceOf(AggregateError);
  const reasons = (aggregate as AggregateError).errors as unknown[];
  expect(reasons).toHaveLength(2);
  expect(reasons[0]).toBeInstanceOf(ProcessExecError);
  expect(reasons[1]).toBeInstanceOf(VersionStoreError);
  expect((reasons[1] as VersionStoreError).cause).toBe(cause);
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
  async function makeStore(exec = realExec, fs?: FileSystem): Promise<VersionStore> {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    const { audit } = makeAudit();
    return createGitVersionStore({
      repositoryDir: repositoryDir(), workspaceParent: workspaceParent(),
      fs: fs ?? new NodeFileSystem({ baseDir: repositoryDir() }), audit, openMode: 'create-if-absent',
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

  function failingConfirmation(operationId: string) {
    const cause = Object.assign(new Error(`injected replay confirmation failure: ${operationId}`), { code: 'EIO' });
    const state = { enabled: true, hits: 0 };
    const refPath = path.join('.git', ...operationRef(operationId).split('/'));
    const observed = observedFileSystem(repositoryDir(), rel => {
      if (state.enabled && rel === refPath) {
        state.hits++;
        throw cause;
      }
    });
    return { cause, state, observed };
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

  it('N: guarded terminal write retries on a changed published guard before adopting another record', async () => {
    await makeStore();
    const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
    const operationId = 'phase2319-n-guard-changed';
    const prepared = await seedSaveOperation(repositoryDir(), operationId);
    if (prepared.record.kind !== 'save') throw new Error('save fixture expected');
    const completed: OperationRecord = {
      ...prepared.record,
      data: { ...prepared.record.data, status: 'completed', version: base, noChange: true },
    };
    const tree = versionGit(repositoryDir(), 'rev-parse', `${base}^{tree}`);
    const published = versionGit(repositoryDir(), 'commit-tree', tree, '-p', base, '-m', 'advance guard');
    versionGit(repositoryDir(), 'update-ref', 'refs/version/published', published, base);

    const reader = makeReader();
    await expect(reader.replaceIfRef(prepared, completed, {
      ref: 'refs/version/published', expected: base,
    })).resolves.toEqual({ kind: 'retry', head: prepared, reason: 'guard_changed' });
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(prepared.revision);
    expect(versionGit(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(published);

    const written = await reader.replaceIfRef(prepared, completed, {
      ref: 'refs/version/published', expected: published,
    });
    expect(written.kind).toBe('written');
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(written.head.revision);
  });

  const unknownUpdateCases = [
    { name: 'signal-exit', options: { exitCode: 1, signal: 'SIGTERM' } },
    { name: 'spawn-no-exit', options: { code: 'ENOENT' } },
    {
      name: 'killed-termination',
      options: {
        exitCode: 1, killed: true,
        termination: {
          status: 'indeterminate', trigger: 'timeout', termSent: true, killSent: true,
          reason: 'termination outcome remains unknown',
        },
      },
    },
    { name: 'max-buffer', options: { exitCode: 1, maxBufferExceeded: true } },
  ] as const;

  for (const variant of unknownUpdateCases) {
    it(`E: ${variant.name} unknown operation CAS precedes a changed guard and preserves all output`, async () => {
      await makeStore();
      const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
      const operationId = `phase2323-e-${variant.name}`;
      const fixture = await seedPublishOperation(repositoryDir(), operationId, base);
      const marker = `phase2323-e-${variant.name}`;
      const message = `message:${marker}`;
      const stdout = `stdout:${marker}`;
      const stderr = `stderr:${marker}`;
      const output = `output:${marker}`;
      const cause = Object.assign(new ProcessExecError({
        message, stderr, output, ...variant.options,
      }), { stdout });
      let hits = 0;
      let moved = '';
      const exec: Exec = async (file, args, options) => {
        if (args.includes('--stdin') && decodeRefCommands(args, options?.stdin).some(command =>
          command.kind === 'update' && command.ref === operationRef(operationId))) {
          hits++;
          const tree = versionGit(repositoryDir(), 'rev-parse', `${base}^{tree}`);
          moved = versionGit(repositoryDir(), 'commit-tree', tree, '-p', base, '-m', `other writer ${variant.name}`);
          versionGit(repositoryDir(), 'update-ref', 'refs/version/published', moved, base);
          throw cause;
        }
        return realExec(file, args, options);
      };

      const error = await makeReader(exec).replaceIfRef(fixture.prepared, fixture.completed, {
        ref: 'refs/version/published', expected: base,
      }, { stage: 'publish_receipt', commit: { kind: 'not_applied' } })
        .catch((caught: unknown) => caught);

      expect(hits).toBe(1);
      expect(error).toBeInstanceOf(VersionStoreError);
      if (!(error instanceof VersionStoreError)) throw new Error('unknown CAS must reject');
      expect(error.kind).toBe('backend_failure');
      expect(error.cause).toBe(cause);
      expect(error.message).toContain(message);
      expect(error.context).toMatchObject({
        stage: 'publish_receipt', operationId, commit: { kind: 'not_applied' },
      });
      const evidence = error.context.evidence.join('\n');
      expect(evidence).toContain(`stdout=${stdout}`);
      expect(evidence).toContain(`stderr=${stderr}`);
      expect(evidence).toContain(`output=${output}`);
      expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(fixture.prepared.revision);
      expect(versionGit(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(moved);
    });
  }

  it('E: an ordinary nonzero CAS with a changed guard still retries', async () => {
    await makeStore();
    const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
    const operationId = 'phase2323-e-ordinary-guard-race';
    const fixture = await seedPublishOperation(repositoryDir(), operationId, base);
    const cause = new ProcessExecError({
      message: 'ordinary operation CAS failure', output: 'ordinary operation CAS failure', exitCode: 1,
    });
    let hits = 0;
    let moved = '';
    const exec: Exec = async (file, args, options) => {
      if (args.includes('--stdin') && decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === operationRef(operationId))) {
        hits++;
        const tree = versionGit(repositoryDir(), 'rev-parse', `${base}^{tree}`);
        moved = versionGit(repositoryDir(), 'commit-tree', tree, '-p', base, '-m', 'ordinary other writer');
        versionGit(repositoryDir(), 'update-ref', 'refs/version/published', moved, base);
        throw cause;
      }
      return realExec(file, args, options);
    };

    await expect(makeReader(exec).replaceIfRef(fixture.prepared, fixture.completed, {
      ref: 'refs/version/published', expected: base,
    })).resolves.toEqual({ kind: 'retry', head: fixture.prepared, reason: 'guard_changed' });
    expect(hits).toBe(1);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(fixture.prepared.revision);
    expect(versionGit(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(moved);
  });

  it('E: an exact operation ref lock still retries with an unchanged guard', async () => {
    await makeStore();
    const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
    const operationId = 'phase2323-e-exact-lock';
    const fixture = await seedPublishOperation(repositoryDir(), operationId, base);
    const lockPath = path.join(repositoryDir(), '.git', ...`${operationRef(operationId)}.lock`.split('/'));
    fsSync.writeFileSync(lockPath, 'real operation ref lock\n');
    let hits = 0;
    const exec: Exec = async (file, args, options) => {
      if (args.includes('--stdin') && decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === operationRef(operationId))) hits++;
      return realExec(file, args, options);
    };

    try {
      await expect(makeReader(exec).replaceIfRef(fixture.prepared, fixture.completed, {
        ref: 'refs/version/published', expected: base,
      })).resolves.toEqual({ kind: 'retry', head: fixture.prepared, reason: 'ref_locked' });
    } finally {
      fsSync.rmSync(lockPath, { force: true });
    }
    expect(hits).toBe(1);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(fixture.prepared.revision);
    expect(versionGit(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(base);
  });

  it('E: an unknown CAS already proven to contain this commit still recovers as written', async () => {
    await makeStore();
    const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
    const operationId = 'phase2323-e-own-commit-recovery';
    const fixture = await seedPublishOperation(repositoryDir(), operationId, base);
    const cause = new ProcessExecError({
      message: 'unknown after real operation CAS', output: 'unknown after real operation CAS',
      exitCode: 1, signal: 'SIGTERM',
    });
    let hits = 0;
    const exec: Exec = async (file, args, options) => {
      if (args.includes('--stdin') && decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === operationRef(operationId))) {
        hits++;
        await realExec(file, args, options);
        throw cause;
      }
      return realExec(file, args, options);
    };

    const written = await makeReader(exec).replaceIfRef(fixture.prepared, fixture.completed, {
      ref: 'refs/version/published', expected: base,
    });
    expect(written.kind).toBe('written');
    if (written.kind !== 'written') throw new Error('own commit should be recovered');
    expect(hits).toBe(1);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(written.head.revision);
    expect(versionGit(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(base);
    expect(await readOperationFact(repositoryDir(), operationId)).toEqual(written.head);
  });

  it('E: an unknown CAS adopts a real successor only through durability confirmation', async () => {
    await makeStore();
    const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
    const operationId = 'phase2323-e-successor-confirmation';
    const fixture = await seedPublishOperation(repositoryDir(), operationId, base);
    const guard = { ref: 'refs/version/published', expected: base };
    const winner = await makeReader().replaceIfRef(fixture.prepared, fixture.completed, guard);
    if (winner.kind !== 'written') throw new Error('winner fixture was not written');
    const failure = failingConfirmation(operationId);
    const cause = new ProcessExecError({
      message: 'unknown before successor adoption', output: 'unknown before successor adoption',
      exitCode: 1, signal: 'SIGTERM',
    });
    let hits = 0;
    const exec: Exec = async (file, args, options) => {
      if (args.includes('--stdin') && decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === operationRef(operationId))) {
        hits++;
        throw cause;
      }
      return realExec(file, args, options);
    };

    const error = await makeReader(exec, failure.observed.fs).replaceIfRef(
      fixture.prepared, fixture.prepared.record, guard,
      { stage: 'publish_receipt', commit: { kind: 'not_applied' } },
    ).catch((caught: unknown) => caught);

    expect(hits).toBe(1);
    expect(error).toMatchObject({
      kind: 'persistence_unconfirmed',
      context: { stage: 'publish_receipt', operationId, commit: { kind: 'not_applied' } },
    });
    const aggregate = (error as VersionStoreError).cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    const reasons = (aggregate as AggregateError).errors as unknown[];
    expect(reasons).toHaveLength(2);
    expect(reasons[0]).toBeInstanceOf(VersionStoreError);
    expect((reasons[0] as VersionStoreError).cause).toBe(cause);
    expect(reasons[1]).toBeInstanceOf(VersionStoreError);
    expect((reasons[1] as VersionStoreError).cause).toBe(failure.cause);
    expect(failure.state.hits).toBe(1);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(winner.head.revision);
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

  it('L: create-only CAS loser and subsequent existing claim both re-confirm the adopted completion', async () => {
    await makeStore();
    const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
    const operationId = 'phase2319-l-create-only-adoption';
    const prepared = await seedSaveOperation(repositoryDir(), operationId);
    if (prepared.record.kind !== 'save') throw new Error('save fixture expected');
    // Recreate the pre-claim state; the concurrent winner will complete this record.
    versionGit(repositoryDir(), 'update-ref', '-d', operationRef(operationId));
    const failure = failingConfirmation(operationId);
    const entered = deferred();
    const release = deferred();
    const losingExec: Exec = async (file, args, options) => {
      if (decodeRefCommands(args, options?.stdin).some(command =>
        command.kind === 'update' && command.ref === operationRef(operationId))) {
        entered.resolve();
        await release.promise;
      }
      return realExec(file, args, options);
    };
    const loser = makeReader(losingExec, failure.observed.fs);
    const winner = makeReader();
    const pending = loser.claim(prepared.record.input, prepared.record).catch((caught: unknown) => caught);
    await entered.promise;
    let completedHead: OperationHead;
    try {
      const claimed = await winner.claim(prepared.record.input, prepared.record);
      const completed: OperationRecord = {
        ...prepared.record,
        data: { ...prepared.record.data, status: 'completed', version: base, noChange: true },
      };
      const written = await winner.replace(claimed, completed);
      if (written.kind !== 'written') throw new Error('winner fixture did not complete');
      completedHead = written.head;
    } finally {
      release.resolve();
    }
    const firstError = await pending;
    expect(firstError).toMatchObject({
      kind: 'persistence_unconfirmed',
      context: { stage: 'save_receipt', operationId, commit: { kind: 'applied', version: base } },
    });
    expectReconciliationObservation(firstError, failure.cause);
    expect(failure.state.hits).toBe(1);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(completedHead.revision);

    const secondError = await loser.claim(prepared.record.input, prepared.record).catch((caught: unknown) => caught);
    expect(secondError).toMatchObject({
      kind: 'persistence_unconfirmed', cause: failure.cause,
      context: { stage: 'save_receipt', operationId, commit: { kind: 'applied', version: base } },
    });
    expect(failure.state.hits).toBe(2);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(completedHead.revision);

    failure.state.enabled = false;
    await expect(loser.claim(prepared.record.input, prepared.record)).resolves.toEqual(completedHead);
    expect(failure.state.hits).toBe(2);
  });

  it('L: successor CAS adoption keeps failing until the original completed record is durable', async () => {
    await makeStore();
    const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
    const operationId = 'phase2319-l-successor-adoption';
    const fixture = await seedCompletedSaveOperation(repositoryDir(), operationId, base);
    const failure = failingConfirmation(operationId);
    const reader = makeReader(realExec, failure.observed.fs);
    const fact = { stage: 'save_receipt', commit: { kind: 'applied', version: base as VersionId } } as const;

    for (const expectedHits of [1, 2]) {
      const error = await reader.replace(fixture.prepared, fixture.prepared.record, fact)
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        kind: 'persistence_unconfirmed',
        context: { stage: 'save_receipt', operationId, commit: fact.commit },
      });
      expectReconciliationObservation(error, failure.cause);
      expect(failure.state.hits).toBe(expectedHits);
      expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(fixture.head.revision);
    }
    failure.state.enabled = false;
    const adopted = await reader.replace(fixture.prepared, fixture.prepared.record, fact);
    expect(adopted).toEqual({ kind: 'advanced', head: fixture.head });
    expect(failure.state.hits).toBe(2);
  });

  it('L: an adopted different completed version contradicts a known applied fact before syncing', async () => {
    await makeStore();
    const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
    const operationId = 'phase2319-l-contradictory-adoption';
    const fixture = await seedCompletedSaveOperation(repositoryDir(), operationId, base);
    const observed = observedFileSystem(repositoryDir());
    const reader = makeReader(realExec, observed.fs);
    const known = fixture.prepared.revision as VersionId;
    expect(known).not.toBe(base);

    const error = await reader.replace(fixture.prepared, fixture.prepared.record, {
      stage: 'save_receipt', commit: { kind: 'applied', version: known },
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      kind: 'record_corrupt',
      context: { stage: 'save_receipt', operationId, commit: { kind: 'applied', version: known } },
    });
    expect(observed.counts.syncs).toBe(0);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(fixture.head.revision);
  });

  it('L: object identity resolution failure retains the adopted applied fact', async () => {
    await makeStore();
    const base = versionGit(repositoryDir(), 'rev-parse', 'refs/version/published');
    const operationId = 'phase2319-l-resolution-fact';
    const fixture = await seedCompletedSaveOperation(repositoryDir(), operationId, base);
    const cause = new ProcessExecError({
      message: 'injected adopted tree resolution failure', exitCode: 128, output: 'resolve failed',
    });
    let hits = 0;
    const exec: Exec = async (file, args, options) => {
      if (args.includes('rev-parse') && args.includes(`${fixture.head.revision}^{tree}`)) {
        hits++;
        throw cause;
      }
      return realExec(file, args, options);
    };
    const observed = observedFileSystem(repositoryDir());
    const reader = makeReader(exec, observed.fs);

    const error = await reader.replace(fixture.prepared, fixture.prepared.record, {
      stage: 'save_receipt', commit: { kind: 'applied', version: base as VersionId },
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      kind: 'observation_failed',
      context: { stage: 'save_receipt', operationId, commit: { kind: 'applied', version: base } },
    });
    expectReconciliationObservation(error, cause);
    expect(hits).toBe(1);
    expect(observed.counts.syncs).toBe(0);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(fixture.head.revision);
  });

  it.each(['packed-refs', 'gc'] as const)(
    'L: %s existing record confirmation syncs the actual ref/object storage without writes',
    async storage => {
      await makeStore();
      const operationId = `phase2319-l-${storage}`;
      const head = await seedSaveOperation(repositoryDir(), operationId);
      if (storage === 'packed-refs') versionGit(repositoryDir(), 'pack-refs', '--all');
      else versionGit(repositoryDir(), 'gc', '--prune=now');
      const synced: string[] = [];
      const observed = observedFileSystem(repositoryDir(), rel => synced.push(rel));
      const reader = makeReader(realExec, observed.fs);

      await expect(reader.claim(head.record.input, head.record)).resolves.toEqual(head);

      expect(observed.counts.writes).toBe(0);
      expect(observed.counts.syncs).toBeGreaterThan(0);
      if (storage === 'packed-refs') {
        expect(fsSync.existsSync(path.join(repositoryDir(), '.git', ...operationRef(operationId).split('/')))).toBe(false);
        expect(synced).toContain(path.join('.git', 'packed-refs'));
        expect(synced).toContain('.git');
      } else {
        expect(synced.some(rel => rel.startsWith(path.join('.git', 'objects', 'pack') + path.sep) &&
          rel.endsWith('.pack'))).toBe(true);
        expect(synced.some(rel => rel.startsWith(path.join('.git', 'objects', 'pack') + path.sep) &&
          rel.endsWith('.idx'))).toBe(true);
        expect(synced).toContain(path.join('.git', 'objects', 'pack'));
        expect(synced).toContain(path.join('.git', 'objects'));
      }
      expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(head.revision);
    },
  );

  it('L: a missing packed object cannot be confirmed by skipping absent paths', async () => {
    await makeStore();
    const operationId = 'phase2319-l-missing-pack';
    const head = await seedSaveOperation(repositoryDir(), operationId);
    versionGit(repositoryDir(), 'gc', '--prune=now');
    const target = new NodeFileSystem({ baseDir: repositoryDir() });
    const packPath = path.join('.git', 'objects', 'pack');
    let listHits = 0;
    const fs = new Proxy(target, {
      get(object, property, receiver) {
        if (property === 'list') {
          return async (rel: string) => {
            if (rel === packPath) {
              listHits++;
              return [];
            }
            return object.list(rel);
          };
        }
        const value = Reflect.get(object, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });

    const error = await makeReader(realExec, fs).claim(head.record.input, head.record)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'persistence_unconfirmed', context: { operationId } });
    expect(listHits).toBe(1);
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).toBe(head.revision);
  });

  it('L: loose ref disappearance without packed-refs is loud instead of a successful skip', async () => {
    await makeStore();
    const operationId = 'phase2319-l-disappearing-ref';
    const head = await seedSaveOperation(repositoryDir(), operationId);
    versionGit(repositoryDir(), 'update-ref', BACKUP_REF, head.revision);
    const target = new NodeFileSystem({ baseDir: repositoryDir() });
    const refPath = path.join('.git', ...operationRef(operationId).split('/'));
    let probes = 0;
    const fs = new Proxy(target, {
      get(object, property, receiver) {
        if (property === 'exists') {
          return async (rel: string) => {
            if (rel === refPath) {
              probes++;
              fsSync.rmSync(object.resolve(rel));
              return false;
            }
            return object.exists(rel);
          };
        }
        const value = Reflect.get(object, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });

    const error = await makeReader(realExec, fs).claim(head.record.input, head.record)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'persistence_unconfirmed', context: { operationId } });
    expect(probes).toBe(1);
    expect(versionGit(repositoryDir(), 'rev-parse', BACKUP_REF)).toBe(head.revision);
  });

  it('L: completed read and inspect remain zero-write zero-sync', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'phase2319-l-readonly-begin', base });
    await store.save({ workspaceId: ws.id, operationId: 'phase2319-l-readonly-save', message: 'readonly' });
    const observed = observedFileSystem(repositoryDir());
    const before = treeFact(repositoryDir());
    const reader = makeReader(realExec, observed.fs);
    const reopened = await makeStore(realExec, observed.fs);
    // Opening a ready store confirms its descriptor; the read/inspect calls below do not.
    observed.counts.writes = 0;
    observed.counts.syncs = 0;

    await expect(reader.read('phase2319-l-readonly-save')).resolves.toMatchObject({
      record: { kind: 'save', data: { status: 'completed' } },
    });
    await expect(reopened.inspectOperation('phase2319-l-readonly-save')).resolves.toMatchObject({
      kind: 'save', status: 'completed', version: base,
    });
    expectReadUnchanged(before, observed.counts);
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

  it.each([1, 4, 12])('B: findWorkspace reads each of %i immutable records once per fresh query', async count => {
    const store = await makeStore();
    const base = await store.readPublished();
    const targetOperation = `phase2324-b-work-${count}`;
    const workspace = await store.begin({ operationId: targetOperation, base });
    const revisions = [versionGit(repositoryDir(), 'rev-parse', operationRef(targetOperation))];
    for (let index = 1; index < count; index++) {
      const operationId = `phase2324-b-work-${count}-${index}`;
      const head = index % 3 === 0
        ? (await seedPublishOperation(repositoryDir(), operationId, base)).prepared
        : await seedSaveOperation(repositoryDir(), operationId);
      revisions.push(head.revision);
    }
    const commands: string[][] = [];
    const exec: Exec = async (file, args, options) => {
      commands.push([...args]);
      return realExec(file, args, options);
    };
    const reader = makeReader(exec);

    for (const workspaceId of [workspace.id, 'phase2324-b-absent']) {
      commands.length = 0;
      if (workspaceId === workspace.id) {
        await expect(reader.findWorkspace(workspaceId)).resolves.toMatchObject({ workspaceId });
      } else {
        await expect(reader.findWorkspace(workspaceId)).resolves.toBeNull();
      }
      expect(commands).toHaveLength(1 + 3 * count);
      expect(commands.filter(args => args.includes('for-each-ref'))).toHaveLength(1);
      expect(commands.filter(args => args.includes('ls-tree'))).toHaveLength(count);
      const types = commands.filter(args => args.includes('cat-file') && args.includes('-t'));
      const blobs = commands.filter(args => args.includes('cat-file') && args.includes('blob'));
      expect(types).toHaveLength(count);
      expect(blobs).toHaveLength(count);
      for (const revision of revisions) {
        expect(types.filter(args => args.at(-1) === revision)).toHaveLength(1);
        expect(blobs.filter(args => args.at(-1) === `${revision}:record.json`)).toHaveLength(1);
      }
    }
  });

  it('B: duplicate refs to one ready begin still fail after a single immutable read', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const operationId = 'phase2324-b-duplicate-ref';
    const workspace = await store.begin({ operationId, base });
    const revision = versionGit(repositoryDir(), 'rev-parse', operationRef(operationId));
    versionGit(repositoryDir(), 'update-ref', `refs/version/operations/${'f'.repeat(64)}`, revision);
    const commands: string[][] = [];
    const exec: Exec = async (file, args, options) => {
      commands.push([...args]);
      return realExec(file, args, options);
    };

    await expect(makeReader(exec).findWorkspace(workspace.id)).rejects.toMatchObject({
      kind: 'record_corrupt', message: 'multiple ready begin records name the same workspace',
    });
    expect(commands).toHaveLength(4);
    expect(commands.filter(args => args.includes('cat-file') && args.includes('-t') && args.at(-1) === revision))
      .toHaveLength(1);
    expect(commands.filter(args => args.includes('cat-file') && args.includes('blob') &&
      args.at(-1) === `${revision}:record.json`)).toHaveLength(1);
  });

  it('B: a corrupt record after the matching ready begin still fails the whole query', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const operationId = 'phase2324-b-late-corruption-target';
    const workspace = await store.begin({ operationId, base });
    const badOperation = 'phase2324-b-late-corruption-record';
    const head = await seedSaveOperation(repositoryDir(), badOperation);
    installCorruption(repositoryDir(), badOperation, head, 'bad-json');
    const corrupt = versionGit(repositoryDir(), 'rev-parse', operationRef(badOperation));
    const lateRef = `refs/version/operations/${'f'.repeat(64)}`;
    versionGit(repositoryDir(), 'update-ref', lateRef, corrupt);
    versionGit(repositoryDir(), 'update-ref', '-d', operationRef(badOperation));

    await expect(makeReader().findWorkspace(workspace.id)).rejects.toMatchObject({
      kind: 'record_corrupt', message: 'operation record.json is not valid JSON',
    });
    expect(versionGit(repositoryDir(), 'rev-parse', operationRef(operationId))).not.toBe(corrupt);
    expect(versionGit(repositoryDir(), 'rev-parse', lateRef)).toBe(corrupt);
  });

  it('B: the same reader enumerates and returns a record added after its previous query', async () => {
    const store = await makeStore();
    const base = await store.readPublished();
    const operationId = 'phase2324-b-fresh-ref';
    const workspaceId = `ws-${createHash('sha256').update(`begin:${operationId}`).digest('hex').slice(0, 24)}`;
    const reader = makeReader();
    await expect(reader.findWorkspace(workspaceId)).resolves.toBeNull();

    const workspace = await store.begin({ operationId, base });
    await expect(reader.findWorkspace(workspaceId)).resolves.toMatchObject({
      operationId, workspaceId: workspace.id, base,
    });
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
