/**
 * @module L2a.ProcessManager.Activation
 *
 * Phase 1873 Step B（daemon-generation-protocol-expanded-locally）：child generation
 * activation 协议归 PM 单一 capability——inspect/比对/stop-intent/ready/activate 的
 * 状态机与恢复规则收口在 owner 内；caller（daemon）只发起调用并消费 typed outcome，
 * 不再展开协议步骤、不解释各 result kind。
 *
 * 语义与迁移前 daemon.ts `activateOwnGeneration` 逐条 1:1（含 reason 文案与副作用序）：
 * env 缺失 → inspect spawning 存在/ID 一致 → spawning pid 事实存在/与传入 pid 一致
 * → persisted ProcessRef 观察成立 → 绑定本 generation 的 stop intent
 * （有则 retire spawning + 失败）→ 写 ready 事实 → activate（activated/already_active
 * 均视为成功）。
 */
import { getCurrentProcessId } from '../process-exec/index.js';
import {
  hasStopIntentForGeneration,
  inspectSpawning,
  inspectSpawningPid,
  writeBusinessFact,
  writeReadyFact,
  type ProcessGenerationRecord,
} from './generation.js';
import type { ProcessManagerContext, DaemonDir } from './types.js';
import type { ProcessRef, ProcessStartTime } from '../process-exec/index.js';
import { captureProcessFactRef, observeProcessFact } from './process-facts.js';
import { readChildArrival } from './child-admission.js';
import { executeLifecycleAction } from './lifecycle-actions.js';
import { readRunIntent } from './run-intent.js';
import { newUuid } from '../node-utils/index.js';

/** 激活失败阶段（typed 分类，与既有 reason 文案并存——caller 不做语义展开）。 */
export type ChildActivationStage =
  | 'generation_env_missing'
  | 'spawning_not_found'
  | 'generation_id_mismatch'
  | 'spawning_pid_not_found'
  | 'pid_mismatch'
  | 'start_time_mismatch'
  | 'arrival_missing'
  | 'arrival_mismatch'
  | 'stop_intent'
  | 'business_fact_write_failed'
  | 'ready_write_failed'
  | 'activate_failed';

export type ChildActivationOutcome =
  | { kind: 'activated'; record: ProcessGenerationRecord }
  | { kind: 'failed'; stage: ChildActivationStage; reason: string };

export interface ChildActivationInput {
  /** spawn-generation identity（env CHESTNUT_PROCESS_GENERATION；缺失即失败）。 */
  readonly generationId: string | undefined;
  /** 当前（child）进程 pid。 */
  readonly pid: number;
  /** Legacy display evidence only; lifecycle checks use processRef/persisted ref. */
  readonly startTime: ProcessStartTime | undefined;
  /** Opaque current-process identity captured through ProcessExec. */
  readonly processRef?: ProcessRef;
  /**
   * Phase 2280 E05: the immutable arrival published before business assembly.
   * Required: activation verifies this exact arrival instead of trusting a
   * freshly scanned identity.
   */
  readonly admission: { readonly identityDigest: string; readonly evidenceId: string };
  /**
   * Phase 1927 Step C：opaque 业务事实（PM 不解析不解释；业务 owner 的
   * ready 伴随事实，如 motion 已消费的 LLM 配置身份摘要）。写于 ready 事实
   * 之前——ready 可见 ⇒ 业务事实已存在；随 generation 目录整体 move 进 active。
   */
  readonly businessFact?: string;
}

export async function activateChildGeneration(
  ctx: ProcessManagerContext,
  daemonDir: DaemonDir,
  input: ChildActivationInput,
): Promise<ChildActivationOutcome> {
  const { generationId, pid, startTime } = input;
  if (generationId === undefined) {
    return { kind: 'failed', stage: 'generation_env_missing', reason: 'CHESTNUT_PROCESS_GENERATION env missing' };
  }
  const spawning = inspectSpawning(ctx, daemonDir);
  if (spawning.status !== 'ok') {
    return { kind: 'failed', stage: 'spawning_not_found', reason: `spawning generation not found: ${spawning.status}` };
  }
  if (spawning.record.generation_id !== generationId) {
    return { kind: 'failed', stage: 'generation_id_mismatch', reason: 'spawning generation id mismatch' };
  }
  const pidFact = inspectSpawningPid(ctx, daemonDir);
  if (pidFact.status !== 'ok') {
    return { kind: 'failed', stage: 'spawning_pid_not_found', reason: `spawning pid fact not found: ${pidFact.status}` };
  }
  if (pidFact.record.pid !== pid) {
    return { kind: 'failed', stage: 'pid_mismatch', reason: 'spawning pid does not match current process' };
  }
  const persistedIdentity = observeProcessFact(ctx, pidFact.record);
  if (persistedIdentity.kind === 'unknown') {
    return {
      kind: 'failed',
      stage: 'start_time_mismatch',
      reason: `spawning process identity unavailable: ${persistedIdentity.reason}`,
    };
  }
  if (persistedIdentity.kind !== 'alive') {
    return { kind: 'failed', stage: 'start_time_mismatch', reason: 'spawning process identity mismatch' };
  }
  const arrival = readChildArrival(ctx, daemonDir, generationId, input.admission.identityDigest);
  if (arrival.kind !== 'ok') {
    return {
      kind: 'failed',
      stage: 'arrival_missing',
      reason: `child arrival is not readable: ${arrival.kind === 'malformed' ? String(arrival.cause) : 'missing'}`,
    };
  }
  if (arrival.record.pid !== pid
    || (input.processRef !== undefined && arrival.record.processRef !== input.processRef)) {
    return {
      kind: 'failed',
      stage: 'arrival_mismatch',
      reason: 'child arrival identity does not match activation',
    };
  }
  // Step F barrier：child 在写 ready / activate 前检查是否有绑定本 generation 的 stop intent。
  // Phase 2280 E05: the child never retires its own live generation; the PM
  // disposer retires after L1 confirms gone.
  if (hasStopIntentForGeneration(ctx, daemonDir, generationId)) {
    return { kind: 'failed', stage: 'stop_intent', reason: 'stop intent recorded before activation' };
  }
  // Phase 1927 Step C：opaque 业务事实先于 ready 写入（ready 可见 ⇒ 事实存在）
  if (input.businessFact !== undefined) {
    const fact = await writeBusinessFact(ctx, spawning.record, input.businessFact);
    if (fact.kind !== 'written') {
      return { kind: 'failed', stage: 'business_fact_write_failed', reason: `business fact write failed: ${fact.kind}` };
    }
  }
  const ready = await writeReadyFact(ctx, spawning.record, pid, startTime, input.processRef);
  if (ready.kind !== 'written') {
    return { kind: 'failed', stage: 'ready_write_failed', reason: `ready fact write failed: ${ready.kind}` };
  }
  const intent = readRunIntent(ctx, daemonDir);
  if (intent.kind !== 'known' || intent.value.mode !== 'running') {
    return {
      kind: 'failed',
      stage: 'activate_failed',
      reason: intent.kind === 'unknown'
        ? `run intent is unknown: ${intent.evidenceId}`
        : 'run intent is not running',
    };
  }
  const actor = captureProcessFactRef(ctx, getCurrentProcessId());
  if (actor.kind !== 'captured') {
    return { kind: 'failed', stage: 'activate_failed', reason: 'process identity unavailable' };
  }
  const activation = await executeLifecycleAction(ctx, daemonDir, {
    requestId: newUuid(),
    actorRef: actor.value,
    sourceEvidence: { caller: 'activateChildGeneration' },
  }, {
    kind: 'activate',
    generationId,
    intentRevision: intent.value.revision,
    pid,
  });
  if (activation.receiptKind === 'completed' && activation.outcome?.kind === 'activate') {
    return { kind: 'activated', record: spawning.record };
  }
  return {
    kind: 'failed',
    stage: 'activate_failed',
    reason: `generation activation failed: ${activation.evidenceId}`,
  };
}
