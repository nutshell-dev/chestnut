/**
 * Private Git-backed operation journal.
 *
 * Each operation ref points to a commit whose tree contains only record.json.
 * The first parent is the previous record revision; additional parents retain
 * content commits. Every mutation is an update-ref CAS with an expected old OID.
 */
import * as path from 'path';
import type { AuditLog } from '../audit/index.js';
import { FileNotFoundError, type FileSystem } from '../fs/index.js';
import { formatErr, sha1Hex, sha256Hex } from '../node-utils/index.js';
import { exec as defaultExec, type ProcessExecError } from '../process-exec/index.js';
import {
  assertOperationRecord,
  canonicalOperationRecord,
  operationInputsMatch,
  retainedContentVersions,
  validateOperationIdentity,
  type GuardedReplaceResult,
  type OperationHead,
  type OperationInput,
  type OperationRecord,
  type RefGuard,
  type ReplaceResult,
  type WorkspaceRecord,
} from './operation-records.js';
import { preserveGitDiagnostic, type GitDiagnosticPolicy } from './git-diagnostics.js';
import { VERSION_GIT_IDENTITY, VERSION_GIT_SYNC_ARGS } from './git-execution-policy.js';
import { guardedRefTransaction, isExactRefLock } from './git-ref-transaction.js';
import {
  VersionStoreError,
  type CommitFact,
  type VersionFailureContext,
  type VersionStoreErrorKind,
  type VersionId,
} from './version-types.js';

export const OPERATION_REF_PREFIX = 'refs/version/operations/';
const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA1_RE = /^[0-9a-f]{40}$/;
const CAT_FILE_BATCH_CHUNK_SIZE = 64;
const SINGLE_RECORD_TREE_ENTRY_PREFIX = Buffer.from('100644 record.json\0', 'ascii');
const COMMIT_TREE_LINE_RE = /^tree ([0-9a-f]{40})\n/;

type BatchObjectEntry =
  | { readonly missing: true }
  | { readonly missing: false; readonly oid: string; readonly type: string; readonly body: Buffer };

function expectedSingleRecordTreeSha1(blobOid: string): string {
  const entry = Buffer.concat([SINGLE_RECORD_TREE_ENTRY_PREFIX, Buffer.from(blobOid, 'hex')]);
  return sha1Hex(Buffer.concat([Buffer.from(`tree ${entry.length}\0`, 'ascii'), entry]));
}

/** Split UTF-8 cat-file output at byte boundaries; malformed framing falls back to legacy reads. */
function parseCatFileBatchOutput(raw: string, expectedCount: number): BatchObjectEntry[] | null {
  const buf = Buffer.from(raw, 'utf8');
  const entries: BatchObjectEntry[] = [];
  let offset = 0;
  for (let index = 0; index < expectedCount; index++) {
    const lf = buf.indexOf(0x0a, offset);
    if (lf === -1) return null;
    const header = buf.subarray(offset, lf).toString('utf8');
    offset = lf + 1;
    if (header.endsWith(' missing')) {
      entries.push({ missing: true });
      continue;
    }
    const parts = header.split(' ');
    if (parts.length !== 3 || !SHA1_RE.test(parts[0])) return null;
    const size = Number(parts[2]);
    if (!Number.isInteger(size) || size < 0 || offset + size >= buf.length) return null;
    const body = buf.subarray(offset, offset + size);
    if (buf[offset + size] !== 0x0a) return null;
    offset += size + 1;
    entries.push({ missing: false, oid: parts[0], type: parts[1], body });
  }
  return offset === buf.length ? entries : null;
}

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
  /** Internal owned read used only by an admitted mutation/import action. */
  readForAction(operationId: string): Promise<OperationHead | null>;
  /** Confirm a record before an action adopts it as its current state. */
  readConfirmedForAction(operationId: string, fact?: OperationWriteFact): Promise<OperationHead | null>;
  claim(input: OperationInput, initial: OperationRecord): Promise<OperationHead>;
  replace(expected: OperationHead, next: OperationRecord, fact?: OperationWriteFact): Promise<ReplaceResult>;
  replaceIfRef(
    expected: OperationHead, next: OperationRecord, guard: RefGuard, fact?: OperationWriteFact,
  ): Promise<GuardedReplaceResult>;
  importCreateOnly(record: OperationRecord): Promise<OperationHead>;
  findWorkspace(workspaceId: string): Promise<WorkspaceRecord | null>;
}

interface JournalOptions {
  repositoryDir: string;
  realGitDir: string;
  fs: FileSystem;
  audit: AuditLog;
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

  private ownedPolicy(): GitDiagnosticPolicy {
    return { kind: 'owned', fs: this.options.fs, audit: this.options.audit };
  }

  private diagnosticContext(operationId?: string, fact?: OperationWriteFact): VersionFailureContext {
    return {
      stage: fact?.stage ?? 'operation_record',
      operationId,
      evidence: [],
      commit: fact?.commit ?? { kind: 'unknown' },
    };
  }

  private async gitExec(
    args: readonly string[],
    policy: GitDiagnosticPolicy,
    opts: { stdin?: string; raw?: boolean } = {},
    operationId?: string,
    fact?: OperationWriteFact,
  ): Promise<GitResult> {
    try {
      const result = await this.options.execute('git', [
        ...VERSION_GIT_SYNC_ARGS,
        '--git-dir', this.options.realGitDir, ...args,
      ], {
        cwd: this.options.repositoryDir,
        env: { GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...VERSION_GIT_IDENTITY },
        stdin: opts.stdin,
      });
      const diagnostic = this.diagnosticContext(operationId, fact);
      await preserveGitDiagnostic(
        policy, this.options.repositoryDir, result.stderr,
        policy.kind === 'readonly' ? { ...diagnostic, stage: 'observe' } : diagnostic,
      );
      return { ok: true, stdout: opts.raw ? result.stdout : result.stdout.trim(), stderr: result.stderr?.trim() ?? '' };
    } catch (cause) {
      if (cause instanceof VersionStoreError) throw cause;
      const execError = cause as NodeExecError;
      const unknown = typeof execError.exitCode !== 'number' ||
        (typeof execError.signal === 'string' && execError.signal.length > 0) ||
        execError.killed === true || execError.maxBufferExceeded === true || execError.termination !== undefined;
      if (unknown) {
        const diagnostic = this.diagnosticContext(operationId, fact);
        throw new VersionStoreError(
          'backend_failure',
          `git ${args[0]} execution outcome unknown: ${execError.message.slice(0, 300)}`,
          { cause, context: { ...diagnostic, evidence: processEvidence(execError) } },
        );
      }
      const failure: GitFailure = {
        ok: false, exitCode: execError.exitCode as number, output: execError.output ?? execError.message,
        stdout: execError.stdout, stderr: execError.stderr, cause,
      };
      const diagnostic = this.diagnosticContext(operationId, fact);
      await preserveGitDiagnostic(
        policy, this.options.repositoryDir, failure.stderr,
        policy.kind === 'readonly' ? { ...diagnostic, stage: 'observe' } : diagnostic,
        cause,
      );
      return failure;
    }
  }

  private async git(
    args: readonly string[],
    policy: GitDiagnosticPolicy,
    operationId?: string,
    stdin?: string,
    raw = false,
    fact?: OperationWriteFact,
  ): Promise<string> {
    const result = await this.gitExec(args, policy, { stdin, raw }, operationId, fact);
    if (!result.ok) {
      const evidence = gitEvidence(result);
      if (fact !== undefined) {
        throw new VersionStoreError(
          'observation_failed', `git ${args[0]} failed while observing operation journal`,
          { cause: result.cause, context: { ...this.diagnosticContext(operationId, fact), evidence } },
        );
      }
      throw error(
        'observation_failed', `git ${args[0]} failed while observing operation journal`, operationId,
        result.cause, evidence,
      );
    }
    return result.stdout;
  }

  private async gitWrite(
    args: readonly string[], operationId: string, fact?: OperationWriteFact, stdin?: string,
  ): Promise<string> {
    const result = await this.gitExec(args, this.ownedPolicy(), { stdin }, operationId, fact);
    if (!result.ok) {
      const diagnostic = this.diagnosticContext(operationId, fact);
      throw new VersionStoreError(
        'backend_failure', `git ${args[0]} failed while writing operation journal`,
        { cause: result.cause, context: { ...diagnostic, evidence: gitEvidence(result) } },
      );
    }
    return result.stdout;
  }

  /** Original byte-faithful path, retained for non-UTF-8 or malformed batch framing. */
  private async readRevisionLegacy(
    revision: string, operationId: string | undefined, policy: GitDiagnosticPolicy,
  ): Promise<OperationHead> {
    if (!SHA1_RE.test(revision)) {
      throw error('record_corrupt', 'operation ref does not contain a commit OID', operationId, undefined, [`revision=${revision}`]);
    }
    const type = await this.git(['cat-file', '-t', revision], policy, operationId);
    if (type !== 'commit') throw error('record_corrupt', 'operation ref target is not a commit', operationId);
    const listing = await this.git(['ls-tree', '-z', revision], policy, operationId, undefined, true);
    const entries = listing.split('\0').filter(value => value.length > 0);
    if (entries.length !== 1 || !/^100644 blob [0-9a-f]{40}\trecord\.json$/.test(entries[0])) {
      throw error('record_corrupt', 'operation commit tree must contain only record.json', operationId, undefined, entries);
    }
    const raw = await this.git(['cat-file', 'blob', `${revision}:record.json`], policy, operationId, undefined, true);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw error('record_corrupt', 'operation record.json is not valid JSON', operationId, cause, [raw]);
    }
    return { revision, record: assertOperationRecord(parsed, operationId) };
  }

  private async readRevisionsBatch(
    requests: ReadonlyArray<{ revision: string; operationId?: string }>,
    policy: GitDiagnosticPolicy,
  ): Promise<OperationHead[]> {
    for (const request of requests) {
      if (!SHA1_RE.test(request.revision)) {
        throw error(
          'record_corrupt', 'operation ref does not contain a commit OID', request.operationId,
          undefined, [`revision=${request.revision}`],
        );
      }
    }
    const heads: OperationHead[] = [];
    for (let start = 0; start < requests.length; start += CAT_FILE_BATCH_CHUNK_SIZE) {
      const chunk = requests.slice(start, start + CAT_FILE_BATCH_CHUNK_SIZE);
      const stdin = chunk.map(request => `${request.revision}\n${request.revision}:record.json\n`).join('');
      const raw = await this.git(
        ['cat-file', '--batch'], policy, chunk.length === 1 ? chunk[0].operationId : undefined, stdin, true,
      );
      const entries = parseCatFileBatchOutput(raw, chunk.length * 2);
      if (entries === null) {
        for (const request of chunk) {
          heads.push(await this.readRevisionLegacy(request.revision, request.operationId, policy));
        }
        continue;
      }
      for (let index = 0; index < chunk.length; index++) {
        const request = chunk[index];
        const commitEntry = entries[index * 2];
        const blobEntry = entries[index * 2 + 1];
        if (commitEntry.missing || commitEntry.type !== 'commit' || commitEntry.oid !== request.revision) {
          throw error('record_corrupt', 'operation ref target is not a commit', request.operationId);
        }
        const treeMatch = COMMIT_TREE_LINE_RE.exec(commitEntry.body.toString('utf8'));
        if (treeMatch === null) {
          throw error('record_corrupt', 'operation commit does not contain a valid tree', request.operationId);
        }
        if (blobEntry.missing || blobEntry.type !== 'blob' ||
            treeMatch[1] !== expectedSingleRecordTreeSha1(blobEntry.oid)) {
          throw error(
            'record_corrupt', 'operation commit tree must contain only record.json', request.operationId,
          );
        }
        const rawRecord = blobEntry.body.toString('utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawRecord);
        } catch (cause) {
          throw error('record_corrupt', 'operation record.json is not valid JSON', request.operationId, cause, [rawRecord]);
        }
        heads.push({ revision: request.revision, record: assertOperationRecord(parsed, request.operationId) });
      }
    }
    return heads;
  }

  private async readRevision(
    revision: string, operationId: string | undefined, policy: GitDiagnosticPolicy,
  ): Promise<OperationHead> {
    return (await this.readRevisionsBatch([{ revision, operationId }], policy))[0];
  }

  private async readCommitRevision(
    revision: string, operationId: string | undefined, policy: GitDiagnosticPolicy,
  ): Promise<OperationHead> {
    return (await this.readRevisionsBatch([{ revision, operationId }], policy))[0];
  }

  private async rejectLooseSymbolicRef(ref: string, operationId: string): Promise<void> {
    let raw: string;
    try {
      raw = await this.options.fs.read(this.relativeGitPath(...ref.split('/')));
    } catch (cause) {
      if (cause instanceof FileNotFoundError) return;
      throw error('observation_failed', 'failed to inspect operation ref kind',
        operationId, cause, [`ref=${ref}`]);
    }
    if (raw.startsWith('ref:')) {
      throw error('record_corrupt', 'operation ref must be a direct ref',
        operationId, undefined, [`ref=${ref}`, `target=${raw.slice(4).trim()}`]);
    }
  }

  private async readWithPolicy(operationId: string, policy: GitDiagnosticPolicy): Promise<OperationHead | null> {
    validateOperationIdentity(operationId);
    const ref = operationRef(operationId);
    await this.rejectLooseSymbolicRef(ref, operationId);
    const result = await this.gitExec(['rev-parse', '--verify', '--quiet', ref], policy, {}, operationId);
    if (!result.ok) {
      if (result.exitCode === 1 && (result.stdout ?? '') === '' &&
          (result.stderr ?? '') === '') return null;
      throw error('observation_failed', 'failed to resolve operation ref',
        operationId, result.cause, gitEvidence(result));
    }
    return this.readRevision(result.stdout, operationId, policy);
  }

  async read(operationId: string): Promise<OperationHead | null> {
    return this.readWithPolicy(operationId, { kind: 'readonly' });
  }

  /** Format-2 archive view: read canonical records without requiring format-3 workspace locators. */
  async readAllForArchive(): Promise<OperationHead[]> {
    const raw = await this.git([
      'for-each-ref', '--format=%(refname)%00%(objectname)', OPERATION_REF_PREFIX,
    ], { kind: 'readonly' }, undefined, undefined, true);
    if (raw === '') return [];
    if (!raw.endsWith('\n')) {
      throw error('record_corrupt', 'incomplete archive operation ref listing', undefined, undefined, [raw]);
    }
    const entries: Array<{ ref: string; revision: string }> = [];
    for (const line of raw.slice(0, -1).split('\n')) {
      const fields = line.split('\0');
      if (fields.length !== 2 || !/^refs\/version\/operations\/[0-9a-f]{64}$/.test(fields[0])) {
        throw error('record_corrupt', 'invalid archive operation ref', undefined, undefined, [line]);
      }
      entries.push({ ref: fields[0], revision: fields[1] });
    }
    const heads = await this.readRevisionsBatch(
      entries.map(({ revision }) => ({ revision })), { kind: 'readonly' },
    );
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      const head = heads[index];
      if (entry.ref !== operationRef(head.record.operationId)) {
        throw error('record_corrupt', 'archive operation ref does not match its record identity',
          head.record.operationId, undefined, [entry.ref]);
      }
    }
    return heads;
  }

  /** One readonly inspection reuses the immutable creation fact it just read. */
  async readForInspection(operationId: string): Promise<OperationHead | null> {
    const head = await this.read(operationId);
    if (head === null || head.record.kind !== 'begin' || head.record.state !== 'ready') return head;
    const workspaceId = head.record.data.workspaceId;
    const ref = this.workspaceRef(workspaceId);
    const locator = await this.directCommitRef(ref, { kind: 'readonly' }, operationId);
    if (locator === null) {
      throw new VersionStoreError('observation_failed', 'workspace locator publication is incomplete', {
        context: { stage: 'observe', operationId, commit: { kind: 'unknown' },
          evidence: [head.revision, workspaceId] },
      });
    }
    if (locator !== head.revision) {
      throw error('record_corrupt', 'workspace locator and canonical creation record disagree',
        operationId, undefined, [ref, locator, head.revision]);
    }
    return head;
  }

  async readForAction(operationId: string): Promise<OperationHead | null> {
    return this.readWithPolicy(operationId, this.ownedPolicy());
  }

  async readConfirmedForAction(operationId: string, fact?: OperationWriteFact): Promise<OperationHead | null> {
    const head = await this.readForAction(operationId);
    if (head !== null) await this.confirmExisting(head, fact);
    return head;
  }


  private workspaceRef(workspaceId: string): string {
    if (!/^ws-[0-9a-f]{24}$/.test(workspaceId)) {
      throw error('invalid_argument', 'invalid workspace identity', undefined, undefined, [workspaceId]);
    }
    return `refs/version/workspace-records/${workspaceId}`;
  }

  private async directCommitRef(
    ref: string, policy: GitDiagnosticPolicy, operationId?: string,
  ): Promise<string | null> {
    const raw = await this.git([
      'for-each-ref', '--count=2',
      '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)', ref,
    ], policy, operationId, undefined, true);
    if (raw === '') {
      // Empty enumeration must not hide an existing dangling/malformed loose ref.
      try {
        await this.options.fs.stat(this.relativeGitPath(...ref.split('/')), { followSymlinks: false });
      } catch (cause) {
        if (cause instanceof FileNotFoundError) return null;
        throw error('observation_failed', 'failed to establish ref absence', operationId, cause, [ref]);
      }
      throw error('record_corrupt', 'unresolved loose ref exists', operationId, undefined, [ref]);
    }
    const rows = raw.endsWith('\n') ? raw.slice(0, -1).split('\n') : [];
    const fields = rows.length === 1 ? rows[0].split('\0') : [];
    if (fields.length !== 4 || fields[0] !== ref || !SHA1_RE.test(fields[1]) ||
        fields[2] !== 'commit' || fields[3] !== '') {
      throw error('record_corrupt', 'direct commit ref metadata is invalid', operationId, undefined, [ref, raw]);
    }
    return fields[1];
  }

  /** Caller has already confirmed the operation ref and its immutable objects. */
  private async ensureWorkspaceLocator(
    head: OperationHead, opts: { canonicalConfirmed?: boolean } = {},
  ): Promise<void> {
    const record = head.record;
    if (record.kind !== 'begin' || record.state !== 'ready') return;
    const ref = this.workspaceRef(record.data.workspaceId);
    const canonical = operationRef(record.operationId);
    const policy = this.ownedPolicy();
    let needsWrite = true;
    if (opts.canonicalConfirmed !== true) {
      if (await this.directCommitRef(canonical, policy, record.operationId) !== head.revision) {
        throw error('record_corrupt', 'workspace creation operation changed', record.operationId,
          undefined, [canonical, head.revision]);
      }
      const existing = await this.directCommitRef(ref, policy, record.operationId);
      if (existing !== null && existing !== head.revision) {
        throw error('record_corrupt', 'workspace locator conflicts with creation operation', record.operationId,
          undefined, [ref, existing, head.revision]);
      }
      needsWrite = existing === null;
    }
    let original: GitFailure | VersionStoreError | undefined;
    if (needsWrite) {
      const stdin = guardedRefTransaction({ ref, next: head.revision, expected: ZERO_SHA },
        { ref: canonical, expected: head.revision });
      try {
        const result = await this.gitExec(['update-ref', '--stdin'], policy, { stdin }, record.operationId);
        if (!result.ok) original = result;
      } catch (cause) {
        if (!this.isUnknownUpdateFailure(cause)) throw cause;
        original = cause;
      }
      if (original !== undefined) {
        try {
          if (await this.directCommitRef(canonical, policy, record.operationId) !== head.revision ||
              await this.directCommitRef(ref, policy, record.operationId) !== head.revision) {
            throw error('record_corrupt', 'failed locator CAS did not establish the expected association',
              record.operationId, undefined, [ref, canonical, head.revision]);
          }
        } catch (observation) {
          throw this.reconciliationFailure('workspace locator CAS and reconciliation failed', original,
            observation, record, undefined, ZERO_SHA, head.revision);
        }
      }
    }
    // No new objects: the canonical operation was confirmed before locator publication.
    try {
      await this.confirmDurability(record.operationId, [], undefined, ref);
    } catch (observation) {
      if (original === undefined) throw observation;
      throw this.reconciliationFailure('locator CAS result and durability confirmation failed', original,
        observation, record, undefined, ZERO_SHA, head.revision);
    }
  }

  private relativeGitPath(...segments: string[]): string {
    // realGitDir is the validated local <repository>/.git. Use its physical parent
    // rather than repositoryDir, which may contain a /var -> /private/var symlink.
    return path.join(path.relative(path.dirname(this.options.realGitDir), this.options.realGitDir), ...segments);
  }

  /** Confirm exactly this record's ref and objects, whether loose or packed. */
  private async confirmDurability(
    operationId: string,
    objectIds: readonly string[],
    fact?: OperationWriteFact,
    ref = operationRef(operationId),
  ): Promise<void> {
    const refPath = this.relativeGitPath(...ref.split('/'));
    const gitPath = this.relativeGitPath();
    const objectsPath = this.relativeGitPath('objects');
    const packPath = this.relativeGitPath('objects', 'pack');
    try {
      if (await this.options.fs.exists(refPath)) {
        this.options.fs.syncSync(refPath);
        for (const parent of [
          path.dirname(refPath), path.dirname(path.dirname(refPath)),
          this.relativeGitPath('refs'), gitPath,
        ]) this.options.fs.syncSync(parent);
      } else {
        const packedRefs = this.relativeGitPath('packed-refs');
        if (!await this.options.fs.exists(packedRefs)) {
          const missing = new Error(`operation ref is neither loose nor present in packed-refs: ${ref}`) as NodeJS.ErrnoException;
          missing.code = 'ENOENT';
          throw missing;
        }
        this.options.fs.syncSync(packedRefs);
        this.options.fs.syncSync(gitPath);
      }

      const looseDirectories = new Set<string>();
      let needsPack = false;
      for (const oid of objectIds) {
        const loose = this.relativeGitPath('objects', oid.slice(0, 2), oid.slice(2));
        if (await this.options.fs.exists(loose)) {
          this.options.fs.syncSync(loose);
          looseDirectories.add(path.dirname(loose));
        } else {
          needsPack = true;
        }
      }
      for (const directory of looseDirectories) this.options.fs.syncSync(directory);
      if (needsPack) {
        const entries = await this.options.fs.list(packPath);
        const files = entries.filter(entry => entry.isFile && /\.(?:pack|idx)$/.test(entry.name));
        const packs = new Set(files.filter(entry => entry.name.endsWith('.pack')).map(entry => entry.name.slice(0, -5)));
        const indexes = new Set(files.filter(entry => entry.name.endsWith('.idx')).map(entry => entry.name.slice(0, -4)));
        if (![...packs].some(name => indexes.has(name))) {
          throw new Error('packed operation object has no complete .pack/.idx pair');
        }
        for (const entry of files) this.options.fs.syncSync(path.join(packPath, entry.name));
        this.options.fs.syncSync(packPath);
      }
      this.options.fs.syncSync(objectsPath);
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

  private async confirmExisting(head: OperationHead, fact?: OperationWriteFact): Promise<void> {
    const record = head.record;
    const recordedFact: OperationWriteFact | undefined =
      record.kind === 'save' && record.data.status === 'completed' && record.data.version !== undefined
        ? {
            stage: 'save_receipt',
            commit: { kind: 'applied', version: record.data.version as VersionId },
          }
        : (record.kind === 'publish' || record.kind === 'root_publish') && record.data.status === 'completed'
          ? record.data.result?.kind === 'published'
            ? {
                stage: 'publish_receipt',
                commit: { kind: 'applied', version: record.data.result.version as VersionId },
              }
            : { stage: 'publish_receipt', commit: { kind: 'not_applied' } }
          : undefined;
    if (fact?.commit.kind === 'applied') {
      const completedConflict = (record.kind === 'publish' || record.kind === 'root_publish') &&
        record.data.status === 'completed' && record.data.result?.kind === 'conflict';
      if ((recordedFact !== undefined && recordedFact.commit.kind === 'applied' &&
          recordedFact.commit.version !== fact.commit.version) || completedConflict) {
        throw new VersionStoreError(
          'record_corrupt', 'adopted operation record contradicts the known applied fact',
          {
            context: {
              ...this.diagnosticContext(record.operationId, fact),
              evidence: [`revision=${head.revision}`, `knownApplied=${fact.commit.version}`],
            },
          },
        );
      }
    }
    const effective = recordedFact ?? fact;
    const resolved = await this.git(
      ['rev-parse', `${head.revision}^{tree}`, `${head.revision}:record.json`],
      this.ownedPolicy(), record.operationId, undefined, false, effective,
    );
    const [tree = '', blob = '', extra] = resolved.split('\n');
    if (extra !== undefined || !SHA1_RE.test(tree) || !SHA1_RE.test(blob)) {
      const message = 'operation record object identities are invalid';
      const evidence = [`tree=${tree}`, `blob=${blob}`];
      if (effective !== undefined) {
        throw new VersionStoreError('record_corrupt', message, {
          context: { ...this.diagnosticContext(record.operationId, effective), evidence },
        });
      }
      throw error('record_corrupt', message, record.operationId, undefined, evidence);
    }
    await this.confirmDurability(record.operationId, [head.revision, tree, blob], effective);
    await this.ensureWorkspaceLocator(head);
  }

  private reconciliationFailure(
    message: string,
    original: GitFailure | VersionStoreError,
    observation: unknown,
    next: OperationRecord,
    fact: OperationWriteFact | undefined,
    expectedRevision: string,
    commit: string,
  ): VersionStoreError {
    const originalCause = original instanceof VersionStoreError ? original : original.cause;
    const evidence = original instanceof VersionStoreError ? original.context.evidence : gitEvidence(original);
    return new VersionStoreError(
      observation instanceof VersionStoreError ? observation.kind : 'observation_failed', message, {
      cause: new AggregateError([originalCause, observation], 'operation ref CAS and reconciliation both failed'),
      context: {
        ...(observation instanceof VersionStoreError
          ? observation.context
          : this.diagnosticContext(next.operationId, fact)),
        evidence: [...evidence, `expected=${expectedRevision}`, `unadoptedCommit=${commit}`],
      },
    });
  }

  private isUnknownUpdateFailure(cause: unknown): cause is VersionStoreError {
    return cause instanceof VersionStoreError && cause.kind === 'backend_failure' &&
      cause.message.startsWith('git update-ref execution outcome unknown:');
  }

  /** Reconcile in proof order: own commit, valid successor, changed guard, exact lock. */
  private async reconcileFailedWrite(
    expected: OperationHead | null,
    next: OperationRecord,
    blob: string,
    tree: string,
    commit: string,
    fact: OperationWriteFact | undefined,
    guard: RefGuard | undefined,
    original: GitFailure | VersionStoreError,
  ): Promise<GuardedReplaceResult> {
    const expectedRevision = expected?.revision ?? ZERO_SHA;
    let observed: OperationHead | null;
    try {
      observed = await this.readForAction(next.operationId);
    } catch (observation) {
      throw this.reconciliationFailure(
        'failed to read operation ref after CAS failure', original, observation, next, fact, expectedRevision, commit,
      );
    }
    if (observed?.revision === commit) {
      try {
        await this.confirmDurability(next.operationId, [blob, tree, commit], fact);
        await this.ensureWorkspaceLocator(observed);
      } catch (observation) {
        throw this.reconciliationFailure(
          'failed to confirm the applied operation commit after CAS failure',
          original, observation, next, fact, expectedRevision, commit,
        );
      }
      return { kind: 'written', head: observed };
    }

    if (observed !== null && expected !== null && observed.revision !== expected.revision) {
      let ancestor: GitResult;
      try {
        ancestor = await this.gitExec(
          ['merge-base', '--is-ancestor', expected.revision, observed.revision],
          this.ownedPolicy(), {}, next.operationId, fact,
        );
      } catch (observation) {
        throw this.reconciliationFailure(
          'failed to validate operation journal successor', original, observation, next, fact, expectedRevision, commit,
        );
      }
      if (ancestor.ok) {
        try {
          await this.confirmExisting(observed, fact);
        } catch (observation) {
          throw this.reconciliationFailure(
            'failed to confirm the observed operation successor', original, observation, next, fact, expectedRevision, commit,
          );
        }
        return { kind: 'advanced', head: observed };
      }
      if (ancestor.exitCode !== 1 || (ancestor.stdout ?? '') !== '' || (ancestor.stderr ?? '') !== '') {
        const observation = error(
          'observation_failed', 'failed to validate operation journal successor', next.operationId,
          ancestor.cause, gitEvidence(ancestor),
        );
        throw this.reconciliationFailure(
          'failed to validate operation journal successor', original, observation, next, fact, expectedRevision, commit,
        );
      }
    } else if (observed !== null && expected === null) {
      try {
        await this.confirmExisting(observed, fact);
      } catch (observation) {
        throw this.reconciliationFailure(
          'failed to confirm the observed operation successor', original, observation, next, fact, expectedRevision, commit,
        );
      }
      return { kind: 'advanced', head: observed };
    }

    // An unchanged ref cannot prove that a signal/spawn outcome was not applied.
    if (original instanceof VersionStoreError) throw original;

    if (observed !== null && expected !== null && observed.revision === expected.revision && guard !== undefined) {
      let guardRevision: string;
      try {
        guardRevision = await this.git(
          ['rev-parse', '--verify', `${guard.ref}^{commit}`], this.ownedPolicy(), next.operationId,
          undefined, false, fact,
        );
        if (!SHA1_RE.test(guardRevision)) {
          throw error('record_corrupt', 'guarded ref does not contain a commit OID', next.operationId,
            undefined, [`ref=${guard.ref}`, `revision=${guardRevision}`]);
        }
      } catch (observation) {
        throw this.reconciliationFailure(
          'failed to read guard ref after operation CAS failure', original, observation, next, fact, expectedRevision, commit,
        );
      }
      if (guardRevision !== guard.expected) {
        return { kind: 'retry', head: expected, reason: 'guard_changed' };
      }
      if (isExactRefLock(original, this.options.realGitDir, [operationRef(next.operationId), guard.ref])) {
        return { kind: 'retry', head: expected, reason: 'ref_locked' };
      }
    }

    const evidence = [
      ...gitEvidence(original), `expected=${expectedRevision}`, `unadoptedCommit=${commit}`,
      `observed=${observed?.revision ?? '<absent>'}`,
    ];
    if (observed !== null && expected !== null && observed.revision === expected.revision) {
      throw error(
        'backend_failure', 'operation ref CAS failed without advancing the record', next.operationId,
        original.cause, evidence,
      );
    }
    throw error(
      'backend_failure', 'operation ref CAS failed without a valid observed successor', next.operationId,
      original.cause, evidence,
    );
  }

  private async write(
    expected: OperationHead | null,
    next: OperationRecord,
    fact?: OperationWriteFact,
    guard?: RefGuard,
  ): Promise<GuardedReplaceResult> {
    const checked = assertOperationRecord(next, next.operationId);
    if (expected !== null && !operationInputsMatch(expected.record.input, checked.input)) {
      throw error('invalid_argument', 'operation record update changed its bound input', next.operationId);
    }
    if (expected?.record.kind === 'begin' && expected.record.state === 'ready') {
      if (canonicalOperationRecord(expected.record) !== canonicalOperationRecord(checked)) {
        throw error('invalid_argument', 'ready begin record is immutable', next.operationId);
      }
      await this.confirmExisting(expected);
      return { kind: 'written', head: expected };
    }
    const blob = await this.gitWrite(
      ['hash-object', '-w', '--stdin'], next.operationId, fact, canonicalOperationRecord(checked),
    );
    const tree = await this.gitWrite(['mktree'], next.operationId, fact, `100644 blob ${blob}\trecord.json\n`);
    const previouslyRetained = expected === null ? [] : retainedContentVersions(expected.record);
    const retained = retainedContentVersions(checked)
      .filter(version => !previouslyRetained.includes(version));
    const parents = [...(expected === null ? [] : [expected.revision]), ...retained]
      .filter((value, index, all) => all.indexOf(value) === index);
    const commit = await this.gitWrite([
      'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', 'version operation record',
    ], next.operationId, fact);
    const expectedRevision = expected?.revision ?? ZERO_SHA;
    let cas: GitResult;
    try {
      cas = await this.gitExec(
        guard === undefined
          ? ['update-ref', operationRef(next.operationId), commit, expectedRevision]
          : ['update-ref', '--stdin'],
        this.ownedPolicy(),
        guard === undefined ? {} : { stdin: guardedRefTransaction({
          ref: operationRef(next.operationId), next: commit, expected: expectedRevision,
        }, guard) },
        next.operationId, fact,
      );
    } catch (cause) {
      if (cause instanceof VersionStoreError && cause.context.commit.kind === 'applied') throw cause;
      if (!this.isUnknownUpdateFailure(cause)) throw cause;
      return this.reconcileFailedWrite(expected, next, blob, tree, commit, fact, guard, cause);
    }
    if (cas.ok) {
      const head = { revision: commit, record: checked };
      await this.confirmDurability(next.operationId, [blob, tree, commit], fact);
      await this.ensureWorkspaceLocator(head, { canonicalConfirmed: true });
      return { kind: 'written', head };
    }
    return this.reconcileFailedWrite(expected, next, blob, tree, commit, fact, guard, cas);
  }

  private withoutRetry(result: GuardedReplaceResult): ReplaceResult {
    if (result.kind === 'retry') throw new Error('journal retry without a guard invariant');
    return result;
  }

  async claim(input: OperationInput, initial: OperationRecord): Promise<OperationHead> {
    validateOperationIdentity(input.operationId);
    if (!operationInputsMatch(initial.input, input)) {
      throw error('invalid_argument', 'initial operation record does not match claim input', input.operationId);
    }
    const existing = await this.readForAction(input.operationId);
    if (existing !== null) {
      if (!operationInputsMatch(existing.record.input, input)) {
        throw error('invalid_argument', 'operationId replayed with different kind or inputs', input.operationId);
      }
      await this.confirmExisting(existing);
      return existing;
    }
    const result = this.withoutRetry(await this.write(null, initial));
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
    return this.withoutRetry(await this.write(expected, next, fact));
  }

  async replaceIfRef(
    expected: OperationHead,
    next: OperationRecord,
    guard: RefGuard,
    fact?: OperationWriteFact,
  ): Promise<GuardedReplaceResult> {
    if (expected.record.operationId !== next.operationId) {
      throw error('invalid_argument', 'operation replacement changed operationId', next.operationId);
    }
    return this.write(expected, next, fact, guard);
  }

  async importCreateOnly(record: OperationRecord): Promise<OperationHead> {
    const checked = assertOperationRecord(record);
    const existing = await this.readForAction(checked.operationId);
    if (existing !== null) {
      if (canonicalOperationRecord(existing.record) !== canonicalOperationRecord(checked)) {
        throw error('record_corrupt', 'imported operation does not match the existing journal fact', checked.operationId);
      }
      await this.confirmExisting(existing);
      return existing;
    }
    const result = this.withoutRetry(await this.write(null, checked));
    if (canonicalOperationRecord(result.head.record) !== canonicalOperationRecord(checked)) {
      throw error('record_corrupt', 'operation import lost the legacy fact during CAS contention', checked.operationId);
    }
    return result.head;
  }


  /** Only called while repository format migration owns the initialization lock. */
  async establishWorkspaceLocators(): Promise<void> {
    const visit = async (prefix: string): Promise<void> => {
      const raw = await this.git(['for-each-ref', '--count=65',
        '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)',
        `${OPERATION_REF_PREFIX}${prefix}*`], this.ownedPolicy(), undefined, undefined, true);
      if (raw === '') return;
      if (!raw.endsWith('\n')) throw error('record_corrupt', 'incomplete migration ref listing', undefined, undefined, [raw]);
      const rows = raw.slice(0, -1).split('\n').map(line => line.split('\0'));
      for (const fields of rows) {
        if (fields.length !== 4 || !/^refs\/version\/operations\/[0-9a-f]{64}$/.test(fields[0]) ||
            !fields[0].startsWith(`${OPERATION_REF_PREFIX}${prefix}`) ||
            !SHA1_RE.test(fields[1]) || fields[2] !== 'commit' || fields[3] !== '') {
          throw error('record_corrupt', 'invalid migration operation ref', undefined, undefined, fields);
        }
      }
      if (rows.length > 64) {
        if (prefix.length >= 64) throw error('record_corrupt', 'duplicate migration operation ref');
        for (const digit of '0123456789abcdef') await visit(prefix + digit);
        return;
      }
      const heads = await this.readRevisionsBatch(
        rows.map(([, revision]) => ({ revision })), this.ownedPolicy(),
      );
      for (let index = 0; index < rows.length; index++) {
        const [ref, revision] = rows[index];
        const head = heads[index];
        if (ref !== operationRef(head.record.operationId)) {
          throw error('record_corrupt', 'migration operation identity is not bound to its canonical ref',
            head.record.operationId, undefined, [ref, revision]);
        }
        if (head.record.kind === 'begin' && head.record.state === 'ready') await this.confirmExisting(head);
      }
    };
    await visit('');
  }

  private async findWorkspaceWithPolicy(
    workspaceId: string, policy: GitDiagnosticPolicy,
  ): Promise<WorkspaceRecord | null> {
    // Non-generated opaque strings cannot name a workspace; never place them in argv.
    if (!/^ws-[0-9a-f]{24}$/.test(workspaceId)) return null;
    const ref = this.workspaceRef(workspaceId);
    const revision = await this.directCommitRef(ref, policy);
    if (revision === null) return null;
    const head = await this.readCommitRevision(revision, undefined, policy);
    const record = head.record;
    if (record.kind !== 'begin' || record.state !== 'ready' || record.data.workspaceId !== workspaceId) {
      throw error('record_corrupt', 'workspace locator does not name its ready creation record',
        record.operationId, undefined, [ref, revision]);
    }
    if (await this.directCommitRef(operationRef(record.operationId), policy, record.operationId) !== revision) {
      throw error('record_corrupt', 'workspace locator and canonical creation record disagree',
        record.operationId, undefined, [ref, revision, operationRef(record.operationId)]);
    }
    return record.data;
  }

  async findWorkspace(workspaceId: string): Promise<WorkspaceRecord | null> {
    return this.findWorkspaceWithPolicy(workspaceId, { kind: 'readonly' });
  }

  async findWorkspaceForAction(workspaceId: string): Promise<WorkspaceRecord | null> {
    return this.findWorkspaceWithPolicy(workspaceId, this.ownedPolicy());
  }
}
