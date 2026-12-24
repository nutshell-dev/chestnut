import * as path from 'node:path';
import { exec, ProcessExecError } from '../../process-exec/index.js';
import { formatErr, sha256Hex } from '../../node-utils/index.js';
import type { FileSystem } from '../../fs/index.js';
import { VersionEngineError } from '../errors.js';
import type { TreeId, VersionEngineDiagnostic } from '../types.js';

export const ZERO_OID = '0000000000000000000000000000000000000000';
export const OID_RE = /^[0-9a-f]{40}$/;
export const HEAD_REF = 'refs/ve/head';
export const SLOTS_REF_PREFIX = 'refs/ve/slots';

export function slotRefForName(slot: string): string {
  return `${SLOTS_REF_PREFIX}/${sha256Hex(slot)}`;
}

export interface GitBackendContext {
  readonly storeDir: string;
  readonly repoGitDir: string;
  readonly tmpDir: string;
  readonly emptyTree: TreeId;
  readonly fs: FileSystem;
  readonly onDiagnostic?: (diagnostic: VersionEngineDiagnostic) => void;
}

export interface RunGitInput {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly gitDir?: string;
  readonly workTree?: string;
  readonly stdin?: string;
  readonly extraEnv?: Record<string, string | undefined>;
  readonly stage: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onDiagnostic?: (diagnostic: VersionEngineDiagnostic) => void;
}

export type GitRunResult =
  | { readonly ok: true; readonly stdout: string; readonly stderr: string }
  | {
      readonly ok: false;
      readonly stdout: string;
      readonly stderr: string;
      readonly error: unknown;
      readonly interrupted: boolean;
    };

/**
 * Test-only fault seam for deterministic commit-window interruption tests.
 * Never exported through the module's public barrel; production callers leave it null.
 */
export type GitExecInterceptorForTest = (args: readonly string[]) => void | Promise<void>;
let activeGitExecInterceptorForTest: GitExecInterceptorForTest | null = null;

export function __setGitExecInterceptorForTest(fn: GitExecInterceptorForTest | null): void {
  activeGitExecInterceptorForTest = fn;
}

export function emitGitDiagnostic(
  onDiagnostic: ((diagnostic: VersionEngineDiagnostic) => void) | undefined,
  stage: string,
  stderr: string,
): void {
  if (!onDiagnostic || stderr.trim().length === 0) return;
  try {
    onDiagnostic({ stage, message: stderr });
  } catch {
    // Diagnostic callback failures never overturn command outcomes or applied commits.
    return;
  }
}

export async function runGit(input: RunGitInput): Promise<GitRunResult> {
  const fullArgs: string[] = [
    '--no-pager',
    '-c', 'core.fsync=all',
    '-c', 'core.fsyncMethod=fsync',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgSign=false',
    '-c', 'diff.renames=false',
    ...(input.gitDir !== undefined ? [`--git-dir=${path.resolve(input.gitDir)}`] : []),
    ...(input.workTree !== undefined ? [`--work-tree=${path.resolve(input.workTree)}`] : []),
    ...input.args,
  ];

  const env: Record<string, string | undefined> = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'chestnut',
    GIT_AUTHOR_EMAIL: 'chestnut@local',
    GIT_COMMITTER_NAME: 'chestnut',
    GIT_COMMITTER_EMAIL: 'chestnut@local',
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_COMMON_DIR: undefined,
    ...input.extraEnv,
  };

  if (activeGitExecInterceptorForTest) {
    try {
      await activeGitExecInterceptorForTest(fullArgs);
    } catch (cause) {
      emitGitDiagnostic(input.onDiagnostic, input.stage, formatErr(cause));
      return { ok: false, stdout: '', stderr: '', error: cause, interrupted: true };
    }
  }

  const options = {
    cwd: input.cwd,
    env,
    maxBuffer: 64 * 1024 * 1024,
    ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.timeoutMs !== undefined ? { timeout: input.timeoutMs } : {}),
  };

  try {
    const res = await exec('git', fullArgs, options);
    const stderr = res.stderr ?? '';
    emitGitDiagnostic(input.onDiagnostic, input.stage, stderr);
    return { ok: true, stdout: res.stdout, stderr };
  } catch (error) {
    if (error instanceof ProcessExecError) {
      const stderr = error.stderr ?? '';
      emitGitDiagnostic(input.onDiagnostic, input.stage, stderr);
      const interrupted =
        error.killed
        || error.signal !== undefined
        || error.termination !== undefined
        || error.exitCode === null;
      return { ok: false, stdout: '', stderr, error, interrupted };
    }
    return { ok: false, stdout: '', stderr: '', error, interrupted: true };
  }
}

export function failureText(result: { stderr: string; error: unknown }): string {
  if (result.stderr.length > 0) return result.stderr;
  if (result.error instanceof ProcessExecError) return result.error.output;
  return formatErr(result.error);
}

export function isRefLockContention(text: string): boolean {
  return text
    .split('\n')
    .some(line => line.includes('cannot lock ref') && line.includes('File exists'));
}

export function isRefExpectedMismatch(text: string): boolean {
  return text.split('\n').some((line) => {
    if (!line.includes('cannot lock ref')) return false;
    return (
      /is at [0-9a-f]+ but expected [0-9a-f]+/.test(line)
      || line.includes('reference already exists')
      || line.includes('unable to resolve reference')
      || line.includes('cannot parse expected object name')
    );
  }) || text.split('\n').some(line => line.includes('cannot parse expected object name'));
}

export function confirmStoreDurability(
  ctx: GitBackendContext,
  stage: string,
  appliedId?: string,
): void {
  try {
    ctx.fs.syncSync(ctx.repoGitDir);
  } catch (cause) {
    throw new VersionEngineError('durability_unconfirmed', 'Durability confirmation failed after commit', {
      stage,
      outcome: 'applied',
      ...(appliedId !== undefined ? { appliedId } : {}),
      cause,
    });
  }
}
