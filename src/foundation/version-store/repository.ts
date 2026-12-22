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
import { formatErr, newUuid } from '../node-utils/index.js';
import { exec as defaultExec, type ProcessExecError } from '../process-exec/index.js';
import {
  emitVersionStoreAuditChecked,
  emitVersionStoreInitFailed,
} from './audit-emit.js';
import { preserveGitDiagnostic, type GitDiagnosticPolicy } from './git-diagnostics.js';
import { VERSION_GIT_IDENTITY, VERSION_GIT_SYNC_ARGS } from './git-execution-policy.js';
import { GitOperationJournal } from './operation-journal.js';
import { importLegacyOperationRecords, scanLegacyOperationRecords } from './legacy-records.js';
import {
  VersionStoreError,
  type RepositoryInspection,
  type RepositoryInspectionOptions,
  type VersionFailureContext,
  type LibraryInspectionOptions,
  type ResolvedVersionStoreOptions,
} from './version-types.js';
import { resolveLibrary } from './library-layout.js';

export const VERSION_REPOSITORY_DESCRIPTOR = '.version-store-repository.json';
export const VERSION_INIT_LOCK = '.version-store-init.lock';
const PUBLISHED_REF = 'refs/version/published';
const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA1_RE = /^[0-9a-f]{40}$/;
const VERSION_OPEN_WAIT_MS = 10_000;
const VERSION_OPEN_POLL_MS = 20;
const REQUIRED_LOCAL_CONFIG = [
  ['user.name', 'chestnut'],
  ['user.email', 'chestnut@local'],
  ['chestnut.versionstore', '1918'],
  ['core.fsync', 'all'],
  ['core.fsyncMethod', 'fsync'],
] as const;
const REQUIRED_LOCAL_CONFIG_REGEX =
  '^(user\\.name|user\\.email|chestnut\\.versionstore|core\\.fsync|core\\.fsyncmethod)$';

function parseNullConfigMap(raw: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const entry of raw.split('\0')) {
    if (entry.length === 0) continue;
    const sep = entry.indexOf('\n');
    if (sep === -1) {
      values.set(entry.toLowerCase(), '');
    } else {
      values.set(entry.slice(0, sep).toLowerCase(), entry.slice(sep + 1));
    }
  }
  return values;
}

interface RepositoryDescriptor {
  schema: 1;
  repositoryId: string;
  backend: 'git';
  state: 'initializing' | 'ready';
  storageFormat: 1 | 2 | 3;
}

interface DescriptorObservation {
  value?: Partial<RepositoryDescriptor>;
  complete?: RepositoryDescriptor;
  inspection?: RepositoryInspection;
}

interface GitProbe {
  realGitDir: string;
}

type WriteIntent = 'create' | 'resume' | 'adopt' | 'upgrade';

interface ObservationOptions extends RepositoryInspectionOptions {
  originalRepositoryDir?: string;
}

interface ObservationDetails {
  inspection: RepositoryInspection;
  descriptor?: Partial<RepositoryDescriptor>;
  realGitDir?: string;
  /** Private proof produced by observation; never inferred from public evidence. */
  writeIntent?: Exclude<WriteIntent, 'create'>;
  /** A creator owns the lock but has not published its descriptor yet. */
  waitOnly?: true;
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
  policy: GitDiagnosticPolicy,
  args: readonly string[],
  raw = false,
): Promise<GitResult> {
  const diagnosticContext = (): VersionFailureContext => ({
    stage: policy.kind === 'readonly' ? 'observe' : 'open',
    evidence: [`command=git ${args[0]}`],
    commit: { kind: 'unknown' },
  });
  try {
    const result = await execute('git', [
      '--git-dir', realGitDir,
      '--work-tree', realRoot,
      ...args,
    ], { cwd: repositoryDir, env: OBSERVATION_ENV });
    await preserveGitDiagnostic(policy, repositoryDir, result.stderr, diagnosticContext());
    return {
      ok: true,
      stdout: raw ? result.stdout : result.stdout.trim(),
      stderr: result.stderr?.trim() ?? '',
    };
  } catch (error) {
    if (error instanceof VersionStoreError) throw error;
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
    const failure: GitFailure = {
      ok: false,
      exitCode: execError.exitCode as number,
      output: execError.output ?? execError.message,
      stdout: execError.stdout,
      stderr: execError.stderr,
      cause: error,
    };
    await preserveGitDiagnostic(policy, repositoryDir, failure.stderr, diagnosticContext(), failure.cause);
    return failure;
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
  if (value.storageFormat !== undefined && value.storageFormat !== 1 && value.storageFormat !== 2 && value.storageFormat !== 3) {
    return { value, inspection: incompatible(`unsupported repository storage format: ${String(value.storageFormat)}`) };
  }
  if (value.state !== undefined && value.state !== 'initializing' && value.state !== 'ready') {
    return { value, inspection: incompatible(`unsupported repository state: ${String(value.state)}`) };
  }
  if (
    value.schema !== 1 || value.backend !== 'git' ||
    (value.storageFormat !== 1 && value.storageFormat !== 2 && value.storageFormat !== 3) ||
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
  policy: GitDiagnosticPolicy,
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
  const probe = await observationGit(
    execute, repositoryDir, realGitDir, realRoot, policy,
    ['rev-parse', '--path-format=absolute', '--git-dir', '--show-toplevel', '--show-object-format'],
    true,
  );
  if (!probe.ok) {
    return {
      inspection: incompatible('repository is not a valid local Git repository', [
        `resolvedGitDir=${realGitDir}`,
        ...gitFailureEvidence(probe),
      ]),
    };
  }
  if (probe.stdout === `${realGitDir}\n${realRoot}\nsha1\n`) {
    return { probe: { realGitDir } };
  }
  const lines = probe.stdout.endsWith('\n') ? probe.stdout.slice(0, -1).split('\n') : [];
  if (lines.length !== 3 || lines[0] !== realGitDir) {
    return {
      inspection: incompatible('repository is not a valid local Git repository', [
        `resolvedGitDir=${realGitDir}`,
        `gitDir=${lines[0] ?? probe.stdout}`,
      ]),
    };
  }
  if (lines[1] !== realRoot) {
    return {
      inspection: incompatible('repository is not an independent Git root', [
        `realRoot=${realRoot}`,
        `topLevel=${lines[1]}`,
      ]),
    };
  }
  return {
    inspection: incompatible('repository object format is not sha1', [
      `objectFormat=${lines[2]}`,
    ]),
  };
}

/** Read one last value; retain diagnostics and distinguish absence from failure. */
async function readLegacyMarker(
  options: RepositoryInspectionOptions,
  execute: Exec,
  policy: GitDiagnosticPolicy,
  realGitDir: string,
): Promise<string | undefined> {
  const result = await observationGit(
    execute, options.repositoryDir, realGitDir, path.dirname(realGitDir), policy,
    ['config', '--local', '--get', 'chestnut.versionstore'], true,
  );
  if (result.ok) return result.stdout.trim();
  if (result.exitCode === 1 && (result.stdout ?? '') === '' && (result.stderr ?? '') === '') {
    return undefined;
  }
  throw observationFailed('failed to read Git ownership marker', result.cause, gitFailureEvidence(result));
}

async function objectType(
  options: RepositoryInspectionOptions,
  execute: Exec,
  policy: GitDiagnosticPolicy,
  probe: GitProbe,
  oid: string,
  expected: 'commit' | 'tree',
): Promise<boolean> {
  if (!SHA1_RE.test(oid)) return false;
  const realRoot = path.dirname(probe.realGitDir);
  const result = await observationGit(
    execute, options.repositoryDir, probe.realGitDir, realRoot, policy, ['cat-file', '-t', oid],
  );
  if (!result.ok) {
    throw observationFailed(`failed to inspect Git object type: ${oid}`, result.cause, gitFailureEvidence(result));
  }
  return result.stdout === expected;
}

async function operationalEvidence(
  options: ObservationOptions,
  execute: Exec,
  policy: GitDiagnosticPolicy,
  probe: GitProbe,
  storageFormat: 1 | 2 | 3 = 1,
): Promise<readonly string[]> {
  const evidence: string[] = [];
  const gitArgs = [probe.realGitDir, path.dirname(probe.realGitDir)] as const;
  const head = await observationGit(
    execute, options.repositoryDir, ...gitArgs, policy, ['symbolic-ref', 'HEAD'],
  );
  if (!head.ok || head.stdout !== PUBLISHED_REF) evidence.push('HEAD-not-bound-to-published');
  const published = await observationGit(
    execute, options.repositoryDir, ...gitArgs, policy,
    ['rev-parse', '--verify', '--quiet', `${PUBLISHED_REF}^{commit}`],
  );
  if (!published.ok && (published.exitCode !== 1 ||
    (published.stdout ?? '') !== '' || (published.stderr ?? '') !== '')) {
    throw observationFailed('failed to resolve the published ref', published.cause, gitFailureEvidence(published));
  }
  if (!published.ok || !SHA1_RE.test(published.stdout)) {
    evidence.push('published-ref-not-a-valid-commit');
  }
  if (storageFormat === 1) {
    const legacy = await scanLegacyOperationRecords({
      repositoryDir: options.repositoryDir,
      realGitDir: probe.realGitDir,
      originalRepositoryDir: options.originalRepositoryDir,
      fs: options.fs,
      execute,
      diagnostics: policy,
    });
    evidence.push(...legacy.evidence);
  }
  return evidence;
}

async function observeRepository(
  options: ObservationOptions,
  execute: Exec,
  policy: GitDiagnosticPolicy,
  { ownsInitLock }: { ownsInitLock?: true } = {},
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
    if (descriptor.value !== undefined || (lockStat !== undefined && ownsInitLock !== true)) {
      const resumable = descriptor.complete?.state === 'initializing' &&
        descriptor.complete.storageFormat === 1;
      return {
        inspection: descriptor.inspection ?? incomplete([
          ...(descriptor.value !== undefined ? ['initializing-repository-descriptor'] : []),
          ...(lockStat !== undefined && ownsInitLock !== true ? ['initialization-lock-present'] : []),
        ]),
        descriptor: descriptor.value,
        ...(resumable ? { writeIntent: 'resume' as const } : {}),
        ...(descriptor.value === undefined && lockStat !== undefined && ownsInitLock !== true
          ? { waitOnly: true as const }
          : {}),
      };
    }
    return { inspection: { kind: 'absent' } };
  }

  const probed = await probeGit(options, execute, policy);
  if (probed.inspection !== undefined || probed.probe === undefined) {
    const failure = probed.inspection ?? incompatible('Git backend observation failed');
    // A creator may have published its initializing descriptor and still be inside
    // git init. Only that owned, transient shape waits for lock-holder revalidation;
    // pointers, external roots and all descriptor-less foreign Git remain incompatible.
    if (
      descriptor.complete?.state === 'initializing' && descriptor.complete.storageFormat === 1 &&
      failure.kind === 'incompatible' &&
      failure.reason === 'repository is not a valid local Git repository'
    ) {
      return {
        inspection: incomplete(['repository-initialization-in-progress', failure.reason, ...failure.evidence]),
        descriptor: descriptor.complete,
        writeIntent: 'resume',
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
    const marker = await readLegacyMarker(options, execute, policy, probe.realGitDir);
    if (marker !== '1918') {
      return {
        inspection: incompatible('local Git repository has no VersionStore ownership marker', [
          'foreign-git-repository',
          `chestnut.versionstore=${marker ?? '<absent>'}`,
        ]),
        realGitDir: probe.realGitDir,
      };
    }
    const evidence = await operationalEvidence(options, execute, policy, probe);
    return {
      inspection: incomplete(evidence.length === 0
        ? ['legacy-adoption-required']
        : ['version-store-marker-present', ...evidence]),
      realGitDir: probe.realGitDir,
      ...(evidence.length === 0 ? { writeIntent: 'adopt' as const } : {}),
    };
  }

  if (descriptor.complete.state === 'initializing') {
    return {
      inspection: incomplete(['repository-initialization-in-progress']),
      descriptor: descriptor.complete,
      realGitDir: probe.realGitDir,
      ...([1, 2].includes(descriptor.complete.storageFormat) ? { writeIntent: 'resume' as const } : {}),
    };
  }
  const evidence = await operationalEvidence(options, execute, policy, probe, descriptor.complete.storageFormat);
  if (evidence.length > 0) {
    return {
      inspection: incomplete(['ready-descriptor-backend-incomplete', ...evidence]),
      descriptor: descriptor.complete,
      realGitDir: probe.realGitDir,
    };
  }
  if (descriptor.complete.storageFormat !== 3) {
    return {
      inspection: incomplete([descriptor.complete.storageFormat === 1
        ? 'operation-record-upgrade-required' : 'workspace-locator-upgrade-required']),
      descriptor: descriptor.complete,
      realGitDir: probe.realGitDir,
      writeIntent: 'upgrade',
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
  options: LibraryInspectionOptions,
): Promise<RepositoryInspection> {
  const lib = resolveLibrary(options);
  return (await observeRepository({
    repositoryDir: lib.repositoryDir,
    fs: lib.fs,
  }, defaultExec, { kind: 'readonly' })).inspection;
}

export interface GitArchiveObservation {
  realGitDir: string;
  storageFormat: 1 | 2 | 3;
}

/** Archive admits only a complete ready backend, including the two pending-upgrade shapes. */
export async function observeGitVersionRepositoryForArchive(
  options: ObservationOptions,
  execute: Exec,
  policy: GitDiagnosticPolicy,
): Promise<GitArchiveObservation> {
  const observed = await observeRepository(options, execute, policy);
  const descriptor = observed.descriptor;
  const complete = descriptor?.schema === 1 && descriptor.backend === 'git' &&
    (descriptor.storageFormat === 1 || descriptor.storageFormat === 2 || descriptor.storageFormat === 3) &&
    descriptor.state === 'ready' && typeof descriptor.repositoryId === 'string' &&
    descriptor.repositoryId.length > 0 && observed.realGitDir !== undefined;
  const inspection = observed.inspection;
  const pendingUpgrade = inspection.kind === 'incomplete' && inspection.evidence.length === 1 &&
    ((descriptor?.storageFormat === 1 && inspection.evidence[0] === 'operation-record-upgrade-required') ||
      (descriptor?.storageFormat === 2 && inspection.evidence[0] === 'workspace-locator-upgrade-required'));
  if (complete && observed.realGitDir !== undefined && descriptor !== undefined &&
    (descriptor.storageFormat === 1 || descriptor.storageFormat === 2 || descriptor.storageFormat === 3) &&
    ((inspection.kind === 'ready' && descriptor.storageFormat === 3) || pendingUpgrade)) {
    return { realGitDir: observed.realGitDir, storageFormat: descriptor.storageFormat };
  }
  if (inspection.kind === 'absent') throw openFailure('repository_absent', 'version repository is absent');
  throw openFailure(
    'repository_incompatible',
    'version repository is not a complete ready archive shape',
    undefined,
    [
      ...(inspection.kind === 'incompatible' ? [inspection.reason] : []),
      ...(inspection.kind === 'incomplete' || inspection.kind === 'incompatible' ? inspection.evidence : []),
    ],
  );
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

function admitWrite(
  observation: ObservationDetails,
  mode: 'existing' | 'create-if-absent',
): WriteIntent {
  if (observation.inspection.kind === 'absent') {
    if (mode === 'create-if-absent') return 'create';
    throw openFailure('repository_absent', 'version repository is absent');
  }
  if (observation.writeIntent !== undefined) return observation.writeIntent;
  const evidence = observation.inspection.kind === 'incomplete' ||
    observation.inspection.kind === 'incompatible'
    ? observation.inspection.evidence
    : [];
  throw openFailure(
    'repository_incompatible',
    'repository has no proven initialization or upgrade path',
    undefined,
    evidence,
  );
}

class GitRepositoryLifecycle {
  constructor(
    private readonly options: ResolvedVersionStoreOptions,
    private readonly execute: Exec,
  ) {}

  private auditOnlyPolicy(): GitDiagnosticPolicy {
    return { kind: 'audit-only', audit: this.options.audit };
  }

  private ownedPolicy(): GitDiagnosticPolicy {
    return { kind: 'owned', fs: this.options.fs, audit: this.options.audit };
  }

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
    opts: { gitDir?: string; stdin?: string; commit?: string; raw?: boolean } = {},
  ): Promise<GitResult> {
    const fullArgs = opts.gitDir === undefined ? [...args] : ['--git-dir', opts.gitDir, ...args];
    try {
      const result = await this.execute('git', [...VERSION_GIT_SYNC_ARGS, ...fullArgs], {
        cwd: this.options.repositoryDir,
        env: { ...OBSERVATION_ENV, ...VERSION_GIT_IDENTITY },
        stdin: opts.stdin,
      });
      await preserveGitDiagnostic(
        this.ownedPolicy(), this.options.repositoryDir, result.stderr,
        {
          stage: 'open',
          evidence: [`command=git ${args[0]}`],
          commit: opts.commit === undefined
            ? { kind: 'not_applied' }
            : { kind: 'applied', version: opts.commit as never },
        },
      );
      return { ok: true, stdout: opts.raw ? result.stdout : result.stdout.trim(), stderr: result.stderr?.trim() ?? '' };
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
      const failure: GitFailure = {
        ok: false,
        exitCode: execError.exitCode as number,
        output: execError.output ?? execError.message,
        stdout: execError.stdout,
        stderr: execError.stderr,
        cause: error,
      };
      await preserveGitDiagnostic(this.ownedPolicy(), this.options.repositoryDir, failure.stderr, {
        stage: 'open',
        evidence: [`command=git ${args[0]}`],
        commit: { kind: opts.commit === undefined ? 'not_applied' : 'unknown' },
      }, failure.cause);
      return failure;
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

  /** Return a valid published commit, or undefined only when the raw ref is proven absent. */
  private async publishedCommit(realGitDir: string): Promise<string | undefined> {
    const gitArgs = [realGitDir, path.dirname(realGitDir)] as const;
    const raw = await observationGit(
      this.execute, this.options.repositoryDir, ...gitArgs, this.ownedPolicy(),
      ['show-ref', '--verify', '--quiet', PUBLISHED_REF],
    );
    if (!raw.ok) {
      if (raw.exitCode === 1 && (raw.stdout ?? '') === '' && (raw.stderr ?? '') === '') return undefined;
      throw observationFailed(
        'failed to establish whether the raw published ref exists',
        raw.cause,
        gitFailureEvidence(raw),
      );
    }
    const published = await observationGit(
      this.execute, this.options.repositoryDir, ...gitArgs, this.ownedPolicy(),
      ['rev-parse', '--verify', '--quiet', `${PUBLISHED_REF}^{commit}`],
    );
    if (!published.ok && (published.exitCode !== 1 ||
      (published.stdout ?? '') !== '' || (published.stderr ?? '') !== '')) {
      throw observationFailed('failed to resolve the raw published ref', published.cause, gitFailureEvidence(published));
    }
    if (
      !published.ok || !SHA1_RE.test(published.stdout) ||
      !(await objectType(
        this.options, this.execute, this.ownedPolicy(), { realGitDir }, published.stdout, 'commit',
      ))
    ) {
      throw openFailure(
        'repository_incompatible',
        'published ref exists but is not a valid commit; site preserved',
        undefined,
        published.ok ? [`published=${published.stdout}`] : gitFailureEvidence(published),
      );
    }
    return published.stdout;
  }

  /**
   * Prove that creating the first empty published commit cannot overwrite any
   * existing repository fact. Objects alone are intentionally not evidence.
   */
  private async firstEmptyRepositoryEvidence(realGitDir: string): Promise<readonly string[]> {
    const evidence: string[] = [];
    const gitArgs = [realGitDir, path.dirname(realGitDir)] as const;
    const refs = await observationGit(
      this.execute, this.options.repositoryDir, ...gitArgs, this.ownedPolicy(),
      ['for-each-ref', '--format=%(refname)'],
    );
    if (!refs.ok) {
      throw observationFailed('failed to prove that the repository has no refs', refs.cause, gitFailureEvidence(refs));
    }
    const names = refs.stdout.split('\n').filter(Boolean);
    if (names.length > 0) evidence.push(`existing-refs=${names.join(',')}`);
    if (names.some(name => name.startsWith('refs/version/operations/'))) {
      evidence.push('operation-refs-present');
    }

    const worktrees = '.git/worktrees';
    const worktreeStat = await statOptional(this.options.fs, worktrees);
    if (worktreeStat !== undefined) {
      if (!worktreeStat.isDirectory) {
        evidence.push('worktree-admin-path-not-a-directory');
      } else {
        try {
          const entries = await this.options.fs.list(worktrees, { recursive: true, includeDirs: true });
          if (entries.length > 0) evidence.push('worktree-admin-records-present');
        } catch (error) {
          throw observationFailed(`failed to list ${worktrees}: ${formatErr(error)}`, error, [`path=${worktrees}`]);
        }
      }
    }
    for (const rel of [
      '.git/version-store/workspaces',
      '.git/version-store/saves',
      '.git/version-store/publishes',
    ]) {
      const stat = await statOptional(this.options.fs, rel);
      if (stat === undefined) continue;
      if (!stat.isDirectory) {
        evidence.push(`legacy-record-path-not-a-directory=${rel}`);
        continue;
      }
      try {
        const files = await this.options.fs.list(rel, { recursive: true });
        if (files.length > 0) evidence.push(`legacy-records-present=${rel}`);
      } catch (error) {
        throw observationFailed(`failed to list ${rel}: ${formatErr(error)}`, error, [`path=${rel}`]);
      }
    }

    const head = await observationGit(
      this.execute, this.options.repositoryDir, ...gitArgs, this.ownedPolicy(), ['symbolic-ref', 'HEAD'],
    );
    if (
      !head.ok ||
      (head.stdout !== PUBLISHED_REF && !head.stdout.startsWith('refs/heads/'))
    ) {
      evidence.push('HEAD-not-an-empty-init-symbolic-ref');
    }
    return evidence;
  }

  private async initializeLocked(observation: ObservationDetails, intent: WriteIntent): Promise<string> {
    let descriptor: RepositoryDescriptor;
    const existing = observation.descriptor;
    const complete = existing?.schema === 1 && existing.backend === 'git' &&
      (existing.storageFormat === 1 || existing.storageFormat === 2 || existing.storageFormat === 3) &&
      (existing.state === 'initializing' || existing.state === 'ready') &&
      typeof existing.repositoryId === 'string' && existing.repositoryId.length > 0
      ? existing as RepositoryDescriptor
      : undefined;
    if (
      intent === 'resume' &&
      (complete?.state !== 'initializing' || ![1, 2].includes(complete.storageFormat))
    ) {
      throw openFailure('repository_incompatible', 'resume admission does not match its descriptor');
    }
    if (intent === 'upgrade' && (complete?.state !== 'ready' || ![1, 2].includes(complete.storageFormat))) {
      throw openFailure('repository_incompatible', 'upgrade admission does not match its descriptor');
    }

    if (intent === 'create' || intent === 'adopt') {
      if (existing !== undefined) {
        throw openFailure('repository_incompatible', `${intent} admission unexpectedly has a descriptor`);
      }
      descriptor = {
        schema: 1,
        repositoryId: newUuid(),
        backend: 'git',
        state: 'initializing',
        storageFormat: 1,
      };
      // The identity is generated exactly once inside the initialization lock.
      await this.writeDescriptor(descriptor);
    } else {
      if (complete === undefined) {
        throw openFailure('repository_incompatible', 'initialization requires a complete admitted descriptor');
      }
      // A prior non-durable receipt may have made the descriptor visible. Confirm
      // the original file and parent before any further irreversible Git stage.
      await this.confirmDescriptor();
      descriptor = { ...complete, repositoryId: complete.repositoryId };
      if (intent === 'upgrade') {
        descriptor = { ...descriptor, state: 'initializing' };
        await this.writeDescriptor(descriptor);
      }
    }

    if (descriptor.storageFormat === 2) {
      if (observation.realGitDir === undefined) throw openFailure('repository_incompatible', 'locator upgrade lacks validated Git root');
      return this.finishWorkspaceLocatorUpgrade(descriptor, observation.realGitDir);
    }

    if (!(await this.options.fs.exists('.git'))) {
      if (intent === 'adopt' || intent === 'upgrade' || descriptor.storageFormat !== 1) {
        throw openFailure('repository_incompatible', 'adopt/upgrade backend disappeared; git init is forbidden');
      }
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

    const probed = await probeGit(this.options, this.execute, this.ownedPolicy());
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

    // Establish whether published exists before any config, HEAD or ref write.
    // Adopt/upgrade can only consume a valid existing commit. Create/resume may
    // create one solely after the complete first-empty-repository proof.
    let createPublished = false;
    if ((await this.publishedCommit(realGitDir)) === undefined) {
      if (intent === 'adopt' || intent === 'upgrade' || descriptor.storageFormat !== 1) {
        throw openFailure('repository_incompatible', 'adopt/upgrade requires the original published ref');
      }
      const emptyEvidence = await this.firstEmptyRepositoryEvidence(realGitDir);
      if (emptyEvidence.length > 0) {
        throw openFailure(
          'repository_incompatible',
          'repository is not a proven first-empty initialization site; published was not created',
          undefined,
          emptyEvidence,
        );
      }
      createPublished = true;
    }

    // Format upgrade validates data, not stored runtime preferences.
    if (intent !== 'upgrade') {
      const existingResult = await this.gitExec(
        ['config', '--local', '--null', '--get-regexp', REQUIRED_LOCAL_CONFIG_REGEX],
        { gitDir: realGitDir, raw: true },
      );
      if (!existingResult.ok && !(
        existingResult.exitCode === 1 &&
        (existingResult.stdout ?? '') === '' &&
        (existingResult.stderr ?? '') === ''
      )) {
        throw openFailure(
          'repo_init_failed',
          'git config read failed; site preserved',
          existingResult.cause,
          gitFailureEvidence(existingResult),
        );
      }
      const existingValues = existingResult.ok
        ? parseNullConfigMap(existingResult.stdout)
        : new Map<string, string>();
      for (const [key, value] of REQUIRED_LOCAL_CONFIG) {
        if (existingValues.get(key.toLowerCase()) === value) continue;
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
    }

    if (createPublished) {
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
        let recheckFailure: unknown;
        try {
          if ((await this.publishedCommit(realGitDir)) === undefined) {
            throw new Error('published recheck proved that the ref is still absent');
          }
        } catch (error) {
          // silent: the observation failure is rethrown together with the original CAS failure below.
          recheckFailure = error;
        }
        if (recheckFailure !== undefined) {
          const failure = new VersionStoreError(
            'repo_init_failed',
            `published ref init failed: ${cas.output.slice(0, 300)}`,
            {
              cause: new AggregateError(
                [cas.cause, recheckFailure],
                'published CAS and subsequent observation both failed',
              ),
              context: {
                stage: 'open',
                evidence: [...gitFailureEvidence(cas), `recheck=${formatErr(recheckFailure)}`],
                commit: { kind: 'unknown' },
              },
            },
          );
          return this.failAudited(failure, cas.output);
        }
      }
    }
    if (intent === 'create' || intent === 'resume') {
      await this.git(['symbolic-ref', 'HEAD', PUBLISHED_REF], { gitDir: realGitDir });
    }
    const finalProbe = await probeGit(this.options, this.execute, this.ownedPolicy());
    if (finalProbe.probe === undefined) {
      throw openFailure('repository_incompatible', 'Git backend disappeared during initialization');
    }
    const finalEvidence = await operationalEvidence(
      this.options, this.execute, this.ownedPolicy(), finalProbe.probe, descriptor.storageFormat,
    );
    if (finalEvidence.length > 0) {
      throw openFailure(
        'repo_init_failed',
        'repository backend is still incomplete after initialization',
        undefined,
        finalEvidence,
      );
    }
    let backendVerified = true;
    if (descriptor.storageFormat === 1) {
      // The initialization lock is held across validation, create-only import,
      // complete verification and the single descriptor format transition.
      const legacy = await scanLegacyOperationRecords({
        repositoryDir: this.options.repositoryDir,
        realGitDir,
        fs: this.options.fs,
        execute: this.execute,
        diagnostics: this.ownedPolicy(),
      });
      if (legacy.evidence.length > 0) {
        throw openFailure(
          'repo_init_failed',
          'legacy operation records are invalid; storage format was not switched',
          undefined,
          legacy.evidence,
        );
      }
      if (legacy.records.length > 0) {
        const journal = new GitOperationJournal({
          repositoryDir: this.options.repositoryDir,
          realGitDir,
          fs: this.options.fs,
          audit: this.options.audit,
          execute: this.execute,
        });
        await importLegacyOperationRecords(journal, legacy);
        backendVerified = false;
      }
    }
    const emptyNewCreate = intent === 'create' && createPublished && backendVerified;
    return this.finishWorkspaceLocatorUpgrade(descriptor, realGitDir, {
      backendVerified,
      skipEmptyLocatorScan: emptyNewCreate,
    });
  }

  private async finishWorkspaceLocatorUpgrade(
    descriptor: RepositoryDescriptor,
    realGitDir: string,
    opts: { backendVerified?: boolean; skipEmptyLocatorScan?: boolean } = {},
  ): Promise<string> {
    if (opts.backendVerified !== true) {
      const backend = await probeGit(this.options, this.execute, this.ownedPolicy());
      if (backend.probe === undefined) throw openFailure('repository_incompatible', 'locator upgrade lost its backend');
      const evidence = await operationalEvidence(this.options, this.execute, this.ownedPolicy(), backend.probe, 2);
      if (evidence.length > 0) throw openFailure('repo_init_failed', 'locator upgrade backend is incomplete', undefined, evidence);
    }
    await this.writeDescriptor({ ...descriptor, state: 'initializing', storageFormat: 2 });
    await this.confirmDescriptor();
    if (opts.skipEmptyLocatorScan !== true) {
      const journal = new GitOperationJournal({ repositoryDir: this.options.repositoryDir, realGitDir,
        fs: this.options.fs, audit: this.options.audit, execute: this.execute });
      await journal.establishWorkspaceLocators();
    }
    await this.writeDescriptor({ ...descriptor, state: 'ready', storageFormat: 3 });
    await this.confirmDescriptor();
    return realGitDir;
  }

  async open(): Promise<{ realGitDir: string }> {
    let initial = await observeRepository(this.options, this.execute, this.auditOnlyPolicy());
    const observationDeadline = Date.now() + VERSION_OPEN_WAIT_MS;
    while (initial.waitOnly === true) {
      if (Date.now() >= observationDeadline) {
        throw openFailure(
          'repo_init_failed',
          'initialization ownership remains unconfirmed; site preserved',
          undefined,
          [`lock=${VERSION_INIT_LOCK}`],
        );
      }
      await new Promise(resolve => setTimeout(resolve, VERSION_OPEN_POLL_MS));
      initial = await observeRepository(this.options, this.execute, this.auditOnlyPolicy());
    }
    if (initial.inspection.kind === 'ready' && initial.descriptor?.storageFormat === 3) {
      if (initial.realGitDir === undefined) {
        throw observationFailed('ready repository observation did not retain its Git root');
      }
      // Also covers a previous committed-but-unconfirmed ready receipt. fsync does
      // not rewrite bytes or timestamps and the ready path never takes the lock.
      await this.confirmDescriptor();
      return { realGitDir: initial.realGitDir };
    }

    // Admission precedes every root, lock, descriptor, Git or diagnostic write.
    const intent = admitWrite(initial, this.options.openMode);
    if (intent === 'create') {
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
      // Ignore only the lock acquired by this instance. Every other fact is reread.
      const current = await observeRepository(
        this.options, this.execute, this.ownedPolicy(), { ownsInitLock: true },
      );
      if (current.inspection.kind === 'ready' && current.descriptor?.storageFormat === 3) {
        if (current.realGitDir === undefined) {
          throw observationFailed('ready repository observation did not retain its Git root');
        }
        await this.confirmDescriptor();
        realGitDir = current.realGitDir;
      } else {
        const currentIntent = admitWrite(current, this.options.openMode);
        realGitDir = await this.initializeLocked(current, currentIntent);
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
  options: ResolvedVersionStoreOptions,
  execute: Exec,
): Promise<{ realGitDir: string }> {
  return new GitRepositoryLifecycle(options, execute).open();
}
