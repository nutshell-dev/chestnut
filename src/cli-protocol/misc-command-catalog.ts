/**
 * @module L6.CLIProtocol.MiscCommandCatalog
 * phase 1874 Step L（cli-command-protocol-partial-adoption）: skill / watchdog / audit
 * 命令族 catalog 单源（族 3a）。
 *
 * 单源原则（对齐 phase 1798 claw / 1874 motion / contract 族）：summary / option 形状只由
 * 本 catalog 派生；cli/index.ts 注册点经 `applyCommandOptions` 投影消费。
 * 历史：字面源自 cli/index.ts 对应族注册（逐字迁移、零行为变化）。
 */

import type { CommandShapeSpec } from './command-shape.js';

export const MISC_COMMAND_CATALOG = [
  {
    id: 'skill/install',
    // Phase 1929 Step D：来源与目标显式分离——本地源 → Motion 自有 + dispatch 池；
    // --skill → 池已发布版本 → Motion（默认）或指定 claw
    summary: 'Install a skill from a local path (Motion self skills + dispatch pool), or install a published dispatch skill (--skill) to Motion (default) or a claw (--claw)',
    options: [
      { flag: '-c, --claw <id>', desc: 'Target claw ID of a --skill install (default: motion; motion uses the Motion self skills dir, never claws/motion)' },
      { flag: '--skill <name>', desc: 'Skill name in the dispatch pool (source: published dispatch version; required with --claw)' },
    ],
  },
  {
    id: 'skill/list',
    summary: 'List skills of Motion or a claw (read-only, same format as system prompt)',
    options: [
      { flag: '-c, --claw <id>', desc: 'Target claw ID (default: motion)' },
    ],
  },
  {
    id: 'skill/pool-migrate/prepare',
    summary: 'Prepare or resume an explicitly bound isolated pool migration (writes remain disabled)',
    options: [
      { flag: '--pool-root <path>', desc: 'Normalized absolute isolated clawspace; real deployment requires separate authorization', required: true },
      { flag: '--domain-parent <path>', desc: 'Normalized absolute authorized parent for newly derived skill domains', required: true },
    ],
  },
  {
    id: 'skill/pool-migrate/enable-writes',
    summary: 'Explicitly enable isolated-pool domain writes; the first new write intent permanently closes direct legacy rollback',
    options: [
      { flag: '--pool-root <path>', desc: 'Normalized absolute isolated clawspace; real deployment requires separate authorization', required: true },
      { flag: '--confirm-no-rollback', desc: 'Confirm that after the first new domain write intent, direct rollback to the legacy pool is forbidden', required: true },
    ],
  },
  ...(['cutover', 'rollback', 'status'] as const).map(action => ({
    id: `skill/pool-migrate/${action}`,
    summary: `${action === 'cutover' ? 'Enable read-only domain routing' : action === 'rollback' ? 'Restore legacy routing before writes are enabled' : 'Show migration status'} for an isolated pool; old fenced processes fail reads/writes and require restart on new code`,
    options: [
      { flag: '--pool-root <path>', desc: 'Normalized absolute isolated clawspace; this command never enables writes', required: true },
    ],
  })),
  // Phase 1929 Step B：dispatch 编辑/历史迁入独立 dispatch-skill 命令族
  // （原 skill/edit/* 与 skill/history ID；自有 skill 命名空间不再承载池事务入口）
  {
    id: 'dispatch-skill/edit/begin',
    summary: 'Begin a branch edit transaction for a dispatch skill',
    options: [
      { flag: '--reason <text>', desc: 'Why this edit is made (recorded as permanent basis; never fabricated)', required: true },
    ],
  },
  {
    id: 'dispatch-skill/edit/submit',
    summary: 'Submit a branch edit (save candidate + conditional publish; conflict exits 3, busy exits 4, basis_required exits 5)',
  },
  // Phase 1923 Step C：依据准入被拒后的唯一补依据入口（候选不变、不自动发布）
  {
    id: 'dispatch-skill/edit/basis',
    summary: 'Supply a complete attributable basis for a saved edit blocked by basis_required, then re-submit',
    options: [
      { flag: '--actor <identity>', desc: 'Who makes this edit (required; attributable, never fabricated)', required: true },
      { flag: '--reason <text>', desc: 'Why this edit is made (recorded as permanent basis)', required: true },
      // fn parser（collect）+ [] default → 注册点字面（repeatable）。
      { flag: '--ref <source-ref>', desc: 'Source reference locating the origin task/log (repeatable)', runtimeLiteral: true },
    ],
  },
  {
    id: 'dispatch-skill/edit/retry',
    summary: 'Retry a conflicted edit on the latest published base (new linked branch)',
  },
  {
    id: 'dispatch-skill/edit/status',
    summary: 'Show a dispatch branch edit transaction (read-only: status, candidate, basis)',
  },
  {
    id: 'dispatch-skill/list',
    summary: 'List published dispatch pool skills (read-only; self-owned Motion/claw copies never listed)',
  },
  {
    id: 'dispatch-skill/history',
    // Phase 1929 Step B：摘要如实描述完整提交/事务历史（非仅编辑事务列表）
    summary: 'Show the full commit/edit-transaction history of a dispatch skill (read-only, newest first)',
  },
  { id: 'watchdog/start', summary: 'Start watchdog' },
  { id: 'watchdog/stop', summary: 'Stop watchdog' },
  {
    id: 'audit/query',
    summary: 'Query audit log records with filters and optional follow',
    options: [
      { flag: '-c, --claw <id>', desc: 'Target claw ID', required: true },
      // 运行时 default = AUDIT_FILE_STEM 常量（owner: foundation/audit）→ 注册点字面（1798 边界）。
      { flag: '--file <name>', desc: 'Audit file name (multi-file aware)', runtimeLiteral: true },
      { flag: '--all-files', desc: 'Query across all audit files in this claw' },
      { flag: '--type <pattern>', desc: 'Glob pattern matched against event type (e.g. cron_*)' },
      { flag: '--since-ts <iso>', desc: 'Inclusive lower bound on ts (ISO 8601)' },
      { flag: '--until-ts <iso>', desc: 'Inclusive upper bound on ts (ISO 8601)' },
      { flag: '--from-seq <n>', desc: 'Inclusive lower bound on seq' },
      { flag: '--to-seq <n>', desc: 'Inclusive upper bound on seq' },
      { flag: '--trace <id>', desc: 'Exact trace_id match' },
      // fn parser（collectColFilter）+ {} default → 注册点字面。
      { flag: '--col <key=val>', desc: 'Col filter (AND semantics, repeatable)', runtimeLiteral: true },
      { flag: '--limit <n>', desc: 'Max records to yield' },
      { flag: '--json', desc: 'Output as JSON-line (default TSV passthrough)' },
      { flag: '--follow', desc: 'Tail mode: emit existing then watch for new appends' },
      { flag: '--tool-use-id <id>', desc: 'Filter by tool_use_id (exact match)' },
      { flag: '--step <n>', desc: 'Filter by step number (exact match)' },
      { flag: '--contract-id <id>', desc: 'Filter by contract_id (exact match)' },
      { flag: '--subtask-id <id>', desc: 'Filter by subtask_id (exact match)' },
      { flag: '--no-hint', desc: 'Suppress 0 result hint to stderr' },
    ],
  },
  {
    id: 'audit/lookup',
    summary: 'Look up original content by --tool-use-id or --block-id (4-level fallback: archive → current → unavailable)',
    options: [
      { flag: '-c, --claw <id>', desc: 'Target claw ID', required: true },
      { flag: '--tool-use-id <id>', desc: 'Look up by tool_use_id' },
      { flag: '--block-id <id>', desc: 'Look up by block ID (8-char short form, from context-trim suffix)' },
      { flag: '--content-hash <sha8>', desc: 'Optional sha8 hash for integrity verification (--tool-use-id mode only)' },
      { flag: '--json', desc: 'Output as JSON' },
    ],
  },
  {
    id: 'audit/info',
    summary: 'Show audit file metadata and schema routing',
    options: [
      { flag: '-c, --claw <id>', desc: 'Target claw ID', required: true },
      { flag: '--json', desc: 'Output as JSON' },
    ],
  },
] as const satisfies readonly CommandShapeSpec[];

export type MiscCommandId = typeof MISC_COMMAND_CATALOG[number]['id'];

export function getMiscCommandSpec(id: string): CommandShapeSpec | undefined {
  return MISC_COMMAND_CATALOG.find((spec) => spec.id === id);
}
