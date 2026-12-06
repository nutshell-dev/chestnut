/**
 * Version repository neutral observation and explicit open lifecycle (Phase 2319 D).
 *
 * Observation is deliberately audit-free and write-free: it never creates directories,
 * takes locks, writes Git configuration, refreshes an index, or repairs ownership.
 * Creation, legacy adoption and interrupted initialization remain serialized by the
 * original O_EXCL initialization lock; a fully ready repository bypasses that lock.
 */
import * as path from 'path';
import { isFileNotFound, type FileSystem } from '../fs/index.js';
import { formatErr, newUuid, sha256Hex } from '../node-utils/index.js';
import { exec as defaultExec, type ProcessExecError } from '../process-exec/index.js';
import {
  emitVersionStoreAuditChecked,
  emitVersionStoreInitFailed,
} from './audit-emit.js';
import { observeVersionStoreGitStderr } from './git-diagnostics.js';
import {
  VersionStoreError,
  type RepositoryInspection,
  type RepositoryInspectionOptions,
  type VersionFailureContext,
  type VersionStoreOptions,
} from './version-types.js';

export const VERSION_REPOSITORY_DESCRIPTOR = '.version-store-repository.json';
export const VERSION_INIT_LOCK = '.version-store-init.lock';
const PUBLISHED_REF = 'refs/version/published';
const STATE_DIR = '.git/version-store';
const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA1_RE = /^[0-9a-f]{40}$/;
const VERSION_OPEN_WAIT_MS = 10_000;
const VERSION_OPEN_POLL_MS = 20;

interface RepositoryDescriptor {
  schema: 1;
  repositoryId: string;
  backend: 'git';
  state: 'initializing' | 'ready';
  storageFormat: 1;
}

interface DescriptorObservation {
  value?: Partial<RepositoryDescriptor>;
  complete?: RepositoryDescriptor;
  inspection?: RepositoryInspection;
}

interface GitProbe {
  realGitDir: string;
  config: Readonly<Record<string, string | undefined>>;
}

interface ObservationDetails {
  inspection: RepositoryInspection;
  descriptor?: Partial<RepositoryDescriptor>;
  realGitDir?: string;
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
type Exec = typeof defaultExec;
type NodeExecError = Error & Partial<ProcessExecError> & { stdout?: string };

function context(evidence: readonly string[] = []): VersionFailureContext {
  return { stage: 'observe', evidence, commit: { kind: 'not_applied' } };
}

function observationFailed(message: string, cause?: unknown, evidence: readonly string[] = []): VersionStoreError {
  return new VersionStoreError('observation_failed', message, {
    cause,
    context: context([...evidence, ...(cause === undefined ? [] : [formatErr(cause)])]),
  });
}

function incompatible(reason: string, evidence: readonly string[] = []): RepositoryInspection {
  return { kind: 'incompatible', reason, evidence };
}

function incomplete(evidence: readonly string[]): RepositoryInspection {
  return { kind: 'incomplete', evidence };
}

function processEvidence(error: NodeExecError): string[] {
  return [
    `exitCode=${String(error.exitCode)}`,
    `signal=${String(error.signal)}`,
    `killed=${String(error.killed)}`,
    `termination=${error.termination === undefined ? 'undefined' : JSON.stringify(error.termination)}`,
    `stdout=${error.stdout ?? '<unavailable>'}`,
    `stderr=${error.stderr ?? '<unavailable>'}`,
    `output=${error.output ?? '<unavailable>'}`,
  ];
}

function gitFailureEvidence(error: GitFailure): string[] {
  return [
    `exitCode=${error.exitCode}`,
    `stdout=${error.stdout ?? '<unavailable>'}`,
    `stderr=${error.stderr ?? '<unavailable>'}`,
    `output=${error.output}`,
  ];
}

const OBSERVATION_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };

/** Explicit --git-dir/--work-tree prevents every read from discovering a parent repo. */
async function observationGit(
  execute: Exec,
  repositoryDir: string,
  realGitDir: string,
  realRoot: string,
  args: readonly string[],
): Promise<GitResult> {
  try {
    const result = await execute('git', [
      '--git-dir', realGitDir,
      '--work-tree', realRoot,
      ...args,
    ], { cwd: repositoryDir, env: OBSERVATION_ENV });
    return {
      ok: true,
      stdout: result.stdout.trim(),
      stderr: result.stderr?.trim() ?? '',
    };
  } catch (error) {
    const execError = error as NodeExecError;
    const unknown = typeof execError.exitCode !== 'number' ||
      (typeof execError.signal === 'string' && execError.signal.length > 0) ||
      execError.killed === true || execError.maxBufferExceeded === true ||
      execError.termination !== undefined;
    if (unknown) {
      throw observationFailed(
        `git ${args[0]} observation outcome unknown: ${execError.message.slice(0, 300)}`,
        error,
        processEvidence(execError),
      );
    }
    return {
      ok: false,
      exitCode: execError.exitCode as number,
      output: execError.output ?? execError.message,
      stdout: execError.stdout,
      stderr: execError.stderr,
      cause: error,
    };
  }
}

async function readOptional(fs: FileSystem, rel: string): Promise<string | undefined> {
  try {
    return await fs.read(rel);
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw observationFailed(`failed to read ${rel}: ${formatErr(error)}`, error, [`path=${rel}`]);
  }
}

async function statOptional(fs: FileSystem, rel: string) {
  try {
    return await fs.stat(rel);
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw observationFailed(`failed to stat ${rel}: ${formatErr(error)}`, error, [`path=${rel}`]);
  }
}

async function listOptional(fs: FileSystem, rel: string) {
  try {
    return await fs.list(rel);
  } catch (error) {
    if (isFileNotFound(error)) return [];
    throw observationFailed(`failed to list ${rel}: ${formatErr(error)}`, error, [`path=${rel}`]);
  }
}

function validateCoordinates(options: RepositoryInspectionOptions): RepositoryInspection | undefined {
  if (!path.isAbsolute(options.repositoryDir)) {
    throw new VersionStoreError('invalid_argument', `repositoryDir must be absolute: ${options.repositoryDir}`, {
      context: { stage: 'validate', evidence: [], commit: { kind: 'not_applied' } },
    });
  }
  let resolved: string;
  try {
    resolved = options.fs.resolve('.');
  } catch (error) {
    throw observationFailed(`failed to resolve repository FileSystem root: ${formatErr(error)}`, error);
  }
  if (path.normalize(resolved) !== path.normalize(path.resolve(options.repositoryDir))) {
    return incompatible('FileSystem base directory does not match repositoryDir', [
      `repositoryDir=${path.normalize(path.resolve(options.repositoryDir))}`,
      `fsRoot=${path.normalize(resolved)}`,
    ]);
  }
  return undefined;
}

async function readDescriptor(fs: FileSystem): Promise<DescriptorObservation> {
  const raw = await readOptional(fs, VERSION_REPOSITORY_DESCRIPTOR);
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { inspection: incompatible('repository descriptor is not valid JSON', [formatErr(error)]) };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { inspection: incompatible('repository descriptor is not an object') };
  }
  const value = parsed as Partial<RepositoryDescriptor>;
  if (value.schema !== undefined && value.schema !== 1) {
    return { value, inspection: incompatible(`unsupported repository descriptor schema: ${String(value.schema)}`) };
  }
  if (value.backend !== undefined && value.backend !== 'git') {
    return { value, inspection: incompatible(`unsupported repository backend: ${String(value.backend)}`) };
  }
  if (value.storageFormat !== undefined && value.storageFormat !== 1) {
    return { value, inspection: incompatible(`unsupported repository storage format: ${String(value.storageFormat)}`) };
  }
  if (value.state !== undefined && value.state !== 'initializing' && value.state !== 'ready') {
    return { value, inspection: incompatible(`unsupported repository state: ${String(value.state)}`) };
  }
  if (
    value.schema !== 1 || value.backend !== 'git' || value.storageFormat !== 1 ||
    (value.state !== 'initializing' && value.state !== 'ready') ||
    typeof value.repositoryId !== 'string' || value.repositoryId.length === 0
  ) {
    return { value, inspection: incomplete(['partial-repository-descriptor']) };
  }
  return { value, complete: value as RepositoryDescriptor };
}

async function probeGit(
  options: RepositoryInspectionOptions,
  execute: Exec,
): Promise<{ probe?: GitProbe; inspection?: RepositoryInspection }> {
  const { fs, repositoryDir } = options;
  const gitStat = await statOptional(fs, '.git');
  if (gitStat === undefined) return {};
  if (!gitStat.isDirectory) {
    return { inspection: incompatible('repository .git must be a local directory, not a pointer file') };
  }
  let realRoot: string;
  let realGitDir: string;
  try {
    realRoot = await fs.realpath('.');
    realGitDir = await fs.realpath('.git');
  } catch (error) {
    return { inspection: incompatible('failed to resolve a local independent Git root', [formatErr(error)]) };
  }
  if (realGitDir !== path.join(realRoot, '.git')) {
    return {
      inspection: incompatible('repository .git resolves outside the local independent root', [
        `realRoot=${realRoot}`, `realGitDir=${realGitDir}`,
      ]),
    };
  }
  const gitDir = await observationGit(
    execute, repositoryDir, realGitDir, realRoot,
    ['rev-parse', '--path-format=absolute', '--git-dir'],
  );
  if (!gitDir.ok || gitDir.stdout !== realGitDir) {
    return {
      inspection: incompatible('repository is not a valid local Git repository', [
        `resolvedGitDir=${realGitDir}`,
        ...(gitDir.ok ? [`gitDir=${gitDir.stdout}`] : gitFailureEvidence(gitDir)),
      ]),
    };
  }
  const top = await observationGit(
    execute, repositoryDir, realGitDir, realRoot,
    ['rev-parse', '--path-format=absolute', '--show-toplevel'],
  );
  if (!top.ok || top.stdout !== realRoot) {
    return {
      inspection: incompatible('repository is not an independent Git root', [
        `realRoot=${realRoot}`,
        ...(top.ok ? [`topLevel=${top.stdout}`] : gitFailureEvidence(top)),
      ]),
    };
  }
  const format = await observationGit(
    execute, repositoryDir, realGitDir, realRoot, ['rev-parse', '--show-object-format'],
  );
  if (!format.ok || format.stdout !== 'sha1') {
    return {
      inspection: incompatible('repository object format is not sha1', [
        ...(format.ok ? [`objectFormat=${format.stdout}`] : gitFailureEvidence(format)),
      ]),
    };
  }
  const config: Record<string, string | undefined> = {};
  for (const key of [
    'user.name', 'user.email', 'chestnut.versionstore', 'core.fsync', 'core.fsyncMethod',
  ]) {
    const result = await observationGit(
      execute, repositoryDir, realGitDir, realRoot, ['config', '--local', '--get', key],
    );
    config[key] = result.ok ? result.stdout : undefined;
  }
  return { probe: { realGitDir, config } };
}

async function objectType(
  options: RepositoryInspectionOptions,
  execute: Exec,
  probe: GitProbe,
  oid: string,
  expected: 'commit' | 'tree',
): Promise<boolean> {
  if (!SHA1_RE.test(oid)) return false;
  const realRoot = path.dirname(probe.realGitDir);
  const result = await observationGit(
    execute, options.repositoryDir, probe.realGitDir, realRoot, ['cat-file', '-t', oid],
  );
  return result.ok && result.stdout === expected;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function parseRecord(fs: FileSystem, rel: string): Promise<Record<string, unknown> | undefined> {
  const raw = await readOptional(fs, rel);
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Legacy adoption requires every persisted operation record to agree with its
 * deterministic path and referenced Git objects. This is intentionally read-only.
 */
async function validateRecords(
  options: RepositoryInspectionOptions,
  execute: Exec,
  probe: GitProbe,
): Promise<readonly string[]> {
  const { fs } = options;
  const evidence: string[] = [];
  const workspaces = new Map<string, Record<string, unknown>>();
  for (const entry of await listOptional(fs, `${STATE_DIR}/workspaces`)) {
    if (!entry.isFile || !entry.name.endsWith('.json')) continue;
    const rel = `${STATE_DIR}/workspaces/${entry.name}`;
    const record = await parseRecord(fs, rel);
    const workspaceId = record?.workspaceId;
    if (
      record === undefined || record.schema !== 1 || record.kind !== 'workspace' ||
      typeof workspaceId !== 'string' || entry.name !== `${workspaceId}.json` ||
      typeof record.operationId !== 'string' || typeof record.base !== 'string' ||
      record.branch !== `refs/version/workspaces/${workspaceId}` ||
      typeof record.path !== 'string' || !path.isAbsolute(record.path) ||
      typeof record.gitDir !== 'string' ||
      !(record.gitDir as string).startsWith(`${probe.realGitDir}${path.sep}worktrees${path.sep}`) ||
      !(await objectType(options, execute, probe, record.base, 'commit'))
    ) {
      evidence.push(`invalid-workspace-record:${rel}`);
      continue;
    }
    const tip = await observationGit(
      execute, options.repositoryDir, probe.realGitDir, path.dirname(probe.realGitDir),
      ['rev-parse', '--verify', '--quiet', `${record.branch as string}^{commit}`],
    );
    if (!tip.ok || !SHA1_RE.test(tip.stdout)) {
      evidence.push(`unresolved-workspace-ref:${rel}`);
      continue;
    }
    workspaces.set(workspaceId, record);
  }

  for (const workspaceDir of await listOptional(fs, `${STATE_DIR}/saves`)) {
    if (!workspaceDir.isDirectory) continue;
    for (const entry of await listOptional(fs, `${STATE_DIR}/saves/${workspaceDir.name}`)) {
      if (!entry.isFile || !entry.name.endsWith('.json')) continue;
      const rel = `${STATE_DIR}/saves/${workspaceDir.name}/${entry.name}`;
      const record = await parseRecord(fs, rel);
      if (record === undefined) {
        evidence.push(`invalid-save-record:${rel}`);
        continue;
      }
      const workspaceId = record.workspaceId;
      const operationId = record.operationId;
      const expectedHash = typeof workspaceId === 'string' && typeof operationId === 'string'
        ? sha256Hex(`save:${workspaceId}:${operationId}`) : '';
      const status = record.status ?? 'completed';
      let valid = record.schema === 1 && record.kind === 'save' &&
        workspaceDir.name === workspaceId && workspaces.has(workspaceId as string) &&
        entry.name === `${expectedHash}.json` && typeof record.messageSha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(record.messageSha256) &&
        (status === 'prepared' || status === 'completed') &&
        (status !== 'prepared' || record.version === undefined);
      if (valid && status === 'completed') {
        valid = typeof record.version === 'string' &&
          await objectType(options, execute, probe, record.version, 'commit');
      }
      if (valid && record.tree !== undefined) {
        valid = typeof record.tree === 'string' && await objectType(options, execute, probe, record.tree, 'tree');
      }
      if (valid && record.baseTip !== undefined) {
        valid = typeof record.baseTip === 'string' && await objectType(options, execute, probe, record.baseTip, 'commit');
      }
      if (valid && record.candidate !== undefined) {
        valid = typeof record.candidate === 'string' && typeof record.baseTip === 'string' &&
          await objectType(options, execute, probe, record.candidate, 'commit');
      }
      if (!valid) evidence.push(`invalid-save-record:${rel}`);
    }
  }

  for (const entry of await listOptional(fs, `${STATE_DIR}/publishes`)) {
    if (!entry.isFile || !entry.name.endsWith('.json')) continue;
    const rel = `${STATE_DIR}/publishes/${entry.name}`;
    const record = await parseRecord(fs, rel);
    if (record === undefined) {
      evidence.push(`invalid-publish-record:${rel}`);
      continue;
    }
    const operationId = record.operationId;
    const expectedHash = typeof operationId === 'string' ? sha256Hex(`publish:${operationId}`) : '';
    const attempts = record?.attempts;
    let valid = record.schema === 1 && record.kind === 'publish' &&
      entry.name === `${expectedHash}.json` && typeof record.candidate === 'string' &&
      typeof record.prefix === 'string' && typeof record.metadataSha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(record.metadataSha256) &&
      (record.status === 'prepared' || record.status === 'completed') && Array.isArray(attempts) &&
      await objectType(options, execute, probe, record.candidate, 'commit');
    if (valid && record.expectedPathRevision !== null) {
      valid = typeof record.expectedPathRevision === 'string' &&
        await objectType(options, execute, probe, record.expectedPathRevision, 'commit');
    }
    if (valid && record.metadata !== undefined) {
      valid = typeof record.metadata === 'string' && sha256Hex(record.metadata) === record.metadataSha256;
    }
    if (valid) {
      for (const attempt of attempts as unknown[]) {
        if (!isRecord(attempt) || typeof attempt.commit !== 'string' || typeof attempt.base !== 'string' ||
          !(await objectType(options, execute, probe, attempt.commit, 'commit')) ||
          !(await objectType(options, execute, probe, attempt.base, 'commit'))) {
          valid = false;
          break;
        }
      }
    }
    if (valid && record.status === 'completed') {
      const result = record.result;
      if (!isRecord(result)) {
        valid = false;
      } else if (result.kind === 'published') {
        valid = typeof result.version === 'string' && await objectType(options, execute, probe, result.version, 'commit');
      } else if (result.kind === 'conflict') {
        valid = typeof result.current === 'string' && typeof result.retainedCandidate === 'string' &&
          await objectType(options, execute, probe, result.current, 'commit') &&
          await objectType(options, execute, probe, result.retainedCandidate, 'commit');
      } else {
        valid = false;
      }
    }
    if (!valid) evidence.push(`invalid-publish-record:${rel}`);
  }
  return evidence;
}

async function operationalEvidence(
  options: RepositoryInspectionOptions,
  execute: Exec,
  probe: GitProbe,
  requireCurrentConfig: boolean,
): Promise<readonly string[]> {
  const evidence: string[] = [];
  if (probe.config['chestnut.versionstore'] !== '1918') evidence.push('missing-version-store-marker');
  if (requireCurrentConfig) {
    if (probe.config['user.name'] !== 'chestnut') evidence.push('invalid-user.name');
    if (probe.config['user.email'] !== 'chestnut@local') evidence.push('invalid-user.email');
    if (probe.config['core.fsync'] !== 'all') evidence.push('invalid-core.fsync');
    if (probe.config['core.fsyncMethod'] !== 'fsync') evidence.push('invalid-core.fsyncMethod');
  }
  const gitArgs = [probe.realGitDir, path.dirname(probe.realGitDir)] as const;
  const head = await observationGit(
    execute, options.repositoryDir, ...gitArgs, ['symbolic-ref', 'HEAD'],
  );
  if (!head.ok || head.stdout !== PUBLISHED_REF) evidence.push('HEAD-not-bound-to-published');
  const published = await observationGit(
    execute, options.repositoryDir, ...gitArgs,
    ['rev-parse', '--verify', '--quiet', `${PUBLISHED_REF}^{commit}`],
  );
  if (!published.ok || !SHA1_RE.test(published.stdout) ||
    !(await objectType(options, execute, probe, published.stdout, 'commit'))) {
    evidence.push('published-ref-not-a-valid-commit');
  }
  evidence.push(...await validateRecords(options, execute, probe));
  return evidence;
}

async function observeRepository(
  options: RepositoryInspectionOptions,
  execute: Exec,
): Promise<ObservationDetails> {
  const coordinateFailure = validateCoordinates(options);
  if (coordinateFailure !== undefined) return { inspection: coordinateFailure };
  const descriptor = await readDescriptor(options.fs);
  if (descriptor.inspection?.kind === 'incompatible') {
    return { inspection: descriptor.inspection, descriptor: descriptor.value };
  }
  const gitStat = await statOptional(options.fs, '.git');
  const lockStat = await statOptional(options.fs, VERSION_INIT_LOCK);
  if (gitStat === undefined) {
    if (descriptor.complete?.state === 'ready') {
      return {
        inspection: incomplete(['ready-descriptor-without-git-backend']),
        descriptor: descriptor.complete,
      };
    }
    if (descriptor.value !== undefined || lockStat !== undefined) {
      return {
        inspection: descriptor.inspection ?? incomplete([
          ...(descriptor.value !== undefined ? ['initializing-repository-descriptor'] : []),
          ...(lockStat !== undefined ? ['initialization-lock-present'] : []),
        ]),
        descriptor: descriptor.value,
      };
    }
    return { inspection: { kind: 'absent' } };
  }

  const probed = await probeGit(options, execute);
  if (probed.inspection !== undefined || probed.probe === undefined) {
    const failure = probed.inspection ?? incompatible('Git backend observation failed');
    // A creator may have published its initializing descriptor and still be inside
    // git init. Only that owned, transient shape waits for lock-holder revalidation;
    // pointers, external roots and all descriptor-less foreign Git remain incompatible.
    if (
      descriptor.complete?.state === 'initializing' && failure.kind === 'incompatible' &&
      failure.reason === 'repository is not a valid local Git repository'
    ) {
      return {
        inspection: incomplete(['repository-initialization-in-progress', failure.reason, ...failure.evidence]),
        descriptor: descriptor.complete,
      };
    }
    return { inspection: failure, descriptor: descriptor.value };
  }
  const probe = probed.probe;
  if (descriptor.complete === undefined) {
    if (descriptor.value !== undefined) {
      return {
        inspection: descriptor.inspection ?? incomplete(['partial-repository-descriptor']),
        descriptor: descriptor.value,
        realGitDir: probe.realGitDir,
      };
    }
    if (probe.config['chestnut.versionstore'] !== '1918') {
      return {
        inspection: incompatible('local Git repository has no VersionStore ownership marker', [
          'foreign-git-repository',
          `chestnut.versionstore=${probe.config['chestnut.versionstore'] ?? '<absent>'}`,
        ]),
        realGitDir: probe.realGitDir,
      };
    }
    const evidence = await operationalEvidence(options, execute, probe, false);
    return {
      inspection: incomplete(evidence.length === 0
        ? ['legacy-adoption-required']
        : ['version-store-marker-present', ...evidence]),
      realGitDir: probe.realGitDir,
    };
  }

  if (descriptor.complete.state === 'initializing') {
    return {
      inspection: incomplete(['repository-initialization-in-progress']),
      descriptor: descriptor.complete,
      realGitDir: probe.realGitDir,
    };
  }
  const evidence = await operationalEvidence(options, execute, probe, true);
  if (evidence.length > 0) {
    return {
      inspection: incomplete(['ready-descriptor-backend-incomplete', ...evidence]),
      descriptor: descriptor.complete,
      realGitDir: probe.realGitDir,
    };
  }
  return {
    inspection: { kind: 'ready', repositoryId: descriptor.complete.repositoryId },
    descriptor: descriptor.complete,
    realGitDir: probe.realGitDir,
  };
}

/** Public neutral, audit-free and zero-write repository observation. */
export async function inspectVersionRepository(
  options: RepositoryInspectionOptions,
): Promise<RepositoryInspection> {
  return (await observeRepository(options, defaultExec)).inspection;
}

function openFailure(
  kind: 'repository_absent' | 'repository_incompatible' | 'repo_init_failed' | 'persistence_unconfirmed',
  message: string,
  cause?: unknown,
  evidence: readonly string[] = [],
): VersionStoreError {
  return new VersionStoreError(kind, message, {
    cause,
    context: { stage: 'open', evidence, commit: { kind: 'not_applied' } },
  });
}

class GitRepositoryLifecycle {
  constructor(
    private readonly options: VersionStoreOptions,
    private readonly execute: Exec,
  ) {}

  private async failAudited(error: VersionStoreError, reason: string): Promise<never> {
    await emitVersionStoreAuditChecked(this.options.fs, {
      event: 'snapshot_version_init_failed',
      detail: { dir: this.options.repositoryDir, kind: error.kind, reason },
    }, error.context, () => emitVersionStoreInitFailed(this.options.audit, {
      dir: this.options.repositoryDir,
      kind: error.kind,
      reason,
    }), error);
    throw error;
  }

  private async gitExec(
    args: readonly string[],
    opts: { gitDir?: string; stdin?: string; commit?: string } = {},
  ): Promise<GitResult> {
    const fullArgs = opts.gitDir === undefined ? [...args] : ['--git-dir', opts.gitDir, ...args];
    try {
      const result = await this.execute('git', fullArgs, {
        cwd: this.options.repositoryDir,
        env: OBSERVATION_ENV,
        stdin: opts.stdin,
      });
      await observeVersionStoreGitStderr(
        this.options.fs, this.options.audit, this.options.repositoryDir, result.stderr,
        {
          stage: 'open',
          evidence: [`command=git ${args[0]}`],
          commit: opts.commit === undefined
            ? { kind: 'not_applied' }
            : { kind: 'applied', version: opts.commit as never },
        },
      );
      return { ok: true, stdout: result.stdout.trim(), stderr: result.stderr?.trim() ?? '' };
    } catch (error) {
      if (error instanceof VersionStoreError) throw error;
      const execError = error as NodeExecError;
      const unknown = typeof execError.exitCode !== 'number' ||
        (typeof execError.signal === 'string' && execError.signal.length > 0) ||
        execError.killed === true || execError.maxBufferExceeded === true ||
        execError.termination !== undefined;
      if (unknown) {
        throw new VersionStoreError(
          'backend_failure',
          `git ${args[0]} execution outcome unknown: ${execError.message.slice(0, 300)}`,
          {
            cause: error,
            context: {
              stage: 'open',
              evidence: processEvidence(execError),
              commit: { kind: opts.commit === undefined ? 'not_applied' : 'unknown' },
            },
          },
        );
      }
      return {
        ok: false,
        exitCode: execError.exitCode as number,
        output: execError.output ?? execError.message,
        stdout: execError.stdout,
        stderr: execError.stderr,
        cause: error,
      };
    }
  }

  private async git(args: readonly string[], opts: { gitDir?: string; stdin?: string } = {}) {
    const result = await this.gitExec(args, opts);
    if (!result.ok) {
      throw new VersionStoreError('backend_failure', `git ${args[0]} failed: ${result.output.slice(0, 300)}`, {
        cause: result.cause,
        context: {
          stage: 'open',
          evidence: gitFailureEvidence(result),
          commit: { kind: 'not_applied' },
        },
      });
    }
    return result;
  }

  private async confirmDescriptor(): Promise<void> {
    try {
      this.options.fs.syncSync(VERSION_REPOSITORY_DESCRIPTOR);
      this.options.fs.syncSync('.');
    } catch (error) {
      throw openFailure(
        'persistence_unconfirmed',
        `repository descriptor durability confirmation failed: ${formatErr(error)}`,
        error,
        [`descriptor=${VERSION_REPOSITORY_DESCRIPTOR}`],
      );
    }
  }

  private async writeDescriptor(descriptor: RepositoryDescriptor): Promise<void> {
    let receipt;
    try {
      receipt = await this.options.fs.writeAtomic(
        VERSION_REPOSITORY_DESCRIPTOR,
        JSON.stringify(descriptor),
      );
    } catch (error) {
      throw openFailure(
        'persistence_unconfirmed',
        `failed to write repository descriptor: ${formatErr(error)}`,
        error,
        [`descriptor=${VERSION_REPOSITORY_DESCRIPTOR}`, `state=${descriptor.state}`],
      );
    }
    if (receipt.kind !== 'durable') {
      throw openFailure(
        'persistence_unconfirmed',
        `repository descriptor is visible but not durable (${receipt.kind})`,
        receipt.error,
        [
          `descriptor=${VERSION_REPOSITORY_DESCRIPTOR}`,
          `state=${descriptor.state}`,
          `receipt=${receipt.kind}`,
          formatErr(receipt.error),
        ],
      );
    }
  }

  private async acquireInitLock(): Promise<void> {
    const deadline = Date.now() + VERSION_OPEN_WAIT_MS;
    for (;;) {
      try {
        await this.options.fs.writeExclusive(VERSION_INIT_LOCK, String(process.pid));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw openFailure(
            'repo_init_failed',
            `version-store initialization lock acquire failed: ${formatErr(error)}`,
            error,
            [formatErr(error)],
          );
        }
        if (Date.now() >= deadline) {
          const failure = openFailure(
            'repo_init_failed',
            `timed out waiting for concurrent version-store initialization (lock: ${VERSION_INIT_LOCK}); site preserved`,
            error,
            [formatErr(error)],
          );
          return this.failAudited(
            failure,
            `initialization lock wait timed out after ${VERSION_OPEN_WAIT_MS}ms (lock: ${VERSION_INIT_LOCK}); site preserved`,
          );
        }
        await new Promise(resolve => setTimeout(resolve, VERSION_OPEN_POLL_MS));
      }
    }
  }

  private async initializeLocked(observation: ObservationDetails): Promise<string> {
    let descriptor: RepositoryDescriptor;
    const existing = observation.descriptor;
    if (
      existing?.schema === 1 && existing.backend === 'git' && existing.storageFormat === 1 &&
      (existing.state === 'initializing' || existing.state === 'ready') &&
      typeof existing.repositoryId === 'string' && existing.repositoryId.length > 0
    ) {
      // A prior non-durable receipt may have made the descriptor visible. Confirm
      // the original file and parent before any further irreversible Git stage.
      await this.confirmDescriptor();
      descriptor = { ...existing, repositoryId: existing.repositoryId } as RepositoryDescriptor;
      if (descriptor.state !== 'initializing') {
        descriptor = { ...descriptor, state: 'initializing' };
        await this.writeDescriptor(descriptor);
      }
    } else {
      descriptor = {
        schema: 1,
        repositoryId: typeof existing?.repositoryId === 'string' && existing.repositoryId.length > 0
          ? existing.repositoryId
          : newUuid(),
        backend: 'git',
        state: 'initializing',
        storageFormat: 1,
      };
      // The identity is generated exactly once inside the initialization lock.
      await this.writeDescriptor(descriptor);
    }

    if (!(await this.options.fs.exists('.git'))) {
      const initialized = await this.gitExec(['init']);
      if (!initialized.ok) {
        const failure = openFailure(
          'repo_init_failed',
          `git init failed: ${initialized.output.slice(0, 300)}`,
          initialized.cause,
          gitFailureEvidence(initialized),
        );
        return this.failAudited(failure, initialized.output);
      }
    }

    const probed = await probeGit(this.options, this.execute);
    if (probed.probe === undefined) {
      const inspection = probed.inspection;
      const reason = inspection?.kind === 'incompatible'
        ? inspection.reason
        : 'Git backend did not initialize';
      const evidence = inspection?.kind === 'incompatible' ? inspection.evidence : [];
      const failure = openFailure('repository_incompatible', reason, undefined, evidence);
      return this.failAudited(failure, evidence.join('\n') || reason);
    }
    const realGitDir = probed.probe.realGitDir;

    for (const [key, value] of [
      ['user.name', 'chestnut'],
      ['user.email', 'chestnut@local'],
      ['chestnut.versionstore', '1918'],
      ['core.fsync', 'all'],
      ['core.fsyncMethod', 'fsync'],
    ] as const) {
      const current = await this.gitExec(['config', '--local', '--get', key], { gitDir: realGitDir });
      if (current.ok && current.stdout === value) continue;
      const set = await this.gitExec(['config', '--local', key, value], { gitDir: realGitDir });
      if (!set.ok) {
        const recheck = await this.gitExec(['config', '--local', '--get', key], { gitDir: realGitDir });
        if (!(recheck.ok && recheck.stdout === value)) {
          throw openFailure(
            'repo_init_failed',
            `git config ${key} failed: ${set.output.slice(0, 300)}`,
            set.cause,
            gitFailureEvidence(set),
          );
        }
      }
    }

    const published = await this.gitExec(
      ['rev-parse', '--verify', '--quiet', `${PUBLISHED_REF}^{commit}`],
      { gitDir: realGitDir },
    );
    if (!published.ok) {
      const emptyTree = (await this.git(['mktree'], { gitDir: realGitDir, stdin: '' })).stdout;
      const initialCommit = (await this.git(
        ['commit-tree', emptyTree, '-m', 'version-store init'],
        { gitDir: realGitDir },
      )).stdout;
      const cas = await this.gitExec(
        ['update-ref', PUBLISHED_REF, initialCommit, ZERO_SHA],
        { gitDir: realGitDir, commit: initialCommit },
      );
      if (!cas.ok) {
        const recheck = await this.gitExec(
          ['rev-parse', '--verify', '--quiet', `${PUBLISHED_REF}^{commit}`],
          { gitDir: realGitDir },
        );
        if (!recheck.ok) {
          const failure = new VersionStoreError(
            'repo_init_failed',
            `published ref init failed: ${cas.output.slice(0, 300)}`,
            {
              cause: cas.cause,
              context: {
                stage: 'open',
                evidence: gitFailureEvidence(cas),
                commit: { kind: 'unknown' },
              },
            },
          );
          return this.failAudited(failure, cas.output);
        }
      }
    }
    await this.git(['symbolic-ref', 'HEAD', PUBLISHED_REF], { gitDir: realGitDir });
    const finalProbe = await probeGit(this.options, this.execute);
    if (finalProbe.probe === undefined) {
      throw openFailure('repository_incompatible', 'Git backend disappeared during initialization');
    }
    const finalEvidence = await operationalEvidence(this.options, this.execute, finalProbe.probe, true);
    if (finalEvidence.length > 0) {
      throw openFailure(
        'repo_init_failed',
        'repository backend is still incomplete after initialization',
        undefined,
        finalEvidence,
      );
    }
    await this.writeDescriptor({ ...descriptor, state: 'ready' });
    return realGitDir;
  }

  async open(): Promise<{ realGitDir: string }> {
    const initial = await observeRepository(this.options, this.execute);
    if (initial.inspection.kind === 'ready') {
      if (initial.realGitDir === undefined) {
        throw observationFailed('ready repository observation did not retain its Git root');
      }
      // Also covers a previous committed-but-unconfirmed ready receipt. fsync does
      // not rewrite bytes or timestamps and the ready path never takes the lock.
      await this.confirmDescriptor();
      return { realGitDir: initial.realGitDir };
    }
    if (initial.inspection.kind === 'incompatible') {
      const failure = openFailure(
        'repository_incompatible',
        initial.inspection.reason,
        undefined,
        initial.inspection.evidence,
      );
      return this.failAudited(failure, initial.inspection.reason);
    }
    if (initial.inspection.kind === 'absent') {
      if (this.options.openMode === 'existing') {
        throw openFailure('repository_absent', `version repository is absent: ${this.options.repositoryDir}`);
      }
      try {
        await this.options.fs.ensureDir('.');
        this.options.fs.syncSync('.');
      } catch (error) {
        throw openFailure(
          'persistence_unconfirmed',
          `repository root creation was not confirmed: ${formatErr(error)}`,
          error,
        );
      }
    }

    await this.acquireInitLock();
    let failed = false;
    let primary: unknown;
    let realGitDir = '';
    try {
      const current = await observeRepository(this.options, this.execute);
      if (current.inspection.kind === 'ready') {
        if (current.realGitDir === undefined) {
          throw observationFailed('ready repository observation did not retain its Git root');
        }
        await this.confirmDescriptor();
        realGitDir = current.realGitDir;
      } else if (current.inspection.kind === 'incompatible') {
        const failure = openFailure(
          'repository_incompatible',
          current.inspection.reason,
          undefined,
          current.inspection.evidence,
        );
        await this.failAudited(failure, current.inspection.reason);
      } else if (current.inspection.kind === 'absent' && this.options.openMode === 'existing') {
        throw openFailure('repository_absent', `version repository is absent: ${this.options.repositoryDir}`);
      } else {
        realGitDir = await this.initializeLocked(current);
      }
    } catch (error) {
      // silent: primary is rethrown after release; dual failure is preserved by AggregateError.
      failed = true;
      primary = error;
    }

    try {
      await this.options.fs.delete(VERSION_INIT_LOCK);
    } catch (releaseError) {
      const cause = failed
        ? new AggregateError([primary, releaseError], 'initialization and lock release failed')
        : releaseError;
      const failure = openFailure(
        'repo_init_failed',
        'initialization lock release failed; site preserved',
        cause,
        [formatErr(cause)],
      );
      return this.failAudited(failure, `initialization lock release failed: ${formatErr(releaseError)}`);
    }
    if (failed) throw primary;
    return { realGitDir };
  }
}

/** Internal factory entry: execute is fixed at construction and never public. */
export async function openGitVersionRepository(
  options: VersionStoreOptions,
  execute: Exec,
): Promise<{ realGitDir: string }> {
  return new GitRepositoryLifecycle(options, execute).open();
}
