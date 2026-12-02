/**
 * @module L6.CLIProtocol.TaskCommandCatalog
 * Phase 2296 Step K: `task` command family (read-only execution/delivery view).
 *
 * Command shape and option text are single-sourced here; cli/index.ts projects
 * them through the shared CommandShape registrar. The commands only call the
 * Assembly query over ATS owner facts.
 */

import type { CommandShapeSpec } from './command-shape.js';
import { TASK_GROUP_SUMMARY } from './root-command-catalog.js';

export const TASK_COMMAND_CATALOG = [
  { id: 'task', summary: TASK_GROUP_SUMMARY },
  {
    id: 'task/status',
    summary: 'Show one async task execution and result-delivery state',
    options: [
      { flag: '-c, --claw <claw>', desc: 'Claw that owns the task', required: true },
      { flag: '--json', desc: 'Output as JSON (machine-readable)' },
    ],
  },
  {
    id: 'task/deliveries',
    summary: 'List async task execution and result-delivery states',
    options: [
      { flag: '-c, --claw <claw>', desc: 'Claw whose tasks to list', required: true },
      { flag: '--json', desc: 'Output as JSON (machine-readable)' },
    ],
  },
] as const satisfies readonly CommandShapeSpec[];

export type TaskCommandId = typeof TASK_COMMAND_CATALOG[number]['id'];

export function getTaskCommandSpec(id: string): CommandShapeSpec | undefined {
  return TASK_COMMAND_CATALOG.find((spec) => spec.id === id);
}
