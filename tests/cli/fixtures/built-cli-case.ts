import { existsSync } from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'vitest';
import { runChildProcess, type ChildProcessResult } from '../../utils/child-process.js';
import { cleanupTempDir, createScopedTempDirSync, getTrackedDirs } from '../../utils/temp.js';

export type CaseResources = {
  create: typeof createScopedTempDirSync;
  clean: typeof cleanupTempDir;
  exists: (dir: string) => boolean;
  tracked: (dir: string) => boolean;
};

const disk: CaseResources = {
  create: createScopedTempDirSync,
  clean: cleanupTempDir,
  exists: existsSync,
  tracked: dir => getTrackedDirs().has(dir),
};

export type Invocation = { args: string[]; cwd: string; env: NodeJS.ProcessEnv };
export type CaseOptions = { prefix: string; workMs: number; commandMs: number };
export type CaseBody = (
  root: string,
  run: (request: Invocation) => Promise<ChildProcessResult>,
) => Promise<void>;
export type Execute = typeof runChildProcess;
export type Context = Pick<TestContext, 'signal' | 'onTestFinished'>;

type Attempt = {
  ordinal: number;
  args: string[];
  cwd: string;
  result?: ChildProcessResult;
};

function resultEvidence(result: ChildProcessResult | undefined) {
  return result && {
    status: result.status,
    signal: result.signal,
    directChild: result.directChild,
    stdio: result.stdio,
    outputTruncated: result.outputTruncated,
  };
}

function errorCarriesResult(error: unknown): boolean {
  return error instanceof Error && ('details' in error || 'result' in error);
}

export function withBuiltCliCase(
  context: Context,
  options: CaseOptions,
  body: CaseBody,
  execute: Execute = runChildProcess,
  now: () => number = () => performance.now(),
  resources: CaseResources = disk,
): Promise<void> {
  const cli = path.resolve(process.cwd(), 'dist/cli.js');
  let lastAttempt: Attempt | undefined;
  const deadline = now() + options.workMs;
  const signal = context.signal;
  const run = async ({ args, cwd, env }: Invocation): Promise<ChildProcessResult> => {
    lastAttempt = { ordinal: (lastAttempt?.ordinal ?? 0) + 1, args: [...args], cwd };
    signal.throwIfAborted();
    const left = Math.floor(deadline - now());
    if (left <= 0) throw new Error('CLI case exhausted before ' + JSON.stringify(args));
    const result = await execute(process.execPath, [cli, ...args], {
      cwd,
      env,
      signal,
      timeoutMs: Math.min(left, options.commandMs),
    });
    lastAttempt.result = result;
    if (result.error || result.errors.length || result.signal !== null ||
        result.status === null || result.directChild.state !== 'exited' ||
        result.directChild.status !== result.status || result.directChild.signal !== null ||
        result.stdio !== 'closed' || result.outputTruncated) {
      throw Object.assign(new Error('Abnormal CLI exit ' + JSON.stringify(args), {
        cause: result.error ?? result.errors[0],
      }), { result });
    }
    return result;
  };

  const operation = Promise.resolve().then(async () => {
    signal.throwIfAborted();
    const { dir, retention } = resources.create(options.prefix);
    try {
      await body(dir, run);
      signal.throwIfAborted();
      retention.complete();
      await resources.clean(dir);
      if (resources.exists(dir) || resources.tracked(dir)) {
        throw new Error('CLI workspace still present or tracked ' + dir);
      }
    } catch (primary) {
      const result = errorCarriesResult(primary) ? undefined : lastAttempt?.result;
      const evidence = lastAttempt && {
        ordinal: lastAttempt.ordinal,
        args: lastAttempt.args,
        cwd: lastAttempt.cwd,
        result: resultEvidence(result),
      };
      try {
        retention.retain({ code: 'test_failed', error: primary, evidence });
      } catch (recording) {
        throw new AggregateError([primary, recording], 'CLI case and retention failed at ' + dir, {
          cause: primary,
        });
      }
      throw primary;
    }
  });
  context.onTestFinished(async () => {
    try {
      await operation;
    } catch (error) {
      if (signal.aborted && error !== signal.reason) throw error;
      // The body already delivered this error, or Vitest already reported cancellation.
    }
  });
  return operation;
}
