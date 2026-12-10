/** Private, one-shot import of format-1 JSON operation records into the Git journal. */
import * as path from 'path';
import { isFileNotFound, type FileSystem } from '../fs/index.js';
import { formatErr, sha256Hex } from '../node-utils/index.js';
import { exec as defaultExec, type ProcessExecError } from '../process-exec/index.js';
import {
  assertOperationRecord,
  canonicalOperationRecord,
  SHA1_RE,
  SHA256_RE,
  type OperationRecord,
  type PublishRecord,
  type SaveRecord,
  type WorkspaceRecord,
} from './operation-records.js';
import type { OperationJournal } from './operation-journal.js';
import { preserveGitDiagnostic, type GitDiagnosticPolicy } from './git-diagnostics.js';
import { VersionStoreError } from './version-types.js';
import { VERSION_GIT_SYNC_ARGS } from './git-execution-policy.js';

const STATE_DIR = '.git/version-store';
type Exec = typeof defaultExec;
type NodeExecError = Error & Partial<ProcessExecError> & { stdout?: string };

export interface LegacyOperationFacts {
  records: OperationRecord[];
  evidence: string[];
}

interface LegacyOptions {
  repositoryDir: string;
  realGitDir: string;
  /** Exact original repository alias used only by zero-write archive observation. */
  originalRepositoryDir?: string;
  fs: FileSystem;
  execute: Exec;
  diagnostics: GitDiagnosticPolicy;
}

interface GitFailure {
  ok: false;
  exitCode: number;
  output: string;
  stdout?: string;
  stderr?: string;
  cause: unknown;
}

type GitResult = { ok: true; stdout: string; stderr: string } | GitFailure;

function observationFailed(
  message: string, cause?: unknown, evidence: readonly string[] = [],
): VersionStoreError {
  return new VersionStoreError('observation_failed', message, {
    cause,
    context: {
      stage: 'observe',
      evidence: [...evidence, ...(cause === undefined ? [] : [formatErr(cause)])],
      commit: { kind: 'unknown' },
    },
  });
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

function diagnosticContext(options: LegacyOptions) {
  return {
    stage: options.diagnostics.kind === 'readonly' ? 'observe' : 'open',
    evidence: [] as readonly string[],
    commit: { kind: 'unknown' } as const,
  };
}

async function listOptional(fs: FileSystem, rel: string, options?: { includeDirs: boolean }) {
  try { return await fs.list(rel, options); } catch (cause) {
    if (isFileNotFound(cause)) return [];
    throw observationFailed(`failed to list legacy records at ${rel}`, cause);
  }
}

async function readOptional(fs: FileSystem, rel: string): Promise<string | undefined> {
  try { return await fs.read(rel); } catch (cause) {
    if (isFileNotFound(cause)) return undefined;
    throw observationFailed(`failed to read legacy record ${rel}`, cause);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validOperationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}

async function git(options: LegacyOptions, args: readonly string[]): Promise<GitResult> {
  try {
    const result = await options.execute('git', [
      ...VERSION_GIT_SYNC_ARGS, '--git-dir', options.realGitDir, ...args,
    ], {
      cwd: options.repositoryDir,
      env: { GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' },
    });
    await preserveGitDiagnostic(
      options.diagnostics, options.repositoryDir, result.stderr, diagnosticContext(options),
    );
    return { ok: true, stdout: result.stdout.trim(), stderr: result.stderr?.trim() ?? '' };
  } catch (cause) {
    if (cause instanceof VersionStoreError) throw cause;
    const error = cause as NodeExecError;
    if (typeof error.exitCode !== 'number' || error.killed === true || error.maxBufferExceeded === true ||
      error.termination !== undefined || (typeof error.signal === 'string' && error.signal.length > 0)) {
      throw observationFailed(`legacy Git observation failed: git ${args[0]}`, cause, processEvidence(error));
    }
    const failure: GitFailure = {
      ok: false,
      exitCode: error.exitCode,
      output: error.output ?? error.message,
      stdout: error.stdout,
      stderr: error.stderr,
      cause,
    };
    await preserveGitDiagnostic(
      options.diagnostics, options.repositoryDir, failure.stderr, diagnosticContext(options), failure.cause,
    );
    return failure;
  }
}

async function objectType(options: LegacyOptions, oid: unknown, type: 'commit' | 'tree'): Promise<boolean> {
  if (typeof oid !== 'string' || !SHA1_RE.test(oid)) return false;
  const result = await git(options, ['cat-file', '-t', oid]);
  if (!result.ok) {
    throw observationFailed(`failed to inspect legacy Git object type: ${oid}`, result.cause, gitEvidence(result));
  }
  return result.stdout === type;
}

async function refValue(options: LegacyOptions, ref: string): Promise<string | null> {
  const result = await git(options, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (result.ok) return SHA1_RE.test(result.stdout) ? result.stdout : null;
  if (result.exitCode === 1 && (result.stdout ?? '') === '' && (result.stderr ?? '') === '') return null;
  throw observationFailed(`failed to resolve legacy Git ref: ${ref}`, result.cause, gitEvidence(result));
}

async function isAncestor(options: LegacyOptions, ancestor: string, descendant: string): Promise<boolean> {
  const result = await git(options, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.ok) return true;
  if (result.exitCode === 1 && (result.stdout ?? '') === '' && (result.stderr ?? '') === '') return false;
  throw observationFailed(
    `failed to check legacy version ancestry: ${ancestor} -> ${descendant}`, result.cause, gitEvidence(result),
  );
}

function workspaceIdFor(operationId: string): string {
  return `ws-${sha256Hex(`begin:${operationId}`).slice(0, 24)}`;
}

/** Validate every legacy record and all cross-record collisions before any import write. */
export async function scanLegacyOperationRecords(options: LegacyOptions): Promise<LegacyOperationFacts> {
  const { fs } = options;
  const evidence: string[] = [];
  const records: OperationRecord[] = [];
  const sources = new Map<string, string>();
  const workspaces = new Map<string, WorkspaceRecord>();
  const parsed: Array<{ source: string; record: OperationRecord }> = [];

  const collide = (operationId: string, source: string): boolean => {
    const previous = sources.get(operationId);
    if (previous !== undefined) {
      evidence.push(`operation-id-collision:${operationId}:${previous}:${source}`);
      return true;
    }
    sources.set(operationId, source);
    return false;
  };

  for (const entry of await listOptional(fs, `${STATE_DIR}/workspaces`)) {
    if (!entry.isFile || !entry.name.endsWith('.json')) continue;
    const source = `${STATE_DIR}/workspaces/${entry.name}`;
    const raw = await readOptional(fs, source);
    let value: unknown;
    try { value = raw === undefined ? undefined : JSON.parse(raw); } catch {
      // silent: malformed legacy JSON becomes explicit validation evidence below.
      value = undefined;
    }
    if (!isObject(value)) { evidence.push(`invalid-workspace-record:${source}`); continue; }
    const operationId = value.operationId;
    const workspaceId = value.workspaceId;
    const valid = value.schema === 1 && value.kind === 'workspace' && validOperationId(operationId) &&
      workspaceId === workspaceIdFor(operationId) && entry.name === `${workspaceId}.json` &&
      await objectType(options, value.base, 'commit') &&
      value.branch === `refs/version/workspaces/${workspaceId}` &&
      typeof value.path === 'string' && path.isAbsolute(value.path) &&
      typeof value.gitDir === 'string' && path.isAbsolute(value.gitDir) &&
      path.normalize(value.gitDir) === value.gitDir &&
      path.dirname(value.gitDir) === path.join(
        options.originalRepositoryDir === undefined
          ? options.realGitDir
          : path.join(options.originalRepositoryDir, '.git'),
        'worktrees',
      );
    if (!valid || (await refValue(options, value.branch as string)) === null) {
      evidence.push(`invalid-workspace-record:${source}`);
      continue;
    }
    const originalData = value as unknown as WorkspaceRecord;
    const data = options.originalRepositoryDir === undefined ? originalData : {
      ...originalData,
      gitDir: path.join(options.realGitDir, 'worktrees', path.basename(originalData.gitDir)),
    };
    workspaces.set(data.workspaceId, data);
    parsed.push({ source, record: {
      schema: 2, kind: 'begin', operationId: data.operationId,
      input: { kind: 'begin', operationId: data.operationId, base: data.base },
      state: 'ready', data,
    } });
  }

  for (const workspaceDir of await listOptional(fs, `${STATE_DIR}/saves`, { includeDirs: true })) {
    if (!workspaceDir.isDirectory) continue;
    for (const entry of await listOptional(fs, `${STATE_DIR}/saves/${workspaceDir.name}`)) {
      if (!entry.isFile || !entry.name.endsWith('.json')) continue;
      const source = `${STATE_DIR}/saves/${workspaceDir.name}/${entry.name}`;
      const raw = await readOptional(fs, source);
      let value: unknown;
      try { value = raw === undefined ? undefined : JSON.parse(raw); } catch {
      // silent: malformed legacy JSON becomes explicit validation evidence below.
      value = undefined;
    }
      if (!isObject(value)) { evidence.push(`invalid-save-record:${source}`); continue; }
      const operationId = value.operationId;
      const workspaceId = value.workspaceId;
      const expectedHash = validOperationId(operationId) && typeof workspaceId === 'string'
        ? sha256Hex(`save:${workspaceId}:${operationId}`) : '';
      const status = value.status ?? 'completed';
      let valid = value.schema === 1 && value.kind === 'save' && validOperationId(operationId) &&
        workspaceDir.name === workspaceId && workspaces.has(workspaceId as string) &&
        entry.name === `${expectedHash}.json` && SHA256_RE.test(value.messageSha256 as string) &&
        (status === 'prepared' || status === 'completed') &&
        (status !== 'prepared' || value.version === undefined);
      if (valid && status === 'completed') {
        valid = await objectType(options, value.version, 'commit');
        if (valid) {
          const branch = workspaces.get(workspaceId as string)?.branch;
          valid = branch !== undefined && await isAncestor(options, value.version as string, branch);
        }
      }
      if (valid && value.tree !== undefined) valid = await objectType(options, value.tree, 'tree');
      if (valid && value.baseTip !== undefined) valid = await objectType(options, value.baseTip, 'commit');
      if (valid && value.candidate !== undefined) {
        valid = typeof value.baseTip === 'string' && await objectType(options, value.candidate, 'commit');
        if (valid) {
          const attemptRef = `refs/version/attempts/save-${workspaceId}-${expectedHash.slice(0, 16)}`;
          valid = (await refValue(options, attemptRef)) === value.candidate;
        }
      }
      if (valid && status === 'prepared' && value.candidate === undefined) {
        const attemptRef = `refs/version/attempts/save-${workspaceId}-${expectedHash.slice(0, 16)}`;
        const retained = await refValue(options, attemptRef);
        if (retained !== null) {
          // This is the valid crash window after commit-tree but before the
          // candidate receipt; baseTip is required to resume the same CAS.
          valid = typeof value.baseTip === 'string' && await objectType(options, retained, 'commit');
        }
      }
      if (!valid) { evidence.push(`invalid-save-record:${source}`); continue; }
      const data = { ...value, status } as unknown as SaveRecord;
      parsed.push({ source, record: {
        schema: 2, kind: 'save', operationId: data.operationId,
        input: {
          kind: 'save', operationId: data.operationId, workspaceId: data.workspaceId,
          message: null, messageSha256: data.messageSha256,
        },
        data,
      } });
    }
  }

  for (const entry of await listOptional(fs, `${STATE_DIR}/publishes`)) {
    if (!entry.isFile || !entry.name.endsWith('.json')) continue;
    const source = `${STATE_DIR}/publishes/${entry.name}`;
    const raw = await readOptional(fs, source);
    let value: unknown;
    try { value = raw === undefined ? undefined : JSON.parse(raw); } catch {
      // silent: malformed legacy JSON becomes explicit validation evidence below.
      value = undefined;
    }
    if (!isObject(value)) { evidence.push(`invalid-publish-record:${source}`); continue; }
    const operationId = value.operationId;
    const expectedHash = validOperationId(operationId) ? sha256Hex(`publish:${operationId}`) : '';
    const attempts = value.attempts;
    let valid = value.schema === 1 && value.kind === 'publish' && validOperationId(operationId) &&
      entry.name === `${expectedHash}.json` && await objectType(options, value.candidate, 'commit') &&
      typeof value.prefix === 'string' && value.prefix.length > 0 && SHA256_RE.test(value.metadataSha256 as string) &&
      (value.status === 'prepared' || value.status === 'completed') && Array.isArray(attempts);
    if (valid && value.expectedPathRevision !== null) {
      valid = await objectType(options, value.expectedPathRevision, 'commit');
    }
    if (valid && value.metadata !== undefined) {
      valid = typeof value.metadata === 'string' && sha256Hex(value.metadata) === value.metadataSha256;
    }
    if (valid) {
      for (let index = 0; index < (attempts as unknown[]).length; index++) {
        const attempt = (attempts as unknown[])[index];
        if (!isObject(attempt) || !(await objectType(options, attempt.commit, 'commit')) ||
          !(await objectType(options, attempt.base, 'commit'))) {
          valid = false;
          break;
        }
        const attemptRef = `refs/version/attempts/publish-${expectedHash.slice(0, 16)}-${index}`;
        if ((await refValue(options, attemptRef)) !== attempt.commit) { valid = false; break; }
      }
    }
    if (valid && value.status === 'completed') {
      const result = value.result;
      if (!isObject(result)) valid = false;
      else if (result.kind === 'published') {
        valid = await objectType(options, result.version, 'commit');
        if (valid) {
          const published = await refValue(options, 'refs/version/published');
          valid = published !== null && await isAncestor(options, result.version as string, published);
        }
      } else if (result.kind === 'conflict') {
        valid = await objectType(options, result.current, 'commit') &&
          await objectType(options, result.retainedCandidate, 'commit');
      } else valid = false;
    }
    if (!valid) { evidence.push(`invalid-publish-record:${source}`); continue; }
    const data = value as unknown as PublishRecord;
    parsed.push({ source, record: {
      schema: 2, kind: 'publish', operationId: data.operationId,
      input: {
        kind: 'publish', operationId: data.operationId, candidate: data.candidate,
        prefix: data.prefix, expectedPathRevision: data.expectedPathRevision,
        metadata: data.metadata ?? null, metadataSha256: data.metadataSha256,
      },
      data,
    } });
  }

  for (const item of parsed) {
    collide(item.record.operationId, item.source);
    try { records.push(assertOperationRecord(item.record)); } catch {
      // silent: a failed migrated shape is retained as explicit validation evidence.
      evidence.push(`invalid-migrated-record:${item.source}`);
    }
  }
  return { records, evidence };
}

/** Import create-only, then re-read every item before the caller may describe format 2. */
export async function importLegacyOperationRecords(
  journal: OperationJournal,
  facts: LegacyOperationFacts,
): Promise<void> {
  if (facts.evidence.length > 0) throw new Error('legacy import requires a fully validated record set');
  for (const record of facts.records) await journal.importCreateOnly(record);
  for (const record of facts.records) {
    const observed = await journal.readForAction(record.operationId);
    if (observed === null || canonicalOperationRecord(observed.record) !== canonicalOperationRecord(record)) {
      throw new VersionStoreError('record_corrupt', 'legacy operation import verification failed', {
        context: {
          stage: 'open', operationId: record.operationId, evidence: [], commit: { kind: 'unknown' },
        },
      });
    }
  }
}
