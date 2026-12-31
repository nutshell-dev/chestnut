import {
  createWatcher,
  type WatcherErrorContext,
  type WatcherFactory,
} from '../../../../src/foundation/file-watcher/index.js';

type Options<F extends WatcherFactory> = NonNullable<Parameters<F>[2]>;
type Assert<T extends true> = T;
type PublicKeys = keyof Options<WatcherFactory> | keyof Options<typeof createWatcher>;

// @verifies FW-PORT
export type NoInterval = Assert<'fallbackPollMs' extends PublicKeys ? false : true>;
type Expected = 'watch' | 'callback' | 'ready';
export type NoExtra = Assert<[WatcherErrorContext] extends [Expected] ? true : false>;
export type NoMissing = Assert<[Expected] extends [WatcherErrorContext] ? true : false>;
