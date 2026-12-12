import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vitest/config';
import os from 'node:os';

// phase 323: 多 worktree 并行测试 contention 防护
// phase 2215: 默认值按项目设安全 cap；env 只能降低 cap，不能扩大真实 IO 面。
// 详 design/practices.md "多 worktree 并行跑测试" 段
// phase 1897: vitest 4 池重构——poolOptions.threads.maxThreads（v3 野键）→ 顶层
// maxWorkers（v4 项目级合法）；env 随之改名 VITEST_MAX_THREADS → VITEST_MAX_WORKERS。
export function resolveProjectMaxWorkers(defaultCap: number, override?: string): number {
  const requested = parseInt(override ?? process.env.VITEST_MAX_WORKERS ?? '', 10);
  return Number.isFinite(requested) && requested > 0
    ? Math.min(defaultCap, requested)
    : defaultCap;
}

const FAST_WORKER_CAP = Math.min(os.cpus().length, 4);
const RESOURCE_WORKER_CAP = 2;
const INFRA_WORKER_CAP = 1;

const fastMaxWorkers = resolveProjectMaxWorkers(FAST_WORKER_CAP);
const resourceMaxWorkers = resolveProjectMaxWorkers(RESOURCE_WORKER_CAP);
const infraMaxWorkers = resolveProjectMaxWorkers(INFRA_WORKER_CAP);

// Vitest resolves native env/CLI options after loading this exported object.
// Re-apply each project's cap through the public post-resolution hook.
function workerCapPlugin(defaultCap: number): Plugin {
  return {
    name: 'chestnut-worker-cap',
    configureVitest({ project }) {
      const resolved = project.config.maxWorkers;
      // Vitest 4.1 exposes this public runtime option but omits it from ResolvedConfig.
      const fileParallelism = (project.config as typeof project.config & {
        fileParallelism?: boolean;
      }).fileParallelism;
      project.config.maxWorkers = fileParallelism === false
        ? 1
        : Number.isInteger(resolved) && resolved > 0
          ? Math.min(defaultCap, resolved)
          : defaultCap;
    },
  };
}

/**
 * phase 1231: vi.mock (file-level static) file 列表
 * 这些 file 不能跑 isolate:false (cross-file 模块串扰)
 * 维护: NEW test 用 vi.mock 需加此列表
 *
 * 生成: find tests -name "*.test.ts" -exec grep -lE "^vi\.mock\(|^\s*vi\.mock\(" {} \; | sort
 * 数量: 83 file (sync 2026-07-28 / Phase 1204 Step H: register stop-real-race.test.ts)
 * Invariant test: tests/design/invariants.test.ts 守 list ↔ 真 use site 一致性
 *   (phase 316 V53 a 真治、撤回 phase 306 ratify「推 §10」、详 `coding plan/phase316/`)
 */
const VI_MOCK_FILES = [
  // Phase 2300 R1: fault injection only for the armed input's native inspect call.
  'tests/foundation/node-utils/format-inspection-failure.test.ts',
  // phase 1026: 4 heavy assembly graph tests merged into invariants.test.ts;
  // detect-unclean-exit remains isolated because it mocks global 'fs'.
  'tests/assembly/invariants.test.ts',
  'tests/assembly/detect-unclean-exit.test.ts',
  // Phase 2267 Step D: partial L1/L2 module mocks around the real assembly path.
  'tests/assembly/llm-configuration-apply.integration.test.ts',
  // phase 1421: tests/cli/already-running-sentinel.test.ts moved to fast project
  // — daemon command bodies extracted with DI seam; tests no longer need vi.mock.
  'tests/core/agent-executor/maxsteps-default.test.ts',  // phase 221: vi.mock DEFAULT_MAX_STEPS → 5 (was 23s/run)
  'tests/cli/action-scope.test.ts',  // phase 1874 Step I: action scope, 部分 mock foundation/audit
  'tests/cli/audit-command-invariants.test.ts',
  'tests/cli/audit-query.test.ts',
  'tests/cli/audit-query-workspace-scope.test.ts',  // phase 1288: vi.mock claw-instance-paths + config-load
  'tests/cli/daemon-handlers.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — tests no longer need vi.mock for process-exec isAlive.
  // 'tests/cli/chat-viewport-claw-manager-narrow.test.ts',
  'tests/cli/chat-viewport-stream-reader-start-fail.test.ts',
  'tests/cli/claw-chat-ensure-running.test.ts',  // phase 1936 Step C: vi.mock viewport barrel + process-manager barrel
  'tests/cli/claw-motion-gates.test.ts',  // phase 1986 Step H: vi.mock process-manager barrel + viewport barrel
  'tests/cli/claw-motion-routing.test.ts',  // phase 1986 Step H: vi.mock stream/process-manager/process-exec/assembly 边界
  // phase 102 (SHA fb9764d0): LockContext + VerificationContext DI 替 vi.mock pattern。
  // 'tests/core/contract/lock-retry-jitter.test.ts',
  'tests/cli/claw-send-confinement.test.ts',
  'tests/cli/claw-stop.test.ts',  // phase 1125 Step C: vi.mock clean-stop marker
  'tests/cli/cli-supervision-policy.test.ts',  // phase 1247 Step C: vi.mock ensureWatchdog
  'tests/cli/commands/claw-health.test.ts',
  'tests/cli/commands/claw-list.test.ts',
  'tests/cli/commands/claw-stream.test.ts',
  'tests/cli/commands/config-reload-notify.test.ts',  // phase 2154: notification store write-result mock
  'tests/cli/commands/status.test.ts',

  'tests/cli/commands/subagent-cli-output.test.ts',  // phase 1395 merged from subagent-list + subagent-steps-json
  'tests/cli/config-audit-emit.test.ts',  // phase 1452 Step B: vi.mock watchdog/ensure（补登记，phase 316 invariant）
  'tests/cli/config-provider-add-probe.test.ts',  // phase 451 Step A
  'tests/cli/config-provider-ambiguity.test.ts',  // phase 2197: vi.mock readline/probe/watchdog
  'tests/cli/config-provider-set-primary-probe.test.ts',  // phase 451 Step A
  'tests/cli/config-provider-repair.test.ts',  // phase 2221: vi.mock readline + llm-probe
  'tests/cli/credentials-env-shadow.test.ts',  // phase 1984 Step C: vi.mock readline + llm-orchestrator barrel
  'tests/cli/contract-events.test.ts',
  'tests/cli/contract.test.ts',
  'tests/cli/daemon-command.test.ts',
  'tests/cli/daemon-loop.test.ts',
  'tests/cli/init-concurrent.test.ts',  // phase 1911 Step I: vi.mock readline + llm-connection-check
  'tests/cli/init-envvar.test.ts',
  // phase 1994: launcher protocol envelope producer 测试（vi.mock config/process-manager/stream 等）
  'tests/cli/launcher-protocol.test.ts',
  'tests/cli/launcher-failure-matrix.test.ts',
  'tests/cli/start-launcher-parity.test.ts',  // phase 2016: shared bootstrap adapter mocks
  'tests/cli/launcher-setup-protocol.test.ts',  // phase 2011: vi.mock probe + process-global CHESTNUT_ROOT/HOME
  'tests/cli/llm-probe-budget.test.ts',  // phase 1979 Step D: vi.mock orchestrator barrel（probe 预算断言）
  'tests/cli/llm-connection-lifecycle.test.ts',  // phase 2134 Step B: vi.mock orchestrator barrel（probe close 生命周期）
  'tests/cli/motion-steps-action-error.test.ts',
  'tests/cli/motion-home-directory.test.ts',  // phase 2073 Step B: vi.mock FileSystem barrel
  'tests/cli/password-restore-reverse.test.ts',
  'tests/cli/start-first-run-failure-ux.test.ts',  // phase 1976 Step D: vi.mock readline + llm-connection-check + start 下游缝
  'tests/cli/start-first-run-supervision.test.ts',  // phase 1280 Step C: vi.mock first-run-setup/motion/process-manager/contract/claw-topology/readline
  'tests/cli/start-llm-gate.test.ts',  // phase 1925 Step E: vi.mock readline + llm-connection-check + start 下游缝
  'tests/cli/step-d-ambient-oauth.test.ts',  // phase 1926 Step D: vi.mock readline + llm-connection-check + llm-login + watchdog/ensure
  'tests/cli/start-watchdog-spawn-race.test.ts',  // phase 1282 Step B: vi.mock init/motion/process-manager/contract/claw-topology/readline
  'tests/cli/start.test.ts',
  // Phase 2319 Step C2/Q: real VersionStore factory spies inject repository-scoped Git barriers.
  'tests/cli/skill-edit.test.ts',
  'tests/cli/version-store-recovery-install.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — tests no longer need vi.mock for process-exec isAlive.
  // 'tests/cli/stop-orphan-cleanup-audit.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext.
  // 'tests/cli/watchdog.test.ts',
  // phase 1023: cancel-pending-corrupt 等 5 文件合并入 cancel-invariants；
  // task-recovery-phase872/874/875/904/989 合并入 task-recovery-invariants；
  // phase879/881/882 合并入 phase-messaging-invariants；
  // phase883/884/885/905 合并入 dispatch-resilience-invariants；
  // phase886/887/889/902 合并入 migration-recovery-invariants
  // phase 1029: cancel-invariants/silent-catch/task-recovery-corrupt/dispatch-resilience/
  // migration-recovery/race-deadletter/phase-messaging/sent-marker-idempotency 移出 ISOLATED
  // — result-delivery / messaging / file-watcher 改 DI 注入。
  'tests/core/async-task-system/task-recovery-invariants.test.ts',  // vi.mock process-exec (result-delivery 已 DI)
  'tests/core/async-task-system/phase906.test.ts',  // phase 906: vi.mock result-delivery + process-exec
  // phase 1352 reverted (post-merge fix): spawn tool extraction conflicted with phase 1332
  // builtins.test.ts now has vi.hoisted only (mockSchedule) → stays in fast project
  // phase 1353: builtins-slow.test.ts moved to fast (dead vi.mock removed)
  // phase 118 (SHA 80949518): EvolutionSystemDeps DI 复用替 vi.mock skill-system pattern
  // 'tests/core/contract-review-request.test.ts',
  // phase 1023: archive-race/audit-completed-single-emit/cancel-save-before-abort 等
  // 10 文件合并入 archive/boot/dispose/lifecycle/lock-invariants
  // phase 1028: archive/boot/lifecycle/lock-invariants + lock + contract_manager-locks
  // 移出 ISOLATED — lock retry constants 改为 LockContext/ContractSystemDeps DI 注入。
  'tests/core/contract/dispose-invariants.test.ts',  // vi.mock constants + verifier-job
  // phase 87: verifier-job DI 替 vi.mock pattern、2 测试不需 module registry isolation、移 fast project。
  // 'tests/core/contract/cancel-signal-propagation.test.ts',
  // 'tests/core/contract/contract-system-close.test.ts',
  'tests/core/event-loop/event-loop.test.ts',  // phase 783: vi.mock constants (LLM retry delay)
  'tests/core/event-loop/inbox-budget-recovery.test.ts',  // phase 1967 Step C: vi.mock event-loop constants
  'tests/core/event-loop/turn-state.test.ts',  // phase 2135: vi.mock event-loop constants（UNKNOWN_ERROR recovery delay）
  // phase 102 (SHA fb9764d0): LockContext + VerificationContext DI 替 vi.mock pattern。
  // 'tests/core/contract/verification.test.ts',
  // phase 91: verifier-job VerifierRuntimeConfig 加 runSubagent? DI 替 vi.mock pattern、
  // 4 测试不需 module registry isolation、移 fast project。
  // 'tests/core/contract/verifier-job-cancel-skip.test.ts',
  // 'tests/core/contract/verifier-job-signal-audit.test.ts',
  // 'tests/core/contract/verifier-job.test.ts',
  // 'tests/core/contract/verifier-robustness.test.ts',
  // phase 1351: contract_manager.test.ts moved out (LOCK tests extracted to contract_manager-locks.test.ts)
  // phase 1338 split: sister fire-and-forget extracted; fire-and-forget tests
  // drive async verification pipeline (completeSubtask → fire-and-forget chain
  // → status update), waitFor polls async transitions.
  // phase 82 Op G: 移出 ISOLATED — phase 80 manager.getProgress ENOENT retry
  // (87cb9844) 治 active→archive TOCTOU 后 race 减少；file header L5「fast
  // project / no vi.mock」注释 + phase 1465 mutex instance-bound 共指本 file
  // 可 fast。若再触 flake、回 ISOLATED。
  // 'tests/core/contract_manager-fire-and-forget.test.ts',
  // phase 1028: contract_manager-locks 移出 ISOLATED — lock retry constants DI 注入。
  // phase 94 (SHA <Step B 合 main>): ContractSystem 加 runSubagent? DI 透传到
  // VerifierConfig（与 phase 87 + 91 形成 3 层 carrier 链）、本测试不需 module
  // registry isolation、移 fast project。subagent vi.mock 9× cluster 收官。
  // 'tests/core/contract_manager_llm.test.ts',
  // phase 116: EvolutionSystemDeps createSkillSystem? DI
  // 'tests/core/evolution-system.test.ts',
  // phase 114: RetroConfig DI 替 vi.mock skill-system pattern。
  // 'tests/core/evolution-system/retro-scheduler.test.ts',
  // 'tests/core/evolution-system/state-corrupt.test.ts',
  // 'tests/core/evolution-system/state-file.test.ts',
  // phase 82 Op H: 移出 ISOLATED — 仅用 vi.hoisted + vi.fn instance injection、
  // 无 module-level vi.mock、不引 cross-file 模块串扰
  // 'tests/core/evolution-system/system-clawfs-factory.test.ts',
  // 'tests/core/evolution-system/system-contract-factory.test.ts',
  'tests/core/process_manager.test.ts',
  'tests/core/process_manager_spawn.test.ts',
  // phase 88 (SHA 91b0b934): spawn-system createSpawnTool DI replaced vi.mock
  // pattern, 2 tests don't need module registry isolation, moved to fast project.
  // 'tests/core/spawn-system/spawn-signal-propagation.test.ts',
  // 'tests/core/spawn-system/sync-path.test.ts',
  // phase 89 (SHA 4b905c15): shadow-system runSubagent DI replaced vi.mock
  // pattern, 3 tests don't need module registry isolation, moved to fast project.
  // 'tests/core/shadow-system/shadow-async.test.ts',
  // 'tests/core/shadow-system/shadow-signal-propagation.test.ts',
  // 'tests/core/shadow-system/shadow-tool.test.ts',
  // phase 93 (SHA 6dee52a4): subagent-executor ExecuteSubAgentTaskDeps
  // 加 runSubagent? DI 替 vi.mock pattern、本测试不需 module registry isolation、
  // 移 fast project。
  // 'tests/core/subagent-executor.test.ts',
  'tests/core/subagent/subagent-tool-timeout-inherit.test.ts',
  // 2026-09-14 移出: 该文件已无 vi.mock 用点（phase 316 invariant 抓漂移、注释保留作历史）。
  // 'tests/daemon/daemon-loop-atomic-retry-state.test.ts',
  // Phase 1925 Step D: 已随旧 AnthropicAdapter 一并删除（vi.mock @anthropic-ai/sdk 消亡）。
  // 'tests/foundation/anthropic-cache.test.ts',
  'tests/foundation/audit/fallback-periodic-reconcile.test.ts',
  'tests/foundation/audit/reconcile-fallback-fsync.test.ts',
  'tests/foundation/audit/writer-fallback-origin.test.ts',
  'tests/foundation/audit/writer-fallback.test.ts',
  'tests/foundation/fs.test.ts',
  'tests/foundation/command-tool/exec-byte-threshold.test.ts',
  'tests/foundation/fs/host-home.test.ts',  // phase 2073 Step B: vi.mock node:os
  // phase 1756: 补登记（phase 1753 新增 vi.mock('fs') 故障注入、phase 316 invariant 抓漂移）
  'tests/foundation/fs/atomic-write-result.test.ts',
  // phase 1028: llm-orchestrator 6 文件移出 ISOLATED — adapter 改 DI 注入；Phase 1925 Step D 删除下两项（vi.mock @anthropic-ai/sdk 消亡；llm.test.ts 重构为 orchestrator-only、不再 mock）。
  // 'tests/foundation/llm.test.ts',
  // 'tests/foundation/llm-provider/anthropic-adapter.test.ts',
  'tests/foundation/llm-provider/deepseek-input-meter-asset.test.ts',
  'tests/foundation/llm-provider/tokenizer-resource.test.ts',
  'tests/foundation/messaging/inbox-reader-race.test.ts',
  'tests/foundation/messaging/claim-process-observation.test.ts',
  'tests/foundation/messaging/claim-record-store.test.ts',
  'tests/foundation/messaging/inbox-claim-observation.test.ts',
  'tests/foundation/messaging/outbox-claim-observation.test.ts',
  'tests/foundation/messaging/outbox-reader-reconcile.test.ts',  // vi.mock process-exec inspectProcessRef
  'tests/foundation/skill-system/dispatch-version-root.test.ts',
  'tests/foundation/skill-system/skill-edit-concurrent.test.ts',
  'tests/foundation/skill-system/skill-edit-recovery.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — no longer needs module registry isolation.
  // 'tests/foundation/process-manager/isready-stale-self-cleanup.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — no longer needs module registry isolation.
  // 'tests/foundation/process-manager/ready-cleanup-narrow.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — no longer needs module registry isolation.
  // 'tests/foundation/process-manager/ready-silent-x-narrow.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext.
  // 'tests/foundation/process-manager/ready-spawn-integration.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext.
  // 'tests/foundation/process-manager/ready-spawn-real-poll.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — no longer needs module registry isolation.
  // 'tests/foundation/process-manager/ready-stale-cleanup-narrow.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — no longer needs module registry isolation.
  // 'tests/foundation/process-manager/ready.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — spawnDetached mock remains but isAlive vi.mock removed.
  // 'tests/foundation/process-manager/spawn-duration-metric.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — spawnDetached mock remains but isAlive vi.mock removed.
  // 'tests/foundation/process-manager/spawn-fast-fail-child-died.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — spawnDetached mock remains but isAlive vi.mock removed.
  // 'tests/foundation/process-manager/spawn-race.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — spawnDetached mock remains but isAlive vi.mock removed.
  // 'tests/foundation/process-manager/spawn-remove-pid-audit.test.ts',
  // phase 99 (SHA df8f4558): l1IsAlive DI injected via ProcessManagerContext — kill mock remains but isAlive vi.mock removed.
  // 'tests/foundation/process/stop-race.test.ts',
  // phase 2280 E05: stop-real-race no longer uses vi.mock; the list follows real sites.
  'tests/foundation/process-manager/ensure-running.test.ts',  // phase 1282 Step A: vi.mock constants
  // phase 2280: orphan-cleanup uses injected disposition seams, no vi.mock constants.
  'tests/daemon/pre-assemble-admission.test.ts',  // phase 2280 B03: vi.mock claw-identity/topology/audit
  'tests/daemon/daemon-entry-admission.test.ts',  // phase 2280 E05: vi.mock daemon/assembly entry seams
  // phase 83 (SHA 5a4ca7a9): _stateMap module-level singleton
  // 已解散为 Snapshot instance private state (ML#3 治)，cross-reassemble 走
  // disk persist 唯一路径。snapshot 4 file 移出 ISOLATED。注释保留作历史。
  // 'tests/foundation/snapshot.test.ts',
  // 'tests/foundation/snapshot/cleanup-race-cluster.test.ts',
  // 'tests/foundation/snapshot/commit-throttle.test.ts',
  // 'tests/foundation/snapshot/consecutive-failures-singleton.test.ts',
  // phase 86 (SHA bdd329e3): createPendingWatcher 加 createWatcher
  // factory dep + task.test.ts 注入 mock watcher 同步派发 add-event，消除
  // OS-bound chokidar event 5000ms 超风险。task.test.ts 改归 fast project。
  // 注释保留作历史 + 回滚锚。
  // 'tests/core/task.test.ts',
  'tests/foundation/spawn-defaults.test.ts',
  'tests/foundation/misc-invariants.test.ts',
  'tests/watchdog/shutdown-invariants.test.ts',
  'tests/watchdog/watchdog-pid-corrupt.test.ts',
  // phase 288 Step C sync: 48 entries added per find -name '*.test.ts' -exec grep 'vi.mock(' {} \;
  'tests/assembly/invariants.test.ts',
  'tests/assembly/assemble.test.ts',
  'tests/cli/audit-query-zero-result-hint.test.ts',
  'tests/cli/claw-send-status-hint.test.ts',
  'tests/cli/commands/claw-status.test.ts',
  'tests/cli/commands/claw-trace-numbering.test.ts',
  'tests/cli/cross-cli-id-consistency.test.ts',
  'tests/cli/init-probe.test.ts',
  'tests/cli/steps-hint-invariant.test.ts',
  'tests/cli/stop-orphan-cleanup-audit.test.ts',
  'tests/cli/stop-orphan-watchdog-sweep.test.ts',
  'tests/cli/watchdog.test.ts',
  'tests/core/contract_manager_llm.test.ts',
  'tests/core/subagent/agent-tool-call-input-audit.test.ts',
  // phase 1858 (SA-D3/D5/D7/G): subagent 结算/捕获协议/降级证据 vi.mock 补登记（phase 316 invariant）
  'tests/core/subagent/agent-completeness-settlement.test.ts',
  'tests/core/subagent/capture-protocol.test.ts',
  'tests/core/subagent/run-capture-isolation.test.ts',
  'tests/core/subagent/run-degraded-outcome.test.ts',
  'tests/core/agent-executor/max-tokens-orphan-drop-passthrough.test.ts',
  'tests/daemon/idempotent-signal-handlers.test.ts',
  'tests/daemon/startup-check-delivery.test.ts',  // phase 1794 Step B: vi.mock startup-check/messaging（补登记，phase 316 invariant）
  'tests/daemon/daemon-loop-fatal-budget.test.ts',  // phase 1875 Step B: vi.mock daemon/constants（缩 fatal 退避常量；补登记，phase 316 invariant）
  'tests/foundation/async-task-system/cancel-notification-failure.test.ts',  // phase 1806 Step B: vi.mock result-delivery（补登记，phase 316 invariant）
  'tests/foundation/audit/fallback-drop-observability.test.ts',
  'tests/foundation/audit/multi-file-concurrent-write.test.ts',
  'tests/watchdog/audit-wired-in-cli.test.ts',
  'tests/watchdog/ensure-directory-authority.test.ts',  // phase 1203 Step C: 原 ensure-singleton-lock 迁为目录 authority
  'tests/watchdog/spawn-process-output.test.ts',  // phase 2153 Step B1: vi.mock spawnDetached + owner inspection
  'tests/watchdog/watchdog-lifecycle-ownership.test.ts',  // phase 1203 Step B: vi.mock claw-instance-paths/config-load/timers/process-manager factories
  'tests/watchdog/foreign-workspace-fail-loud.test.ts',
  'tests/watchdog/orphan-sweep.test.ts',
  'tests/watchdog/orphan-inspection.test.ts',  // phase 2200: vi.mock spawn must not share fast module state
  'tests/watchdog/watchdog-claws-dir-list-failed-audit.test.ts',
  'tests/watchdog/watchdog-claws-supervision-recovery.test.ts',
  'tests/watchdog/watchdog-cli-stop-pid-missing.test.ts',
  'tests/watchdog/owned-disposition.test.ts',  // phase 2280 B08: vi.mock claw-identity/watchdog-pid for owner-record disposition
  'tests/cli/process-run-intent.test.ts',  // phase 2280 C02: vi.mock claw-identity/topology/process-manager intent wiring
  'tests/cli/claw-router-root-config.test.ts',  // phase 1301 Step C: vi.mock claw/stop/ps/ensure/pid/audit factories
  // phase 1895 Step H: EventLoop 驱动迁移补登记——11 文件 vi.mock event-loop/constants
  // （缩 UNKNOWN_ERROR/INTERRUPT/CONTEXT_TRIM 退避常量；补登记，phase 316 invariant 抓漂移）
  'tests/core/runtime-audit-events.test.ts',
  'tests/core/runtime-draininbox.test.ts',
  'tests/core/runtime-retry-outbox-interrupt.test.ts',
  'tests/core/runtime-signal-audit.test.ts',
  'tests/core/runtime/processbatch-orchestrator.test.ts',
  'tests/core/runtime/reactive-trim-retry.test.ts',
  'tests/core/runtime/read-state-step-boundary.test.ts',
  'tests/core/runtime/repair-invariants.test.ts',
  'tests/core/runtime/runtime-mark-crashed.test.ts',
  'tests/core/runtime/trace-id-cascade.test.ts',
  'tests/core/runtime/turn-interrupt-commit.test.ts',
  'tests/helpers/wait-for-file-polling.test.ts',
];

/**
 * phase 1231: vi.doMock + vi.resetModules file 列表 (2 file)
 * 注: writer-fallback.test.ts 同时也在 VI_MOCK_FILES 中 (含 vi.mock + vi.doMock)
 *    归 isolated project 无影响 (ISOLATED_FILES 数组展开后重复 include  harmless)
 */
const VI_DOMOCK_FILES = [
  'tests/foundation/audit/writer-fallback.test.ts',
];

/**
 * phase 1346: VI_GLOBALS_FILES list 全清空 — all files import vi explicitly from 'vitest'
 * phase 1231 立此 list 的原因 (vi.* without import) 已不存在 / 该 list 现 obsolete
 * 5 file 全移 fast project: watchdog-utils + dialog + submit_subtask_tool + tool-executor-ctx-prototype + (phase 1344) process-exec
 */
const VI_GLOBALS_FILES: string[] = [];

/**
 * phase 2217 Step G: verified real-IO workloads that retain fast's shared-worker
 * semantics but run in the low-concurrency resource group. This is an explicit
 * migration list, not a claim that every other filesystem test is lightweight.
 */
const RESOURCE_FILES = [
  'tests/utils/resource-retention.test.ts',
  'tests/cli/program-top-level-help-claw-term.test.ts',
  'tests/cli/dispatch-skill-command.test.ts',
  'tests/cli/skill-install-version.test.ts',
  'tests/foundation/skill-system/skill-version-state.test.ts',
  'tests/foundation/skill-system/skill-history.test.ts',
  'tests/foundation/skill-system/skill-basis-required.test.ts',
];

/**
 * phase 1006 Step B: OS-integration tests that need real process/spawn/ps/pgrep.
 * These run in a dedicated vitest project with isolate:true and limited concurrency.
 */
const INTEGRATION_PROCESS_FILES = [
  // Phase 2321 Step D: real built CLI subprocess queries durable response evidence.
  'tests/cli/audit-query-response-evidence.test.ts',
  // Phase 2322: real built ESM/CJS tokenizer demand loading and private asset failures.
  'tests/foundation/llm-provider/tokenizer-distribution.test.ts',
  // Phase 2312: real Node compilation cache and independent process state.
  'tests/utils/node-compile-cache.integration.test.ts',
  'tests/core/memory/task-completion-owner.test.ts',
  'tests/assembly/memory-completion-wiring.test.ts',
  'tests/core/memory/cancel-admission.integration.test.ts', // real SubAgent process-identity claim
  // Phase 2287 Step B: independent Node consumption of the complete cleanup snapshot.
  'tests/utils/external-global-setup.integration.test.ts',
  // Phase 2284 Step G: real Assembly/SubAgent/CommandTool plus isolated dist/cli.js subprocesses.
  'tests/integration/subagent-inherited-access.test.ts',
  // Phase 2289 Step D: real async result delivery and disk recovery slices.
  'tests/integration/subagent-result-delivery.test.ts',
  // Phase 2296 Step L: production ATS completion/delivery in fresh Node processes.
  'tests/integration/ats-unified-delivery.test.ts',
  // Phase 2302 Step C: real owner process consumes a cross-process stop request.
  'tests/integration/subagent-stop-request.test.ts',
  // Phase 2302 Step F: real ATS/SubAgent/completion/packet/inbox multi-process composition.
  'tests/integration/restart-cancel-delivery.test.ts',
  'tests/utils/resource-retention.integration.test.ts',
  'tests/foundation/command-tool/agent-invocation.test.ts',
  'tests/cli/agent-invocation.test.ts',
  'tests/cli/launcher-motion-access.test.ts',
  'tests/cli/workspace-motion-access.test.ts',
  'tests/cli/watchdog-motion-access.test.ts',
  'tests/utils/child-process.test.ts',
  // phase 1011: root file is not matched by **/*.test.ts
  'tests/foundation/process-exec.test.ts',
  'tests/foundation/process-exec/**/*.test.ts',
  'tests/foundation/process/**/*.test.ts',
  'tests/foundation/process-manager/*spawn*.test.ts',
  'tests/foundation/process-manager/ready-spawn*.test.ts',
  'tests/cli/daemon.test.ts',
  'tests/cli/already-running-sentinel.test.ts',
  'tests/core/async-task-system/migrated-exec.test.ts',
  // Phase 2136 Step B: real ContractSystem host-script success/failure/unsupported
  'tests/core/contract/verification-execution-host-script.integration.test.ts',
  // phase 1069: real exec timeout integration test
  'tests/foundation/command-tool/exec-timeout.integration.test.ts',
  // phase 1203 Step D: real child watchdog ownership race
  'tests/watchdog/watchdog-ownership-process-race.test.ts',
  // Phase 2153 Step B1: real detached child raw stdout/stderr + uncaught crash
  'tests/watchdog/watchdog-process-output.integration.test.ts',
  // Phase 1931 Step B/C: real child skill install race（同名/混合来源确定性竞争）
  'tests/cli/skill-install-process-race.test.ts',
  // Phase 2071 Step C: real ConfigStore holder exit/reclaim and persisted evidence
  'tests/foundation/config-store/lock-process-observation.integration.test.ts',
  // Phase 2081 Step C: real legacy SkillSystem holder exit/reclaim and evidence
  'tests/foundation/skill-system/state-lock.integration.test.ts',
  // Phase 2336 Step F-2b: current legacy write protocol is fenced in a fresh process.
  'tests/foundation/skill-system/write-fence-process.test.ts',
  // Phase 2336 Step F-4: real built Commander against a caller-specified isolated pool.
  'tests/cli/skill-pool-migrate-command.test.ts',
  // Phase 2089 Step B/C: real legacy Messaging holder exit/reclaim and evidence
  'tests/foundation/messaging/claim-observation.integration.test.ts',
  'tests/foundation/messaging/claim-reference.integration.test.ts',
  // Phase 2116 Step C: real directory-import capture, live rejection and exit recovery
  'tests/cli/claw-import-process-reference.integration.test.ts',
  'tests/cli/config-repair-missing-credentials.integration.test.ts',
  // Phase 2226 Step C: real repair CLI/session identity and terminal-state evidence.
  'tests/cli/config-repair-session.integration.test.ts',
  // Phase 2226 Step E: real precommit refusal/timeout chains through Commander.
  'tests/cli/config-repair-precommit.integration.test.ts',
  // Phase 2226 Step F: real save/notify/apply/publish reconciliation with Motion.
  'tests/cli/config-repair-propagation.integration.test.ts',
  // Phase 2237 Step G: real saved-config notification persistence fault boundaries.
  'tests/cli/commands/config-reload-notify-persistence.test.ts',
  // Phase 2226 Step D: real provider replace interruption and stale-lock recovery.
  'tests/core/llm-configuration/provider-replace-interruption.integration.test.ts',
  // Phase 2223 Step C: real Vitest resolution of every project's final worker cap.
  'tests/utils/vitest-worker-cap.integration.test.ts',
  // Phase 2223 Step D: real cost samples must report resolved project worker facts.
  'tests/utils/test-cost-workers.integration.test.ts',
  // Phase 2280 D03: real dual-workspace owner disposition with fixture sentinels.
  // Runs only in the dedicated CI isolation job (CHESTNUT_ISOLATION_JOB).
  'tests/cli/process-workspace-isolation.integration.test.ts',
  // Phase 2280 E07: real Watchdog/PM recovery combinations (same isolation job).
  'tests/watchdog/process-owner-recovery.integration.test.ts',
  // Phase 2279 D2: real Node verify CLI over synthetic acceptance evidence; no product processes.
  'tests/design/process-termination-acceptance.integration.test.ts',
];

/**
 * phase 1006 Step B: OS-integration tests that need real sockets/watcher/file events.
 */
const INTEGRATION_IO_FILES = [
  // Phase 2332 Step C: real configuration/SDK/L2/StepExecutor evidence IO.
  'tests/integration/llm-call-defaults-completion.test.ts',
  // Phase 2321 Step H: real SDK/durable recovery/fallback/Assembly evidence IO.
  'tests/foundation/llm-provider/response-evidence-protocols.test.ts',
  'tests/integration/llm-response-evidence-recovery.test.ts',
  'tests/integration/llm-response-evidence-fallback.test.ts',
  'tests/assembly/llm-response-evidence.integration.test.ts',
  // Phase 2321 Step D: real Orchestrator/factory/SDK/event sink/AuditWriter to disk.
  'tests/integration/llm-response-evidence.test.ts',
  'tests/core/async-task-system/completion-owner-retry.test.ts',
  'tests/core/async-task-system/production-completion-lifecycle.test.ts',
  // Phase 2296 Step L: A01-A25 matrix over real FS, Messaging and ATS owners.
  'tests/core/async-task-system/unified-delivery-matrix.test.ts',
  // Phase 2284 Step F1: real execution records, checkpoint resume and crash boundaries.
  'tests/core/async-task-system/execution-context-blocked.test.ts',
  // Phase 2284 Step E: real two-claw broadcast search and borrowed-grant rejection.
  'tests/core/claw-topology/inherited-broadcast.test.ts',
  // Phase 2284 Step C: durable access-admission evidence and write-failure barriers.
  'tests/core/subagent/inherited-access.test.ts',
  // Phase 2257 Step L: real owner/coordinator chains, disk artifacts and daemon watcher.
  'tests/assembly/shutdown-composition.integration.test.ts',
  'tests/daemon/shutdown-composition.integration.test.ts',
  // phase 1011: real watcher files
  'tests/daemon/daemon-loop.test.ts',
  'tests/foundation/file-watcher/fallback-escalation.test.ts',
  'tests/foundation/stream-reader.test.ts',
  'tests/foundation/stream-reader-robustness.test.ts',
  'tests/e2e/chat-viewport-subscribe.test.ts',
  'tests/e2e/chat-viewport-regression.test.ts',
  'tests/e2e/chat-viewport-regression-slow.test.ts',
  'tests/e2e/contract-motion-full-chain.test.ts',
  'tests/foundation/process-manager/ready.test.ts',
  // socket
  'tests/foundation/transport.test.ts',
  // watcher / symlink
  'tests/foundation/file-watcher*.test.ts',
  'tests/foundation/file-watcher/**/*.test.ts',
  'tests/foundation/fs/exdev-fallback.test.ts',
  'tests/foundation/fs/node-fs-symlink*.test.ts',
  // Phase 2337 Step D: contract tests binding the VersionStore double to the real VersionStore.
  'tests/integration/skill-system-version-store-contract.test.ts',
  // Phase 2337 Step E: real recovery proves first-write, idempotent replay and receipt wiring.
  'tests/integration/skill-system-domain-recovery.test.ts',
  // Phase 2337 Step E: real edit/import, independent-domain concurrency and legacy ID boundaries.
  'tests/integration/skill-system-domain-write.test.ts',
  // Phase 2337 Step E: real baseline bytes and baselines_ready re-entry preserve the frozen head.
  'tests/integration/skill-system-domain-migration.test.ts',
  // Phase 2337 Step E: real cutover proves domain reads and legacy archive/raw/token exports.
  'tests/integration/skill-system-domain-cutover.test.ts',
  // Phase 2337 Step E: real legacy/archive/domain references and legacy summaries use the legacy protocol.
  'tests/integration/skill-system-legacy-protocol.test.ts',
  // Phase 2340 Step B: real VersionStore skill pool wiring.
  'tests/integration/skill-system-skill-pool.test.ts',
  // Phase 2340 Step C: real VersionStore edit lifecycle.
  'tests/integration/skill-system-skill-pool-edit.test.ts',
];

/**
 * phase 1006 Step C: recursive vitest spawn integration test — manual/CI preflight only.
 */
const INFRA_FILES = [
  'tests/utils/run-root-teardown-integration.test.ts',
  // phase 1988: 真实 timer + 握手窗敏感；fast isolate:false 全量并发下 N=3 flake；
  // 归 infra（isolate + maxWorkers:1 + 60s）隔离负载。
  'tests/foundation/llm-orchestrator/stream-idle-probe.test.ts',
];

/**
 * phase 1880 Step B: tsc-API 编译族（TS compiler API 编译全仓模块图的 arch 测试）
 * 这些 file 单测即 1.6s–10s CPU 密集固定成本（ts.createProgram 族）；混跑 fast
 * project（isolate:false + 全量高并发）时并行装载放大编译成本、超 15s 预算
 * （l2_process_manager.md §9 #1–#4 登记 flaky：N=3 + N=1×3，隔离复跑全绿）。
 * 归专用 arch-compile project（isolate:true + maxWorkers:2 + testTimeout 60s）
 * 与其余测试负载隔离；仍在默认运行面（test:run / test:diff / test:preflight）。
 * 维护: 新增经 TS compiler API 编译全仓模块图的测试需加此列表
 * 判据: 测试内 import 'typescript' 并 ts.createProgram / ts.createSourceFile 编译面
 *   （grep: tests/ 下 `typescript|ts\\.createProgram`；eslint-config.invariant 为例外
 *    登记——同族重负载观察随族迁移，防回 fast 混跑）
 */
const ARCH_COMPILE_FILES = [
  'tests/foundation/arch/process-manager-failure-surface.test.ts',
  'tests/foundation/arch/eslint-config.invariant.test.ts',
  'tests/foundation/arch/messaging-message-direction-surface.test.ts',
  'tests/foundation/arch/messaging-message-kind-surface.test.ts',
  'tests/foundation/arch/llm-provider-capability-surface.test.ts',
  'tests/foundation/arch/llm-complete-candidate-surface.test.ts',
  // Phase 2279 Step B: self-compiling neutral step surface (rejects bare PID/owner inputs).
  'tests/foundation/arch/termination-step-boundary.test.ts',
  // Phase 2335 Step C: archive read facade rejects all write capabilities at compile time.
  'tests/foundation/arch/version-store-archive-surface.test.ts',
];

/**
 * phase 2133: tests that replace process-global stdout/stderr.write.
 * fast shares workers with isolate:false, so these files must run with isolate:true.
 * Keep this list in sync with tests/design/invariants.test.ts's process-output audit.
 */
const PROCESS_OUTPUT_FILES = [
  // Phase 2321: response evidence tests capture the explicit stderr fallback.
  'tests/foundation/llm-provider/response-evidence.test.ts',
  'tests/foundation/llm-provider/response-evidence-sdk.test.ts',
  // Phase 2321 Step D: direct auditQueryCommand assertions replace stdout/stderr.
  'tests/cli/audit-query-response-evidence.direct.test.ts',
  'tests/cli-protocol/claw-command-catalog.test.ts',
  'tests/cli/clawspace-command-root-config.test.ts',
  'tests/cli/commands/claw-ls.test.ts',
  'tests/cli/commands/claw-read.test.ts',
  'tests/cli/contract-cancel.test.ts',
  'tests/cli/dispatch-skill-list.test.ts',
  'tests/cli/skill-edit.test.ts',
  'tests/cli/skill-install-scope.test.ts',
  'tests/cli/skill-list.test.ts',
  'tests/core/agent-executor/step-event-sink.test.ts',
  'tests/core/contract/cancellation-delivery.test.ts',
  'tests/core/contract/verification-invariants.test.ts',
  'tests/core/evolution-system/legacy-read-failure.test.ts',
  'tests/core/evolution-system/retro-skill-edit-flow.test.ts',
  'tests/core/step-executor/llm-stream-collector-invariants.test.ts',
  'tests/core/subagent/agent-degraded-evidence.test.ts',
  'tests/core/subagent/lifecycle-sink-equivalence.test.ts',
  'tests/foundation/audit/reader-invariants.test.ts',
  'tests/foundation/audit/reader.test.ts',
  'tests/foundation/dialog-store/lookup.test.ts',
  'tests/foundation/messaging/notify-claw.test.ts',
  'tests/foundation/snapshot/git-output-channels.test.ts',
];

const ISOLATED_FILES = [...new Set([
  ...VI_MOCK_FILES,
  ...VI_DOMOCK_FILES,
  ...VI_GLOBALS_FILES,
  ...PROCESS_OUTPUT_FILES,
])];

export default defineConfig({
  /**
   * phase 1367: cacheDir 落 worktree-local
   * 默认 'node_modules/.vite' 跨 worktree 共享 (node_modules symlink to bare repo)
   * → 多 worktree 并行跑 vitest 时 results.json / transform cache race / ordering 错乱
   * 落 worktree CWD 后每 worktree 独立 / .gitignore 加 .vitest-cache/
   */
  cacheDir: '.vitest-cache',
  esbuild: {
    target: 'es2022', // phase 1218 γ kept / phase 1231 待评估是否 revert
  },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['.config/vitest-setup.ts'],
    // phase 245: ensure dist/cli.js exists before CLI smoke tests spawn it as a subprocess.
    globalSetup: ['.config/vitest-global-setup.ts'],
    // phase 22: clawspace 副本（.chestnut/claws/*/clawspace/.../tests/**）
    // 被 vitest 当 CLI filter 收集进 runner，因路径深度差 import 失败、
    // 触发 hook 超时。leading `**/` 让 exclude 在任意路径深度匹配 `.chestnut`
    // 节、与 project-level exclude 双保险。
    exclude: ['**/.chestnut/**', '**/node_modules/**', '**/dist/**'],
    // phase 781: force worker teardown，防孤儿 vitest 进程。
    // phase 1897: vitest 4 将 teardownTimeout 收为根级选项（NonProjectOptions，项目级
    // 不再生效）→ 6 处项目级值（5×5000 + infra 10000）归并根级单值 10000（用户拍定：
    // 保 infra 显式值；该项是强制 teardown 前的等待上限，放宽仅意味着孤儿清理最坏多等
    // 5s，不会误杀正常清理）。
    teardownTimeout: 10000,
    // phase 1897: vitest 4 调度模型——同 sequence.groupOrder 的项目同组并行、组间按
    // groupOrder 从小到大串行；同组项目必须同 maxWorkers（v4 硬校验）。phase 2215 将
    // fast 与 isolated/真实 IO 分层：0=fast（至多 4）、1=低并发组（至多 2）、2=infra。
    projects: [
      {
        plugins: [workerCapPlugin(FAST_WORKER_CAP)],
        test: {
          name: 'fast',
          setupFiles: ['.config/vitest-child-cache.ts'],
          sequence: { groupOrder: 0 },
          globals: true,
          environment: 'node',
          include: ['tests/**/*.test.ts'],
          exclude: [
            ...ISOLATED_FILES,
            ...RESOURCE_FILES,
            ...INTEGRATION_PROCESS_FILES,
            ...INTEGRATION_IO_FILES,
            ...INFRA_FILES,
            ...ARCH_COMPILE_FILES, // phase 1880: tsc-API 编译族归 arch-compile project
            '**/.chestnut/**',
            '**/node_modules/**',
            '**/dist/**',
          ],
          pool: 'threads',
          maxWorkers: fastMaxWorkers,
          isolate: false,
          testTimeout: 15000,
          hookTimeout: 10000,
          maxConcurrency: 20, // phase 300: lift default 5 → 20 for describe.concurrent blocks
        },
      },
      {
        plugins: [workerCapPlugin(RESOURCE_WORKER_CAP)],
        test: {
          name: 'resource',
          setupFiles: ['.config/vitest-child-cache.ts'],
          sequence: { groupOrder: 1 },
          globals: true,
          environment: 'node',
          include: RESOURCE_FILES,
          exclude: ['**/.chestnut/**', '**/node_modules/**', '**/dist/**'],
          pool: 'threads',
          maxWorkers: resourceMaxWorkers,
          isolate: false,
          testTimeout: 15000,
          hookTimeout: 10000,
        },
      },
      {
        plugins: [workerCapPlugin(RESOURCE_WORKER_CAP)],
        test: {
          // phase 1880 Step B: tsc-API 编译族专用 project——编译是 CPU 密集固定成本，
          // isolate + 低并发（2 worker）使其不与其余测试争 worker；60s 预算 =
          // 隔离峰值（~5.5s 实测 / 登记观察 ~10s）的 6-10×，防并行装载再超时。
          name: 'arch-compile',
          setupFiles: ['.config/vitest-child-cache.ts'],
          sequence: { groupOrder: 1 },
          globals: true,
          environment: 'node',
          include: ARCH_COMPILE_FILES,
          exclude: ['**/.chestnut/**', '**/node_modules/**', '**/dist/**'],
          pool: 'threads',
          maxWorkers: resourceMaxWorkers,
          isolate: true,
          testTimeout: 60000,
          hookTimeout: 15000,
        },
      },
      {
        plugins: [workerCapPlugin(RESOURCE_WORKER_CAP)],
        test: {
          name: 'isolated',
          setupFiles: ['.config/vitest-child-cache.ts'],
          sequence: { groupOrder: 1 },
          globals: true,
          environment: 'node',
          include: ISOLATED_FILES,
          exclude: [
            '**/.chestnut/**',
            '**/node_modules/**',
            '**/dist/**',
            // phase 375: daemon-entry shim 已抽至 daemon-handlers.ts；原 daemon-entry.test.ts
            // 随之 rename 为 daemon-handlers.test.ts 并移出 exclude（新测试不再拉 assembly graph，
            // wall <2s）。保留 already-running-sentinel 在 fast project 运行。
            'tests/cli/already-running-sentinel.test.ts',
          ],
          pool: 'threads',
          maxWorkers: resourceMaxWorkers,
          isolate: true,
          testTimeout: 15000,
          hookTimeout: 10000,
        },
      },
      {
        plugins: [workerCapPlugin(RESOURCE_WORKER_CAP)],
        test: {
          name: 'integration-process',
          setupFiles: ['.config/vitest-child-cache.ts'],
          sequence: { groupOrder: 1 },
          globals: true,
          environment: 'node',
          include: INTEGRATION_PROCESS_FILES,
          exclude: ['**/.chestnut/**', '**/node_modules/**', '**/dist/**'],
          pool: 'threads',
          maxWorkers: resourceMaxWorkers,
          isolate: true,
          testTimeout: 30000,
          hookTimeout: 15000,
        },
      },
      {
        plugins: [workerCapPlugin(RESOURCE_WORKER_CAP)],
        test: {
          name: 'integration-io',
          setupFiles: ['.config/vitest-child-cache.ts'],
          sequence: { groupOrder: 1 },
          globals: true,
          environment: 'node',
          include: INTEGRATION_IO_FILES,
          exclude: ['**/.chestnut/**', '**/node_modules/**', '**/dist/**'],
          pool: 'threads',
          maxWorkers: resourceMaxWorkers,
          isolate: true,
          testTimeout: 15000,
          hookTimeout: 10000,
        },
      },
      {
        plugins: [workerCapPlugin(INFRA_WORKER_CAP)],
        test: {
          name: 'infra',
          setupFiles: ['.config/vitest-child-cache.ts'],
          sequence: { groupOrder: 2 },
          globals: true,
          environment: 'node',
          include: INFRA_FILES,
          exclude: ['**/.chestnut/**', '**/node_modules/**', '**/dist/**'],
          pool: 'threads',
          maxWorkers: infraMaxWorkers,
          isolate: true,
          testTimeout: 60000,
          hookTimeout: 30000,
        },
      },
    ],
    // phase 1223: server.deps.inline ['chokidar'] reverted - 实测 transform 3x 反优化
    // chokidar 是 native+JS heavy package / inline 强制每 worker re-bundle / 不复用 cached require
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      exclude: [
        'node_modules/',
        'dist/',
        'tests/',
        '**/*.d.ts',
        '**/*.config.ts'
      ]
    }
  },
});

// phase 1006: export project file lists for invariant tests
export {
  INTEGRATION_PROCESS_FILES,
  INTEGRATION_IO_FILES,
  INFRA_FILES,
  RESOURCE_FILES,
  ARCH_COMPILE_FILES,
  ISOLATED_FILES,
  PROCESS_OUTPUT_FILES,
};
