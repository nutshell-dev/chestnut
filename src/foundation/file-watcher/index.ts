/**
 * @module L1.FileWatcher
 * FileWatcher module (L1)
 *
 * 文件系统变化通知。仅交付监听后端实际观察到的事件。
 */

export type {
  Watcher,
  WatcherFactory,
  WatchEvent,
  WatcherErrorContext,
} from './types.js';
export {
  createWatcher,
  WatcherCallbackError,
} from './watcher.js';
