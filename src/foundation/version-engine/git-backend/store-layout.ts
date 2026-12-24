import * as path from 'node:path';
import { isFileNotFound } from '../../fs/index.js';
import type { FileSystem } from '../../fs/index.js';
import { VersionEngineError } from '../errors.js';
import type { StoreInspection, TreeId } from '../types.js';
import { runGit } from './exec.js';
import type { GitBackendContext } from './exec.js';
import type { VersionEngineDiagnostic } from '../types.js';

const DESCRIPTOR_NAME = '.version-engine.json';
const REPO_DIR_NAME = 'repo.git';
const TMP_DIR_NAME = 'tmp';
const STORE_FORMAT_VERSION = 1;

interface StoreDescriptor {
  readonly formatVersion: number;
  readonly engine: string;
  readonly status: 'initializing' | 'ready';
}

function pathsFor(storeDir: string) {
  return {
    descriptorPath: path.join(storeDir, DESCRIPTOR_NAME),
    repoGitDir: path.join(storeDir, REPO_DIR_NAME),
    tmpDir: path.join(storeDir, TMP_DIR_NAME),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function serializeDescriptor(status: StoreDescriptor['status']): string {
  const desc: StoreDescriptor = { formatVersion: STORE_FORMAT_VERSION, engine: 'git', status };
  return `${JSON.stringify(desc)}\n`;
}

function storeKindToErrorKind(
  kind: Exclude<StoreInspection['kind'], 'ready'>,
): 'store_absent' | 'store_incomplete' | 'store_incompatible' {
  if (kind === 'absent') return 'store_absent';
  if (kind === 'incomplete') return 'store_incomplete';
  return 'store_incompatible';
}

export async function inspectGitStore(input: {
  readonly storeDir: string;
  readonly fs: FileSystem;
}): Promise<StoreInspection> {
  const stage = 'inspect';
  const { descriptorPath, repoGitDir } = pathsFor(input.storeDir);
  try {
    const exists = await input.fs.exists(input.storeDir);
    if (!exists) return { kind: 'absent' };
    const isDir = await input.fs.isDirectory(input.storeDir);
    if (!isDir) return { kind: 'incompatible', reason: 'store path is not a directory' };

    let rawDesc: string;
    try {
      rawDesc = await input.fs.read(descriptorPath);
    } catch (err) {
      if (isFileNotFound(err)) {
        const entries = await input.fs.list(input.storeDir, { includeDirs: true });
        return entries.length === 0
          ? { kind: 'absent' }
          : { kind: 'incompatible', reason: 'unrecognized non-empty directory' };
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDesc);
    } catch {
      // silent: malformed descriptor JSON is surfaced as incompatible store, never swallowed silently
      return { kind: 'incompatible', reason: 'store descriptor is not valid JSON' };
    }
    if (
      !isRecord(parsed)
      || parsed.formatVersion !== STORE_FORMAT_VERSION
      || parsed.engine !== 'git'
      || typeof parsed.status !== 'string'
    ) {
      return { kind: 'incompatible', reason: 'store descriptor format or engine is not supported' };
    }
    if (parsed.status === 'initializing') {
      return { kind: 'incomplete', reason: 'store initialization did not complete' };
    }
    if (parsed.status !== 'ready') {
      return { kind: 'incomplete', reason: `unknown store descriptor status: ${parsed.status}` };
    }

    if (!(await input.fs.exists(path.join(repoGitDir, 'HEAD')))) {
      return { kind: 'incomplete', reason: 'repository HEAD file is missing' };
    }
    const bare = await runGit({
      cwd: input.storeDir,
      gitDir: repoGitDir,
      args: ['rev-parse', '--is-bare-repository'],
      stage,
    });
    if (!bare.ok || bare.stdout.trim() !== 'true') {
      return { kind: 'incomplete', reason: 'repository metadata is missing or not a bare store' };
    }
    return { kind: 'ready' };
  } catch (cause) {
    if (cause instanceof VersionEngineError) throw cause;
    throw new VersionEngineError('engine_failure', 'Failed to inspect version store', {
      stage,
      outcome: 'not_applied',
      cause,
    });
  }
}

export async function openGitStore(input: {
  readonly storeDir: string;
  readonly fs: FileSystem;
  readonly mode: 'existing' | 'create-if-absent';
  readonly onDiagnostic?: (diagnostic: VersionEngineDiagnostic) => void;
  readonly stageLabel: string;
}): Promise<GitBackendContext> {
  const { storeDir, fs, onDiagnostic } = input;
  const stage = input.stageLabel;
  const { descriptorPath, repoGitDir, tmpDir } = pathsFor(storeDir);

  const inspection = await inspectGitStore({ storeDir, fs });

  if (inspection.kind !== 'ready') {
    if (input.mode === 'existing' || inspection.kind === 'incompatible') {
      const errKind = inspection.kind === 'incompatible'
        ? 'store_incompatible'
        : storeKindToErrorKind(inspection.kind);
      const detail = 'reason' in inspection ? `: ${inspection.reason}` : '';
      throw new VersionEngineError(errKind, `Version store is ${inspection.kind}${detail}`, {
        stage,
        outcome: 'not_applied',
      });
    }

    // create-if-absent on absent or incomplete store: initialize idempotently.
    await fs.ensureDir(storeDir);
    await fs.ensureDir(tmpDir);
    const initWrite = await fs.writeAtomic(descriptorPath, serializeDescriptor('initializing'));
    if (initWrite.kind !== 'durable') {
      throw new VersionEngineError('durability_unconfirmed', 'Store descriptor durability was not confirmed', {
        stage,
        outcome: 'not_applied',
        details: { durability: initWrite.kind },
      });
    }

    const init = await runGit({
      cwd: storeDir,
      args: ['init', '--bare', repoGitDir],
      stage,
      onDiagnostic,
    });
    if (!init.ok) {
      throw new VersionEngineError('engine_failure', 'Store repository initialization failed', {
        stage,
        outcome: 'not_applied',
        cause: init.error,
      });
    }

    const headRef = await runGit({
      cwd: storeDir,
      gitDir: repoGitDir,
      args: ['symbolic-ref', 'HEAD', 'refs/ve/head'],
      stage,
      onDiagnostic,
    });
    if (!headRef.ok) {
      throw new VersionEngineError('engine_failure', 'Store default reference setup failed', {
        stage,
        outcome: 'not_applied',
        cause: headRef.error,
      });
    }

    const emptyTreeOid = await writeEmptyTreeObject(storeDir, repoGitDir, stage, onDiagnostic);

    try {
      fs.syncSync(repoGitDir);
    } catch (cause) {
      throw new VersionEngineError('durability_unconfirmed', 'Store repository durability was not confirmed', {
        stage,
        outcome: 'not_applied',
        cause,
      });
    }

    const readyWrite = await fs.writeAtomic(descriptorPath, serializeDescriptor('ready'));
    if (readyWrite.kind !== 'durable') {
      throw new VersionEngineError('durability_unconfirmed', 'Ready store descriptor durability was not confirmed', {
        stage,
        outcome: 'applied',
        details: { durability: readyWrite.kind },
      });
    }

    return { storeDir, repoGitDir, tmpDir, emptyTree: emptyTreeOid as TreeId, fs, onDiagnostic };
  }

  await fs.ensureDir(tmpDir);
  const emptyTreeOid = await writeEmptyTreeObject(storeDir, repoGitDir, stage, onDiagnostic);
  return { storeDir, repoGitDir, tmpDir, emptyTree: emptyTreeOid as TreeId, fs, onDiagnostic };
}

async function writeEmptyTreeObject(
  storeDir: string,
  repoGitDir: string,
  stage: string,
  onDiagnostic?: (diagnostic: VersionEngineDiagnostic) => void,
): Promise<string> {
  const res = await runGit({
    cwd: storeDir,
    gitDir: repoGitDir,
    args: ['mktree'],
    stdin: '',
    stage,
    onDiagnostic,
  });
  if (!res.ok || res.stdout.trim().length === 0) {
    throw new VersionEngineError('engine_failure', 'Empty tree object preparation failed', {
      stage,
      outcome: 'not_applied',
      cause: res.ok ? undefined : res.error,
    });
  }
  return res.stdout.trim();
}
