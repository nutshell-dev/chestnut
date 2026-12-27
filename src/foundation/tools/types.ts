/**
 * @module L2c.Tools
 * Tool framework types / phase 501 extracted from executor.ts (C-α 极保守整理性)
 */

import type { llmProviderProtocol } from '../llm-provider/index.js';
type JSONSchema7 = llmProviderProtocol.JSONSchema7;
type ToolUseId = llmProviderProtocol.ToolUseId;
import type { ToolProfile } from '../tool-protocol/index.js';
import type { FileSystem } from '../fs/index.js';
import type { LLMOrchestrator } from '../llm-orchestrator/index.js';
import type { AuditLog } from '../audit/index.js';
import type { ToolDescriptor, ToolResult, CallerSnapshot } from '../tool-protocol/index.js';
type ToolDefinition = {
  name: string;
  description: string;
  input_schema: JSONSchema7;
};

import type { PermissionChecker } from '../tool-protocol/index.js';

import type { TraceId } from '../audit/index.js';
import type { AgentAccessBinding } from './agent-access.js';




/**
 * File overwrite gate state per file path.
 *
 * phase 1430: introduced as `Map<path, FileState>` replacement for flat `fullyReadPaths: Set<string>`.
 * phase 1439: type relocated here from `foundation/file-tool/file-state.ts` (M#5 fix —
 * `tools/` is L2 framework layer, must not reverse-import from `file-tool/` upper layer).
 *
 * Semantic owner: foundation/file-tool/ (writes via read/edit/multi_edit, reads via write).
 * Type lives in tools/ to keep ExecContext self-contained.
 *
 * Cross-target reads MUST NOT write to caller's map (see l2_file_tool.md §7.A.invariant 2).
 */
export interface FileState {
  /** SHA-256 of the exact observed UTF-8 text (fs.read, explicit write, or verified edit). */
  hash: string;
  /**
   * True iff the read covered every current line of the file:
   * (a) visible range started at line 1 (offset undefined OR offset === 1)
   * (b) visible range covered through the last line (end >= totalLines after slicing)
   * (c) output not byte-cap truncated (≤ READ_OUTPUT_HARD_CAP_BYTES)
   * (d) same-target read (no cross-target param)
   *
   * phase 1444 reframe: was "(a) offset/limit both undefined (b) no line cap";
   * now `limit >= totalLines` explicit reads also count, removing the 200-line
   * cliff that effectively banned overwrite of larger files.
   */
  isFullRead: boolean;
}


// ── Tool & ExecContext ─────────────────────────────────────────────
// Owned by L2c Tools (execution framework). Moved from L2b ToolProtocol
// (phase boundary refactoring 2026-05) where they violated M#5 — L2b
// knowing about L4 business semantics via ExecContext fields.
//
// ToolProtocol (L2b) now owns only ToolDescriptor — the pure LLM-facing
// protocol skeleton (name, description, input_schema).

/**
 * phase 1459 P3 α-1: ExecContext 28 字段 + 4 方法 按维度拆 5 子接口。
 * ExecContext 仍是 union（extends 5 子接口）、50 import site 0 改 / 0 caller cascade。
 * 新工具可声明只依赖子接口（M#8 接口最小化 / ISP 软合规）。
 * 详 `coding plan/phase1455/Step B — design ExecContext ISP.md` §2.1 字段→子接口完整 mapping。
 */

/** 身份维度（D1）：clawId / clawDir / chestnutRoot / workspaceDir / syncDir */
export interface ClawIdentity {
  clawId: string;
  clawDir: string;
  /** phase 509 NEW / 装配期 per-callerType resolve / 主代理=clawDir/clawspace / 子代理=clawDir/tasks/subagents/<task-id> (phase 512 落地) */
  // @verifies Tools-WORKSPACE-TYPE
  workspaceDir: string;
  /** 装配-level 共享 sync dir（兜底落盘 + FileTool write_backups 共用 / 应然 §A.7）/ Assembly 装配期注入 */
  syncDir: string;
}

/** 权限维度（D2）：profile / permissionChecker */
export interface ToolPermissions {
  profile: ToolProfile;
  /** Effective access inherited verbatim by every child execution context. */
  access: AgentAccessBinding;
  /** Dynamic caller capabilities; absent fields retain legacy profile behavior. */
  execution?: ToolExecutionContext;
  /** Assembly-injected per-claw permission checker (replaces module-level factory pattern, phase 1006) */
  permissionChecker?: PermissionChecker;
}

/** 基础设施维度（D3）：fs / fsFactory / llm / registry */
export interface ExecutionInfra {
  fs: FileSystem;
  fsFactory?: (baseDir: string) => FileSystem;
  /**
   * phase 2092 Step B：**工具结果的输出能力**（写入 + 取回基准），与上面读侧 `fs` 解耦。
   *
   * 跨 claw 读取时 `buildTargetCtx` 会把 `fs` / `workspaceDir` / `clawDir` 重绑到 target
   * （读目标与权限面必须归 target），但溢出产物属于 **caller 的生命周期**：必须写回
   * caller 的 syncDir 并由 caller 的 workspaceDir 计算提示路径。包装器在重绑前捕获该能力
   * 并注入本字段；FileTool 的 persistOverflow 用 `ctx.toolOutput ?? ctx` 选择写入面。
   *
   * same-claw 上下文不需要该字段（undefined 时行为与既有完全一致）。
   * 只描述写入 / 取回基准，不含 clawId、拓扑服务、权限 checker 或清理动作。
   */
  // @verifies Tools-OUTPUT-WRITE-TYPE
  readonly toolOutput?: {
    readonly fs: Pick<FileSystem, 'writeAtomic'>;
    /** Actual baseDir of the write-side FileSystem; never replaced by a target claw. */
    readonly baseDir: string;
    readonly syncDir: string;
    readonly workspaceDir: string;
  };
  llm?: LLMOrchestrator;
  /** Tool registry reference for sync spawn path (phase 766) */
  registry?: ToolRegistry;
  /**
   * Phase 773: base registry containing the plain sync exec Tool.
   * Used by spawn/shadow subagent creation paths so subagents do not
   * inherit the main-agent async wrapper exec.
   */
  baseRegistry?: ToolRegistry;
}

/** 执行控制维度（D4）：signal / toolTimeoutMs / stopRequested + requestStop / getElapsedMs */
// @verifies Tools-CONTROL-TYPE
export interface ExecutionControl {
  signal?: AbortSignal;
  /** Tool-level wall-clock timeout, inherited from globalConfig.tool_timeout_ms / Assembly 装配期注入 (phase 1029 / F-2) */
  toolTimeoutMs?: number;
  /** phase 777: result-capture tools (done) set this to break the agent loop early */
  stopRequested: boolean;
  /** phase 777: mutator called by result-capture tools after storing capturedResult */
  requestStop(): void;
  getElapsedMs(): number;
}

/** 审计 + 状态维度（D5）：auditWriter / currentToolUseId / trace_id / readFileState / persistReadFileState / getCallerSnapshot */
export interface ExecutionAudit {
  /** AuditLog writer for tool events */
  auditWriter?: AuditLog;
  /** Current tool_use block id (set by ToolExecutor before tool.execute) */
  currentToolUseId?: ToolUseId;
  /** phase 1343 α-6: turn-level trace id for cross-module audit correlation */
  trace_id?: TraceId;
  /**
   * Per-claw read state for overwrite gate (phase 1430、formerly `fullyReadPaths: Set<string>`).
   * Map<resolvedPath, FileState{hash, isFullRead}>.
   * Cross-claw reads MUST NOT write to caller's map (per §7.A.invariant 2).
   *
   * Lifecycle (phase 1443): persisted to `<clawDir>/read-state.json` when `persistReadFileState=true`;
   * loaded by Runtime.initialize(); cleared by regime-switch hook. Without `persistReadFileState`
   * (subagent contexts), the Map only lives for the duration of the context.
   */
  readFileState: Map<string, FileState>;
  /**
   * If true, FileStateManager helpers persist readFileState mutations to `<clawDir>/read-state.json`
   * and regime-switch deletes the file. Runtime sets this to true for the main claw context.
   * Subagent contexts leave it undefined → skip persistence (state lives only in memory).
   */
  persistReadFileState?: boolean;
  /**
   * phase 1406: lazy caller deep context snapshot.
   * Returns caller's systemPrompt + tools + messages on demand.
   * Bound by Claw/Assembly at construction time (typically reads
   * DialogStore/ToolRegistry/Prompt module). Lazy — not materialized until called.
   *
   * Access gate: only tools declaring `accessesCaller: true` are allowed to
   * invoke this method; ToolExecutor wraps with a throwing variant otherwise
   * and emits `TOOL_CALLER_ACCESS_VIOLATION` audit.
   *
   * Optional because: not all ExecContexts need it (subagents may have null
   * caller-snapshot semantics). Tools that declare accessesCaller=true and
   * receive a ctx without this field will see the executor guard reject.
   */
  getCallerSnapshot?(): Promise<CallerSnapshot>;
  /**
   * subagent task id (set by subagent ctx builder at assembly time).
   * 通用执行身份标识、不携带任何业务语义。
   * exec / spawn 等工具可借此注入子进程 env 实现跨进程身份传递。
   * Motion 主代理 ctx 不设此字段。
   */
  subagentTaskId?: string;
}

/**
 * Execution context for tool invocations.
 *
 * phase 1459 α-1: ExecContext = ClawIdentity & ToolPermissions & ExecutionInfra & ExecutionControl & ExecutionAudit.
 * L2 无 L4 business caller 身份字段。Phase 807 删除 callerLabel，L4 通过工具多实例 DI 实现调用限制。
 * 新工具可声明只依赖子接口（M#8 接口最小化）。
 */
export interface ExecContext extends
  ClawIdentity,
  ToolPermissions,
  ExecutionInfra,
  ExecutionControl,
  ExecutionAudit
{}

/**
 * Final response limits declared by a tool. Both dimensions are mandatory and
 * must be positive safe integers; there is no unlimited opt-out.
 * artifactKind is one safe path segment below tasks/sync/ for executor-owned
 * overflow artifacts.
 */
export interface ToolOutputBounds {
  readonly maxBytes: number;
  readonly maxLines: number;
  readonly artifactKind: string;
}

/**
 * Tool interface — all tools implement this.
 *
 * Extends the pure LLM-facing ToolDescriptor (L2b) with execution-framework
 * metadata (readonly, idempotent, timeout) and the execute method.
 * Owned by L2c Tools.
 */
export interface Tool extends ToolDescriptor {
  readonly: boolean;
  idempotent: boolean;
  defaultTimeoutMs?: number;
  /** Omit to use DEFAULT_TOOL_OUTPUT_BOUNDS; overrides may only be finite. */
  readonly outputBounds?: ToolOutputBounds;
  /** Which profiles this tool belongs to. Each tool declares its own (M#3). */
  profiles: readonly ToolProfile[];
  /**
   * phase 1406: declares whether this tool reads caller deep context via
   * `ctx.getCallerSnapshot()`.
   *
   * Defaults to false. Tools that need caller systemPrompt + tools + messages
   * (e.g., SummonTool for shadow inheritance) must opt-in by setting true.
   * ToolExecutor enforces: tools without accessesCaller=true calling
   * `getCallerSnapshot()` throw + emit `TOOL_CALLER_ACCESS_VIOLATION` audit.
   *
   * M#8 minimal interface守: caller deep context is a stronger capability
   * (read caller's dialog history + system prompt) — explicit declaration
   * enables mechanical audit + future lint.
   */
  readonly accessesCaller?: boolean;
  /**
   * DI 属性覆盖声明。受限执行上下文（如 shadow 子代理）读取此声明，
   * 在受限 registry 中创建本工具的 clone 并 apply 这些覆盖值。
   *
   * 每个工具模块自己声明约束，不归执行上下文（如 shadow-system）硬编码。
   *
   * 示例：
   * - { allowRecursion: false }  — shadow 工具禁止递归
   * - { allowAsync: false }      — spawn 工具禁止 async
   * - { allowFromShadow: false } — summon 工具禁止在 shadow 内调用
   */
  readonly restrictedOverrides?: Record<string, unknown>;
  /** Owner-declared dynamic authorization, evaluated before validation and handlers. */
  readonly executionGate?: (ctx: ExecContext) => ToolGateResult;
  execute(args: Record<string, unknown>, ctx: ExecContext): Promise<ToolResult>;
}

/** Caller-scoped capabilities; never part of provider-facing descriptors. */
export interface ToolExecutionContext {
  readonly callerKind: string;
  readonly allowDone?: boolean;
  readonly allowShadow?: boolean;
  readonly allowSummon?: boolean;
  readonly allowNotifyClaw?: boolean;
  readonly manifestRevision?: string;
}

export type ToolGateCode =
  | 'done_unavailable_in_context'
  | 'shadow_recursion_rejected'
  | 'summon_unavailable_in_context'
  | 'notify_claw_motion_only'
  | 'tool_profile_denied';

// @verifies Tools-DENIAL-TYPE
export type ToolGateResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: ToolGateCode; readonly reason: string };

/** Immutable provider-facing manifest; handler bindings deliberately excluded. */
// @verifies Tools-MANIFEST-TYPE
export interface CanonicalToolManifest {
  readonly revision: string;
  readonly definitions: readonly ToolDescriptor[];
  readonly llmTools: readonly ToolDefinition[];
}

/**
 * Tool registry interface.
 * Owned by L2c Tools — defined here alongside Tool for clean dependency direction.
 */
export interface ToolRegistry {
  register(tool: Tool): void;
  /** Explicit pre-freeze descriptor migration; preserves canonical insertion order. */
  replace(tool: Tool): void;
  unregister(name: string): void;
  freeze(): CanonicalToolManifest;
  getManifest(): CanonicalToolManifest;
  get(name: string): Tool | undefined;
  has(name: string): boolean;
  getAll(): Tool[];
  /** Compatibility query for execution bindings; never a provider-facing filter. */
  getForProfile(profile: ToolProfile): Tool[];
  formatForLLM(tools: readonly Tool[] | CanonicalToolManifest): ToolDefinition[];
}

/**
 * phase 1860 (RT-D1)：Runtime 私有消费面——仅 Runtime 实际调用集 getForProfile/formatForLLM
 * （M#7 最小）。签名 1:1 取自 ToolRegistry；ExecContext/runReact/identityToolFilter 的宽面
 * 转发消费不经本 capability（归 tools 模块治理，见 phase1860 Step C §5）。
 */
// @verifies Tools-RUNTIME-CAPABILITY-TYPE
export interface ToolRegistryRuntimeCapability {
  getAll(): Tool[];
  formatForLLM(tools: readonly Tool[] | CanonicalToolManifest): ToolDefinition[];
}

/**
 * Tool execution options
 */
export interface ExecuteOptions {
  toolName: string;
  args: Record<string, unknown>;
  ctx: ExecContext;
  timeoutMs?: number;
  toolUseId?: ToolUseId;   // 新增：LLM 生成的 tool_use block id
}

export type ToolExecutionState = 'running' | 'stopping' | 'settled';

/** Durable and merely committed writes are deliberately not conflated. */
export interface ToolExecutionWriteEvidence {
  readonly path: string;
  readonly kind: 'durable' | 'committed_platform_limited' | 'committed_durability_unknown' | 'failed' | 'unavailable';
  readonly persisted: boolean;
  readonly durable: boolean;
  readonly error?: string;
}

export interface ToolExecutionPersistence {
  readonly journalPath: string;
  readonly started?: ToolExecutionWriteEvidence;
  readonly stops: readonly ToolExecutionWriteEvidence[];
  readonly final: ToolExecutionWriteEvidence;
}

export interface ToolExecutionErrorEvidence {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly cause?: string;
}

export type ToolExecutionPresentation =
  | { readonly kind: 'actual' }
  | { readonly kind: 'timeout'; readonly reason: unknown }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'journal_failed'; readonly reason: string };

/** Real handler settlement is separate from the result shown to the caller. */
export interface ToolExecutionFinal {
  readonly id: string;
  readonly outcome: 'completed' | 'failed' | 'rejected';
  /** Exact handler result, before output bounding; absent for rejection/failure. */
  readonly actualResult?: ToolResult;
  /** Bounded handler projection, including any full-output artifact reference. */
  readonly boundedActualResult?: ToolResult;
  readonly actualError?: ToolExecutionErrorEvidence;
  readonly presentedResult: ToolResult;
  readonly presentation: ToolExecutionPresentation;
  /** First accepted stop cause; a late result never overwrites it. */
  readonly stopReason?: unknown;
  readonly persistence: ToolExecutionPersistence;
}

export interface ToolExecutionView {
  readonly id: string;
  readonly seq: number;
  readonly state: ToolExecutionState;
  readonly stopReason?: unknown;
  /** Timeout presentation may be observable while the real handler still runs. */
  readonly presentedResult?: ToolResult;
  readonly cleanup?: 'settled' | 'pending';
  readonly final?: ToolExecutionFinal;
}

// @verifies Tools-STOP-TYPE
export interface StopReceipt {
  readonly executionId: string;
  readonly accepted: boolean;
  readonly state: ToolExecutionState;
  readonly reason: unknown;
  readonly persisted: boolean;
  readonly persistence?: ToolExecutionWriteEvidence;
}

// @verifies Tools-STOP-TYPE
export interface ToolExecutionRef {
  readonly id: string;
  readonly completion: Promise<ToolExecutionFinal>;
  observe(listener: (view: ToolExecutionView) => void): () => void;
  requestStop(reason: unknown): Promise<StopReceipt>;
}

/**
 * Tool executor interface
 */
export interface IToolExecutor {
  begin(options: ExecuteOptions): Promise<ToolExecutionRef>;
  execute(options: ExecuteOptions): Promise<ToolResult>;
  executeParallel(
    batch: Array<{ toolName: string; args: Record<string, unknown> }>,
    ctx: ExecContext
  ): Promise<(ToolResult | null)[]>;
  validateArgs(toolName: string, args: Record<string, unknown>): { valid: boolean; errors?: string[] };
  getToolSchema?(name: string): JSONSchema7 | undefined;
}

/**
 * Extended ToolExecutor options
 */
export interface ToolExecutorOptions {
  registry: ToolRegistry;
  clawDir: string;
  syncDir: string;
  /** Caller-owned workspace root; required to keep Tools free of claw layout knowledge. */
  // @verifies Tools-WORKSPACE-TYPE
  workspaceDir: string;
  fs: FileSystem;
  fsFactory?: (baseDir: string) => FileSystem;
  llm?: LLMOrchestrator;
  auditWriter?: AuditLog;
  /** Tool-level default timeout (phase 1029 / F-2 / inherits from caller ExecContext / 0 传维持 ToolExecutor fallback 60s) */
  defaultTimeoutMs?: number;
  /**
   * Phase 773: base registry containing the plain sync exec Tool.
   * Passed through to constructed ExecContext instances for subagent spawn paths.
   */
  baseRegistry?: ToolRegistry;
  /** Default dynamic capabilities for every context created by this executor. */
  execution?: ExecContext['execution'];
}
