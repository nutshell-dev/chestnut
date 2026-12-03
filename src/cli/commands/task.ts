/**
 * @module L6.CLI.Task
 * Phase 2296 Step K: `chestnut task status|deliveries` read-only commands.
 *
 * The command only calls the Assembly query over ATS owner facts. It never
 * parses queue/packet schema, never dispatches, migrates or sends, and never
 * maps command exitCode/is_error onto the task queue state.
 */

import { Command } from 'commander';
import { createTaskCompletionQuery } from '../../assembly/index.js';
import {
  getTaskCommandSpec,
  shapeCommand,
  type CommandShapeSpec,
} from '../../cli-protocol/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import type {
  TaskCompletionList,
  TaskCompletionView,
} from '../../core/async-task-system/index.js';
import { CliError } from '../errors.js';
import { cliAction, type SupervisionPolicy } from '../supervision-policy.js';
import { resolveClawDir } from './subagent-helpers.js';

function spec(id: string): CommandShapeSpec {
  const value = getTaskCommandSpec(id);
  if (!value) throw new Error(`unknown task command id in catalog: ${id}`);
  return value;
}

const RESULT_LABELS: Readonly<Record<TaskCompletionView['resultState'], string>> = {
  active: '执行中（尚无最终结果）',
  completed: '已完成',
  failed: '任务失败',
  historical_unknown: '历史结果状态未知（无 v2 完成记录）',
  unknown: '结果状态无法确认',
  not_found: '未找到',
};

const CANCELLATION_LABELS: Readonly<Record<NonNullable<TaskCompletionView['cancellation']>['state'], string>> = {
  requested: '取消：请求已保存，等待执行者接收。',
  applied: '取消：执行者已接收，尚未确认执行结束。',
  unconfirmed: '取消：状态尚未确认；请求和诊断记录已保留。',
  completion_pending: '取消：执行已有结束记录，任务结果尚未完成提交。',
  settled: '取消：执行已结算，结果见任务结果。',
};

const DELIVERY_LABELS: Readonly<Record<TaskCompletionView['deliveryState'], string>> = {
  pending: '待投递/待重试',
  submitted: '已提交至收件箱',
  foreground: '同步返回',
  historical_unknown: '历史投递状态未知',
  not_applicable: '尚未形成结果',
  unknown: '投递状态无法确认',
  not_found: '未找到',
};

function jsonSafe(value: unknown, seen: Set<object> = new Set()): unknown {
  if (value instanceof Error) {
    const err = value as NodeJS.ErrnoException;
    return {
      name: err.name,
      message: err.message,
      ...(err.code !== undefined ? { code: err.code } : {}),
      ...(err.syscall !== undefined ? { syscall: err.syscall } : {}),
      ...(err.path !== undefined ? { path: err.path } : {}),
    };
  }
  if (Array.isArray(value)) return value.map(item => jsonSafe(item, seen));
  if (value !== null && typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    try {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, jsonSafe(item, seen)]),
      );
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function errorLabel(error: unknown): string {
  if (error instanceof Error) {
    const err = error as NodeJS.ErrnoException;
    const stage = typeof err.syscall === 'string' ? err.syscall : err.name;
    return `${stage}: ${err.message}`;
  }
  if (error !== null && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    const value = error as { name?: unknown; message: string };
    return `${typeof value.name === 'string' ? value.name : 'delivery'}: ${value.message}`;
  }
  return `delivery: ${String(error)}`;
}

function statusJson(view: TaskCompletionView): Record<string, unknown> {
  return {
    taskId: view.taskId,
    found: view.found,
    queueState: view.queueState,
    resultState: view.resultState,
    deliveryState: view.deliveryState,
    ...(view.terminal !== undefined ? { terminal: view.terminal } : {}),
    ...(view.disposition !== undefined ? { disposition: view.disposition } : {}),
    ...(view.completedAt !== undefined ? { completedAt: view.completedAt } : {}),
    ...(view.isError !== undefined ? { isError: view.isError } : {}),
    ...(view.exitCode !== undefined ? { exitCode: view.exitCode } : {}),
    ...(view.error !== undefined ? { error: view.error } : {}),
    ...(view.packetId !== undefined ? { packetId: view.packetId } : {}),
    attempts: view.attempts.map(attempt => ({
      ...attempt,
      ...(attempt.error !== undefined ? { error: jsonSafe(attempt.error) } : {}),
    })),
    ...(view.nextAttemptAt !== undefined ? { nextAttemptAt: view.nextAttemptAt } : {}),
    latestErrors: view.latestErrors.map(error => jsonSafe(error)),
    history: view.history,
    ...(view.evidence !== undefined ? { evidence: jsonSafe(view.evidence) } : {}),
    ...(view.cancellation !== undefined ? {
      cancellation: {
        ...view.cancellation,
        ...(view.cancellation.evidence !== undefined ? { evidence: jsonSafe(view.cancellation.evidence) } : {}),
      },
    } : {}),
  };
}

function statusText(view: TaskCompletionView): string {
  const lines = [
    `任务：${view.taskId} · ${view.queueState}`,
    `结果：${RESULT_LABELS[view.resultState]}`,
    `投递：${DELIVERY_LABELS[view.deliveryState]}`,
  ];
  if (view.exitCode !== undefined && view.exitCode !== null) lines.push(`退出码：${view.exitCode}`);
  if (view.deliveryState === 'pending' && view.nextAttemptAt !== undefined) {
    lines.push(`下次尝试：${view.nextAttemptAt}`);
  }
  if (view.cancellation !== undefined) lines.push(CANCELLATION_LABELS[view.cancellation.state]);
  for (const error of view.latestErrors) lines.push(`最近错误：${errorLabel(error)}`);
  if (view.resultState === 'unknown' && view.evidence !== undefined) {
    lines.push(`证据：${JSON.stringify(jsonSafe(view.evidence))}`);
  }
  return lines.join('\n');
}

function isPartialUnknown(view: TaskCompletionView): boolean {
  return view.resultState === 'unknown' || view.deliveryState === 'unknown'
    || view.cancellation?.state === 'unconfirmed'
    || view.cancellation?.state === 'completion_pending';
}

function deliveriesJson(claw: string, list: TaskCompletionList): Record<string, unknown> {
  return {
    claw,
    as_of: new Date().toISOString(),
    total: list.entries.length,
    entries: list.entries.map(statusJson),
    errors: list.errors.map(error => ({ path: error.path, reason: error.reason })),
  };
}

function deliveriesText(list: TaskCompletionList): string {
  if (list.entries.length === 0 && list.errors.length === 0) return 'No async tasks found.';
  const lines: string[] = [];
  if (list.entries.length > 0) {
    lines.push(`${'ID'.padEnd(38)} ${'QUEUE'.padEnd(8)} ${'RESULT'.padEnd(18)} ${'DELIVERY'.padEnd(14)} PACKET`);
    lines.push('─'.repeat(104));
    for (const entry of list.entries) {
      lines.push([
        entry.taskId.padEnd(38),
        entry.queueState.padEnd(8),
        entry.resultState.padEnd(18),
        entry.deliveryState.padEnd(14),
        entry.packetId ?? '-',
      ].join(' '));
      if (entry.nextAttemptAt !== undefined) lines.push(`  next attempt: ${entry.nextAttemptAt}`);
      for (const error of entry.latestErrors) lines.push(`  ${errorLabel(error)}`);
    }
    lines.push(`\nTotal: ${list.entries.length} task(s)`);
  }
  for (const error of list.errors) lines.push(`Unreadable: ${error.path}: ${error.reason}`);
  return lines.join('\n');
}

export interface TaskCommandDeps {
  readonly fsFactory: (baseDir: string) => FileSystem;
}

export async function taskStatusCommand(
  deps: TaskCommandDeps,
  id: string,
  options: { claw: string; json?: boolean },
): Promise<void> {
  const clawDir = resolveClawDir(options.claw);
  if (!deps.fsFactory(clawDir).existsSync('.')) {
    throw new CliError(`Claw "${options.claw}" does not exist`);
  }
  const view = await createTaskCompletionQuery(deps).status(clawDir, id);
  if (options.json) {
    console.log(JSON.stringify(statusJson(view), null, 2));
  } else if (view.found) {
    console.log(statusText(view));
  }
  if (!view.found) throw new CliError(`Task not found: ${id}`);
  if (isPartialUnknown(view)) throw new CliError(`Task state could not be confirmed: ${id}`);
}

export async function taskDeliveriesCommand(
  deps: TaskCommandDeps,
  options: { claw: string; json?: boolean },
): Promise<void> {
  const clawDir = resolveClawDir(options.claw);
  if (!deps.fsFactory(clawDir).existsSync('.')) {
    throw new CliError(`Claw "${options.claw}" does not exist`);
  }
  const list = await createTaskCompletionQuery(deps).list(clawDir);
  if (options.json) {
    console.log(JSON.stringify(deliveriesJson(options.claw, list), null, 2));
  } else {
    console.log(deliveriesText(list));
  }
  const partial = list.errors.length > 0 || list.entries.some(isPartialUnknown);
  if (partial) throw new CliError(`Some task states could not be confirmed for claw "${options.claw}"`);
}

export function createTaskCommand(deps: TaskCommandDeps): Command {
  const cmd = shapeCommand(new Command('task'), spec('task'));

  function action<TArgs extends unknown[]>(
    policy: SupervisionPolicy,
    handler: (...args: TArgs) => Promise<void>,
  ): (...args: TArgs) => Promise<void> {
    return cliAction(policy, handler, { fsFactory: deps.fsFactory });
  }

  shapeCommand(cmd.command('status <id>'), spec('task/status'))
    .action(action('observe_only', async (id: string, opts: { claw: string; json?: boolean }) => {
      await taskStatusCommand(deps, id, opts);
    }));

  shapeCommand(cmd.command('deliveries'), spec('task/deliveries'))
    .action(action('observe_only', async (opts: { claw: string; json?: boolean }) => {
      await taskDeliveriesCommand(deps, opts);
    }));

  return cmd;
}
