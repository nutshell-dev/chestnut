/**
 * File watcher - chokidar wrapper
 *
 * Wraps chokidar to provide our Watcher interface. Every delivered change comes
 * from the watch backend; this module never probes file metadata to synthesize events.
 */

import { watch as chokidarWatch, type FSWatcher } from 'chokidar';
import { formatErr } from '../node-utils/index.js';
import type { Watcher, WatchEvent, WatchEventType, WatcherErrorContext } from './types.js';

/**
 * Chokidar awaitWriteFinish stability threshold (ms).
 * 等待 file write 停止 N ms 视为「写完成」/ 防 partial-write 触发 read 提前.
 * Value: 100ms = chokidar README 推荐起步值 / 平衡 file-write-burst 检测 vs delivery latency.
 *
 * File-local implementation parameter; tests observe it through createWatcher's chokidar config.
 */
const CHOKIDAR_STABILITY_THRESHOLD_MS = 100;

/**
 * Chokidar awaitWriteFinish poll interval (ms).
 * file size 监测频率 / 检 stability 收敛.
 * Value: 50ms = chokidar 默认 / < stability threshold / 保 poll 至少 2 次内 detect stability.
 *
 * File-local implementation parameter; tests observe it through createWatcher's chokidar config.
 */
const CHOKIDAR_POLL_INTERVAL_MS = 50;

type CallbackEvent = Readonly<{
  type: WatchEvent['type'];
  path: string;
  stability: 'immediate' | 'stable';
}>;

export class WatcherCallbackError extends Error {
  readonly event: CallbackEvent;

  constructor(event: CallbackEvent, cause: unknown) {
    super(`FileWatcher callback ${JSON.stringify(event)} failed: ${formatErr(cause)}`, { cause });
    this.name = 'WatcherCallbackError';
    this.event = Object.freeze({ ...event });
  }
}

function diagnostic(error: Error): string {
  return error instanceof WatcherCallbackError ? error.message : formatErr(error);
}

function reportWatcherError(
  error: Error,
  context: WatcherErrorContext,
  sink?: (error: Error, context: WatcherErrorContext) => void,
): void {
  if (!sink) {
    console.error( // console: L1 has no audit dependency; absent sinks retain an observable diagnostic
      `[file-watcher] ${context} failure: ${diagnostic(error)}`,
    );
    return;
  }
  try {
    sink(error, context);
  } catch (sinkError) {
    try {
      process.stderr.write(
        `[file-watcher] error sink failed: context=${context}` +
          ` sink=${formatErr(sinkError)} primary=${diagnostic(error)}\n`,
      );
    } catch (stderrError) {
      queueMicrotask(() => {
        throw new AggregateError(
          [error, sinkError, stderrError],
          `FileWatcher ${context} failure and fallback reporting failed`,
          { cause: error },
        );
      });
    }
  }
}

class ChokidarWatcher implements Watcher {
  private active = true;
  // Fatal watch state is independent from release state. The first close caches
  // one promise so sequential and concurrent callers share the same outcome.
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly watcher: FSWatcher,
    private readonly watchPath: string,
  ) {}

  close(): Promise<void> {
    this.active = false;
    if (this.closePromise === null) {
      this.closePromise = Promise.resolve().then(() => this.watcher.close());
    }
    return this.closePromise;
  }

  isActive(): boolean {
    return this.active;
  }

  markDisabled(): void {
    this.active = false;
  }

  getPath(): string {
    return this.watchPath;
  }
}

function mapEventType(chokidarEvent: string): WatchEventType | null {
  switch (chokidarEvent) {
    case 'add':
      return 'add';
    case 'change':
      return 'change';
    case 'unlink':
      return 'unlink';
    case 'addDir':
      return 'addDir';
    case 'unlinkDir':
      return 'unlinkDir';
    default:
      return null;
  }
}

/**
 * Create a file watcher wrapping chokidar.
 *
 * Real backend behavior remains platform-dependent and must be verified on each
 * supported platform. Unit tests use a mocked backend for wrapper semantics.
 *
 * @param absolutePath - Absolute path to watch (file or directory)
 * @param callback - Called on each observed change event
 * @param options - Watch options
 * @returns Watcher handle
 */
export function createWatcher(
  absolutePath: string,
  callback: (event: WatchEvent) => void | Promise<void>,
  options?: {
    /** Watch recursively (for directories) */
    recursive?: boolean;
    /** Ignore patterns */
    ignored?: (string | RegExp)[];
    /** Initial scan callback */
    onReady?: () => void;
    /** Error callback */
    onError?: (err: Error, context: WatcherErrorContext) => void;
    /**
     * Write finish stability strategy.
     * 'stable' (default): 100ms stabilityThreshold — safe for files being written over time.
     * 'immediate': emit on every FS event without stabilization — for append-only log tails.
     */
    stability?: 'stable' | 'immediate';
    /**
     * Whether the watcher holds the event loop alive.
     * Default: true (for daemon loops).
     * Set false for short-lived TUI observers so the process can exit cleanly
     * if a watcher cleanup is missed.
     */
    persistent?: boolean;
  }
): Watcher {
  const reportError = (err: unknown, context: WatcherErrorContext): void => {
    const error = err instanceof Error ? err : new Error(String(err));
    reportWatcherError(error, context, options?.onError);
  };
  const stability = options?.stability ?? 'stable';
  const awaitWriteFinish = stability === 'immediate' ? false : {
    stabilityThreshold: CHOKIDAR_STABILITY_THRESHOLD_MS,
    pollInterval: CHOKIDAR_POLL_INTERVAL_MS,
  };
  const watcher = chokidarWatch(absolutePath, {
    persistent: options?.persistent ?? true,
    ignoreInitial: true,
    depth: options?.recursive ? undefined : 0,
    ignored: options?.ignored,
    awaitWriteFinish,
  });
  const instance = new ChokidarWatcher(watcher, absolutePath);

  watcher.on('all', (event, filePath, stats) => {
    if (!instance.isActive()) return;
    const type = mapEventType(event);
    if (!type) return;

    const watchEvent: WatchEvent = { type, path: filePath };
    if (stats) {
      watchEvent.stats = {
        size: stats.size,
        mtime: stats.mtime,
      };
    }

    const reportFailure = (cause: unknown): void => {
      reportError(new WatcherCallbackError({ type, path: filePath, stability }, cause), 'callback');
    };
    try {
      void Promise.resolve(callback(watchEvent)).catch(reportFailure);
    } catch (cause) {
      // silent: reportFailure exposes the rejection through onError/console with event context.
      reportFailure(cause);
    }
  });

  watcher.on('ready', () => {
    if (!instance.isActive()) return;
    try {
      options?.onReady?.();
    } catch (err) {
      reportError(err, 'ready');
    }
  });

  watcher.on('error', (raw) => {
    instance.markDisabled();
    reportError(raw, 'watch');
  });

  return instance;
}
