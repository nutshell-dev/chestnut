/**
 * @module L6.CLI.Claw.Chat
 */

import { resolveClawDaemonDir, resolveClawLocation } from '../../core/claw-topology/index.js';
import { getCliChestnutRoot } from '../instance-root.js';

import { assertPublishedClaw } from './claw-target.js';
// phase 1874 Step B: viewport 独立模块入口（CLIProcess 只经 barrel 消费）
import { runChatViewport, createViewportAudit } from '../../viewport/index.js';
import { createProcessManagerForCLI } from '../../foundation/process-manager/index.js';
import { createDaemonSpawnOptions } from '../../daemon/index.js';
import type { ClawCommandDeps } from './claw-command-deps.js';
import { getCapturedCliMotionAccess } from '../motion-cli-guard.js';

export async function chatCommand(deps: ClawCommandDeps, name: string): Promise<void> {
  const globalConfig = deps.rootConfig.loadGlobal();

  const target = assertPublishedClaw(deps, name, {
    notFoundHint: 'Try `chestnut claw list` to see existing claws.',
  });
  const clawDir = target.clawDir;
  // phase 1279 Step A: viewport routing 由 Chat Viewport owner 工厂兑现（四高频事件落 viewport.tsv）
  const systemAudit = createViewportAudit(deps.fsFactory(clawDir), clawDir);
  await runChatViewport({
    clawId: target.clawId,
    location: resolveClawLocation(getCliChestnutRoot(), target.clawId, getCapturedCliMotionAccess('start'), 'start'),
    label: name,
    audit: systemAudit,
    fsFactory: deps.fsFactory,
    ensureDaemon: async () => {
      const baseDir = getCliChestnutRoot();
      const pm = createProcessManagerForCLI({ ...deps, baseDir });
      const clawId = target.clawId;
      const daemonDir = resolveClawDaemonDir(getCliChestnutRoot(), 
        clawId,
        getCapturedCliMotionAccess('start'),
        'start',
      );
      // Phase 2280 C02: entering chat is an explicit start intent.
      const intent = await pm.requestRunMode(daemonDir, 'running');
      if (intent.kind !== 'committed') {
        throw new Error(`running intent not committed (${intent.kind}: ${intent.evidenceId})`);
      }
      // Phase 1936 Step C: daemon ready 的唯一 capability = ensureRunning——
      // 已有 active/spawning winner 由 ProcessManager join exact generation 收敛，
      // CLI 不再组合 isAlive+spawn（TOCTOU）、不自行解释 ProcessSpawnConflictError；
      // typed failure 原样上抛，由 viewport 呈现为系统事件（显示归 viewport owner，
      // CLI 不再向 stdout 拼接启动文案）。
      // Phase 1464 Step B: spawn specification 归 Daemon 唯一 owner
      await pm.ensureRunning(daemonDir, createDaemonSpawnOptions({
        clawId,
        agentDir: clawDir,
        chestnutRoot: getCliChestnutRoot(),
      }));
    },
    showRecapStream: globalConfig.viewport.show_recap_stream,
    showSystemMessages: globalConfig.viewport.show_system_messages,
    showContractEvents: globalConfig.viewport.show_contract_events,
    trimOutputNewlines: globalConfig.viewport.trim_output_newlines,
    userInputInlineMaxChars: globalConfig.viewport.user_input_inline_max_chars,
  });
}
