/**
 * ProcessManager factory — unified construction for all CLI commands
 *
 * Eliminates repeated baseDir calculation across daemon / motion / watchdog /
 * start / status / claw / stop / index.
 *
 * phase 694: 撤 resolveAgentDir 注入（phase 535 引入）；PM ctor 改 (fs, audit)
 * 两参、caller 调 PM API 时 take 已 resolved daemonDir、不再注入 resolver。
 */

import { ProcessManager } from './manager.js';
import type { ProcessManagerAuditSink } from './audit-sink.js';
import type { FileSystem } from '../fs/index.js';
import type {
  advanceTermination,
  beginTermination,
  captureOwnedProcessRef,
  inspectProcessRef,
  kill,
  spawnDetached,
  terminateProcessRef,
} from '../process-exec/index.js';

export interface AgentProcessManagerDeps {
  fsFactory: (baseDir: string) => FileSystem;
  baseDir: string;
  /** Phase 2280 E05: fixed technical capabilities assembled once at construction. */
  captureProcessRef?: typeof captureOwnedProcessRef;
  spawnDetached?: typeof spawnDetached;
  inspectProcessRef?: typeof inspectProcessRef;
  kill?: typeof kill;
  terminateProcessRef?: typeof terminateProcessRef;
  beginTermination?: typeof beginTermination;
  advanceTermination?: typeof advanceTermination;
  sleep?: (ms: number) => Promise<void>;
}

export function createAgentProcessManager(
  deps: AgentProcessManagerDeps,
  audit: ProcessManagerAuditSink,
): ProcessManager {
  const baseDir = deps.baseDir;
  const fs = deps.fsFactory(baseDir);
  return new ProcessManager(
    fs,
    audit,
    deps.captureProcessRef,
    deps.spawnDetached,
    deps.inspectProcessRef,
    deps.kill,
    deps.terminateProcessRef,
    deps.beginTermination,
    deps.advanceTermination,
    deps.sleep,
  );
}
