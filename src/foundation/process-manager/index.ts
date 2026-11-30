// phase 474: audit-events barrel re-export
export { PROCESS_MANAGER_AUDIT_EVENTS } from './audit-events.js';

/**
 * @module L2a.ProcessManager
 * ProcessManager module (L2a 通用基础设施)
 *
 * 进程生命周期管理。spawn、stop、存活检查。
 * 依赖：ProcessExec、FileSystem、ProcessManagerAuditSink（AuditLog 最小结构面）、NodeUtils
 *
 * phase 694: 撤 ClawId / CLAWS_DIR 业务依赖、API take daemonDir: DaemonDir brand。
 * Phase 1204 Step E: generation directory 是唯一权威；legacy lock/pidfile API 已删除。
 */

export { ProcessManager } from './manager.js';
// phase 1773: LivenessResult 展示/audit 纯渲染投影（决策必须走 discriminant）
export { describeLiveness } from './alive.js';
export { ProcessSpawnConflictError } from './types.js';
export type { ProcessSpawnConflictReason } from './types.js';
// phase 2280 C01: 运行意图与 lifecycle 观察最小公开面
export { requestRunMode, stopGeneration } from './run-intent.js';
export type {
  RunIntent,
  RunMode,
  IntentRead,
  OperationReceipt,
  RunIntentCondition,
  StopGenerationTarget,
} from './run-intent.js';
export { inspectLifecycle, subscribeLifecycle } from './lifecycle-observation.js';
export type {
  LifecycleObservation,
  LifecycleAdmission,
  LifecycleProcessProjection,
  LifecycleSubscription,
  LifecycleSubscriptionOptions,
} from './lifecycle-observation.js';
export { ProcessRunIntentUnknownError } from './types.js';
// phase 1852 Step B: barrel 一次性开放最小失败协议（真实 caller 可命名；
// src 跨模块禁止 deep import types.js —— 反向锁见 arch/process-manager-failure-surface）
export {
  ProcessGenerationStateError,
  ProcessOrphanCleanupError,
  ProcessWinnerConvergenceError,
  ProcessRunIntentNotRunningError,
  ProcessOwnedActionError,
} from './types.js';
export type {
  ProcessWinnerConvergenceReason,
  EnsureRunningOutcome,
  OrphanCleanupResult,
  OrphanCleanupStage,
} from './types.js';
// Phase 1464 Step B: Daemon spawn specification capability 消费通用 SpawnOptions type
export type { SpawnOptions } from './types.js';
export type { StopProcessOutcome, StopFailureStage } from './types.js';
// phase 1771: readiness owner typed union（禁 boolean 压平）
export type { ReadinessResult, ReadinessNotReadyReason } from './types.js';
// phase 1773: liveness owner typed union（probe 异常不伪装 alive）
export type { LivenessResult } from './types.js';
export type { DaemonDir } from './types.js';
export { makeDaemonDir } from './types.js';
// phase 1864 Step D（CT-D4）：PM own brand 构造 adapter（消费已解析位置事实）。
export { makeDaemonDirFromLocation } from './daemon-dir-location.js';
export type { DaemonDirLocation } from './daemon-dir-location.js';
export { DAEMON_SHUTDOWN_GRACE_MS } from './constants.js';
export { createProcessManagerForCLI } from './factories.js';
// phase 1423 F5: agent-factory (daemon-scoped) sister to factories (CLI-scoped)
// 同 phase 1416 F1 form 复用、跨模块 caller (daemon/) 走 barrel
// assembly/assemble.ts 装配根 by-design 保留 deep import (lint allowlist)。
export { createAgentProcessManager } from './agent-factory.js';
export { STATUS_SUBDIR } from './paths.js';
// phase 1873 Step B: child activation capability（协议 + typed outcome）
export { activateChildGeneration } from './activation.js';
export type { ChildActivationInput, ChildActivationOutcome, ChildActivationStage } from './activation.js';
// phase 2280 B03: child arrival capability（装配前归属接入；不改变 active/spawning 槽）
export { registerChildArrival, childIdentityDigest } from './child-admission.js';
export type {
  ChildAdmissionInput,
  ChildAdmissionOutcome,
  ChildAdmissionStage,
} from './child-admission.js';
// phase 2280 B04: child exit input（不取操作权、不改变 generation 目录）
export { publishChildExit, readChildExits } from './child-exit.js';
export type { ChildExitFact, ChildExitOutcome } from './child-exit.js';
// phase 2280 B05: owner-authorized disposition receipt（target/step 记录保持 PM 私有）
export type {
  DispositionReceipt,
  DispositionTargetResult,
  DispositionTargetOutcome,
  DispositionProblem,
  ReconcileOptions,
} from './disposition.js';
export { signalCleanStop, clearCleanStop, hasCleanStopIntent } from './signal-clean-stop.js';

export { getActiveDir, PID_FILE, PROCESS_GENERATION_ENV } from './generation.js';
export type { ProcessGenerationRecord, UpdateActiveBusinessFact } from './generation.js';
export { PROCESS_STOP_POLL_INTERVAL_MS, SIGKILL_DEAD_VERIFY_GRACE_MS } from './constants.js';
