/**
 * @module L4.AsyncTaskSystem.Types
 * Hub-level type exports to break circular imports within async-task-system.
 * Extracted in phase 1314 (cluster #3 of 5 cleanup roadmap).
 */

import type { llmProviderProtocol } from '../../foundation/llm-provider/index.js';
type ToolUseId = llmProviderProtocol.ToolUseId;
import type { InboxWriter } from '../../foundation/messaging/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import type { AgentAccessBinding, ToolRegistry } from '../../foundation/tools/index.js';
import type { StreamLog } from '../../foundation/stream/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import type { ToolProfile } from '../../foundation/tool-protocol/index.js';
import type { WatcherFactory } from '../../foundation/file-watcher/index.js';

import { uuidToShort } from '../../foundation/node-utils/index.js';
import type { SummonDecisionMetadata } from './task-schemas.js';
import type { SendResult, SendFallbackResult, SendToolResult, WriteInboxAsync, ProcessedTaskResult, DeliveryEvidence } from './result-delivery-types.js';
import type { LLMWaitFact, LLMWaitGate } from './llm-wait-state.js';
import type { MigratedExecTerminalIntent } from './migrated-exec-result.js';

// phase 64: TaskId brand 迁回（自 foundation/identity 解散）— types.ts 历史注释 admit
// 「物理迁自 core/async-task-system/types.ts」(phase 1365)
// per M#3 资源唯一归属（按业务真实归属、非机制 surface）+ M#1 task lifecycle 独立可变

declare const TaskIdBrand: unique symbol;
declare const FullTaskIdBrand: unique symbol;
declare const ShortTaskIdBrand: unique symbol;

/** UUID v4, 36 chars. Used for persistence paths, JSON id field, audit. */
export type FullTaskId = string & { readonly [FullTaskIdBrand]: true };
/** 8-char hex. Used for agent messages, CLI display, stream events. */
export type ShortTaskId = string & { readonly [ShortTaskIdBrand]: true };
/** Union alias for contexts that accept either. */
export type TaskId = FullTaskId | ShortTaskId;

/**
 * phase 1863 (AT-D11)：id 形态正则（构造入口严、反序列化入口宽容分离）。
 * full = UUID（randomUUID 产出，36 字符小写）；short = 8 位 hex（uuidToShort 产出）。
 */
const FULL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_ID_RE = /^[0-9a-f]{8}$/i;

/** 构造入口（严）：非法格式拒绝，不再 unchecked cast。 */
export function makeFullTaskId(s: string): FullTaskId {
  if (!FULL_ID_RE.test(s)) throw new Error(`makeFullTaskId: invalid FullTaskId "${s}" (expected UUID)`);
  return s as FullTaskId;
}
/** 构造入口（严）：非法格式拒绝。 */
export function makeShortTaskId(s: string): ShortTaskId {
  if (!SHORT_ID_RE.test(s)) throw new Error(`makeShortTaskId: invalid ShortTaskId "${s}" (expected 8-char hex)`);
  return s as ShortTaskId;
}
/**
 * phase 1863 (AT-D11)：反序列化入口（宽容，不抛）——供磁盘/存储读路径。
 * 非法值经 `onInvalid` 记录（调用方决定 audit/跳过），返回 undefined 由调用方处置。
 */
export function readFullTaskId(s: string, onInvalid?: (s: string) => void): FullTaskId | undefined {
  if (FULL_ID_RE.test(s)) return s as FullTaskId;
  onInvalid?.(s);
  return undefined;
}
/** phase 1863 (AT-D11)：反序列化入口（宽容，不抛）。 */
export function readShortTaskId(s: string, onInvalid?: (s: string) => void): ShortTaskId | undefined {
  if (SHORT_ID_RE.test(s)) return s as ShortTaskId;
  onInvalid?.(s);
  return undefined;
}

/**
 * phase 1863 (AT-D11)：legacy/历史值的显式采纳（宽容、不校验）——仅限磁盘/存储读路径
 * 已确认可能含历史非标准 id 的读取点（语义 = 原 unchecked cast 的行为保持）。
 * 新写入必须经 makeFullTaskId/makeShortTaskId 严格构造。
 */
export function adoptLegacyFullTaskId(s: string): FullTaskId { return s as FullTaskId; }
/** phase 1863 (AT-D11)：legacy shortId 采纳（读路径专用；原序校验由调用方既有检查承担）。 */
export function adoptLegacyShortTaskId(s: string): ShortTaskId { return s as ShortTaskId; }

/**
 * Derive the shortId from any TaskId. For FullTaskId returns first 8 chars; for legacy 8-char ids returns as-is.
 * phase 1863 (AT-D11)：语义保持不动——非 UUID 形态（历史值/fixture）按其原值返回（不拒绝）。
 */
export function deriveShortIdFromTaskId(taskId: TaskId): ShortTaskId {
  if (taskId.length === 36) return makeShortTaskId(uuidToShort(taskId));
  return adoptLegacyShortTaskId(taskId);
}

/**
 * Return the canonical shortId for a task object.
 * Prefers the persisted `shortId` field; falls back to deriving from `id`
 * for pre-migration tasks or test fixtures.
 * phase 1863 (AT-D11)：持久化的 shortId 经宽容读入口（历史值原样保留、不拒绝）。
 */
export function taskShortId(task: { id: TaskId; shortId?: ShortTaskId | string }): ShortTaskId {
  if (!task.shortId) return deriveShortIdFromTaskId(task.id);
  return readShortTaskId(task.shortId) ?? adoptLegacyShortTaskId(task.shortId);
}

/**
 * phase 1863 (AT-D8)：opaque typed correlation——记录来源事实（caller 自声明 source），
 * 通用模块不预设 caller universe、不参与执行裁决（tool profile 由显式 toolProfile 决定）。
 * 取值由各 caller 自声明（当前：'spawn_subagent' | 'shadow_subagent' | 任意）；
 * 不参与执行裁决。
 */
export interface TaskCorrelation {
  /** caller 自声明来源（opaque string）。 */
  readonly source: string;
  /** 可选引用（caller 语义）。 */
  readonly ref?: string;
}

/** Read-only task identity capability for query consumers. */
export interface TaskIdResolver {
  resolve(shortId: string): FullTaskId | undefined;
}

/** Owner-side task identity index, including persistence and mutation. */
export interface ShortIdIndex extends TaskIdResolver {
  needsRebuild: boolean;
  load(auditWriter?: { write: (event: string, payload: Record<string, unknown>) => void }): void;
  save(): void;
  has(shortId: string): boolean;
  add(
    shortId: ShortTaskId,
    fullId: FullTaskId,
    auditWriter?: { write: (event: string, payload: Record<string, unknown>) => void },
    context?: string,
  ): void;
  delete(shortId: ShortTaskId): void;
  reverseResolve(fullId: FullTaskId): ShortTaskId | undefined;
  deriveShortId(fullId: FullTaskId): ShortTaskId;
  /**
   * Return the canonical shortId for a fullId.
   * Uses reverse-resolve for registered tasks only (legacy tasks where shortId ≠ derive).
   * Returns undefined for unknown fullIds; callers decide whether to derive.
   */
  canonicalShortId(fullId: FullTaskId): ShortTaskId | undefined;
  rebuildFromDisk(
    fs: {
      existsSync(path: string): boolean;
      listSync(path: string, opts?: { includeDirs?: boolean }): Array<{ name: string }>;
      readSync(path: string): string;
    },
    auditWriter?: { write: (event: string, payload: Record<string, unknown>) => void },
  ): void;
}

/** F2 consumes only the existing Messaging write capability, never Messaging business logic. */
export type ExecutionContextNoticeInbox = Pick<InboxWriter, 'write'>;

/**
 * Phase 2296 Step E: narrow delivery-driver lifecycle consumed by ATS.
 * The driver owns packet retry/ack; ATS only starts it and observes shutdown.
 */
export interface TaskDeliveryDriverLifecycle {
  initialize(): Promise<void>;
  wake?(): void;
  requestStop(): void;
  observe(): {
    readonly active: number;
    readonly inFlight: readonly string[];
    readonly pendingAck: readonly string[];
    readonly nextAttemptAt: string | null;
    readonly scanning: boolean;
    readonly stopped: boolean;
  };
  whenIdle(): Promise<void>;
}

/** Phase 2296 Step H: narrow ATS-generated terminal commit port (no type cycle). */
export type TaskTerminalDispositionName =
  | 'returned'
  | 'execution_failed'
  | 'cancelled'
  | 'rejected'
  | 'wait_expired';

export interface TaskTerminalCompletionPort {
  commit(
    task: SubAgentTask | ToolTask,
    result: import('./result-delivery-types.js').TaskCompletionResult,
    options: {
      readonly terminal: 'done' | 'failed';
      readonly disposition: TaskTerminalDispositionName;
      readonly delivery: 'inbox' | 'foreground';
    },
  ): Promise<{ readonly kind: 'committed' | 'pending_confirmation' | 'conflict' | 'invalid_result'; readonly [key: string]: unknown }>;
}

export interface AsyncTaskSystemOptions {
  maxConcurrent?: number;
  auditWriter: AuditLog;
  retryBaseDelayMs?: number;
  /** Optional cancellation retry backoff base in ms (defaults to CANCELLATION_BACKOFF_BASE_MS). */
  readonly cancellationBackoffBaseMs?: number;
  parentStreamLog?: StreamLog;

  /**
   * phase 1863 (AT-D5)：最小执行面（装配期注入；LLM/registry/runSubagent 归实现方 adapter）。
   */
  /** Reference-based execution surface, fixed at construction. */
  execution: TaskExecutionPort;
  /** Root access used by ordinary tool tasks; SubAgent tasks consume their own declaration. */
  access: AgentAccessBinding;
  /** LLM-owned recovery decision; ATS calls this only for shared_dependency failures. */
  sharedRecovery?: TaskSharedRecovery;
  /** Lower-owner preparation for ordinary legacy declarations; no Shadow callback is retained. */
  prepareLegacyInput?: LegacyExecutionInputPreparation;
  /**
   * phase 1863 (AT-D5)：旧交付面。R1 起新任务只经 completionOwner，生产 Assembly
   * 不再注入；保留可选仅为旧历史/测试路径。
   */
  deliverySink?: DeliverySink;
  /**
   * Self inbox for overflow notification (本 daemon 自家 inbox).
   * phase 37: rename from `motionInbox` 命名 hygiene (实际是本 daemon 自家、
   * worker case 不写 motion inbox)。motion daemon: 写 motion 自家; worker daemon: 写 worker 自家.
   */
  selfInbox?: InboxWriter;
  registry: ToolRegistry;     // NEW: caller 注入填充好的 registry / Assembly own 装配
  fsFactory: (baseDir: string) => FileSystem;
  /** phase 849: shortId ↔ fullId index for dual-key task IDs */
  shortIdIndex: ShortIdIndex;
  /** phase 86: optional WatcherFactory for DI (test mock injection) */
  createWatcher?: WatcherFactory;
  /** phase 1029: result-delivery 函数。测试注入 mock，生产默认真实实现。 */
  sendResult?: SendResult<SubAgentTask>;
  sendFallbackResult?: SendFallbackResult<SubAgentTask | ToolTask>;
  sendToolResult?: SendToolResult<ToolTask>;
  /** phase 1029: messaging 函数。测试注入 mock，生产默认真实实现。 */
  writeInboxAsync?: WriteInboxAsync;
  /** 待处理队列容量上限。默认 PENDING_QUEUE_MAX (1000)。 */
  pendingQueueMax?: number;
  /**
   * Phase 1933 Step E：LLM 等待 gate（装配期注入；LLM 故障判定归 orchestrator，
   * ATS 只消费结论）。透传至 initialize→recoverTasks；缺席时等待任务保持
   * waiting（不静默转 failed/completed）。
   */
  waitGate?: LLMWaitGate;
  /**
   * Phase 1933 Step F：等待事实持久化后的进程内通知钩子（装配注入探针调度；
   * hook 是通知语义——异常经 audit 留证，不影响任务状态）。
   */
  onWaitScheduled?: (fact: LLMWaitFact) => void;

}


interface CommonSubAgentTaskFields {
  kind: 'subagent';
  id: TaskId;
  /** Phase 867: 8-char display ID persisted alongside full UUID id. */
  shortId: ShortTaskId;
  timeoutMs: number;
  // phase 1490: maxSteps optional / undefined → SubAgent boundary fallback to DEFAULT_MAX_STEPS
  maxSteps?: number;
  parentClawId: string;
  createdAt: string;
  /** phase 1863 (AT-D8)：opaque correlation（替换封闭 CallerType 枚举）。 */
  correlation?: TaskCorrelation;
  /** Persisted declarative tool capability; execution never derives it from caller identity. */
  toolProfile?: ToolProfile;
  originClawId?: string;                   // 创建链路源头，传给子 SubAgent
  postProcessor?: string;            // 声明式 post-processor 名称（registry lookup）
  systemPrompt?: string;                 // phase 546 internal field：caller-side specialized system prompt（agent 不可见 / 与 phase 470 砍 agent-facing spawn schema 不冲突 / fall-back DEFAULT_SUBAGENT_SYSTEM_PROMPT）
  /**
   * phase 1863 (AT-D7)：执行 owner 的 opaque 执行 payload（形态归 owner，如 shadow-system 的
   * ShadowExecutorPayload）；ATS 不枚举/解释其语义，专用旧值仅经 owner 迁移入口消费。
   */
  executorPayload?: unknown;
  /** Versioned outer envelope; the nested execution input remains owner-validated JSON. */
  executionInput?: TaskExecutionInputEnvelope;
  /**
   * Legacy v1/v2 Summon recovery input; active writers must not populate.
   * Phase 1402 Step B: 当前 summon task 由 canonical postProcessor identity 识别，
   * 本字段仅为已落盘 v1/v2 task 的中断恢复读取保留；物理删除另立 phase。
   */
  summonDecision?: SummonDecisionMetadata;
  /** Phase 873/874: persisted terminal intent for recovery routing. */
  terminalState?: 'done' | 'failed';
  /** Phase 2296: v2 completion authority. New writers always set 2. */
  completionProtocol?: 2;
  /** Phase 2296: whether the final result must be delivered through the inbox. */
  deliveryMode?: 'foreground' | 'inbox';
}

// phase 1863 (AT-D7): 去 standard/shadow discriminated union——mode 降为 opaque 可选字段
// （ATS 不再枚举上层模式；legacy 'standard'/'shadow' 值读取容忍、不解释）。
export type SubAgentTask = CommonSubAgentTaskFields & { intent: string; mode?: string };

/** phase 1863 (AT-D5)：单次执行产出（成败经 typed outcome 返回、不抛控制流）。 */
export interface TaskExecutionOutcome {
  readonly content: string;
  readonly sourceIsError: boolean;
  /** Phase 2302: original owner outcome kind; cancellation uses interrupted. */
  readonly sourceKind?: TaskSourceOutcomeKind;
  /** 失败分类（classifyTaskError 产物；成功时缺省）。 */
  readonly errorCategory?: string;
  /**
   * Phase 1933 Step E：executor 判定共享 LLM 故障（LLMAllProvidersFailedError）
   * → 携带等待事实；core 负责持久化并把任务留在 running（不投递不终态），
   * 唤醒仅经启动恢复路径（gate 就绪 → 回 pending 重调度）。
   */
  readonly waiting?: LLMWaitFact;
  /**
   * Phase 1951 Step B：executor 判定 SubAgent 恢复游标声明「工具副作用不确定」
   * （RecoveryUncertainSideEffectError——无法证明 pending 工具未开始/结果未提交）
   * → 携带不确定事实；core 把任务留在 running（不投递普通失败结果、不做
   * done/failed 终态迁移——uncertain 不是失败也不是成功）。权威事实归 SubAgent
   * recovery store（游标留盘，ATS 不复制）；启动恢复经既有「无结果」分支回
   * pending 重调度，由 subagent resume 重新消费游标——恢复流程取得新事实
   * （人工补齐/移除证据）前每次 resume 仍 typed 拒绝，不自动重执行不可证明
   * 未开始的工具。
   */
  readonly uncertain?: { readonly reason: string };
  /** Stable owner outcome proving execution-context recovery is blocked. */
  readonly blocked?: {
    readonly kind: 'execution_context';
    /** Stable owner diagnostic code; part of the F2 notice identity hash. */
    readonly code: string;
    readonly content: string;
    readonly evidenceRef?: string;
    readonly execution: TaskExecutionIdentity;
  };
}

// ─── Phase 2248 F: ATS-owned structural execution reference surface ──────────
// SubAgent has richer owner-specific records; it does not import these ATS types.

export interface TaskExecutionLocation {
  readonly runId: string;
  readonly resultDir: string;
}

export interface TaskExecutionIdentity extends TaskExecutionLocation {
  readonly attemptId: string;
}

export interface TaskExecutionQuery extends TaskExecutionLocation {
  /** Omit only for deterministic latest-attempt recovery after a start/link crash. */
  readonly attemptId?: string;
}

export type TaskExecutionState =
  | 'prepared' | 'running' | 'stopping' | 'settling' | 'settled' | 'recovery_required';

export type TaskSourceOutcomeKind = 'completed' | 'interrupted' | 'failed';
export type TaskRecoveryFact = 'none' | 'shared_dependency' | 'uncertain_side_effect' | 'execution_context';

export interface TaskSourceOutcome {
  readonly identity: TaskExecutionIdentity;
  readonly kind: TaskSourceOutcomeKind;
  readonly content: string;
  readonly evidenceRef?: string;
  readonly cause?: unknown;
  readonly recovery: TaskRecoveryFact;
  /** Owner-defined persistence evidence; ATS carries it without interpreting private records. */
  readonly persistence?: unknown;
}

export interface TaskExecutionView {
  readonly identity: TaskExecutionIdentity;
  readonly sequence: number;
  readonly state: TaskExecutionState;
  readonly reason?: unknown;
  readonly outcome?: TaskSourceOutcome;
}

export interface TaskExecutionObserver {
  readonly identity: TaskExecutionIdentity;
  read(): Promise<TaskExecutionView>;
  observe(listener: (view: TaskExecutionView) => void): () => void;
}

export interface TaskStopReceipt {
  readonly accepted: boolean;
  readonly state: TaskExecutionState;
  readonly persisted: boolean;
  readonly durable: boolean;
}

// ─── Phase 2302 Step D: ATS-owned stop request/observation port ──────────────

export interface TaskStopRequest {
  readonly identity: TaskExecutionIdentity;
  /** UUID chosen by ATS before persisting cancel-target.json; retries reuse it. */
  readonly requestId: string;
  readonly reason: unknown;
}

export interface TaskStopQuery {
  readonly identity: TaskExecutionIdentity;
  readonly requestId: string;
}

export interface TaskStopDurability {
  readonly path: string;
  readonly persisted: boolean;
  readonly durable: boolean;
  readonly error?: string;
}

export interface TaskStopRequestFact {
  readonly requestId: string;
  readonly path: string;
  readonly requestedAtMs: number;
}

export interface TaskStopAcknowledgementFact {
  readonly requestId: string;
  readonly path: string;
  readonly acknowledgedAtMs: number;
}

/**
 * Structurally compatible with the SubAgent owner's named observation union.
 * `requested`/`applied` prove only persistence/receipt; `settled` is the real
 * owner outcome consumed by ATS. blocked/unknown keep concrete evidence.
 */
export type TaskStopObservation =
  | {
      readonly kind: 'requested';
      readonly identity: TaskExecutionIdentity;
      readonly requestId: string;
      readonly request?: TaskStopRequestFact;
      readonly durability?: TaskStopDurability;
    }
  | {
      readonly kind: 'applied';
      readonly identity: TaskExecutionIdentity;
      readonly requestId: string;
      readonly request?: TaskStopRequestFact;
      readonly acknowledgement?: TaskStopAcknowledgementFact;
      readonly durability?: TaskStopDurability;
    }
  | {
      readonly kind: 'settled';
      readonly identity: TaskExecutionIdentity;
      readonly requestId: string;
      readonly request?: TaskStopRequestFact;
      readonly outcome: TaskSourceOutcome;
      readonly durability?: TaskStopDurability;
    }
  | {
      readonly kind: 'blocked';
      readonly identity: TaskExecutionIdentity;
      readonly requestId: string;
      readonly reason: string;
      readonly evidence?: unknown;
    }
  | {
      readonly kind: 'unknown';
      readonly identity: TaskExecutionIdentity;
      readonly requestId: string;
      readonly reason: string;
      readonly evidence?: unknown;
    }
  | {
      readonly kind: 'not_found';
      readonly identity: TaskExecutionIdentity;
      readonly requestId: string;
    };

export interface TaskExecutionRef extends TaskExecutionObserver {
  readonly completion: Promise<TaskSourceOutcome>;
  requestStop(reason: unknown): Promise<TaskStopReceipt>;
}

interface TaskExecutionObservationBase extends TaskExecutionLocation {
  readonly runId: string;
  readonly resultDir: string;
}

export type TaskExecutionObservation =
  | (TaskExecutionObservationBase & {
      readonly kind: 'found';
      readonly identity: TaskExecutionIdentity;
      readonly view: TaskExecutionView;
      readonly ref: TaskExecutionObserver;
      readonly owner: 'alive' | 'gone' | 'settled';
    })
  | (TaskExecutionObservationBase & {
      readonly kind: 'owner_unavailable';
      readonly identity: TaskExecutionIdentity;
      readonly view: TaskExecutionView;
      readonly ref: TaskExecutionObserver;
      readonly reason: string;
    })
  | (TaskExecutionObservationBase & { readonly kind: 'legacy'; readonly artifacts: readonly string[] })
  | (TaskExecutionObservationBase & { readonly kind: 'not_found' })
  | (TaskExecutionObservationBase & { readonly kind: 'corrupt'; readonly path?: string; readonly reason: string });

export interface TaskExecutionStartRequest extends TaskExecutionLocation {
  readonly input: unknown;
  readonly signal?: AbortSignal;
  /** Original absolute task budget; open/resume never replenishes it. */
  readonly deadlineAtMs?: number;
}

export interface TaskExecutionResumeRequest extends TaskExecutionStartRequest {
  readonly previousAttemptId: string;
}

export type TaskExecutionRecoveryReadiness =
  | { readonly kind: 'ready'; readonly previousAttemptId: string }
  | { readonly kind: 'blocked'; readonly reason: string; readonly evidenceRef: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface TaskExecutionPort {
  start(request: TaskExecutionStartRequest): Promise<TaskExecutionRef>;
  open(identity: TaskExecutionQuery): Promise<TaskExecutionObservation>;
  resume(request: TaskExecutionResumeRequest): Promise<TaskExecutionRef>;
  inspectRecoveryReadiness(query: TaskExecutionQuery): Promise<TaskExecutionRecoveryReadiness>;
  /** Phase 2302: persist/confirm one exact attempt's stop request (owner protocol). */
  requestStop(request: TaskStopRequest): Promise<TaskStopObservation>;
  /** Phase 2302: pure read of request/ack/outcome facts; never writes or confirms. */
  queryStop(query: TaskStopQuery): Promise<TaskStopObservation>;
}

export interface TaskExecutionLink extends TaskExecutionIdentity {
  readonly schema_version: 1;
}

export interface TaskExecutionInputEnvelope {
  readonly schema_version: 1;
  readonly input: unknown;
}

export type TaskSharedRecoveryDecision =
  | { readonly kind: 'ready' }
  | { readonly kind: 'at'; readonly nextProbeAt: number }
  | { readonly kind: 'on_change' };

export interface TaskSharedRecovery {
  getSharedRecoveryDecision(): TaskSharedRecoveryDecision;
}

/** Neutral fields ATS can extract without interpreting an upper owner's payload. */
export interface LegacyExecutionInputDeclaration {
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly toolProfile?: string;
  readonly budget: { readonly timeoutMs: number; readonly maxSteps?: number };
}

/** Historical disk migration only; never called by new schedule writers. */
export type LegacyExecutionInputPreparation = (
  declaration: LegacyExecutionInputDeclaration,
) => unknown | Promise<unknown>;

interface UnpreparedExecutionInputBase {
  readonly taskId: FullTaskId;
  readonly sourcePath: string;
  readonly sourceHash: string;
  readonly payload: unknown;
}

export type UnpreparedExecutionInput =
  | (UnpreparedExecutionInputBase & {
      readonly kind: 'ordinary_legacy';
      readonly declaration: LegacyExecutionInputDeclaration;
    })
  | (UnpreparedExecutionInputBase & { readonly kind: 'needs_owner_migration' });

export interface PreparedExecutionInputRecord {
  readonly schema_version: 1;
  readonly taskId: FullTaskId;
  readonly sourcePath: string;
  readonly sourceHash: string;
  readonly migrationSource: string;
  readonly input: unknown;
}

export interface CommitPreparedExecutionInput {
  readonly taskId: FullTaskId;
  readonly sourceHash: string;
  readonly migrationSource: string;
  readonly input: unknown;
}

export interface TaskExecutionInputStore {
  listUnpreparedInputs(): Promise<readonly UnpreparedExecutionInput[]>;
  commitPreparedInput(request: CommitPreparedExecutionInput): Promise<PreparedExecutionInputRecord>;
}

/** phase 1863 (AT-D5)：交付 runtime 上下文（核心基础设施；writeInboxAsync 绑在 sink 构造）。 */
export interface TaskDeliveryRuntime {
  readonly fs: FileSystem;
  readonly auditWriter: AuditLog;
}

/**
 * phase 1863 (AT-D5)：最小交付面——subagent envelope 投递；失败抛错由调用方留 running。
 */
export interface DeliverySink {
  /** phase 1863 (AT-D12)：返回统一投递证据（lifecycle 可见的投递状态）。 */
  deliver(task: SubAgentTask, envelope: ProcessedTaskResult, runtime: TaskDeliveryRuntime): Promise<DeliveryEvidence>;
}

/**
 * Phase 1206 Step A: prepared identity submission input.
 * Caller provides the canonical full ID and payload; AsyncTaskSystem owns
 * shortId derivation, canonical hash, and lifecycle directory lookup.
 */
export interface PreparedSubagentSchedule {
  id: FullTaskId;
  createdAt: string;
  payload: Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>;
}

export interface PreparedScheduleResult {
  taskId: FullTaskId;
  disposition: 'created' | 'existing';
}

/**
 * phase 1863 (AT-D13)：运行任务查询视图——磁盘 SoT（running/）派生 + runtime handle 附注。
 */
export interface RunningTaskView {
  readonly id: ShortTaskId;
  /** 本进程是否持执行句柄（false = 磁盘残留 / 崩溃前历史态——重启后仍可见）。 */
  readonly inProcess: boolean;
}

/** Consumer capability for scheduling a typed subagent task. */
export interface SubAgentTaskScheduler {
  schedule(
    taskKind: 'subagent',
    payload: Omit<SubAgentTask, 'id' | 'shortId' | 'createdAt'>,
  ): Promise<ShortTaskId>;
}

/** Consumer capability for idempotent scheduling with caller-prepared identity. */
export interface PreparedSubAgentTaskScheduler {
  schedulePrepared(
    taskKind: 'subagent',
    prepared: PreparedSubagentSchedule,
  ): Promise<PreparedScheduleResult>;
}

/** Phase 2257 Step B: one failure retained by the ATS shutdown observation. */
export interface TaskShutdownFailure {
  readonly stage: string;
  readonly error: string;
  readonly workRef?: string;
}

/**
 * A synchronous, I/O-free view of the single ATS shutdown operation.
 * `pending` contains only work owned by this process; durable recovery facts are
 * listed separately and are not misrepresented as active executions.
 */
export interface TaskShutdownObservation {
  readonly observedAt: string;
  readonly phase: 'requested' | 'draining' | 'quiesced' | 'unknown';
  readonly work: 'active' | 'quiesced' | 'unknown';
  readonly pending: readonly string[];
  readonly failures: readonly TaskShutdownFailure[];
  readonly recoveryRefs: readonly string[];
}

/** All callers join this same operation; a bounded wait never completes it. */
export interface TaskShutdownHandle {
  snapshot(): TaskShutdownObservation;
  readonly completion: Promise<TaskShutdownObservation>;
}

interface TaskLifecycleResultFacts {
  readonly terminal: readonly FullTaskId[];
  readonly failures: readonly TaskShutdownFailure[];
  readonly recoveryRefs: readonly string[];
}

/**
 * Phase 1814 Step B（AT-D3）/ Phase 2257 Step B：shutdown/abort typed outcome。
 *
 * `converged` means the complete owned work drain finished, not that every task
 * succeeded. `timed_out` is only a bounded observation; the handle remains active.
 * `unknown` retains unresolved dependency-use facts and must block resource release.
 * The legacy `already_shutting_down` member remains only for source compatibility
 * with old exhaustive consumers; Phase 2257 no longer produces it.
 */
export type TaskLifecycleOutcome =
  | (TaskLifecycleResultFacts & { kind: 'converged'; aborted: number })
  | (TaskLifecycleResultFacts & { kind: 'timed_out'; pending: readonly FullTaskId[] })
  | (TaskLifecycleResultFacts & { kind: 'unknown'; pending: readonly FullTaskId[] })
  | { kind: 'already_shutting_down' };

/** Phase 1814 Step B（AT-D3）：abort 请求证据——发出信号的句柄 identity。 */
export interface AbortRequestOutcome {
  kind: 'abort_requested';
  taskIds: readonly FullTaskId[];
}

/** Runtime-owned lifecycle view of the asynchronous task engine. */
export interface AsyncTaskRuntimeLifecycle {
  initialize(): Promise<void>;
  startDispatch(): Promise<void>;
  requestShutdown(): TaskShutdownHandle;
  shutdown(timeoutMs?: number): Promise<TaskLifecycleOutcome>;
  abort(): AbortRequestOutcome;
}

/**
 * Discriminator union of task kinds.
 * Used as Record key for executor strategy table (phase 16 Step B).
 */
export type TaskKind = SubAgentTask['kind'] | ToolTask['kind'];

/**
 * Strategy entry: dispatches the body of a task after movePendingToRunning.
 * Stored in AsyncTaskSystem.executors: Record<TaskKind, TaskDispatchFn>.
 * （phase 1863 AT-D5：历史执行面已于 Phase 2248 I 清退）
 */
export type TaskDispatchFn = (
  task: SubAgentTask | ToolTask,
  signal: AbortSignal,
) => Promise<void>;

export interface ToolTask {
  kind: 'tool';
  id: TaskId;
  /** Phase 867: 8-char display ID persisted alongside full UUID id. */
  shortId: ShortTaskId;
  toolName: string;
  args: Record<string, unknown>;        // fs-persistable / 替代 callback closure
  parentClawDir: string;                // caller clawDir / ctx 重建用
  parentClawId: string;
  createdAt: string;
  isIdempotent: boolean;  // Determines if retry is allowed
  maxRetries: number;     // Max retry attempts (default 2)
  retryCount: number;     // Current retry count (initial 0)
  toolUseId?: ToolUseId;   // 对应 LLM tool_use block id，用于 tool_async_result

  /**
   * Phase 770: async exec migration mode.
   * 'fresh' = spawn new process via tool execute callback (default).
   * 'migrated' = monitor an already-running process identified by migratedPid.
   */
  mode?: 'fresh' | 'migrated';
  /** Phase 770: PID to monitor when mode='migrated'. Legacy read-only compat (phase 1269: superseded by migratedExecution). */
  migratedPid?: number;
  /**
   * Phase 770: process start time when mode='migrated'.
   * Format matches ProcessStartTime (ps lstart string) for PID reuse defense.
   * Legacy read-only compat (phase 1269: superseded by migratedExecution.leaderStartTime).
   */
  migratedStartTime?: string;
  /** Opaque ProcessExec target; decode/observe/terminate through L1 only. */
  migratedExecution?: unknown;
  /** Phase 906: absolute deadline (ms) for migrated process hard timeout. */
  migratedDeadlineMs?: number;
  /** Phase 873/874: confirmed terminal state for recovery routing. */
  terminalState?: 'done' | 'failed';
  /** Phase 2150: unconfirmed migrated-exec failure cleanup intent; not a terminal fact. */
  migratedExecTerminalIntent?: MigratedExecTerminalIntent;
  /** Phase 2296: v2 completion authority. New writers always set 2. */
  completionProtocol?: 2;
  /** Phase 2296: foreground exec results return synchronously; inbox results are delivered. */
  deliveryMode?: 'foreground' | 'inbox';
}
