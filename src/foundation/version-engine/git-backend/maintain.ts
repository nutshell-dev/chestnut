import { ProcessExecError } from '../../process-exec/index.js';
import { VersionEngineError } from '../errors.js';
import type { MaintainResult, StorageStats } from '../types.js';
import { assertPositiveIntegerOrUndefined } from '../validation.js';
import { confirmStoreDurability, runGit } from './exec.js';
import type { GitBackendContext } from './exec.js';

export async function getStorageStats(ctx: GitBackendContext): Promise<StorageStats> {
  const stage = 'stats';
  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['count-objects', '-v'],
    stage,
    onDiagnostic: ctx.onDiagnostic,
  });
  if (!res.ok) {
    throw new VersionEngineError('engine_failure', 'Failed to read storage object statistics', {
      stage,
      outcome: 'not_applied',
      cause: res.error,
    });
  }

  const kv = new Map<string, number>();
  for (const line of res.stdout.split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = Number(line.slice(colon + 1).trim());
    if (Number.isFinite(value) && value >= 0) kv.set(key, value);
  }

  const entries = await ctx.fs.list(ctx.storeDir, { recursive: true, includeDirs: false });
  let storeBytes = 0;
  for (const entry of entries) {
    if (entry.isFile && Number.isFinite(entry.size) && entry.size > 0) storeBytes += entry.size;
  }

  return {
    storeBytes,
    uncompactedObjectCount: kv.get('count') ?? 0,
    compactedBytes: (kv.get('size-pack') ?? 0) * 1024,
    compactedSegmentCount: kv.get('packs') ?? 0,
  };
}

export async function maintainStorage(
  ctx: GitBackendContext,
  input?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<MaintainResult> {
  const stage = 'maintain';
  assertPositiveIntegerOrUndefined(input?.timeoutMs, 'timeoutMs', stage);
  if (input?.signal?.aborted) return { kind: 'cancelled' };

  const before = await getStorageStats(ctx);
  const res = await runGit({
    cwd: ctx.storeDir,
    gitDir: ctx.repoGitDir,
    args: ['gc', '--no-prune'],
    stage,
    ...(input?.signal !== undefined ? { signal: input.signal } : {}),
    ...(input?.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    onDiagnostic: ctx.onDiagnostic,
  });

  if (!res.ok) {
    if (input?.signal?.aborted) return { kind: 'cancelled' };
    if (res.error instanceof ProcessExecError && res.error.termination?.trigger === 'abort') {
      return { kind: 'cancelled' };
    }
    throw new VersionEngineError('engine_failure', 'Store maintenance failed', {
      stage,
      outcome: res.interrupted ? 'unknown' : 'not_applied',
      cause: res.error,
    });
  }

  confirmStoreDurability(ctx, stage);
  const after = await getStorageStats(ctx);
  return { kind: 'completed', before, after };
}
