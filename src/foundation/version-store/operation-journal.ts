/**
 * Private Git-backed operation journal.
 *
 * Each operation ref points to a commit whose tree contains only record.json.
 * The first parent is the previous record revision; additional parents retain
 * content commits. Every mutation is an update-ref CAS with an expected old OID.
 */
import * as path from 'path';
import type { FileSystem } from '../fs/index.js';
import { formatErr, sha256Hex } from '../node-utils/index.js';
import { exec as defaultExec, type ProcessExecError } from '../process-exec/index.js';
import {
  assertOperationRecord,
  canonicalOperationRecord,
  operationInputsMatch,
  retainedContentVersions,
  validateOperationIdentity,
  type OperationHead,
  type OperationInput,
  type OperationRecord,
  type ReplaceResult,
  type WorkspaceRecord,
} from './operation-records.js';
import {
  VersionStoreError,
  type CommitFact,
  type VersionFailureContext,
  type VersionStoreErrorKind,
} from './version-types.js';

export const OPERATION_REF_PREFIX = 'refs/version/operations/';
const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA1_RE = /^[0-9a-f]{40}$/;

type Exec = typeof defaultExec;
type NodeExecError = Error & Partial<ProcessExecError> & { stdout?: string };
type GitFailure = {
  ok: false; exitCode: number; output: string; stdout?: string; stderr?: string; cause: unknown;
};
type GitResult = { ok: true; stdout: string; stderr: string } | GitFailure;

export interface OperationWriteFact {
  stage: string;
  commit: CommitFact;
}

export interface OperationJournal {
  read(operationId: string): Promise<OperationHead | null>;
  claim(input: OperationInput, initial: OperationRecord): Promise<OperationHead>;
  replace(expected: OperationHead, next: OperationRecord, fact?: OperationWriteFact): Promise<ReplaceResult>;
  importCreateOnly(record: OperationRecord): Promise<OperationHead>;
  findWorkspace(workspaceId: string): Promise<WorkspaceRecord | null>;
}

interface JournalOptions {
  repositoryDir: string;
  realGitDir: string;
  fs: FileSystem;
  execute: Exec;
}

function context(operationId: string | undefined, evidence: readonly string[] = []): VersionFailureContext {
  return { stage: 'operation_record', operationId, evidence, commit: { kind: 'unknown' } };
}

function processEvidence(error: NodeExecError): string[] {
  return [
    `exitCode=${String(error.exitCode)}`, `signal=${String(error.signal)}`,
    `killed=${String(error.killed)}`, `termination=${String(error.termination)}`,
    `stdout=${error.stdout ?? '<unavailable>'}`, `stderr=${error.stderr ?? '<unavailable>'}`,
    `output=${error.output ?? '<unavailable>'}`,
  ];
}

function gitEvidence(result: GitFailure): string[] {
  return [
    `exitCode=${result.exitCode}`, `stdout=${result.stdout ?? '<unavailable>'}`,
    `stderr=${result.stderr ?? '<unavailable>'}`, `output=${result.output}`,
  ];
}

function error(
  kind: VersionStoreErrorKind,
  message: string,
  operationId?: string,
  cause?: unknown,
  evidence: readonly string[] = [],
): VersionStoreError {
  return new VersionStoreError(kind, message, { cause, context: context(operationId, evidence) });
}

export function operationRef(operationId: string): string {
  return `${OPERATION_REF_PREFIX}${sha256Hex(operationId)}`;
}

export class GitOperationJournal implements OperationJournal {
  constructor(private readonly options: JournalOptions) {}

  private async gitExec(args: readonly string[], opts: { stdin?: string; raw?: boolean } = {}): Promise<GitResult> {
    try {
      const result = await this.options.execute('git', [
        '-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync',
        '--git-dir', this.options.realGitDir, ...args,
      ], {
        cwd: this.options.repositoryDir,
        env: { GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
        stdin: opts.stdin,
      });
      return { ok: true, stdout: opts.raw ? result.stdout : result.stdout.trim(), stderr: result.stderr?.trim() ?? '' };
    } catch (cause) {
      const execError = cause as NodeExecError;
      const unknown = typeof execError.exitCode !== 'number' ||
        (typeof execError.signal === 'string' && execError.signal.length > 0) ||
        execError.killed === true || execError.maxBufferExceeded === true || execError.termination !== undefined;
      if (unknown) {
        throw error(
          'backend_failure',
          `git ${args[0]} execution outcome unknown: ${execError.message.slice(0, 300)}`,
          undefined,
          cause,
          processEvidence(execError),
        );
      }
      return {
        ok: false, exitCode: execError.exitCode as number, output: execError.output ?? execError.message,
        stdout: execError.stdout, stderr: execError.stderr, cause,
      };
    }
  }

  private async git(args: readonly string[], operationId?: string, stdin?: string, raw = false): Promise<string> {
    const result = await this.gitExec(args, { stdin, raw });
    if (!result.ok) {
      throw error(
        'observation_failed', `git ${args[0]} failed while observing operation journal`, operationId,
        result.cause, gitEvidence(result),
      );
    }
    return result.stdout;
  }

  private async gitWrite(args: readonly string[], operationId: string, stdin?: string): Promise<string> {
    const result = await this.gitExec(args, { stdin });
    if (!result.ok) {
      throw error(
        'backend_failure', `git ${args[0]} failed while writing operation journal`, operationId,
        result.cause, gitEvidence(result),
      );
    }
    return result.stdout;
  }

  private async readRevision(revision: string, operationId: string): Promise<OperationHead> {
    if (!SHA1_RE.test(revision)) {
      throw error('record_corrupt', 'operation ref does not contain a commit OID', operationId, undefined, [`revision=${revision}`]);
    }
    const type = await this.git(['cat-file', '-t', revision], operationId);
    if (type !== 'commit') throw error('record_corrupt', 'operation ref target is not a commit', operationId);
    const listing = await this.git(['ls-tree', '-z', revision], operationId, undefined, true);
    const entries = listing.split('\0').filter(value => value.length > 0);
    if (entries.length !== 1 || !/^100644 blob [0-9a-f]{40}\trecord\.json$/.test(entries[0])) {
      throw error('record_corrupt', 'operation commit tree must contain only record.json', operationId, undefined, entries);
    }
    const raw = await this.git(['cat-file', 'blob', `${revision}:record.json`], operationId, undefined, true);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw error('record_corrupt', 'operation record.json is not valid JSON', operationId, cause, [raw]);
    }
    return { revision, record: assertOperationRecord(parsed, operationId) };
  }

  async read(operationId: string): Promise<OperationHead | null> {
    validateOperationIdentity(operationId);
    const ref = operationRef(operationId);
    const symbolic = await this.gitExec(['symbolic-ref', '--quiet', ref]);
    if (symbolic.ok) {
      throw error('record_corrupt', 'operation ref must be a direct ref',
        operationId, undefined, [`ref=${ref}`, `target=${symbolic.stdout}`]);
    }
    if (symbolic.exitCode !== 1 || (symbolic.stdout ?? '') !== '' ||
        (symbolic.stderr ?? '') !== '') {
      throw error('observation_failed', 'failed to inspect operation ref kind',
        operationId, symbolic.cause, gitEvidence(symbolic));
    }
    const result = await this.gitExec(['rev-parse', '--verify', '--quiet', ref]);
    if (!result.ok) {
      if (result.exitCode === 1 && (result.stdout ?? '') === '' &&
          (result.stderr ?? '') === '') return null;
      throw error('observation_failed', 'failed to resolve operation ref',
        operationId, result.cause, gitEvidence(result));
    }
    return this.readRevision(result.stdout, operationId);
  }

  private relativeGitPath(...segments: string[]): string {
    // realGitDir is the validated local <repository>/.git. Use its physical parent
    // rather than repositoryDir, which may contain a /var -> /private/var symlink.
    return path.join(path.relative(path.dirname(this.options.realGitDir), this.options.realGitDir), ...segments);
  }

  /** Confirm the ref, its parent directories and all newly written loose objects. */
  private async confirmDurability(
    operationId: string,
    objectIds: readonly string[],
    fact?: OperationWriteFact,
  ): Promise<void> {
    const ref = operationRef(operationId);
    const refPath = this.relativeGitPath(...ref.split('/'));
    const paths = new Set<string>([
      refPath,
      path.dirname(refPath),
      path.dirname(path.dirname(refPath)),
      this.relativeGitPath('refs'),
      this.relativeGitPath('objects'),
      this.relativeGitPath('objects', 'pack'),
    ]);
    for (const oid of objectIds) {
      paths.add(this.relativeGitPath('objects', oid.slice(0, 2), oid.slice(2)));
      paths.add(this.relativeGitPath('objects', oid.slice(0, 2)));
    }
    try {
      for (const target of paths) {
        if (await this.options.fs.exists(target)) this.options.fs.syncSync(target);
      }
    } catch (cause) {
      const evidence = [`ref=${ref}`, ...objectIds.map(oid => `object=${oid}`), formatErr(cause)];
      if (fact !== undefined) {
        throw new VersionStoreError(
          'persistence_unconfirmed',
          'operation journal durability confirmation failed; do not rewrite the record',
          { cause, context: { stage: fact.stage, operationId, evidence, commit: fact.commit } },
        );
      }
      throw error(
        'persistence_unconfirmed', 'operation journal durability confirmation failed; do not rewrite the record',
        operationId, cause, evidence,
      );
    }
  }

  private async write(
    expected: OperationHead | null,
    next: OperationRecord,
    fact?: OperationWriteFact,
  ): Promise<ReplaceResult> {
    const checked = assertOperationRecord(next, next.operationId);
    if (expected !== null && !operationInputsMatch(expected.record.input, checked.input)) {
      throw error('invalid_argument', 'operation record update changed its bound input', next.operationId);
    }
    const blob = await this.gitWrite(['hash-object', '-w', '--stdin'], next.operationId, canonicalOperationRecord(checked));
    const tree = await this.gitWrite(['mktree'], next.operationId, `100644 blob ${blob}\trecord.json\n`);
    const previouslyRetained = expected === null ? [] : retainedContentVersions(expected.record);
    const retained = retainedContentVersions(checked)
      .filter(version => !previouslyRetained.includes(version));
    const parents = [...(expected === null ? [] : [expected.revision]), ...retained]
      .filter((value, index, all) => all.indexOf(value) === index);
    const commit = await this.gitWrite([
      'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', 'version operation record',
    ], next.operationId);
    const expectedRevision = expected?.revision ?? ZERO_SHA;
    const cas = await this.gitExec(['update-ref', operationRef(next.operationId), commit, expectedRevision]);
    if (cas.ok) {
      const head = { revision: commit, record: checked };
      await this.confirmDurability(next.operationId, [blob, tree, commit], fact);
      return { kind: 'written', head };
    }

    // A non-zero update-ref is not automatically contention. Read the authority
    // and classify the exact outcome before allowing any caller to continue.
    const observed = await this.read(next.operationId);
    if (observed?.revision === commit) {
      await this.confirmDurability(next.operationId, [blob, tree, commit], fact);
      return { kind: 'written', head: observed };
    }
    if (observed !== null && expected !== null && observed.revision === expected.revision) {
      // An unchanged authority is not a winner. Treating expected as its own
      // successor would make save recapture/retry after an ordinary CAS failure.
      throw error(
        'backend_failure', 'operation ref CAS failed without advancing the record', next.operationId,
        cas.cause, [...gitEvidence(cas), `expected=${expectedRevision}`, `unadoptedCommit=${commit}`,
          `observed=${observed.revision}`],
      );
    }
    if (observed !== null && expected !== null) {
      const ancestor = await this.gitExec(['merge-base', '--is-ancestor', expected.revision, observed.revision]);
      if (ancestor.ok) return { kind: 'advanced', head: observed };
      if (ancestor.exitCode !== 1) {
        throw error(
          'observation_failed', 'failed to validate operation journal successor', next.operationId,
          ancestor.cause, [...gitEvidence(cas), ...gitEvidence(ancestor), `unadoptedCommit=${commit}`],
        );
      }
    } else if (observed !== null) {
      return { kind: 'advanced', head: observed };
    }
    throw error(
      'backend_failure', 'operation ref CAS failed without a valid observed successor', next.operationId,
      cas.cause, [...gitEvidence(cas), `expected=${expectedRevision}`, `unadoptedCommit=${commit}`,
        `observed=${observed?.revision ?? '<absent>'}`],
    );
  }

  async claim(input: OperationInput, initial: OperationRecord): Promise<OperationHead> {
    validateOperationIdentity(input.operationId);
    if (!operationInputsMatch(initial.input, input)) {
      throw error('invalid_argument', 'initial operation record does not match claim input', input.operationId);
    }
    const existing = await this.read(input.operationId);
    if (existing !== null) {
      if (!operationInputsMatch(existing.record.input, input)) {
        throw error('invalid_argument', 'operationId replayed with different kind or inputs', input.operationId);
      }
      return existing;
    }
    const result = await this.write(null, initial);
    if (!operationInputsMatch(result.head.record.input, input)) {
      throw error('invalid_argument', 'operationId replayed with different kind or inputs', input.operationId);
    }
    return result.head;
  }

  async replace(
    expected: OperationHead,
    next: OperationRecord,
    fact?: OperationWriteFact,
  ): Promise<ReplaceResult> {
    if (expected.record.operationId !== next.operationId) {
      throw error('invalid_argument', 'operation replacement changed operationId', next.operationId);
    }
    return this.write(expected, next, fact);
  }

  async importCreateOnly(record: OperationRecord): Promise<OperationHead> {
    const checked = assertOperationRecord(record);
    const existing = await this.read(checked.operationId);
    if (existing !== null) {
      if (canonicalOperationRecord(existing.record) !== canonicalOperationRecord(checked)) {
        throw error('record_corrupt', 'imported operation does not match the existing journal fact', checked.operationId);
      }
      return existing;
    }
    const result = await this.write(null, checked);
    if (canonicalOperationRecord(result.head.record) !== canonicalOperationRecord(checked)) {
      throw error('record_corrupt', 'operation import lost the legacy fact during CAS contention', checked.operationId);
    }
    return result.head;
  }

  async findWorkspace(workspaceId: string): Promise<WorkspaceRecord | null> {
    const refs = await this.gitExec(['for-each-ref', '--format=%(refname) %(objectname)', OPERATION_REF_PREFIX]);
    if (!refs.ok) {
      throw error('observation_failed', 'failed to list operation journal refs', undefined, refs.cause, gitEvidence(refs));
    }
    let found: WorkspaceRecord | null = null;
    for (const item of refs.stdout.split('\n')) {
      if (item.length === 0) continue;
      const match = item.match(/^refs\/version\/operations\/[0-9a-f]{64} ([0-9a-f]{40})$/);
      if (match === null) {
        throw error('record_corrupt', 'malformed operation ref listing', undefined, undefined, [item]);
      }
      const revision = match[1];
      const type = await this.git(['cat-file', '-t', revision]);
      if (type !== 'commit') throw error('record_corrupt', 'operation ref target is not a commit');
      const probe = await this.git(['cat-file', 'blob', `${revision}:record.json`], undefined, undefined, true);
      let parsed: unknown;
      try { parsed = JSON.parse(probe); } catch (cause) {
        throw error('record_corrupt', 'operation record.json is not valid JSON', undefined, cause);
      }
      if (!parsed || typeof parsed !== 'object' || !('operationId' in parsed) || typeof parsed.operationId !== 'string') {
        throw error('record_corrupt', 'operation record has no identity');
      }
      const head = await this.readRevision(revision, parsed.operationId);
      if (head.record.kind !== 'begin' || head.record.state !== 'ready' || head.record.data.workspaceId !== workspaceId) continue;
      if (found !== null) throw error('record_corrupt', 'multiple ready begin records name the same workspace', workspaceId);
      found = head.record.data;
    }
    return found;
  }
}
