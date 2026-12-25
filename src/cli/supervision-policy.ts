/**
 * @module L6.CLI.SupervisionPolicy
 * @layer L6 CLI 外部入口
 *
 * 统一 CLI action 监督策略门：每个真实外部 action 显式声明 policy，
 * 由唯一 helper 在业务 handler 前执行 Watchdog 检查/恢复。
 *
 * Policy 语义（冻结）：
 * - required:      已初始化工作区的普通业务 action，action 前调用 ensureWatchdog
 * - observe_only:  纯状态/审计查询，读取存活状态但不启动
 * - disabled:      init / stop / 配置管理等不依赖运行时存活的命令，不恢复 Watchdog
 * - internal:      daemon / watchdog 子进程入口，禁止递归 ensure
 *
 * phase 1280：兼具 bootstrap 与业务语义的复合命令（`start`）不走 required，
 * 改用 cliDeferredRequiredAction——不在 handler 前 ensure，而是注入一次性
 * ensure capability，由 handler 在 workspace bootstrap 落盘后调用。
 * phase 1874 Step I：每次 action 一个 resource scope（handler 内经 actionAuditFor 复用/注册，
 * 两条终态路径统一 dispose）。Step H：错误路径 dispose 先于 process.exit。
 * Step J：wrapper 层落 `cli_invoke`/`cli_settled` 外部结算事件对（证据先于 dispose）。
 */

import type { FileSystem } from '../foundation/fs/index.js';
import { newUuid } from '../foundation/node-utils/index.js';
import type { HostSupervisor, SupervisorReceipt, SupervisorRecovery } from '../foundation/supervision/index.js';
import { ensureWatchdog, inspectWatchdogLivenessForCli, createWatchdogActionAudit, type WatchdogActionAudit } from '../watchdog/index.js';
import { withCliErrorHandling } from './with-cli-error-handling.js';
import { createCliActionScope, setCurrentActionScope, registerActionResource, type CliActionScope } from './action-scope.js';
import { CLI_AUDIT_EVENTS } from './audit-events.js';
import { cliExitCodeFor, cliErrorClassFor } from './errors.js';
import { getChestnutRoot } from '../foundation/claw-identity/index.js';
import { subscribeHostProcessExit } from '../foundation/process-exec/index.js';

export type SupervisionPolicy =
  | 'required'
  | 'observe_only'
  | 'disabled'
  | 'internal';

interface SupervisionContext {
  fsFactory: (baseDir: string) => FileSystem;
  hostSupervisor?: HostSupervisor;
}

export class HostSupervisionError extends Error {
  constructor(readonly receipt: SupervisorReceipt) {
    super(`Host supervisor did not start Watchdog: result=${receipt.result}`);
    this.name = 'HostSupervisionError';
  }
}

function writeActionAudit(actionAudit: WatchdogActionAudit, event: string, ...cols: string[]): void {
  try {
    actionAudit.audit?.write(event, ...cols);
  } catch (err) {
    console.error(`[cli] audit write failed: ${event}: ${String(err)}`);
  }
}

function reportRecoveryRequired(
  actionAudit: WatchdogActionAudit,
  correlationId: string,
  via: SupervisionReceipt['via'],
  evidence: unknown,
): void {
  let serialized: string;
  try {
    serialized = JSON.stringify(evidence) ?? 'null';
  } catch {
    // silent: unserializable evidence is explicitly represented in the audit column
    serialized = '[unserializable]';
  }
  writeActionAudit(
    actionAudit,
    CLI_AUDIT_EVENTS.WATCHDOG_RECOVERY_REQUIRED,
    `correlation_id=${correlationId}`,
    `via=${via}`,
    'status=recovery_required',
    `evidence=${serialized}`,
  );
}

function reportUnavailable(
  actionAudit: WatchdogActionAudit,
  correlationId: string,
  reason: string,
): void {
  writeActionAudit(
    actionAudit,
    CLI_AUDIT_EVENTS.SUPERVISION_UNAVAILABLE,
    `correlation_id=${correlationId}`,
    `reason=${reason}`,
  );
  console.error(`[cli] supervision=unavailable reason=${reason}`);
}

async function performEnsure(
  ctx: SupervisionContext,
  reason: string,
): Promise<SupervisionReceipt> {
  const correlationId = newUuid();
  const actionAudit = createWatchdogActionAudit(ctx.fsFactory);
  const scoped = registerActionResource('watchdog-action-audit', () => actionAudit.dispose());
  try {
    const supervisor = ctx.hostSupervisor;
    if (supervisor) {
      const availability = await supervisor.inspectAvailability();
      if (availability.kind === 'available') {
        const request = { reason, correlationId };
        writeActionAudit(
          actionAudit,
          CLI_AUDIT_EVENTS.SUPERVISION_REQUEST,
          `correlation_id=${correlationId}`,
          `reason=${reason}`,
          `owner_id=${availability.ownerId}`,
          `mechanism=${availability.mechanism}`,
        );
        const supervisorReceipt = await supervisor.ensureWatchdog(request);
        if (supervisorReceipt.request.correlationId !== correlationId) {
          writeActionAudit(
            actionAudit,
            CLI_AUDIT_EVENTS.SUPERVISION_RESULT,
            `correlation_id=${correlationId}`,
            'result=rejected',
            `receipt_result=${supervisorReceipt.result}`,
            `receipt_correlation_id=${supervisorReceipt.request.correlationId}`,
          );
          throw new HostSupervisionError(supervisorReceipt);
        }
        writeActionAudit(
          actionAudit,
          CLI_AUDIT_EVENTS.SUPERVISION_RESULT,
          `correlation_id=${correlationId}`,
          `result=${supervisorReceipt.result}`,
          `attempt=${supervisorReceipt.attempt ?? 'none'}`,
          `owner_id=${supervisorReceipt.owner?.ownerId ?? availability.ownerId}`,
          `recovery=${supervisorReceipt.recovery?.status ?? 'unspecified'}`,
        );
        if (supervisorReceipt.result === 'started' || supervisorReceipt.result === 'already_running') {
          const recovery = supervisorReceipt.recovery;
          if (recovery?.status === 'required') {
            reportRecoveryRequired(actionAudit, correlationId, 'host_supervisor_ensure', recovery.evidence);
          }
          return {
            grantedAt: Date.now(),
            via: 'host_supervisor_ensure',
            correlationId,
            supervisorReceipt,
            ...(recovery ? { recovery } : {}),
          };
        }
        if (supervisorReceipt.result !== 'unavailable') throw new HostSupervisionError(supervisorReceipt);
        reportUnavailable(actionAudit, correlationId, 'capability_changed');
      } else {
        reportUnavailable(actionAudit, correlationId, availability.reason);
      }
    } else {
      reportUnavailable(actionAudit, correlationId, 'not_installed');
    }

    // Only an explicitly unavailable capability may fall back to the historical
    // human/CLI ensure. A failed available supervisor must not cause a second start.
    const result = await ensureWatchdog(ctx.fsFactory);
    const recovery: SupervisorRecovery = {
      status: result?.kind === 'already_running_recovery_required' ? 'required' : 'clean',
      evidence: result?.startupInspection ?? null,
    };
    writeActionAudit(
      actionAudit,
      CLI_AUDIT_EVENTS.WATCHDOG_ENSURE,
      `correlation_id=${correlationId}`,
      `trigger=cli_manual`,
      `result=${result?.kind ?? 'unknown'}`,
      `recovery=${recovery.status}`,
    );
    if (recovery.status === 'required') {
      reportRecoveryRequired(actionAudit, correlationId, 'watchdog_ensure', recovery.evidence);
    }
    return { grantedAt: Date.now(), via: 'watchdog_ensure', correlationId, recovery };
  } finally {
    if (!scoped) actionAudit.dispose();
  }
}

async function executePolicy(
  policy: SupervisionPolicy,
  ctx: SupervisionContext,
): Promise<void> {
  switch (policy) {
    case 'required':
      await performEnsure(ctx, 'cli_action');
      return;
    case 'observe_only': {
      // 读取存活状态但不启动；foreign workspace 等异常上抛给 withCliErrorHandling
      const actionAudit = createWatchdogActionAudit(ctx.fsFactory);
      const scoped = registerActionResource('watchdog-action-audit', () => actionAudit.dispose());
      try {
        inspectWatchdogLivenessForCli(ctx.fsFactory);
      } finally {
        if (!scoped) actionAudit.dispose();
      }
      return;
    }
    case 'disabled':
    case 'internal':
      return;
    default: {
      const _exhaustive: never = policy;
      throw new Error(`unknown supervision policy: ${_exhaustive}`);
    }
  }
}

/**
 * phase 1874 Step J: 外部 invoke 摘要（白名单策略——只记命令路径与参数计数、不记参数值，
 * 防路径/凭据泄漏）。command = argv 前两个非选项 token（子命令路径）。
 */
export function describeCliInvocation(argv: string[] = process.argv.slice(2)): { command: string; argsCount: number } {
  const tokens: string[] = [];
  let rest = 0;
  for (const tok of argv) {
    if (tokens.length < 2 && !tok.startsWith('-')) tokens.push(tok);
    else rest += 1;
  }
  return { command: tokens.join(' ') || '(none)', argsCount: rest };
}

/** CLI 事件写入受守卫：证据面失败不改变 action 结果（console 最后手段，不静默吞）。 */
function writeCliAuditGuarded(scope: CliActionScope, event: string, ...cols: string[]): void {
  try {
    scope.auditFor(getChestnutRoot()).write(event, ...cols);
  } catch (err) {
    console.error(`[cli] audit write failed: ${event}: ${String(err)}`);
  }
}

/**
 * phase 1874 Step I + H + J: 每次 action 一个 resource scope（handler 内经 actionAuditFor
 * 复用/注册）。两条终态路径都统一 dispose：成功 → 'completed'；错误 → 'error'
 * （在 withCliErrorHandling 的 process.exit 之前执行——错误边界不跳过 teardown）。
 * invoke/settled 事件对在两条终态落点、且先于 dispose（证据先行）。
 * CLIProcess 每次 invoke 独立进程 → 模块级 current scope 语义充分。
 */
async function runWithActionScope(ctx: SupervisionContext, fn: () => Promise<void>): Promise<void> {
  const scope = createCliActionScope({ fsFactory: ctx.fsFactory });
  setCurrentActionScope(scope);
  const { command, argsCount } = describeCliInvocation();
  const startedMs = Date.now();
  let settled = false;

  writeCliAuditGuarded(scope, CLI_AUDIT_EVENTS.CLI_INVOKE, `command=${command}`, `args_count=${argsCount}`);

  const settle = (outcome: 'ok' | 'error', exitCode: number, errorClass?: string): void => {
    if (settled) return;
    settled = true;
    writeCliAuditGuarded(
      scope,
      CLI_AUDIT_EVENTS.CLI_SETTLED,
      `command=${command}`,
      `outcome=${outcome}`,
      `exit_code=${exitCode}`,
      `duration_ms=${Date.now() - startedMs}`,
      ...(errorClass ? [`error_class=${errorClass}`] : []),
    );
  };

  // 显式 exit 豁免路径（§7.B）同样结算：handler 内 process.exit 使 wrapper finally 不再执行，
  // 由 exit 钩子在进程退出前同步补 settled（exit_code 取 process.exitCode）；不改变豁免语义本身。
  const onExit = (): void => { settle('ok', typeof process.exitCode === 'number' ? process.exitCode : 0); };
  const unsubscribeExit = subscribeHostProcessExit(onExit);

  let ok = false;
  try {
    await fn();
    ok = true;
  } catch (err) {
    settle('error', cliExitCodeFor(err), cliErrorClassFor(err));
    throw err;
  } finally {
    unsubscribeExit();
    setCurrentActionScope(null);
    if (!settled) settle(ok ? 'ok' : 'error', ok ? 0 : 1);
    await scope.disposeAll(ok ? 'completed' : 'error');
  }
}

/**
 * 注册一个显式声明监督策略的 CLI action。
 * 返回的函数已包含 withCliErrorHandling 边界：先执行 policy，再进入 handler。
 * phase 1874 Step I: 本 helper 为 action resource scope 的唯一创建点。
 */
export function cliAction<TArgs extends unknown[]>(
  policy: SupervisionPolicy,
  handler: (...args: TArgs) => Promise<void>,
  ctx: SupervisionContext,
): (...args: TArgs) => Promise<void> {
  return withCliErrorHandling(async (...args) => {
    await runWithActionScope(ctx, async () => {
      await executePolicy(policy, ctx);
      await handler(...args);
    });
  });
}

/**
 * phase 1874 Step K (cli-deferred-supervision-not-once): supervision 行使 receipt。
 * 同一 receipt 引用 = 同一次行使（证明「在指定提交点已恰好行使监督」）。
 */
export interface SupervisionReceipt {
  readonly grantedAt: number;
  readonly via: 'watchdog_ensure' | 'host_supervisor_ensure';
  readonly correlationId: string;
  readonly supervisorReceipt?: SupervisorReceipt;
  /** Manual ensure always reports clean/required; old host receipts may omit it. */
  readonly recovery?: SupervisorRecovery;
}

/**
 * 一次性监督 capability（phase 1280 立；phase 1874 Step K 收口为 typed once）：
 * 由 CLI 监督边界创建并注入 deferred action；handler 在自身 bootstrap 完整落盘后、
 * 业务副作用前调用。
 * - **恰好一次**：capability 内部记忆化——首个调用执行 ensureWatchdog、后续调用
 *   返回同一 receipt（不重复 spawn/check）；不同 receipt 引用即不同 action 的行使。
 * - 类型上返回 `SupervisionReceipt`（行使证明），不再是裸 `() => Promise<void>`。
 * - 零次调用 = handler 在提交点前失败（合法失败路径），此时无 receipt 可证；
 *   语义由用例守（tests/cli/cli-supervision-policy.test.ts）。
 */
export type EnsureSupervision = () => Promise<SupervisionReceipt>;

/** phase 1874 Step K: 记忆化 receipt 工厂（每 action 一份、重复调用幂等）。 */
export function makeEnsureSupervision(
  fsFactory: (baseDir: string) => FileSystem,
  hostSupervisor?: HostSupervisor,
): EnsureSupervision {
  let granted: Promise<SupervisionReceipt> | null = null;
  return () => {
    if (!granted) {
      granted = performEnsure({ fsFactory, ...(hostSupervisor ? { hostSupervisor } : {}) }, 'cli_deferred_action');
    }
    return granted;
  };
}

/**
 * 注册一个 deferred-required CLI action（如 `start`：先 bootstrap workspace，
 * 再恢复 Watchdog，最后才允许业务副作用）。
 *
 * 与 cliAction('required', ...) 的区别仅在于 ensure 的时机交给 handler；
 * capability 每次调用都委托既有 ensureWatchdog(fsFactory)，普通 required 语义不变。
 * 返回函数同样带 withCliErrorHandling 边界。
 */
export function cliDeferredRequiredAction<TArgs extends unknown[]>(
  handler: (ensureSupervision: EnsureSupervision, ...args: TArgs) => Promise<void>,
  ctx: SupervisionContext,
): (...args: TArgs) => Promise<void> {
  return withCliErrorHandling((...args) =>
    runWithActionScope(ctx, () => handler(makeEnsureSupervision(ctx.fsFactory, ctx.hostSupervisor), ...args)));
}
