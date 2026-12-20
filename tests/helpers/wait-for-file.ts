import { readFile, access, mkdir, readdir } from 'node:fs/promises';
import * as path from 'node:path';
import { WAIT_FOR_DEFAULT_BUDGET_MS } from './test-timeouts.js';
import {
  createWatcher,
  type Watcher,
  type WatcherFactory,
  type WatcherErrorContext,
} from '../../src/foundation/file-watcher/index.js';

const WAIT_FOR_FILE_DEFAULT_POLL_MS = 100; // 未传 pollIntervalMs 时使用固定 100ms 轮询兜底。

type WaitOutcome<T> =
  | { kind: 'success'; value: T }
  | { kind: 'failure'; error: unknown };

type ConstructionState = 'constructing' | 'ready' | 'failed';

const combineErrors = (errors: unknown[]): unknown =>
  errors.length === 1 ? errors[0] : new AggregateError(errors, 'wait lifecycle failed');

const isMissing = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

interface PathWatcherWaitOptions {
  watcherFactory?: WatcherFactory;
}

type ExistsOptions = PathWatcherWaitOptions & { signal?: AbortSignal };

interface PathWatcherSettler {
  request(outcome: WaitOutcome<void>): void;
  setWatcher(watcher: Watcher): void;
  constructionFailed(error: unknown): void;
}

function createPathWatcherSettler(
  resolve: () => void,
  reject: (err: unknown) => void,
  timer: ReturnType<typeof setTimeout>,
): PathWatcherSettler {
  let outcome: WaitOutcome<void> | undefined;
  let construction: ConstructionState = 'constructing';
  let watcher: Watcher | undefined;
  let scheduled = false;
  let closing = false;

  const finalize = (): void => {
    scheduled = false;
    const capturedOutcome = outcome;
    if (!capturedOutcome || closing) return;

    if (construction === 'failed') {
      closing = true;
      if (capturedOutcome.kind === 'failure') reject(capturedOutcome.error);
      return;
    }
    if (construction !== 'ready') return;

    const handle = watcher;
    if (!handle) return;
    closing = true;
    clearTimeout(timer);
    void Promise.resolve()
      .then(() => handle.close())
      .then(
        () => {
          if (capturedOutcome.kind === 'failure') reject(capturedOutcome.error);
          else resolve();
        },
        (cleanupError: unknown) => {
          if (capturedOutcome.kind === 'failure') {
            reject(
              new AggregateError(
                [capturedOutcome.error, cleanupError],
                'path watcher barrier and cleanup both failed',
              ),
            );
          } else {
            reject(cleanupError);
          }
        },
      );
  };

  const scheduleFinalizeIfReady = (): void => {
    if (!outcome || scheduled || closing || construction === 'constructing') return;
    scheduled = true;
    queueMicrotask(finalize);
  };

  return {
    request(nextOutcome): void {
      if (outcome) return;
      outcome = nextOutcome;
      clearTimeout(timer);
      scheduleFinalizeIfReady();
    },
    setWatcher(handle): void {
      watcher = handle;
      construction = 'ready';
      scheduleFinalizeIfReady();
    },
    constructionFailed(error): void {
      const errors = outcome?.kind === 'failure' ? [outcome.error, error] : [error];
      outcome = { kind: 'failure', error: combineErrors(errors) };
      construction = 'failed';
      clearTimeout(timer);
      scheduleFinalizeIfReady();
    },
  };
}

async function finalizePollingOutcome(
  outcome: WaitOutcome<string>,
  watcher: Watcher | undefined,
  resolve: (value: string) => void,
  reject: (error: unknown) => void,
): Promise<void> {
  try {
    if (watcher) await Promise.resolve().then(() => watcher.close());
  } catch (closeError) {
    reject(
      outcome.kind === 'failure'
        ? new AggregateError([outcome.error, closeError], 'wait and close failed')
        : closeError,
    );
    return;
  }
  if (outcome.kind === 'failure') reject(outcome.error);
  else resolve(outcome.value);
}

/**
 * Wait for a file to match a regex predicate.
 * polling 为默认兜底；可选 event-driven file-watcher 提供低延迟通知。
 *
 * 流程:
 *   1. initial readFile + regex check (avoid race when file 已存在)
 *   2. 可选 createWatcher on path; 'add'/'change' → retry readFile + regex
 *   3. 固定间隔 polling → retry readFile + regex
 *   4. match → 等待 watcher close 后 resolve
 *   5. timeout safety net → 等待 watcher close 后 reject
 */
export async function waitForCompleteFile(
  filePath: string,
  regex: RegExp,
  timeoutMs = WAIT_FOR_DEFAULT_BUDGET_MS,
  opts?: {
    watcherFactory?: WatcherFactory;
    pollIntervalMs?: number;
  },
): Promise<string> {
  const pollMs = opts?.pollIntervalMs ?? WAIT_FOR_FILE_DEFAULT_POLL_MS;

  // initial check
  try {
    const content = await readFile(filePath, 'utf-8');
    if (regex.test(content)) return content;
  } catch (e) {
    if (!isMissing(e)) throw e;
  }

  return new Promise<string>((resolve, reject) => {
    let settleRequested = false;
    let settledOutcome: WaitOutcome<string> | undefined;
    let inflight: Promise<void> | undefined;
    let watcher: Watcher | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollInterval: ReturnType<typeof setInterval> | undefined;

    const stopTimers = (): void => {
      if (timer) clearTimeout(timer);
      if (pollInterval) clearInterval(pollInterval);
    };

    const onSettle = (outcome: WaitOutcome<string>): void => {
      if (settleRequested) return;
      settleRequested = true;
      settledOutcome = outcome;
      stopTimers();
      const drain = inflight ?? Promise.resolve();
      void drain.then(() => finalizePollingOutcome(settledOutcome!, watcher, resolve, reject));
    };

    const onReadError = (error: unknown): void => {
      if (isMissing(error)) return;
      if (!settleRequested) {
        onSettle({ kind: 'failure', error });
      } else if (settledOutcome?.kind === 'failure') {
        settledOutcome.error = combineErrors([settledOutcome.error, error]);
      }
    };

    const tryRead = (): void => {
      if (settleRequested || inflight) return;
      inflight = (async () => {
        try {
          const content = await readFile(filePath, 'utf-8');
          if (regex.test(content)) onSettle({ kind: 'success', value: content });
        } catch (e) {
          onReadError(e);
        } finally {
          inflight = undefined;
        }
      })();
    };

    timer = setTimeout(
      () => onSettle({
        kind: 'failure',
        error: new Error(`waitForCompleteFile timeout: ${filePath} did not match ${regex} in ${timeoutMs}ms`),
      }),
      timeoutMs,
    );

    // Optional watcher as low-latency event source; polling is the safety net.
    if (opts?.watcherFactory) {
      try {
        watcher = opts.watcherFactory(
          filePath,
          (event) => {
            if (event.type === 'add' || event.type === 'change') tryRead();
          },
          { persistent: false, stability: 'immediate' },
        );
      } catch (error) {
        onSettle({ kind: 'failure', error });
        return;
      }
    }

    pollInterval = setInterval(tryRead, pollMs);
  });
}

async function accessBeforeWatch(target: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  let present = true;
  try {
    await access(target);
  } catch (error) {
    if (!isMissing(error)) {
      if (signal?.aborted) {
        throw new AggregateError([signal.reason, error], 'abort and access failed');
      }
      throw error;
    }
    present = false;
  }
  signal?.throwIfAborted();
  return present;
}

/**
 * Wait for a path (file or dir) to exist.
 * phase 367: event-driven file-watcher on parent dir 替 fs.access polling.
 *
 * 实施约束: 父 dir 必须先存在（chokidar 监不存在 path 不可靠 / phase 743 CI inotify 教训）。
 * caller 传入的 targetPath 的父 dir 如不存在、自动 mkdir(recursive) 创建（idempotent）.
 */
export async function waitForPathExists(
  targetPath: string,
  timeoutMs = WAIT_FOR_DEFAULT_BUDGET_MS,
  opts?: ExistsOptions,
): Promise<void> {
  const signal = opts?.signal;

  // initial check
  if (await accessBeforeWatch(targetPath, signal)) {
    signal?.throwIfAborted();
    return;
  }

  const parentDir = path.dirname(targetPath);
  const targetName = path.basename(targetPath);

  // 父 dir 不存在则创（idempotent）— 让 chokidar 监已存 path
  signal?.throwIfAborted();
  try {
    await mkdir(parentDir, { recursive: true });
  } catch (error) {
    if (signal?.aborted) {
      throw new AggregateError([signal.reason, error], 'abort and mkdir failed');
    }
    throw error;
  }
  signal?.throwIfAborted();

  // 再 check 一次（target 可能在 mkdir 期间被创建）
  if (await accessBeforeWatch(targetPath, signal)) {
    signal?.throwIfAborted();
    return;
  }

  const factory = opts?.watcherFactory ?? createWatcher;
  let detach: (() => void) | undefined;

  try {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const tryAccess = async (): Promise<void> => {
        try {
          await access(targetPath);
          settler.request({ kind: 'success', value: undefined });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            settler.request({ kind: 'failure', error: e });
          }
        }
      };

      let settler!: PathWatcherSettler;
      const timer = setTimeout(
        () =>
          settler.request({
            kind: 'failure',
            error: new Error(`waitForPathExists timeout: ${targetPath} did not appear in ${timeoutMs}ms`),
          }),
        timeoutMs,
      );

      settler = createPathWatcherSettler(resolve, reject, timer);
      if (signal) {
        const cancel = (): void => settler.request({ kind: 'failure', error: signal.reason });
        detach = () => signal.removeEventListener('abort', cancel);
        signal.addEventListener('abort', cancel, { once: true });
      }

      try {
        const watcher = factory(
          parentDir,
          (event) => {
            if (event.type === 'add' || event.type === 'addDir' || event.type === 'change') {
              if (path.basename(event.path) === targetName || event.path === targetPath) {
                void tryAccess();
              } else if (event.type === 'change' && event.path === parentDir) {
                void tryAccess();
              }
            }
          },
          {
            persistent: false,
            stability: 'immediate',
            recursive: false,
            onReady: () => {
              void tryAccess();
            },
            onError: (err: Error, context: WatcherErrorContext) => {
              if (context === 'watch') settler.request({ kind: 'failure', error: err });
            },
          },
        );
        settler.setWatcher(watcher);
      } catch (error) {
        settler.constructionFailed(error);
      }
    });
  } finally {
    detach?.();
  }
}

/**
 * Wait for a path (file or dir) to disappear.
 * phase 368: event-driven file-watcher on parent dir 替 fs.access polling.
 *
 * 与 waitForPathExists 对称：监父 dir 的 'unlink' / 'unlinkDir' 事件触发 access check。
 * 若 initial check 已 ENOENT 立即 resolve。
 */
export async function waitForPathGone(
  targetPath: string,
  timeoutMs = WAIT_FOR_DEFAULT_BUDGET_MS,
  opts?: PathWatcherWaitOptions,
): Promise<void> {
  // initial check
  try {
    await access(targetPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }

  const parentDir = path.dirname(targetPath);
  const targetName = path.basename(targetPath);
  const factory = opts?.watcherFactory ?? createWatcher;

  return new Promise<void>((resolve, reject) => {
    const tryCheck = async (): Promise<void> => {
      try {
        await access(targetPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          settler.request({ kind: 'success', value: undefined });
        } else {
          settler.request({ kind: 'failure', error: e });
        }
      }
    };

    let settler!: PathWatcherSettler;
    const timer = setTimeout(
      () =>
        settler.request({
          kind: 'failure',
          error: new Error(`waitForPathGone timeout: ${targetPath} still exists after ${timeoutMs}ms`),
        }),
      timeoutMs,
    );

    settler = createPathWatcherSettler(resolve, reject, timer);

    try {
      const watcher = factory(
        parentDir,
        (event) => {
          if (event.type === 'unlink' || event.type === 'unlinkDir') {
            if (path.basename(event.path) === targetName || event.path === targetPath) {
              void tryCheck();
            }
          } else if (event.type === 'change' && event.path === parentDir) {
            void tryCheck();
          }
        },
        {
          persistent: false,
          stability: 'immediate',
          recursive: false,
          onReady: () => {
            void tryCheck();
          },
          onError: (err: Error, context: WatcherErrorContext) => {
            if (context === 'watch') settler.request({ kind: 'failure', error: err });
          },
        },
      );
      settler.setWatcher(watcher);
    } catch (error) {
      settler.constructionFailed(error);
    }
  });
}

/**
 * Wait for any file in `dir` whose name matches `predicate`.
 * polling 为默认兜底；可选 event-driven file-watcher 提供低延迟通知。
 *
 * 返回首个匹配的 filename（basename、不含 dir）.
 * 与 waitForPathExists/Gone 同模式：initial readdir / 父 dir ensure / 可选 watcher / polling 兜底.
 */
export async function waitForAnyFile(
  dir: string,
  predicate: (filename: string) => boolean,
  timeoutMs = WAIT_FOR_DEFAULT_BUDGET_MS,
  opts?: {
    watcherFactory?: WatcherFactory;
    pollIntervalMs?: number;
  },
): Promise<string> {
  const pollMs = opts?.pollIntervalMs ?? WAIT_FOR_FILE_DEFAULT_POLL_MS;

  // initial check
  try {
    const files = await readdir(dir);
    const match = files.find(predicate);
    if (match !== undefined) return match;
  } catch (e) {
    if (!isMissing(e)) throw e;
  }

  // 父 dir 不存在则创（idempotent）
  await mkdir(dir, { recursive: true });

  // 再 check 一次（match 可能在 mkdir 期间出现）
  try {
    const files = await readdir(dir);
    const match = files.find(predicate);
    if (match !== undefined) return match;
  } catch (e) {
    if (!isMissing(e)) throw e;
  }

  return new Promise<string>((resolve, reject) => {
    let settleRequested = false;
    let settledOutcome: WaitOutcome<string> | undefined;
    let inflight: Promise<void> | undefined;
    let watcher: Watcher | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollInterval: ReturnType<typeof setInterval> | undefined;

    const stopTimers = (): void => {
      if (timer) clearTimeout(timer);
      if (pollInterval) clearInterval(pollInterval);
    };

    const onSettle = (outcome: WaitOutcome<string>): void => {
      if (settleRequested) return;
      settleRequested = true;
      settledOutcome = outcome;
      stopTimers();
      const drain = inflight ?? Promise.resolve();
      void drain.then(() => finalizePollingOutcome(settledOutcome!, watcher, resolve, reject));
    };

    const onReadError = (error: unknown): void => {
      if (isMissing(error)) return;
      if (!settleRequested) {
        onSettle({ kind: 'failure', error });
      } else if (settledOutcome?.kind === 'failure') {
        settledOutcome.error = combineErrors([settledOutcome.error, error]);
      }
    };

    const tryCheck = (): void => {
      if (settleRequested || inflight) return;
      inflight = (async () => {
        try {
          const files = await readdir(dir);
          const match = files.find(predicate);
          if (match !== undefined) onSettle({ kind: 'success', value: match });
        } catch (e) {
          onReadError(e);
        } finally {
          inflight = undefined;
        }
      })();
    };

    timer = setTimeout(
      () => onSettle({
        kind: 'failure',
        error: new Error(`waitForAnyFile timeout: no file matching predicate in ${dir} after ${timeoutMs}ms`),
      }),
      timeoutMs,
    );

    // Optional watcher as low-latency event source; polling is the safety net.
    if (opts?.watcherFactory) {
      try {
        watcher = opts.watcherFactory(
          dir,
          (event) => {
            if (event.type === 'add' || event.type === 'change') {
              const filename = path.basename(event.path);
              if (predicate(filename)) tryCheck();
            }
          },
          { persistent: false, stability: 'immediate', recursive: false },
        );
      } catch (error) {
        onSettle({ kind: 'failure', error });
        return;
      }
    }

    pollInterval = setInterval(tryCheck, pollMs);
  });
}
