/** Version-store test-only facts. Private ref paths and legacy fixtures live only here. */
import { expect } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import { GitOperationJournal } from '../../../src/foundation/version-store/operation-journal.js';
import { scanLegacyOperationRecords } from '../../../src/foundation/version-store/legacy-records.js';
import { VersionStoreError } from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { wrapNoFsyncGitExec } from '../../utils/no-fsync-git-exec.js';
import type {
  OperationHead,
  OperationRecord,
  PublishRecord,
  SaveRecord,
} from '../../../src/foundation/version-store/operation-records.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
const REAL_EXEC = realExec;

export interface DeterministicGate {
  entered: Promise<void>;
  released: Promise<void>;
  arrive: () => void;
  release: () => void;
}

export function deterministicGate(): DeterministicGate {
  let arrive!: () => void;
  let release!: () => void;
  return {
    entered: new Promise<void>(resolve => { arrive = resolve; }),
    released: new Promise<void>(resolve => { release = resolve; }),
    arrive: () => arrive(),
    release: () => release(),
  };
}

/** Hit one real Git call at a deterministic barrier, then inject exactly one fault. */
export function injectGitFaultOnce(
  predicate: (args: readonly string[], stdin?: string) => boolean,
  gate: DeterministicGate,
  fault: { warning: string } | { cause: unknown },
): { execute: typeof realExec; hits: () => number } {
  let hits = 0;
  const execute = (async (file: string, args: string[], options: unknown) => {
    if (file === 'git' && hits === 0 && predicate(args, (options as { stdin?: string } | undefined)?.stdin)) {
      hits++;
      gate.arrive();
      await gate.released;
      if ('cause' in fault) throw fault.cause;
      const result = await REAL_EXEC(file as 'git', args, options as never);
      return { ...result, stderr: (result.stderr ?? '') + fault.warning };
    }
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof realExec;
  return { execute, hits: () => hits };
}

export interface SignalFailureFixture {
  cause: ProcessExecError & { stdout?: string };
  stdout: string;
  stderr: string;
  output: string;
}

export function makeSignalFailure(tag: string): SignalFailureFixture {
  const unique = `${tag}-${'完整诊断'.repeat(300)}-end`;
  const stdout = `stdout:${unique}`;
  const stderr = `stderr:${unique}`;
  const output = `output:${unique}`;
  const cause = new ProcessExecError({
    message: `${tag}:${'m'.repeat(400)}`,
    exitCode: 1,
    signal: 'SIGTERM',
    output,
    stderr,
  }) as SignalFailureFixture['cause'];
  cause.stdout = stdout;
  return { cause, stdout, stderr, output };
}

export function expectRawSignalFailure(error: unknown, fixture: SignalFailureFixture): void {
  expect(error).toBeInstanceOf(VersionStoreError);
  const typed = error as VersionStoreError;
  expect(typed.cause).toBe(fixture.cause);
  const evidence = typed.context.evidence.join('\n');
  expect(evidence).toContain('signal=SIGTERM');
  expect(evidence).toContain('exitCode=1');
  expect(evidence).toContain(`stdout=${fixture.stdout}`);
  expect(evidence).toContain(`stderr=${fixture.stderr}`);
  expect(evidence).toContain(`output=${fixture.output}`);
  expect(typed.message.length).toBeLessThan(500);
}

export function versionGit(repositoryDir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repositoryDir, env: GIT_ENV, encoding: 'utf8' }).trim();
}

export function makeOperationJournal(repositoryDir: string): GitOperationJournal {
  return new GitOperationJournal({
    repositoryDir,
    realGitDir: fsSync.realpathSync(path.join(repositoryDir, '.git')),
    fs: createNoFsyncFileSystem(repositoryDir),
    audit: makeAudit().audit,
    execute: wrapNoFsyncGitExec(realExec),
  });
}

export async function readOperationFact(repositoryDir: string, operationId: string): Promise<OperationHead> {
  const head = await makeOperationJournal(repositoryDir).read(operationId);
  if (head === null) throw new Error(`Missing operation fact: ${operationId}`);
  return head;
}

export async function replaceOperationFact(
  repositoryDir: string,
  expected: OperationHead,
  record: OperationRecord,
): Promise<OperationHead> {
  const result = await makeOperationJournal(repositoryDir).replace(expected, record);
  if (result.kind !== 'written') throw new Error('Operation fixture was concurrently advanced');
  return result.head;
}

export function decodeRefCommands(args: readonly string[], stdin?: string): Array<{
  kind: 'update' | 'verify'; ref: string; next?: string; expected?: string;
}> {
  const at = args.indexOf('update-ref');
  if (at < 0) return [];
  if (!args.slice(at + 1).includes('--stdin')) {
    if (args[at + 1]?.startsWith('-')) return [];
    return [{ kind: 'update', ref: args[at + 1], next: args[at + 2], expected: args[at + 3] }];
  }
  return (stdin ?? '').split('\n').flatMap<{ kind: 'update' | 'verify'; ref: string; next?: string; expected?: string }>(line => {
    const [kind, ref, first, second] = line.split(' ');
    if (kind === 'update') return [{ kind, ref, next: first, expected: second }];
    if (kind === 'verify') return [{ kind, ref, expected: first }];
    return [];
  });
}

/** Inject a failure immediately before a matching operation-record CAS. */
export function failOperationRecordExec(
  armed: { value: boolean },
  predicate: (record: OperationRecord) => boolean,
): typeof realExec {
  return (async (file: string, args: string[], options: unknown) => {
    const updates = file === 'git'
      ? decodeRefCommands(args, (options as { stdin?: string } | undefined)?.stdin)
        .filter(command => command.kind === 'update' && command.ref.startsWith('refs/version/operations/'))
      : [];
    for (const update of updates) {
      if (!armed.value || update.next === undefined) continue;
      const gitDirIndex = args.indexOf('--git-dir');
      const gitDir = args[gitDirIndex + 1];
      const raw = execFileSync('git', [
        '--git-dir', gitDir, 'cat-file', 'blob', `${update.next}:record.json`,
      ], { env: GIT_ENV, encoding: 'utf8' });
      const record = JSON.parse(raw) as OperationRecord;
      if (predicate(record)) throw new Error(`injected operation record failure: ${record.kind}`);
    }
    return realExec(file as 'git', args, options as never);
  }) as typeof realExec;
}

function writeJson(file: string, value: unknown): void {
  fsSync.mkdirSync(path.dirname(file), { recursive: true });
  fsSync.writeFileSync(file, JSON.stringify(value));
}

export interface LegacyConversionOptions {
  saveWithoutStatus?: boolean;
  publishWithoutMetadata?: boolean;
  /** Test-only corrupt publish basis fixture; its hash remains self-consistent. */
  publishMetadata?: string;
}

/**
 * Convert already-created business facts into a genuine format-1 on-disk fixture.
 * The test must reopen the store afterwards; production never performs this downgrade.
 */
export function convertOperationsToLegacyFixture(
  repositoryDir: string,
  options: LegacyConversionOptions = {},
): void {
  const refs = versionGit(
    repositoryDir,
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    'refs/version/operations/',
  ).split('\n').filter(Boolean).map(line => {
    const [ref, revision] = line.split(' ');
    if (ref === undefined || revision === undefined) throw new Error('Invalid operation ref fixture');
    return { ref, revision };
  });
  const records = refs.map(({ revision }) =>
    JSON.parse(versionGit(repositoryDir, 'cat-file', 'blob', `${revision}:record.json`)) as OperationRecord);
  const refCommands: string[] = [];
  for (const record of records) {
    if (record.kind === 'begin') {
      if (record.state !== 'ready') continue;
      writeJson(path.join(repositoryDir, '.git', 'version-store', 'workspaces', `${record.data.workspaceId}.json`), record.data);
      continue;
    }
    if (record.kind === 'save') {
      let data: SaveRecord = record.data;
      if (options.saveWithoutStatus && data.status === 'completed') {
        data = {
          schema: 1, kind: 'save', operationId: data.operationId, workspaceId: data.workspaceId,
          messageSha256: data.messageSha256, status: 'completed', version: data.version, noChange: data.noChange,
        };
      }
      const oldHash = createHash('sha256').update(`save:${data.workspaceId}:${data.operationId}`).digest('hex');
      writeJson(path.join(repositoryDir, '.git', 'version-store', 'saves', data.workspaceId, `${oldHash}.json`), {
        ...data, ...(options.saveWithoutStatus ? { status: undefined } : {}),
      });
      if (data.candidate !== undefined) {
        refCommands.push(
          `update refs/version/attempts/save-${data.workspaceId}-${oldHash.slice(0, 16)} ${data.candidate}`,
        );
      }
      continue;
    }
    if (record.kind === 'root_publish') {
      throw new Error('legacy fixture cannot represent root_publish records');
    }
    const data: PublishRecord = { ...record.data };
    if (options.publishWithoutMetadata) delete data.metadata;
    if (options.publishMetadata !== undefined) {
      data.metadata = options.publishMetadata;
      data.metadataSha256 = createHash('sha256').update(options.publishMetadata).digest('hex');
    }
    const oldHash = createHash('sha256').update(`publish:${data.operationId}`).digest('hex');
    writeJson(path.join(repositoryDir, '.git', 'version-store', 'publishes', `${oldHash}.json`), data);
    data.attempts.forEach((attempt, index) => {
      refCommands.push(`update refs/version/attempts/publish-${oldHash.slice(0, 16)}-${index} ${attempt.commit}`);
    });
  }
  for (const { ref } of refs) refCommands.push(`delete ${ref}`);
  const locators = versionGit(repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/workspace-records/')
    .split('\n').filter(Boolean);
  for (const ref of locators) refCommands.push(`delete ${ref}`);
  if (refCommands.length > 0) {
    execFileSync('git', ['-c', 'core.fsync=none', 'update-ref', '--stdin'], {
      cwd: repositoryDir,
      env: GIT_ENV,
      input: `${refCommands.join('\n')}\n`,
      encoding: 'utf8',
    });
  }
  const descriptorPath = path.join(repositoryDir, '.version-store-repository.json');
  const descriptor = JSON.parse(fsSync.readFileSync(descriptorPath, 'utf8')) as Record<string, unknown>;
  descriptor.state = 'ready';
  descriptor.storageFormat = 1;
  writeJson(descriptorPath, descriptor);
}

/** Simulate a crash after one create-only import but before the format descriptor switch. */
export async function importOneLegacyFact(repositoryDir: string): Promise<void> {
  const journal = makeOperationJournal(repositoryDir);
  const facts = await scanLegacyOperationRecords({
    repositoryDir,
    realGitDir: fsSync.realpathSync(path.join(repositoryDir, '.git')),
    fs: createNoFsyncFileSystem(repositoryDir),
    execute: wrapNoFsyncGitExec(realExec),
    diagnostics: { kind: 'readonly' },
  });
  expectValidLegacyFacts(facts.evidence);
  const first = facts.records[0];
  if (first === undefined) throw new Error('Legacy fixture has no records');
  await journal.importCreateOnly(first);
}

function expectValidLegacyFacts(evidence: readonly string[]): void {
  if (evidence.length > 0) throw new Error(`Invalid legacy fixture: ${evidence.join('\n')}`);
}

export function corruptLegacySave(repositoryDir: string): string {
  const root = path.join(repositoryDir, '.git', 'version-store', 'saves');
  const workspace = fsSync.readdirSync(root)[0];
  const file = path.join(root, workspace, fsSync.readdirSync(path.join(root, workspace))[0]);
  fsSync.writeFileSync(file, '{broken');
  return file;
}
