/**
 * Step H (phase1895): EventLoop 驱动的测试装配 helper。
 *
 * 替代已删除的 legacy-process-batch helper：不再 replicate 旧 Runtime.processBatch()
 * 编排（drain → trim → processTurn → ack/nack），而是构造真实 EventLoop 单 owner
 * 驱动现行协议（begin → drain/chain → finish），测试只负责 seed inbox / 注入 mock。
 */

import * as path from 'path';
import { EventLoop, type EventLoopRecoveryDelays, type InterruptTargets } from '../../src/core/event-loop/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import type { Runtime } from '../../src/core/runtime/index.js';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import type { StreamEvent, StreamWriter } from '../../src/foundation/stream/index.js';
import type { RuntimeTestInternals } from './runtime-test-internals.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';

/** 测试用小退避预算；生产默认值仍严格归 event-loop/constants.ts 单源常量。 */
export const TEST_EVENT_LOOP_RECOVERY_DELAYS = {
  interruptRecoveryDelayMs: 10,
  unknownErrorRecoveryDelayMs: 10,
  contextTrimRetryInitialDelayMs: 10,
  contextTrimRetryMaxDelayMs: 50,
} as const satisfies Required<EventLoopRecoveryDelays>;

export interface TestEventLoopOptions {
  runtime: Runtime;
  clawDir: string;
  clawId: string;
  /** 缺省用 runtime 的 auditWriter（同一引用，spy/mock 前后一致）。 */
  audit?: AuditLog;
  /** inbox 空转等待上限；默认 20ms（测试级小值）。 */
  fallbackTimeoutMs?: number;
  /** Phase 1978: 结构化 stream 事件捕获（trim retry/blocked 断言用）。 */
  streamWriter?: { write(event: StreamEvent): void };
  fsFactory?: (baseDir: string) => FileSystem;
  recoveryDelays?: EventLoopRecoveryDelays;
  /** Explicit Step I production-shaped capability; omitted by legacy fixtures. */
  interruptTargets?: InterruptTargets;
}

/** 装配真实 EventLoop，驱动一次 run() = 一轮 begin → drain/chain → finish。 */
export function createTestEventLoop(options: TestEventLoopOptions): EventLoop {
  return new EventLoop({
    runtime: options.runtime,
    fsFactory: options.fsFactory ?? createNoFsyncFileSystem,
    agentDir: options.clawDir,
    clawId: options.clawId,
    audit: options.audit ?? (options.runtime as unknown as RuntimeTestInternals).auditWriter,
    recoveryDelays: options.recoveryDelays ?? TEST_EVENT_LOOP_RECOVERY_DELAYS,
    ...(options.interruptTargets ? { interruptTargets: options.interruptTargets } : {}),
    inbox: {
      clawRoot: options.clawDir,
      fallbackTimeoutMs: options.fallbackTimeoutMs ?? 20,
    },
    ...(options.streamWriter
      ? { streamWriter: options.streamWriter as unknown as StreamWriter }
      : {}),
  });
}
