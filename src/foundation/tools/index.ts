/**
 * @module L2c.Tools
 * Tools module
 * Phase 1: Tool registry and executor framework
 */

// Registry
export {
  createToolRegistry,
  createCanonicalToolManifest,
  createCanonicalToolManifestFromDefinitions,
} from './registry.js';
export { enforceToolResultBounds } from './output-cap.js';
export { DEFAULT_TOOL_OUTPUT_BOUNDS, TOOL_EXECUTION_JOURNAL_ROOT } from './constants.js';

// Executor (interfaces + implementation)
export {
  ToolExecutor,
  createToolExecutor,
} from './executor.js';

// Restricted overrides (e.g., shadow subagent DI overrides)
export { applyRestrictedOverrides } from './restricted-tools.js';

// Context
export { ExecContextImpl } from './context.js';

// Neutral effective-access protocol
export { decodeAgentAccessBinding, sameAgentAccess } from './agent-access.js';
export type {
  AccessSubject,
  AgentAccessBinding,
  AgentInvocationIdentity,
} from './agent-access.js';




// Types (Tool, ExecContext now owned by L2c Tools)
export type {
  Tool,
  ToolOutputBounds,
  ExecContext,
  FileState,
  ToolRegistry,
  ToolRegistryRuntimeCapability,
  ToolExecutionRef,
  ToolExecutionFinal,
  ToolExecutionView,
  ToolExecutionPersistence,
  ToolExecutionWriteEvidence,
  StopReceipt,
  CanonicalToolManifest,
  ToolExecutionContext,
  ToolGateResult,
  ToolGateCode,
  IToolExecutor,
  // phase 1459 α-1: 5 子接口 export for α-5 narrow helper 用例
  ClawIdentity,
  ToolPermissions,
  ExecutionInfra,
  ExecutionControl,
  ExecutionAudit,
} from './types.js';

export { ToolError, ToolTimeoutError } from './errors.js';



export { TOOLS_FILE_ROUTING } from './audit-events.js';
export { toolsConfigSchema } from './config-schema.js';
