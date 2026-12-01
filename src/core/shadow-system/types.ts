import type { ExecContext } from '../../foundation/tools/index.js';
import type { llmProviderProtocol } from '../../foundation/llm-provider/index.js';
type ToolDefinition = llmProviderProtocol.ToolDefinition;
import type { Message } from '../../foundation/dialog-store/index.js';
import type {
  FullTaskId,
  SubAgentTaskScheduler,
  TaskExecutionInputStore,
  TaskId,
} from '../async-task-system/index.js';
import type {
  LegacyPreparedSubagentInputV1,
  SubagentAccessBindingError,
} from '../subagent/index.js';
import type { AgentAccessBinding } from '../../foundation/tools/index.js';
import type { SHADOW_DETACHED } from './constants.js';


/**
 * phase 1865 (SH-D4)：本提交面恒为异步 detached——不继承 caller abort signal
 * （caller abort 不级联 shadow；ratify chain: phase 874 → 1084 → 1162 → 1373）。
 * 契约事实经 `payload.detached`（恒 true）表达；若 future shadow abort 需求 N≥1
 * → 加 NEW shadowSignal parameter + propagate。
 */
export interface SpawnShadowSubagentOptions {
  /** 子代理任务体（嵌入 SHADOW INSTRUCTION + 不再单独 push prompt） */
  task: string;
  /** caller 已 strip incomplete tool_use 后的 motion dialog */
  mainMessages: Message[];
  ctx: ExecContext;
  taskSystem?: SubAgentTaskScheduler;
  /** 创建链路的源头 clawId，同 daemon 内恒定 */
  originClawId?: string;
  /** motion 当前 turn 快照 system prompt（shadow KV cache 命中） */
  systemPrompt: string;
  /** Parent canonical provider tools; execution bindings may differ. */
  toolsForLLM: ToolDefinition[];
  /** Derived from the parent snapshot when omitted by legacy direct callers. */
  manifestRevision?: string;
  promptRevision?: string;
  /** 默认值见 {@link SHADOW_DEFAULT_TIMEOUT_MS} */
  timeoutMs?: number;
  maxSteps?: number;
  idleTimeoutMs?: number;
  /** optional post-processor 名（summon 用 'summon-contract-extract'） */
  postProcessor?: string;
  /** shadow id 前缀，默认 'shadow'、summon 传 'summon' */
  shadowIdPrefix?: string;
}

export type SpawnShadowSubagentResult =
  | { taskId: TaskId; shadowId: string }
  | { success: false; content: string; error: string; admissionError?: SubagentAccessBindingError };

/**
 * phase 1865 (SH-D5)：shadow 运行失败 typed outcome——各早退点产出同构记录
 * （kind + evidence），audit 与工具层返回由同源派生。
 */
export type ShadowRunFailure =
  | { readonly kind: 'no_main_context'; readonly missing: readonly string[] }
  | { readonly kind: 'prefix_synthesis'; readonly error: string }
  | { readonly kind: 'registry_unavailable'; readonly detail: string }
  | { readonly kind: 'manifest_mismatch'; readonly detail: string }
  | { readonly kind: 'llm_unavailable'; readonly detail: string }
  | { readonly kind: 'permission_unavailable'; readonly detail: string };

/**
 * phase 1865 (SH-D3)：单一身份上下文（执行 owner 生成——async 路径经 buildShadowPayload /
 * sync 路径经 runShadow）。消费面的 isShadow 事实由本单源派生，不再各自硬编码。
 */
export interface ShadowIdentity {
  readonly shadowId: string;
  readonly originClawId?: string;
  /** 身份事实：本执行是 shadow（恒 true；schedule payload 派生自此）。 */
  readonly isShadow: true;
}

/**
 * phase 1865 (SH-D1)：shadow 执行 payload 契约（owner 定义；构造经 {@link buildShadowPayload}）。
 * ATS 侧 opaque 消费与字段形态迁移归 phase 1863 E。
 */
export type LegacyShadowPayloadDecodeResult =
  | { readonly kind: 'decoded'; readonly value: LegacyShadowExecutorPayload }
  | { readonly kind: 'not_applicable' }
  | { readonly kind: 'invalid'; readonly reason: string };

/** Shadow consumes only ATS's narrow list/conditional-commit migration surface. */
export type ShadowTaskInputMigrationStore = Pick<
  TaskExecutionInputStore,
  'listUnpreparedInputs' | 'commitPreparedInput'
>;

export type ShadowTaskInputMigrationResult =
  | { readonly kind: 'migrated'; readonly taskId: FullTaskId; readonly input: LegacyPreparedSubagentInputV1 }
  | { readonly kind: 'not_applicable'; readonly taskId: FullTaskId }
  | { readonly kind: 'invalid'; readonly taskId: FullTaskId; readonly reason: string }
  | { readonly kind: 'source_changed'; readonly taskId: FullTaskId; readonly cause: unknown }
  | {
      readonly kind: 'conflict';
      readonly taskId: FullTaskId;
      readonly code: 'conflict' | 'active_execution';
      readonly cause: unknown;
    };

export interface ShadowExecutorPayload {
  /** Direct parent facts captured before asynchronous acceptance. */
  readonly inheritedAccess: AgentAccessBinding;
  readonly parentActorId: string;
  /** shadow 视角完整 system prompt（KV cache 对齐 main）。 */
  readonly systemPrompt: string;
  /** shadow 视角消息序列（synthesizeFormB 产物）。 */
  readonly messages: Message[];
  /** shadow 继承的工具全集。 */
  readonly toolsForLLM: ToolDefinition[];
  readonly manifestRevision: string;
  readonly promptRevision: string;
  /** 身份事实（单源：{@link ShadowIdentity}）。 */
  readonly identity: ShadowIdentity;
  /** phase 1865 (SH-D4)：detached 契约事实——不继承 caller abort signal（caller abort 不级联）。 */
  readonly detached: typeof SHADOW_DETACHED;
  /** 执行预算（Assembly/SubAgent 注入面——phase 1865 Step H 对齐）。 */
  readonly budget: {
    readonly timeoutMs?: number;
    readonly maxSteps?: number;
    readonly idleTimeoutMs?: number;
  };
  /** 结果处理（postProcessor 名——business adapter 面）。 */
  readonly postProcessor?: string;
}

/** Historical payload deliberately has no authorization facts and is migration-only. */
export type LegacyShadowExecutorPayload = Omit<ShadowExecutorPayload, 'inheritedAccess' | 'parentActorId'>;
