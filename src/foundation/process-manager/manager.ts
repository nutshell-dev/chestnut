/**
 * @module L2a.ProcessManager
 *
 * ProcessManager - Daemon process manager (thin orchestrator / phase 497 splitter)
 *
 * Manages daemon process startup, shutdown, and status checks.
 * Class facade preserved over sub-modules via ProcessManagerContext.
 *
 * phase 694 L2a 真治：撤 ClawId / CLAWS_DIR import + ctor baseDir / dirResolver fallback。
 * API take daemonDir: DaemonDir per call、caller 必经 L4 ClawTopology
 * resolveClawDaemonDir(clawId) 算 daemonDir 再传入。PM 内部仅持 status/ 子目录
 * 命名 + file 名约定 schema、0 chestnut 拓扑知识。
 *
 * Phase 1204 Step E：删除 lock / legacy pidfile API；generation directory 是
 * 唯一权威。
 */

import type { FileSystem } from '../fs/index.js';
import type { DaemonDir } from './types.js';
import type { ProcessManagerAuditSink } from './audit-sink.js';
import type {
  captureOwnedProcessRef as defaultCaptureProcessRef,
  inspectProcessRef as defaultInspectProcessRef,
  kill as defaultKill,
  spawnDetached as defaultSpawnDetached,
  terminateProcessRef as defaultTerminateProcessRef,
  ProcessRef,
  ProcessStartTime,
} from '../process-exec/index.js';

import * as aliveOps from './alive.js';
import * as readyOps from './ready.js';
import { spawnProcess } from './spawn.js';
import { ensureRunning as ensureRunningOp } from './ensure-running.js';
import { stopProcess } from './stop.js';
import { findProcessesAsync, findProcessesSyncForCli } from './find.js';
import {
  activateGeneration,
  retireGeneration,
  updateActiveBusinessFact,
  writeReadyFact,
  inspectActive,
  inspectBusinessFact,
  inspectSpawning,
  inspectSpawningPid,
  hasStopIntentForGeneration,
  type ActivateGeneration,
  type RetireGeneration,
  type ProcessGenerationRecord,
  type UpdateActiveBusinessFact,
  type WriteGenerationFact,
} from './generation.js';
import type { EnsureRunningOutcome, LivenessResult, ProcessManagerContext, ReadinessResult, SpawnOptions, StopProcessOutcome } from './types.js';
export type { IntentRead, OperationReceipt, RunIntent, RunMode, RunIntentCondition, StopGenerationTarget } from './run-intent.js';
import {
  reconcileOwnedProcesses,
  type DispositionReceipt,
  type ReconcileOptions,
} from './disposition.js';
import {
  requestRunMode,
  stopGeneration,
  type OperationReceipt,
  type RunIntentCondition,
  type RunMode,
  type StopGenerationTarget,
} from './run-intent.js';
import {
  inspectLifecycle,
  subscribeLifecycle,
  type LifecycleObservation,
  type LifecycleSubscription,
  type LifecycleSubscriptionOptions,
} from './lifecycle-observation.js';
// phase 1873 Step B: child activation 协议 capability（owner 内收口）
import { activateChildGeneration, type ChildActivationInput, type ChildActivationOutcome } from './activation.js';


export class ProcessManager {
  private readonly _ctx: ProcessManagerContext;
  protected readonly fs: FileSystem;

  constructor(
    fs: FileSystem,
    audit: ProcessManagerAuditSink,
    captureProcessRef?: typeof defaultCaptureProcessRef,
    spawnDetached?: typeof defaultSpawnDetached,
    inspectProcessRef?: typeof defaultInspectProcessRef,
    kill?: typeof defaultKill,
    terminateProcessRef?: typeof defaultTerminateProcessRef,
  ) {
    this.fs = fs;
    this._ctx = {
      fs,
      audit,
      isReady: (daemonDir: DaemonDir) => this.isReady(daemonDir),
      captureProcessRef,
      spawnDetached,
      inspectProcessRef,
      kill,
      terminateProcessRef,
    };
  }

  // alive / ready
  // phase 1773: 公开 typed LivenessResult（禁 boolean 压平，probe 异常不伪装 alive）
  liveness(daemonDir: DaemonDir): LivenessResult { return aliveOps.liveness(this._ctx, daemonDir); }
  // phase 1771: 公开 typed ReadinessResult（禁 boolean 压平，risk 条款）
  readiness(daemonDir: DaemonDir): ReadinessResult { return readyOps.readiness(this._ctx, daemonDir); }
  // convenience fail-closed：仅 kind==='ready'，不得承载其它状态判断
  isReady(daemonDir: DaemonDir): boolean { return this.readiness(daemonDir).kind === 'ready'; }

  // generation (Phase 1204)
  inspectSpawning(daemonDir: DaemonDir): ReturnType<typeof inspectSpawning> { return inspectSpawning(this._ctx, daemonDir); }
  inspectSpawningPid(daemonDir: DaemonDir): ReturnType<typeof inspectSpawningPid> { return inspectSpawningPid(this._ctx, daemonDir); }
  /**
   * Phase 1927 Step C：opaque 业务事实读取 capability（一次调用 = active
   * generation identity + 其业务事实；PM 不解释 raw 内容）。
   * 业务 owner 消费：no_active/fact_missing/malformed 均为显式分型（fail-closed）。
   */
  readActiveBusinessFact(daemonDir: DaemonDir):
    | { kind: 'ok'; generationId: string; raw: string }
    | { kind: 'no_active' }
    | { kind: 'fact_missing'; generationId: string }
    | { kind: 'malformed'; cause: unknown } {
    const active = inspectActive(this._ctx, daemonDir);
    if (active.status === 'malformed') return { kind: 'malformed', cause: active.cause };
    if (active.status !== 'ok') return { kind: 'no_active' };
    const fact = inspectBusinessFact(this._ctx, daemonDir, active.record.generation_id);
    if (fact.status === 'malformed') return { kind: 'malformed', cause: fact.cause };
    if (fact.status === 'none') return { kind: 'fact_missing', generationId: active.record.generation_id };
    return { kind: 'ok', generationId: active.record.generation_id, raw: fact.raw };
  }
  /**
   * Phase 1945 Step B：exact active generation/PID 的 opaque 业务事实更新
   * capability（原子写 + 旧 raw 交还；PM 不解释内容）。
   */
  updateActiveBusinessFact(
    daemonDir: DaemonDir,
    expected: { generationId: string; pid: number },
    raw: string,
  ): Promise<UpdateActiveBusinessFact> {
    return updateActiveBusinessFact(this._ctx, daemonDir, expected, raw);
  }
  writeGenerationReady(
    _daemonDir: DaemonDir,
    record: ProcessGenerationRecord,
    pid: number,
    startTime?: ProcessStartTime,
    processRef?: ProcessRef,
  ): Promise<WriteGenerationFact> {
    return writeReadyFact(this._ctx, record, pid, startTime, processRef);
  }
  activateGeneration(
    daemonDir: DaemonDir,
    identity: { generationId: string; pid: number; processRef?: ProcessRef },
  ): ActivateGeneration {
    return activateGeneration(this._ctx, daemonDir, identity);
  }
  retireGeneration(daemonDir: DaemonDir, expected: { generationId: string }, reason: Parameters<typeof retireGeneration>[3], source: Parameters<typeof retireGeneration>[4]): RetireGeneration {
    return retireGeneration(this._ctx, daemonDir, expected, reason, source);
  }
  hasStopIntentForGeneration(daemonDir: DaemonDir, generationId: string): boolean {
    return hasStopIntentForGeneration(this._ctx, daemonDir, generationId);
  }
  /**
   * phase 1873 Step B: child activation 单一 capability —— inspect/比对/stop-intent/
   * ready/activate 的协议展开与 result kind 解释归 PM；caller 只消费 typed outcome。
   */
  activateChildGeneration(daemonDir: DaemonDir, input: ChildActivationInput): Promise<ChildActivationOutcome> {
    return activateChildGeneration(this._ctx, daemonDir, input);
  }

  // lifecycle
  spawn(daemonDir: DaemonDir, options: SpawnOptions): Promise<number> {
    return spawnProcess(this._ctx, daemonDir, options);
  }
  /**
   * Phase 1282 Step A: 「确保 daemon ready」单一能力，封装 precheck/spawn/conflict/join。
   * 调用方不得再组合 liveness 判断 + spawn（TOCTOU）；合法 conflict 自动 join exact winner。
   */
  ensureRunning(daemonDir: DaemonDir, options: SpawnOptions): Promise<EnsureRunningOutcome> {
    return ensureRunningOp(this._ctx, daemonDir, options);
  }
  // phase 1769: 公开 typed StopProcessOutcome（禁 boolean 压平）
  stop(daemonDir: DaemonDir): Promise<StopProcessOutcome> { return stopProcess(this._ctx, daemonDir); }
  /**
   * Phase 2280 B05: owner-authorized disposition over this resource's own
   * generation records. Targets are never selected by host argv scans.
   */
  reconcileProcesses(
    daemonDir: DaemonDir,
    options: ReconcileOptions = { cause: 'requested_stop' },
  ): Promise<DispositionReceipt> {
    return reconcileOwnedProcesses(this._ctx, daemonDir, options);
  }
  /** Phase 2280 C01: explicit start/stop commits the durable run intent. */
  requestRunMode(
    daemonDir: DaemonDir,
    mode: RunMode,
    condition?: RunIntentCondition,
  ): Promise<OperationReceipt> {
    return requestRunMode(this._ctx, daemonDir, mode, condition);
  }
  /** Stop only the observed generation + intent revision pair. */
  stopGeneration(
    daemonDir: DaemonDir,
    target: StopGenerationTarget,
  ): Promise<StopProcessOutcome> {
    return stopGeneration(this._ctx, daemonDir, target);
  }
  inspectLifecycle(daemonDir: DaemonDir): LifecycleObservation {
    return inspectLifecycle(this._ctx, daemonDir);
  }
  subscribeLifecycle(
    daemonDir: DaemonDir,
    options?: LifecycleSubscriptionOptions,
  ): LifecycleSubscription {
    return subscribeLifecycle(this._ctx, daemonDir, options);
  }

  // query
  findProcessesSyncForCli(pattern: string): number[] {
    return findProcessesSyncForCli(this._ctx, pattern);
  }
  findProcessesAsync(pattern: string): Promise<number[]> {
    return findProcessesAsync(this._ctx, pattern);
  }
}
