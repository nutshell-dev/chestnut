/**
 * @module L6.CLIProtocol.RootCommandCatalog
 * phase 1874 Step L（cli-command-protocol-partial-adoption）: 顶层单命令 catalog 单源。
 * 历史：字面源自 cli/index.ts 顶层注册（逐字迁移、零行为变化）。
 */

import type { CommandShapeSpec } from './command-shape.js';

/** Shared with the task family catalog so the top-level summary has one literal. */
export const TASK_GROUP_SUMMARY = 'Inspect async task execution and result delivery';

export const ROOT_COMMAND_CATALOG = [
  { id: 'stop', summary: 'Stop all chestnut processes (watchdog → motion → claws)' },
  { id: 'status', summary: 'Show status of all chestnut processes' },
  // phase 1925 Step E：start 非交互 LLM 配置参数（verify gate 由 cli/start-llm-gate own）
  {
    id: 'start',
    summary: 'Start the system (initializes if needed) and open Motion chat',
    options: [
      { flag: '--provider <method>', desc: 'LLM configuration method (non-interactive setup)' },
      { flag: '--model <name>', desc: 'LLM model name (non-interactive setup)' },
      { flag: '--base-url <url>', desc: 'LLM API base URL (non-interactive setup)' },
      { flag: '--api-format <format>', desc: 'Custom LLM wire protocol: anthropic, openai, or gemini' },
      { flag: '--api-key-env <var>', desc: 'Env var name holding the LLM API key (stored as ${VAR} reference)' },
      { flag: '--language <lang>', desc: 'Onboarding language (non-interactive; default auto)' },
      { flag: '--non-interactive', desc: 'No prompts: verify LLM config and fail with non-zero exit on error' },
    ],
  },
  { id: 'init', summary: 'Initialize chestnut workspace' },
  // Phase 2296 Step K: task family（只读执行/投递查询）
  { id: 'task', summary: TASK_GROUP_SUMMARY },
] as const satisfies readonly CommandShapeSpec[];

export type RootCommandId = typeof ROOT_COMMAND_CATALOG[number]['id'];

export function getRootCommandSpec(id: string): CommandShapeSpec | undefined {
  return ROOT_COMMAND_CATALOG.find((spec) => spec.id === id);
}
