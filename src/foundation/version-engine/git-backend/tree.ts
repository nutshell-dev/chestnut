import * as path from 'node:path';
import { formatErr, newUuid } from '../../node-utils/index.js';
import { VersionEngineError } from '../errors.js';
import type {
  TreeDiffEntry,
  TreeEntry,
  TreeId,
} from '../types.js';
import {
  assertSafeSymlinkTarget,
  isExcludedTreePath,
  normalizeRelativeTreePath,
} from '../validation.js';
import {
  emitGitDiagnostic,
  runGit,
} from './exec.js';
import type { GitBackendContext } from './exec.js';

interface RawLsTreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly oid: string;
  readonly path: string;
}

interface StagedEntry {
  readonly mode: string;
  readonly oid: string;
  readonly path: string;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseLsTree(stdout: string): RawLsTreeEntry[] {
  const out: RawLsTreeEntry[] = [];
  for (const record of stdout.split('\0')) {
    if (record.length === 0) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    if (meta.length < 3) continue;
    out.push({ mode: meta[0], type: meta[1], oid: meta[2], path: record.slice(tab + 1) });
  }
  return out;
}

function parseStaged(stdout: string): StagedEntry[] {
  const out: StagedEntry[] = [];
  for (const record of stdout.split('\0')) {
    if (record.length === 0) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    if (meta.length < 2) continue;
    out.push({ mode: meta[0], oid: meta[1], path: record.slice(tab + 1) });
  }
  return out;
}

function unsupportedEntry(stage: string, detail: string): VersionEngineError {
  return new VersionEngineError('unsupported_entry', `Unsupported tree entry: ${detail}`, {
    stage,
    outcome: 'not_applied',
  });
}

function unknownTree(stage: string): VersionEngineError {
  return new VersionEngineError('unknown_id', 'Unknown tree identifier', {
    stage,
    outcome: 'not_applied',
  });
}

export async function assertTreeObject(
  ctx: GitBackendContext,
  tree: string,
  stage: string,
): Promise<void> {
  if (typeof tree !== 'string' || tree.length === 0) throw unknownTree(stage);
  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['cat-file', '-t', tree],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!res.ok || res.stdout.trim() !== 'tree') throw unknownTree(stage);
}

async function listRawTree(
  ctx: GitBackendContext,
  treeish: string,
  includeTrees: boolean,
  stage: string,
): Promise<RawLsTreeEntry[]> {
  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['ls-tree', '-r', '-z', ...(includeTrees ? ['-t'] : []), treeish],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!res.ok) {
    throw new VersionEngineError('engine_failure', 'Failed to list tree entries', {
      stage,
      outcome: 'not_applied',
      cause: res.error,
    });
  }
  return parseLsTree(res.stdout);
}

async function readBlobText(
  ctx: GitBackendContext,
  oid: string,
  stage: string,
): Promise<string> {
  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['cat-file', 'blob', oid],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!res.ok) {
    throw new VersionEngineError('engine_failure', 'Failed to read object content', {
      stage,
      outcome: 'not_applied',
      cause: res.error,
    });
  }
  return res.stdout;
}

function cleanupIndexFile(ctx: GitBackendContext, indexFile: string, stage: string): void {
  try {
    if (ctx.fs.existsSync(indexFile)) ctx.fs.deleteSync(indexFile);
  } catch (err) {
    emitGitDiagnostic(ctx.onDiagnostic, stage, formatErr(err));
  }
}

function cleanupTempDir(ctx: GitBackendContext, dir: string, stage: string): void {
  try {
    if (ctx.fs.existsSync(dir)) ctx.fs.removeDirSync(dir);
  } catch (err) {
    emitGitDiagnostic(ctx.onDiagnostic, stage, formatErr(err));
  }
}

export async function captureTree(
  ctx: GitBackendContext,
  input: { readonly sourceDir: string; readonly excludePatterns?: readonly string[] },
): Promise<TreeId> {
  const stage = 'capture_directory';
  if (typeof input.sourceDir !== 'string' || input.sourceDir.length === 0) {
    throw new VersionEngineError('invalid_input', 'sourceDir must be a non-empty path', {
      stage,
      outcome: 'not_applied',
    });
  }
  try {
    if (!(await ctx.fs.exists(input.sourceDir)) || !(await ctx.fs.isDirectory(input.sourceDir))) {
      throw new VersionEngineError('invalid_input', 'sourceDir must be an existing directory', {
        stage,
        outcome: 'not_applied',
      });
    }
  } catch (cause) {
    if (cause instanceof VersionEngineError) throw cause;
    throw new VersionEngineError('engine_failure', 'Failed to stat sourceDir', {
      stage,
      outcome: 'not_applied',
      cause,
    });
  }

  const indexFile = path.join(ctx.tmpDir, `cap-${newUuid()}.index`);
  const indexEnv = { GIT_INDEX_FILE: indexFile };
  const patterns = input.excludePatterns ?? [];

  try {
    const listed = await runGit({
      cwd: input.sourceDir,
      gitDir: ctx.repoGitDir,
      workTree: input.sourceDir,
      args: ['ls-files', '--others', '-z'],
      extraEnv: indexEnv,
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!listed.ok) {
      throw new VersionEngineError('engine_failure', 'Failed to enumerate source directory entries', {
        stage,
        outcome: 'not_applied',
        cause: listed.error,
      });
    }

    const candidates = listed.stdout
      .split('\0')
      .filter(p => p.length > 0)
      .filter(p => !p.split('/').includes('.git'))
      .filter(p => !isExcludedTreePath(p, false, patterns))
      .sort(compareStrings);

    if (candidates.length === 0) return ctx.emptyTree;

    const add = await runGit({
      cwd: input.sourceDir,
      gitDir: ctx.repoGitDir,
      workTree: input.sourceDir,
      args: ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
      stdin: candidates.map(p => `${p}\0`).join(''),
      extraEnv: indexEnv,
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!add.ok) {
      throw new VersionEngineError('engine_failure', 'Failed to stage directory snapshot', {
        stage,
        outcome: 'not_applied',
        cause: add.error,
      });
    }

    const stagedRes = await runGit({
      cwd: input.sourceDir,
      gitDir: ctx.repoGitDir,
      workTree: input.sourceDir,
      args: ['ls-files', '--stage', '-z'],
      extraEnv: indexEnv,
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!stagedRes.ok) {
      throw new VersionEngineError('engine_failure', 'Failed to verify staged snapshot entries', {
        stage,
        outcome: 'not_applied',
        cause: stagedRes.error,
      });
    }

    const staged = parseStaged(stagedRes.stdout);
    for (const entry of staged) {
      if (entry.mode === '160000') {
        throw unsupportedEntry(stage, `gitlink entry is not supported`);
      }
      if (entry.mode === '120000') {
        const target = await readBlobText(ctx, entry.oid, stage);
        assertSafeSymlinkTarget(entry.path, target, stage);
      }
    }

    const writeTree = await runGit({
      cwd: input.sourceDir,
      gitDir: ctx.repoGitDir,
      workTree: input.sourceDir,
      args: ['write-tree'],
      extraEnv: indexEnv,
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!writeTree.ok || writeTree.stdout.trim().length === 0) {
      throw new VersionEngineError('engine_failure', 'Failed to write snapshot tree object', {
        stage,
        outcome: 'not_applied',
        cause: writeTree.ok ? undefined : writeTree.error,
      });
    }
    return writeTree.stdout.trim() as TreeId;
  } finally {
    cleanupIndexFile(ctx, indexFile, stage);
  }
}

export async function materializeTree(
  ctx: GitBackendContext,
  input: { readonly tree: TreeId; readonly prefix?: string; readonly destination: string },
): Promise<void> {
  const stage = 'materialize_tree';
  await assertTreeObject(ctx, input.tree, stage);
  if (typeof input.destination !== 'string' || input.destination.length === 0) {
    throw new VersionEngineError('invalid_input', 'destination must be a non-empty path', {
      stage,
      outcome: 'not_applied',
    });
  }

  let treeish = String(input.tree);
  if (input.prefix !== undefined) {
    const normPrefix = normalizeRelativeTreePath(input.prefix, stage);
    treeish = `${input.tree}:${normPrefix}`;
    const typeCheck = await runGit({
      cwd: ctx.storeDir,
      gitDir: ctx.repoGitDir,
      args: ['cat-file', '-t', treeish],
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!typeCheck.ok || typeCheck.stdout.trim() !== 'tree') {
      throw new VersionEngineError('unknown_id', 'Requested prefix is not a directory in the given tree', {
        stage,
        outcome: 'not_applied',
      });
    }
  }

  const entries = await listRawTree(ctx, treeish, false, stage);
  for (const entry of entries) {
    if (entry.mode === '160000' || entry.type === 'commit') {
      throw unsupportedEntry(stage, 'submodule-like entry cannot be materialized');
    }
    if (entry.mode === '120000') {
      const target = await readBlobText(ctx, entry.oid, stage);
      assertSafeSymlinkTarget(entry.path, target, stage);
    }
  }

  await ctx.fs.ensureDir(input.destination);
  const prefixArg = `--prefix=${path.resolve(input.destination) + path.sep}`;
  const indexFile = path.join(ctx.tmpDir, `mat-${newUuid()}.index`);
  const indexEnv = { GIT_INDEX_FILE: indexFile };

  try {
    const readTree = await runGit({
      cwd: ctx.storeDir,
      gitDir: ctx.repoGitDir,
      workTree: input.destination,
      args: ['read-tree', treeish],
      extraEnv: indexEnv,
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!readTree.ok) {
      throw new VersionEngineError('engine_failure', 'Failed to prepare materialization tree', {
        stage,
        outcome: 'not_applied',
        cause: readTree.error,
      });
    }
    const checkout = await runGit({
      cwd: ctx.storeDir,
      gitDir: ctx.repoGitDir,
      workTree: input.destination,
      args: ['checkout-index', '-f', '-a', prefixArg],
      extraEnv: indexEnv,
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!checkout.ok) {
      throw new VersionEngineError('engine_failure', 'Failed to materialize tree into destination', {
        stage,
        outcome: 'not_applied',
        cause: checkout.error,
      });
    }
  } finally {
    cleanupIndexFile(ctx, indexFile, stage);
  }
}

export async function listTreeEntries(
  ctx: GitBackendContext,
  input: { readonly tree: TreeId; readonly prefix?: string },
): Promise<readonly TreeEntry[]> {
  const stage = 'list_entries';
  await assertTreeObject(ctx, input.tree, stage);
  const entries = await listRawTree(ctx, input.tree, true, stage);

  let normPrefix: string | undefined;
  if (input.prefix !== undefined) {
    normPrefix = normalizeRelativeTreePath(input.prefix, stage);
  }

  const filtered = entries
    .filter(e => normPrefix === undefined || e.path === normPrefix || e.path.startsWith(`${normPrefix}/`))
    .sort((a, b) => compareStrings(a.path, b.path));

  for (const entry of filtered) {
    if (entry.mode === '160000' || entry.type === 'commit') {
      throw unsupportedEntry(stage, 'submodule-like entry cannot be listed');
    }
  }

  const blobOids = Array.from(new Set(filtered.filter(e => e.mode !== '040000').map(e => e.oid)));
  const sizeByOid = new Map<string, number>();
  if (blobOids.length > 0) {
    const sizes = await runGit({
      cwd: ctx.storeDir,
      gitDir: ctx.repoGitDir,
      args: ['cat-file', '--batch-check'],
      stdin: `${blobOids.join('\n')}\n`,
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (sizes.ok) {
      for (const line of sizes.stdout.split('\n')) {
        const parts = line.trim().split(' ');
        if (parts.length >= 3 && parts[1] === 'blob') {
          const n = Number(parts[2]);
          if (Number.isFinite(n) && n >= 0) sizeByOid.set(parts[0], n);
        }
      }
    }
  }

  return filtered.map((entry): TreeEntry => {
    if (entry.mode === '040000') return { path: entry.path, kind: 'directory' };
    if (entry.mode === '120000') return { path: entry.path, kind: 'symlink' };
    const kind = entry.mode === '100755' ? 'executable' : 'file';
    const size = sizeByOid.get(entry.oid);
    return size !== undefined ? { path: entry.path, kind, size } : { path: entry.path, kind };
  });
}

export async function readTreeFiles(
  ctx: GitBackendContext,
  input: { readonly tree: TreeId; readonly paths: readonly string[] },
): Promise<ReadonlyMap<string, Uint8Array>> {
  const stage = 'read_files';
  await assertTreeObject(ctx, input.tree, stage);

  const pairs = input.paths.map(original => ({
    original,
    norm: normalizeRelativeTreePath(original, stage),
  }));
  const result = new Map<string, Uint8Array>();
  if (pairs.length === 0) return result;

  const allEntries = await listRawTree(ctx, input.tree, false, stage);
  const byPath = new Map(allEntries.map(e => [e.path, e]));
  for (const pair of pairs) {
    const entry = byPath.get(pair.norm);
    if (!entry) {
      throw new VersionEngineError('unknown_id', 'Requested path does not exist in tree', {
        stage,
        outcome: 'not_applied',
      });
    }
    if (entry.mode === '160000' || entry.type === 'commit') {
      throw unsupportedEntry(stage, 'submodule-like entry cannot be read as a file');
    }
  }

  const extractDir = path.join(ctx.tmpDir, `read-${newUuid()}`);
  const indexFile = path.join(ctx.tmpDir, `read-${newUuid()}.index`);
  const indexEnv = { GIT_INDEX_FILE: indexFile };

  try {
    await ctx.fs.ensureDir(extractDir);
    const readTree = await runGit({
      cwd: ctx.storeDir,
      gitDir: ctx.repoGitDir,
      workTree: extractDir,
      args: ['read-tree', input.tree],
      extraEnv: indexEnv,
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!readTree.ok) {
      throw new VersionEngineError('engine_failure', 'Failed to prepare read-files tree', {
        stage,
        outcome: 'not_applied',
        cause: readTree.error,
      });
    }
    const checkout = await runGit({
      cwd: ctx.storeDir,
      gitDir: ctx.repoGitDir,
      workTree: extractDir,
      args: ['checkout-index', '-f', '-a', `--prefix=${path.resolve(extractDir) + path.sep}`],
      extraEnv: indexEnv,
      stage,
      onDiagnostic: ctx.onDiagnostic,
    });
    if (!checkout.ok) {
      throw new VersionEngineError('engine_failure', 'Failed to extract files for reading', {
        stage,
        outcome: 'not_applied',
        cause: checkout.error,
      });
    }

    for (const pair of pairs) {
      const entry = byPath.get(pair.norm)!;
      if (entry.mode === '120000') {
        const target = await readBlobText(ctx, entry.oid, stage);
        result.set(pair.original, new Uint8Array(Buffer.from(target, 'utf8')));
      } else {
        const fullPath = path.join(extractDir, pair.norm);
        const st = await ctx.fs.stat(fullPath);
        result.set(pair.original, new Uint8Array(ctx.fs.readBytesSync(fullPath, 0, st.size)));
      }
    }
    return result;
  } finally {
    cleanupIndexFile(ctx, indexFile, stage);
    cleanupTempDir(ctx, extractDir, stage);
  }
}

export async function diffTrees(
  ctx: GitBackendContext,
  input: { readonly from: TreeId; readonly to: TreeId },
): Promise<readonly TreeDiffEntry[]> {
  const stage = 'diff_trees';
  await assertTreeObject(ctx, input.from, stage);
  await assertTreeObject(ctx, input.to, stage);
  if (input.from === input.to) return [];

  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['diff', '--name-status', '--no-renames', '--no-ext-diff', '-z', '-r', input.from, input.to],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!res.ok) {
    throw new VersionEngineError('engine_failure', 'Failed to compare trees', {
      stage,
      outcome: 'not_applied',
      cause: res.error,
    });
  }

  const tokens = res.stdout.split('\0');
  const out: TreeDiffEntry[] = [];
  let i = 0;
  while (i < tokens.length - 1) {
    const status = tokens[i++];
    if (status.length === 0) continue;
    const p = tokens[i++];
    const code = status[0];
    const change = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
    out.push({ path: p, change });
  }
  out.sort((a, b) => compareStrings(a.path, b.path));
  return out;
}
