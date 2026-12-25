/**
 * @module L6.CLI.Claw.Daemon
 * Start the Claw daemon (auto-backgrounds).
 *
 * Extracted from `cli/index.ts` action lambda (phase 1421) to:
 *  - restore SRP (action wrapper only wires CLI args)
 *  - enable processManager DI for tests (no vi.mock on dynamic await import)
 */

import { resolveClawDaemonDir } from '../../core/claw-topology/index.js';
import { getCliChestnutRoot, getCliClawConfigPath } from '../instance-root.js';

import { assertPublishedClaw } from './claw-target.js';
import { actionAuditFor } from '../action-scope.js';
import { createAgentProcessManager } from '../../foundation/process-manager/index.js';
import type { ProcessManager } from '../../foundation/process-manager/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { CLI_AUDIT_EVENTS } from '../audit-events.js';
import { createDaemonSpawnOptions } from '../../daemon/index.js';
import type { ClawCommandDeps } from './claw-command-deps.js';
import { getCapturedCliMotionAccess } from '../motion-cli-guard.js';
import { CliError } from '../errors.js';
import type { RootConfigAdmin } from '../../assembly/index.js';

// 启动由 PM 单一能力封装 precheck/spawn/conflict/join，CLI 不再组合 liveness + spawn。
// Phase 2280 C02: the explicit start command also commits the running intent first.
export type DaemonPM = Pick<ProcessManager, 'ensureRunning' | 'requestRunMode'>;

export interface ClawDaemonDeps extends ClawCommandDeps {
  rootConfig: ClawCommandDeps['rootConfig'] & Partial<Pick<
    RootConfigAdmin,
    'migrateLLMConfiguration' | 'migrateClawLegacyApiKeys' | 'migrateLegacyApiKeys'
  >>;
  /** Test seam — when provided, skips real ProcessManager construction. */
  processManager?: DaemonPM;
}

export async function clawDaemonCommand(
  deps: ClawDaemonDeps,
  name: string,
  extraDeps?: { audit?: AuditLog },
): Promise<void> {
  await deps.rootConfig.migrateLLMConfiguration?.();
  await deps.rootConfig.migrateLegacyApiKeys?.();
  await deps.rootConfig.migrateClawLegacyApiKeys?.(getCliClawConfigPath(name));
  deps.rootConfig.loadGlobal();
  const target = assertPublishedClaw(deps, name, {
    notFoundHint: 'Try `chestnut claw list` to see existing claws.',
  });
  const clawDir = target.clawDir;
  const baseDir = getCliChestnutRoot();
  const systemAudit = actionAuditFor(baseDir, deps);
  const pm: DaemonPM = deps.processManager
    ?? createAgentProcessManager({ fsFactory: deps.fsFactory, baseDir }, systemAudit);
  const clawId = target.clawId;
  const daemonDir = resolveClawDaemonDir(getCliChestnutRoot(), 
    clawId,
    getCapturedCliMotionAccess('start'),
    'start',
  );
  // Phase 2280 C02: explicit start commits running before ensuring the daemon.
  const intent = await pm.requestRunMode(daemonDir, 'running');
  if (intent.kind !== 'committed') {
    throw new CliError(
      `Failed to commit running intent for Claw "${name}" (${intent.kind}: ${intent.evidenceId})`,
      1,
    );
  }
  // Phase 1464 Step B: spawn specification 归 Daemon 唯一 owner，CLI 只提交 identity/agentDir/chestnutRoot
  const outcome = await pm.ensureRunning(daemonDir, createDaemonSpawnOptions({
    clawId,
    agentDir: clawDir,
    chestnutRoot: getCliChestnutRoot(),
  }));
  if (outcome.kind !== 'spawned') {
    console.warn(`⚠ Claw "${name}" is already running`);
    return;
  }
  const pid = outcome.pid;
  // phase 1452 Step B: spawn 成功侧 emit（对齐 start.ts DAEMON_START 形态）；
  // 失败侧由 PM PROCESS_SPAWN_FAILED 承载（豁免、不补 CLI 侧失败事件）
  extraDeps?.audit?.write(CLI_AUDIT_EVENTS.CLAW_DAEMON_START, `claw=${name}`, `pid=${pid}`);
  console.log(`Started Claw "${name}" (PID: ${pid})`);
}
