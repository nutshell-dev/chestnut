/**
 * @module L6.Assembly.WireClawTopology
 *
 * 装配协议：装 ClawTopology instance + 注册 3 个 cross-claw wrap tool 到 ToolRegistry。
 *
 * 必在 createFileTools register 之后调用（保 wrap 经 Map.set 同名替换覆盖 base）。
 *
 * 装配 ToolRegistry 处必经此 wire（per design interfaces/l4.md ClawTopology 节使用语义契约）、
 * 保 agent 视角 read/ls/search 含 `claw?` 字段、cross-claw 行为一致。
 */

import {
  createClawTopology,
  issueBroadcastGrant,
  type ClawTopology,
  type CrossTargetAccess,
} from '../core/claw-topology/index.js';
import {
  createCrossClawReadTool,
  createCrossClawLsTool,
  createCrossClawSearchTool,
} from '../core/claw-topology/index.js';
import type { AgentAccessBinding, ToolRegistry } from '../foundation/tools/index.js';
import type { FileSystem } from '../foundation/fs/index.js';
import type { AuditLog } from '../foundation/audit/index.js';

/** phase 520: motionClawId DI 删（topology 自家持 MOTION_CLAW_ID const、不需 assembly 注入） */
interface WireClawTopologyDeps {
  fs: FileSystem;
  chestnutRoot: string;
  audit?: AuditLog;
  toolRegistry: ToolRegistry;
  motionDir?: string;
  isMotion: boolean;
  /** Root effective access, created before wiring and shared with Runtime/Contract. */
  agentAccess: AgentAccessBinding;
  /** phase 1864 Step G（CT-D10）：跨目标访问 capability（装配期授予）。 */
  crossTargetAccess: CrossTargetAccess;
}

export function wireClawTopology(deps: WireClawTopologyDeps): ClawTopology {
  const topology = createClawTopology({
    fs: deps.fs,
    chestnutRoot: deps.chestnutRoot,
    // phase 1864 Step I（CT-D12）：AuditLog 结构兼容最小 sink（零适配）。
    sink: deps.audit,
    motionDir: deps.motionDir ?? 'motion',
  });
  const wrapDeps = {
    topology,
    // Topology issues and binds the complete root access; child actors inherit it.
    // Non-Motion assemblies receive no broadcast capability.
    broadcast: deps.isMotion ? issueBroadcastGrant(deps.agentAccess) : undefined,
    crossTargetAccess: deps.crossTargetAccess,
  };
  const replace = (tool: Parameters<ToolRegistry['replace']>[0]): void => {
    if (typeof deps.toolRegistry.replace === 'function') deps.toolRegistry.replace(tool);
    else deps.toolRegistry.register(tool); // legacy assembly test doubles
  };
  replace(createCrossClawReadTool(wrapDeps));
  replace(createCrossClawLsTool(wrapDeps));
  replace(createCrossClawSearchTool(wrapDeps));
  return topology;
}
