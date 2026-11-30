import * as path from 'path';
import { formatErr } from '../../foundation/node-utils/index.js';
import type { Tool, ExecContext } from '../../foundation/tools/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import type { PermissionChecker } from '../../foundation/tool-protocol/index.js';
import type { ToolResult } from '../../foundation/tool-protocol/index.js';
import { readTool } from '../../foundation/file-tool/index.js';
import { lsTool } from '../../foundation/file-tool/index.js';
import { searchTool } from '../../foundation/file-tool/index.js';
import { makeClawId } from '../../foundation/claw-identity/index.js';
import type { ClawId } from '../../foundation/claw-identity/index.js';
import { ClawIdResolveError, type ClawTopology } from './types.js';
import { CLAW_TOPOLOGY_AUDIT_EVENTS } from './audit-events.js';
import { CLAWSPACE_DIR } from '../../foundation/claw-identity/index.js';
import { MOTION_CLAW_ID } from './motion-claw-id.js';
import { llmProviderAbort } from '../../foundation/llm-provider/index.js';
const { makeExternalAbortError } = llmProviderAbort;

/**
 * phase 1864 Step G（CT-D10）：跨目标访问 access capability——装配期授予、明确授权主体。
 *
 * caller 的 permissionChecker 是 caller-claw scoped；target 操作必须用 target 面
 * checker（本 capability 按 target 构造），不再以 spread 隐式沿用 caller 的 checker。
 */
export interface CrossTargetAccess {
  /** 授权主体标签（装配期决定；如 motion 面 / 普通 agent 面跨目标 adapter）。 */
  readonly grantedBy: string;
  /** 为具体 target 构造 checker（fs = 该 target 的 fs）。 */
  createChecker(target: { readonly clawDir: string; readonly fs: FileSystem }): PermissionChecker;
}

/**
 * phase 1864 Step H（CT-D11）：broadcast 授权 capability——装配期授予、type 层表达。
 *
 * 非授权装配（无本 capability）的 registry 不持 broadcast 面；授权主体
 * （grantedTo）在构造期绑定，替代可伪造 boolean + 运行期目录名判定。
 * 运行期 ctx.clawId 复核保留为第二道（防 motion registry 被非 motion 上下文挪用，
 * 如 shadow restricted registry 复用同一 registry 的场景）。
 */
export interface BroadcastGrant {
  /** 授权主体（构造期绑定；仅其上下文可 broadcast）。 */
  readonly grantedTo: ClawId;
}

/** phase 520: motionClawId DI 删除（caller 不再传）、agent-tools 直 import 自家 const */
interface CrossClawToolDeps {
  topology: ClawTopology;
  /** phase 1864 Step H（CT-D11）：缺省 = 无 broadcast 能力（单目标面仍可用）。 */
  broadcast?: BroadcastGrant;
  /** phase 1864 Step G（CT-D10）：跨目标访问 capability（装配期注入）。 */
  crossTargetAccess: CrossTargetAccess;
}

function buildTargetCtx(
  baseCtx: ExecContext,
  targetClawDir: string,
  access: CrossTargetAccess,
): ExecContext {
  if (!baseCtx.fsFactory) {
    throw new Error('Cross-claw access requires fsFactory in ExecContext');
  }
  const targetFs = baseCtx.fsFactory(targetClawDir);
  // phase 2092 Step B：在**任何 target 替换之前**捕获 caller 的输出能力——读侧归 target，
  // 溢出产物仍归 caller（syncDir + 取回基准 + writeAtomic 面）。已有能力（嵌套包装）原样透传，
  // 不被二次 target 化。
  const callerToolOutput = baseCtx.toolOutput ?? {
    fs: baseCtx.fs,
    baseDir: baseCtx.clawDir,
    syncDir: baseCtx.syncDir,
    workspaceDir: baseCtx.workspaceDir,
  };
  return {
    ...baseCtx,
    clawDir: targetClawDir,
    workspaceDir: path.join(targetClawDir, CLAWSPACE_DIR),
    fs: targetFs,
    toolOutput: callerToolOutput,
    // phase 1864 Step G（CT-D10）：permission 面显式替换为 target 面 capability——
    // 不继承 caller 的 claw-scoped checker。
    permissionChecker: access.createChecker({ clawDir: targetClawDir, fs: targetFs }),
    readFileState: new Map(),
    // Phase 1229 Step B: cross-claw target ctx must not persist read-state to target claw disk.
    // The wrapped read only returns content; caller and target claw overwrite-gate states
    // must not be polluted by a transient cross-claw Map.
    persistReadFileState: false,
  };
}

type TargetSelection =
  | { kind: 'self' }
  | { kind: 'other'; clawId: ClawId; clawDir: string }
  | { kind: 'broadcast' }
  | { kind: 'rejected'; result: ToolResult };

function stripClaw(args: Record<string, unknown>): Record<string, unknown> {
  const { claw: _claw, ...fileArgs } = args;
  return fileArgs;
}

function noClawNamed(claw: string): ToolResult {
  return { success: false, content: `Error: No claw named ${JSON.stringify(claw)}.` };
}

function couldNotAccessClaw(claw: string, error: unknown): ToolResult {
  return {
    success: false,
    content: `Error: Could not access claw ${JSON.stringify(claw)}. Cause: ${JSON.stringify(formatErr(error))}`,
  };
}

function rethrowAbort(error: unknown, ctx: ExecContext): void {
  if ((error instanceof Error && error.name === 'AbortError') || ctx.signal?.aborted) {
    throw makeExternalAbortError(ctx.signal?.reason);
  }
}

function auditResolveFailure(ctx: ExecContext, claw: string, error: unknown): void {
  ctx.auditWriter?.write(
    CLAW_TOPOLOGY_AUDIT_EVENTS.CROSS_CLAW_RESOLVE_FAILED,
    `clawId=${claw}`,
    `reason=${String(error)}`,
  );
}

function selectTarget(
  toolName: 'read' | 'ls' | 'search',
  args: Record<string, unknown>,
  ctx: ExecContext,
  deps: CrossClawToolDeps,
): TargetSelection {
  if (!Object.hasOwn(args, 'claw')) return { kind: 'self' };
  const { claw } = args;
  if (typeof claw !== 'string') {
    return {
      kind: 'rejected',
      result: {
        success: false,
        content: `Invalid input for tool '${toolName}': Field "claw" should be string, got ${typeof claw}`,
      },
    };
  }
  if (claw === '*') {
    if (toolName === 'search') return { kind: 'broadcast' };
    return {
      kind: 'rejected',
      result: {
        success: false,
        content: `Error: claw: "*" broadcast is not supported by ${toolName} (only search supports it).`,
      },
    };
  }

  let clawId: ClawId;
  try {
    clawId = makeClawId(claw);
  } catch (error) {
    auditResolveFailure(ctx, claw, error);
    return { kind: 'rejected', result: noClawNamed(claw) };
  }

  let location: ReturnType<ClawTopology['resolve']>;
  try {
    location = deps.topology.resolve(clawId);
  } catch (error) {
    rethrowAbort(error, ctx);
    auditResolveFailure(ctx, claw, error);
    return {
      kind: 'rejected',
      result: error instanceof ClawIdResolveError
        ? noClawNamed(claw)
        : couldNotAccessClaw(claw, error),
    };
  }

  if (path.resolve(location.clawDir) === path.resolve(ctx.clawDir)) {
    return {
      kind: 'rejected',
      result: {
        success: false,
        content: `Error: ${JSON.stringify(claw)} is the current claw. Omit the claw parameter to access your own files.`,
      },
    };
  }
  return { kind: 'other', clawId, clawDir: location.clawDir };
}

function executeOtherTarget(
  tool: Tool,
  target: Extract<TargetSelection, { kind: 'other' }>,
  fileArgs: Record<string, unknown>,
  ctx: ExecContext,
  deps: CrossClawToolDeps,
): Promise<ToolResult> {
  try {
    const targetCtx = buildTargetCtx(ctx, target.clawDir, deps.crossTargetAccess);
    return tool.execute(fileArgs, targetCtx);
  } catch (error) {
    rethrowAbort(error, ctx);
    auditResolveFailure(ctx, target.clawId, error);
    return Promise.resolve(couldNotAccessClaw(target.clawId, error));
  }
}

export function createCrossClawReadTool(deps: CrossClawToolDeps): Tool {
  return {
    ...readTool,
    schema: {
      ...readTool.schema,
      properties: {
        ...readTool.schema.properties,
        claw: {
          type: 'string',
          description: 'Name of another claw to read from. Omit to read your own files; do not pass your own claw name. "*" is not supported.',
        },
      },
    },
    async execute(args, ctx) {
      const selection = selectTarget('read', args, ctx, deps);
      if (selection.kind === 'rejected') return selection.result;
      if (selection.kind === 'self') return readTool.execute(args, ctx);
      if (selection.kind === 'other') {
        return executeOtherTarget(readTool, selection, stripClaw(args), ctx, deps);
      }
      throw new Error('Unreachable read broadcast selection');
    },
  };
}

export function createCrossClawLsTool(deps: CrossClawToolDeps): Tool {
  return {
    ...lsTool,
    schema: {
      ...lsTool.schema,
      properties: {
        ...lsTool.schema.properties,
        claw: {
          type: 'string',
          description: 'Name of another claw to list. Omit to list your own files; do not pass your own claw name. "*" is not supported.',
        },
      },
    },
    async execute(args, ctx) {
      const selection = selectTarget('ls', args, ctx, deps);
      if (selection.kind === 'rejected') return selection.result;
      if (selection.kind === 'self') return lsTool.execute(args, ctx);
      if (selection.kind === 'other') {
        return executeOtherTarget(lsTool, selection, stripClaw(args), ctx, deps);
      }
      throw new Error('Unreachable ls broadcast selection');
    },
  };
}

function aggregateBroadcastResults(
  results: { clawId: string; result: ToolResult }[],
  pattern: string,
): ToolResult {
  const successes = results.filter(r => r.result.success);
  const failures = results.filter(r => !r.result.success);
  if (failures.length === results.length && results.length > 0) {
    const failedClaws = failures.map(f => f.clawId).join(', ');
    return { success: false, content: `Search failed: all ${results.length} claws failed (${failedClaws}).` };
  }
  const blocks: string[] = [];
  for (const s of successes) {
    if (s.result.content && s.result.content !== `No matches for "${pattern}".`) {
      blocks.push(`[${s.clawId}]\n${s.result.content}`);
    }
  }
  let content = blocks.join('\n\n');
  if (failures.length > 0) {
    const failedClaws = failures.map(f => f.clawId).join(', ');
    content += `${content ? '\n\n' : ''}(⚠ ${failures.length}/${results.length} claws failed: ${failedClaws})`;
  }
  if (!content) {
    return { success: true, content: `No matches for "${pattern}".` };
  }
  return { success: true, content };
}

export function createCrossClawSearchTool(deps: CrossClawToolDeps): Tool {
  return {
    ...searchTool,
    schema: {
      ...searchTool.schema,
      properties: {
        ...searchTool.schema.properties,
        claw: {
          type: 'string',
          description: 'Name of another claw to search. Omit to search your own files; do not pass your own claw name. "*" searches other claws and is available only to Motion.',
        },
      },
    },
    async execute(args, ctx) {
      const selection = selectTarget('search', args, ctx, deps);
      if (selection.kind === 'rejected') return selection.result;
      if (selection.kind === 'self') return searchTool.execute(args, ctx);
      if (selection.kind === 'other') {
        return executeOtherTarget(searchTool, selection, stripClaw(args), ctx, deps);
      }

      // DP11 enforce: Motion-only —— 授权经构造期 capability 表达；
      // 运行期 ctx.clawId 复核保留（registry 复用场景的第二道，防伪主体）。
      if (!deps.broadcast || ctx.clawId !== deps.broadcast.grantedTo) {
        ctx.auditWriter?.write(
          CLAW_TOPOLOGY_AUDIT_EVENTS.CROSS_CLAW_BROADCAST_MOTION_ONLY_VIOLATION,
          `callerClawId=${ctx.clawId}`,
          deps.broadcast ? 'reason=runtime_claw_not_motion' : 'reason=not_motion_chain',
        );
        return {
          success: false,
          content: 'Error: claw: "*" broadcast is Motion-only. Use claw: "<id>" for specific claw access.',
        };
      }
      // fan-out 所有 claws、聚合结果
      const clawIds = deps.topology.enumerate().filter(id => id !== MOTION_CLAW_ID);
      const results: { clawId: string; result: ToolResult }[] = [];
      const rawText = args.text as string;
      for (const clawId of clawIds) {
        if (ctx.signal?.aborted) {
          throw makeExternalAbortError(ctx.signal.reason);
        }
        try {
          const location = deps.topology.resolve(clawId);
          const targetCtx = buildTargetCtx(ctx, location.clawDir, deps.crossTargetAccess);
          const result = await searchTool.execute(stripClaw(args), targetCtx);
          results.push({ clawId, result });
        } catch (err) {
          rethrowAbort(err, ctx);
          ctx.auditWriter?.write(
            CLAW_TOPOLOGY_AUDIT_EVENTS.BROADCAST_CLAW_SKIPPED,
            `claw=${clawId}`,
            `reason=${String(err)}`,
          );
          results.push({
            clawId,
            result: { success: false, content: `Error: ${String(err)}` },
          });
        }
      }
      return aggregateBroadcastResults(results, rawText);
    },
  };
}
