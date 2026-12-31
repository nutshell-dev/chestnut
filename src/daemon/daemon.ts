/**
 * @module L6.Daemon
 * @layer L6 进程边界（Daemon 后台进程入口）
 * @depends L1.FileSystem, L2.AuditLog, L4.ContractSystem
 * @consumers L6.CLI（spawn）
 * @contract design/modules/l6_daemon.md
 *
 * Daemon 主入口 — 启动 Runtime 并保持运行至 SIGTERM。
 */

import { sha256ShortHex } from '../foundation/node-utils/index.js';
import { formatErr } from '../foundation/node-utils/index.js';
import type { RootConfigAdmin, RootConfigReader } from '../assembly/index.js';
import {
  snapshotLLMConfig,
  LLMConfigIdentityMismatchError,
} from '../core/llm-configuration/index.js';
import type { ClawGlobalConfig } from '../assembly/index.js';
import { getDaemonChestnutRoot, getDaemonClawDir, getDaemonNamedSubrootDir, getDaemonClawConfigPath } from './instance-root.js';
import {
  createInternalSystemMotionAccess,
  resolveClawDaemonDir,
  MOTION_CLAW_ID,
} from '../core/claw-topology/index.js';

import { startDaemonLoop } from './daemon-loop.js';
import { createShutdownCoordinator, type ShutdownBudget } from './shutdown.js';
import { createSystemAudit, type AuditLog, AUDIT_FILE } from '../foundation/audit/index.js';
import { summarizeLastExit } from './last-exit-summary.js';
import { makeClawId } from '../foundation/claw-identity/index.js';
import { captureCurrentProcessRef, subscribeHostExit, subscribeHostFatalErrors } from '../foundation/process-exec/index.js';
import { createInboxReader } from '../foundation/messaging/index.js';
import type { FileSystem } from '../foundation/fs/index.js';
import {
  createInterruptTargetStore,
  type InterruptTargetStore,
} from './interrupt-target.js';
import { createInterruptDelivery } from './interrupt-delivery.js';

import { DAEMON_AUDIT_EVENTS } from './audit-events.js';
import {
  DAEMON_CRASH_SHUTDOWN_DEADLINE_MS,
  DAEMON_SHUTDOWN_DEADLINE_MS,
  EXPECTED_LLM_IDENTITY_ENV,
} from './constants.js';
import { encodeMotionLLMReadyFact, createMotionLLMReadyFactPublisher } from './llm-ready-fact.js';
import { createDaemonSpawnOptions } from './spawn-options.js';
import { readDaemonHeartbeat } from './heartbeat-fact.js';
import { createDaemonTurnStateStore } from './turn-state.js';
import { CLAW_SPEC_FILE } from '../foundation/claw-identity/index.js';
import { AssemblyConstructionError } from '../assembly/index.js';
import type { AssembleConfig, Instances } from '../assembly/index.js';
import { PROCESS_GENERATION_ENV } from '../foundation/process-manager/index.js';
import type {
  ChildAdmissionInput,
  DaemonDir,
  ProcessManager,
  registerChildArrival,
} from '../foundation/process-manager/index.js';
import { publishChildExit } from '../foundation/process-manager/index.js';

// phase 175: idempotent signal handler refs（mirror watchdog.ts:60-61 pattern、防 test re-entry 累 listener）
// phase 517 B2: handler 返 Promise（Node 忽略、但测试可 await 验 dispose + exit 时序）
let unsubscribeFatalErrors: (() => void) | null = null;
let unsubscribeHostExit: (() => void) | null = null;

/** Test-only: reset all 4 daemon signal handlers between tests (mirror watchdog `_resetShutdownGuard`) */
export function _resetDaemonSignalHandlers(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('_resetDaemonSignalHandlers is for tests only');
  }
  if (unsubscribeFatalErrors) { unsubscribeFatalErrors(); unsubscribeFatalErrors = null; }
  if (unsubscribeHostExit) { unsubscribeHostExit(); unsubscribeHostExit = null; }
}

interface DaemonCommandDeps {
  fsFactory: (baseDir: string) => FileSystem;
  rootConfig: Pick<RootConfigReader, 'loadGlobal' | 'loadClaw'> & Partial<Pick<
    RootConfigAdmin,
    'migrateLLMConfiguration' | 'migrateClawLegacyApiKeys' | 'migrateLegacyApiKeys'
  >>;
  // phase 386: inline anonymous type 替为 AssembleConfig (assembly/types.ts) —
  // ML#9 显式表达（不可消除耦合优先编译器检查）+ ML#1 单源真理（消 inline `any` 类型逃逸 + 类型字段重复）
  assemble: (config: AssembleConfig) => Promise<Instances>;
  /** phase 1873 Step F: 内层 graceful handler 就绪后 shim 让位（entry 注入；缺省无 shim）。 */
  shimStandDown?: () => void;
  /**
   * Phase 2280 E05: mandatory child admission. The daemon publishes its
   * immutable arrival before business assembly; a rejected or blocked arrival
   * exits before EventLoop/Runtime construction. This dependency is required so
   * no production entry can bypass the PM admission gate.
   */
  childAdmission: {
    readonly register: typeof registerChildArrival;
  };
  auditEvents: {
    /** 装配内部失败（Assembly owner）。 */
    assembleFailed: string;
    /** phase 1873 Step J: 装配后、进入驱动前的进程生命周期失败（Daemon owner，携 stage）。 */
    preRuntimeFailed: string;
    daemonStart: string;
    daemonCrash: string;
  };
}

/**
 * Phase 1926 Step C（start 验证身份绑定）：spawn 方声明的「已 probe 配置身份」
 * 与 daemon 启动实际读到的配置身份必须相等。不等 → typed invalidation
 * （LLMConfigIdentityMismatchError）——probe 后被改写的配置不得冒充已验证配置。
 * expected 缺省（watchdog 重启等无身份 spawn）不检查。
 */
export function verifyExpectedLLMIdentity(
  globalConfig: ClawGlobalConfig,
  expectedIdentity: string | undefined,
): void {
  if (!expectedIdentity) return;
  const actual = snapshotLLMConfig(globalConfig).operationalIdentity;
  if (actual !== expectedIdentity) {
    throw new LLMConfigIdentityMismatchError(expectedIdentity, actual);
  }
}

export function createDaemonCommand(deps: DaemonCommandDeps) {
  return async function daemonCommand(name: string): Promise<void> {
    const clawId = name;
    await deps.rootConfig.migrateLLMConfiguration?.();
    await deps.rootConfig.migrateLegacyApiKeys?.();
    const globalConfig = deps.rootConfig.loadGlobal();
    const isMotion = name === MOTION_CLAW_ID;

    // 配置
    const dir = isMotion ? getDaemonNamedSubrootDir(MOTION_CLAW_ID) : getDaemonClawDir(name);
    const daemonDir = resolveClawDaemonDir(getDaemonChestnutRoot(), 
      makeClawId(clawId),
      createInternalSystemMotionAccess('start'),
      'start',
    );
    const processGenerationId = process.env[PROCESS_GENERATION_ENV];

    // pre-assemble audit sink（phase189 §7.A3 清零；assemble 前的失败也需 audit）
    const preAssembleFs = deps.fsFactory(dir);
    const preAssembleAudit: AuditLog = createSystemAudit(preAssembleFs, dir);
    // 同一 store 注入 Assembly/EventLoop；启动 reconcile 由 Daemon 在驱动前显式执行。
    const turnState = createDaemonTurnStateStore({
      fs: preAssembleFs,
      clawId,
      daemonPid: process.pid,
    });

    // Phase 2280 E05: publish this child's immutable arrival before any business
    // assembly. The real entry always supplies this dependency; a rejected or
    // blocked arrival must not reach EventLoop/Runtime.
    const admissionIdentity = captureCurrentProcessRef();
    const admissionInput: ChildAdmissionInput = {
      generationId: processGenerationId,
      pid: process.pid,
      processRef: admissionIdentity.kind === 'captured' ? admissionIdentity.value : undefined,
    };
    const admission = await deps.childAdmission.register(
      { fs: preAssembleFs, audit: preAssembleAudit },
      daemonDir,
      admissionInput,
    );
    if (admission.kind !== 'registered') {
      try {
        preAssembleAudit.write(
          deps.auditEvents.preRuntimeFailed,
          'stage=child_admission',
          'phase=preconstruct',
          `result=${admission.kind}`,
          `detail_stage=${admission.stage}`,
          `evidence=${admission.evidenceId}`,
        );
      } catch (auditError) {
        console.error(`[daemon] child admission audit failed: ${formatErr(auditError)}`); // console: stderr is the last-resort channel before a pre-assembly abort.
      }
      preAssembleAudit.dispose?.();
      process.exit(1);
    }
    const childAdmission = admission;

    // Phase 1926 Step C：start 携带的已验证 LLM 配置身份复核（motion 专属协议；
    // 与下方 assemble 消费同一 globalConfig object，复核事实即装配事实）。
    if (isMotion) {
      try {
        verifyExpectedLLMIdentity(globalConfig, process.env[EXPECTED_LLM_IDENTITY_ENV]);
      } catch (e) {
        const reason = formatErr(e);
        preAssembleAudit.write(deps.auditEvents.preRuntimeFailed, 'stage=llm_identity', 'phase=preconstruct', `reason=${reason}`);
        preAssembleAudit.dispose?.();
        process.exit(1);
      }
    }

    // ProcessManager 由 Assembly 构造；daemon.ts 主要用 instances.processManager
    // 做 generation 激活与 shutdown retire。

    // phase 521 (review-round4 CLI M): loadClawConfig 包入 try 显式归类 module=claw_config
    // YAML parse error 改前 escape 到 shim 无 ASSEMBLE_FAILED granularity
    let clawConfig: ReturnType<DaemonCommandDeps['rootConfig']['loadClaw']> | null = null;
    if (!isMotion) {
      try {
        await deps.rootConfig.migrateClawLegacyApiKeys?.(getDaemonClawConfigPath(name));
        clawConfig = deps.rootConfig.loadClaw(getDaemonClawConfigPath(name));
      } catch (e) {
        const reason = formatErr(e);
        // phase 1873 Step J: 进程生命周期失败（Daemon owner），与装配内部失败可区分。
        preAssembleAudit.write(deps.auditEvents.preRuntimeFailed, 'stage=claw_config', 'phase=preconstruct', `reason=${reason}`);
        preAssembleAudit.dispose?.();
        process.exit(1);
      }
    }

    // Phase 2476 Step K: the daemon owns one store for the real agent dir. Assembly
    // invokes this factory with instances.auditWriter; a mocked/minimal assembly can
    // use the same fixed-audit factory below without replacing the instance.
    let interruptTargets: InterruptTargetStore | undefined;
    let driver: ReturnType<typeof startDaemonLoop> | null = null;
    const createInterruptTargets = (runtimeAudit: AuditLog): InterruptTargetStore => {
      if (interruptTargets) return interruptTargets;
      const generation = processGenerationId ?? 'unknown';
      const auditDecision = (
        type: string,
        traceId: string,
        stage: string,
        ...cols: (string | number)[]
      ): void => {
        try {
          runtimeAudit.write(
            type,
            `event_id=interrupt-${traceId}`,
            `trace_id=${traceId}`,
            `claw_id=${clawId}`,
            `generation=${generation}`,
            `stage=${stage}`,
            ...cols,
          );
        } catch { /* audit failure cannot replace an already durable close/input decision */ }
      };
      const wakeInterruptDelivery = (traceId: string, stage: string): void => {
        try {
          driver?.wakeInterruptDelivery();
        } catch (error) {
          auditDecision(
            DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
            traceId,
            stage,
            `error=${formatErr(error)}`,
          );
        }
      };
      const raw = createInterruptTargetStore({
        fs: preAssembleFs,
        clawId,
        onWarning: error => {
          try {
            runtimeAudit.write(
              DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN,
              'event_id=',
              'trace_id=',
              `claw_id=${clawId}`,
              `generation=${generation}`,
              'stage=store',
              `error=${formatErr(error)}`,
            );
          } catch { /* audit cannot replace the durable target decision */ }
        },
      });
      interruptTargets = {
        ...raw,
        close: async traceId => {
          const decision = await raw.close(traceId);
          const type = decision === 'ended'
            ? DAEMON_AUDIT_EVENTS.INTERRUPT_END
            : decision === 'accepted'
              ? DAEMON_AUDIT_EVENTS.INTERRUPT_ACCEPTED
              : DAEMON_AUDIT_EVENTS.INTERRUPT_UNKNOWN;
          auditDecision(
            type,
            traceId,
            'close',
            ...(decision === 'unknown' ? ['error=close decision unknown'] : []),
          );
          if (decision === 'accepted') wakeInterruptDelivery(traceId, 'close_delivery_wake');
          return decision;
        },
        inputsDone: async traceId => {
          await raw.inputsDone(traceId);
          auditDecision(DAEMON_AUDIT_EVENTS.INTERRUPT_INPUT, traceId, 'inputs_done');
          wakeInterruptDelivery(traceId, 'inputs_delivery_wake');
        },
      };
      return interruptTargets;
    };

    // Assembly 装配（Phase 1204 Step C：lifecycle lock 已删除，child 凭显式
    // generation identity 在 Assembly 成功后激活 generation。）
    let instances: Instances;
    try {
      // phase 1872 Step B: AssembleConfig 判别联合——claw 分支 clawConfig 必填。
      // loadClaw 数据缺失（文件不存在/未建）是运行期数据条件（非静态非法输入），
      // 保留原 assemble 运行时校验的失败面：同一 reason 文案 + 同一审计/退出路径。
      let assembleConfig: AssembleConfig;
      if (isMotion) {
        // Phase 1945 Step C：热重载成功后发布「已应用」LLM 身份的 capability（motion-only；
        // daemon own 事实 schema，Assembly 只绑定 PM/daemonDir）。generation env 缺失时
        // activation 先行失败，不构造（发布绑定必须与激活身份一致）。
        const createAppliedLLMIdentityPublisher = processGenerationId !== undefined
          ? (pm: ProcessManager, pmDaemonDir: DaemonDir) =>
              createMotionLLMReadyFactPublisher(pm, pmDaemonDir, {
                generationId: processGenerationId,
                pid: process.pid,
              })
          : undefined;
        assembleConfig = {
          identity: 'motion', // identity='motion' literal（行注释 allowlist）
          clawId: clawId,
          clawDir: dir,
          globalConfig,
          processGenerationId,
          turnState,
          createInterruptTargets,
          ...(createAppliedLLMIdentityPublisher !== undefined
            ? { createAppliedLLMIdentityPublisher }
            : {}),
          // Phase 1974 Step B：executor-supervisor cron job 的 daemon 协议 capability
          // （spawn 规格 + 心跳事实协议归 Daemon owner；Assembly 只绑定 PM/clawDir）。
          executorDaemonProtocol: {
            createSpawnOptions: createDaemonSpawnOptions,
            readHeartbeat: (agentDirFs) => {
              const hb = readDaemonHeartbeat(agentDirFs);
              if (hb.kind === 'ok') {
                return {
                  kind: 'ok' as const,
                  ts: hb.fact.ts,
                  pid: hb.fact.pid,
                  generationId: hb.fact.generation_id,
                  startTime: hb.fact.start_time,
                };
              }
              if (hb.kind === 'missing') return { kind: 'missing' as const };
              return { kind: 'corrupt' as const, reason: hb.error };
            },
          },
        };
      } else {
        if (!clawConfig) {
          throw new Error('clawConfig is required when identity=claw');
        }
        assembleConfig = {
          identity: 'claw',
          clawId: clawId,
          clawDir: dir,
          globalConfig,
          clawConfig,
          processGenerationId,
          turnState,
          createInterruptTargets,
        };
      }
      instances = await deps.assemble(assembleConfig);
    } catch (e) {
      const reason = formatErr(e);
      const columns: (string | number)[] = [
        'module=pre_assemble',
        'phase=preconstruct',
        `reason=${reason}`,
      ];
      if (e instanceof AssemblyConstructionError) {
        columns.push(`cause=${formatErr(e.cause)}`);
        try {
          // Do not await active cleanup: preserve a lossless snapshot before exit.
          columns.push(`cleanup=${JSON.stringify(e.cleanup.snapshot())}`);
        } catch (cleanupError) {
          console.error(`[daemon] assembly cleanup snapshot failed: ${formatErr(cleanupError)}`); // console: stderr preserves cleanup diagnostics on the terminal assembly-failure path.
          columns.push(`cleanup_snapshot_error=${formatErr(cleanupError)}`);
        }
      }
      try {
        preAssembleAudit.write(deps.auditEvents.assembleFailed, ...columns);
      } catch (auditError) {
        console.error(`[daemon] assemble failure audit failed: ${formatErr(auditError)}`); // console: stderr is the last-resort channel after the assemble-failure audit fails.
      }
      preAssembleAudit.dispose?.();  // phase 467 (review N3-L)
      process.exit(1);
    }

    const { runtime, snapshot, auditWriter, heartbeat, eventLoop } = instances;
    let shutdownExitClaimed = false;

    // Phase 1204 Step C（phase 1873 Step B：协议归 PM capability）：child 激活
    // generation——inspect/比对/stop-intent/ready/activate 由 PM 完成，Daemon 只消费 outcome。
    /**
     * phase 1873 Step D（daemon-post-assemble-failure-leaks-session）：获得 Instances
     * 后的任意启动失败统一收束——audit 留证 → dispose session（次生失败 audit）→
     * 收束 generation（retire）→ flush audit → exit(1)。不再裸 exit 弃置已装配资源。
     * 与 1872 C 装配期 rollback 不重叠：此处处理的是装配成功后（Instances 已提交）的失败。
     */
    const shutdownCoordinator = createShutdownCoordinator({
      instances,
      driver: () => driver,
      generation: processGenerationId ?? null,
      // Phase 2280 E05: the child publishes its own immutable exit input; it
      // never retires its live generation. The PM disposer retires after L1 gone.
      exit: async (snapshot) => {
        if (processGenerationId === undefined) return undefined;
        const exitIdentity = admissionIdentity.kind === 'captured'
          ? admissionIdentity
          : captureCurrentProcessRef();
        if (exitIdentity.kind !== 'captured') {
          return { kind: 'not_published', reason: 'identity_unavailable' };
        }
        const published = await publishChildExit(
          { fs: preAssembleFs, audit: preAssembleAudit },
          daemonDir,
          {
            generationId: processGenerationId,
            processRef: exitIdentity.value,
            cause: snapshot.firstCause,
            requestedAt: snapshot.requestedAt,
            unfinishedEvidenceIds: [...snapshot.pending],
          },
        );
        if (published.kind !== 'published') {
          auditWriter.write(
            deps.auditEvents.preRuntimeFailed,
            'stage=child_exit',
            `result=${published.kind}`,
            'detail_stage=exit_publish',
            `evidence=${published.evidenceId}`,
          );
        }
        return published;
      },
    });

    const shutdownAndExit = async (
      cause: string,
      budget: ShutdownBudget,
      exitCode: number,
    ): Promise<void> => {
      // Reentrant callers join and observe the same result; only the first retains
      // its pre-existing process exit policy.
      const ownsExit = !shutdownExitClaimed;
      if (ownsExit) shutdownExitClaimed = true;
      const shutdown = shutdownCoordinator.request(cause, budget);
      try {
        await shutdown.completion;
      } catch (error) {
        console.error(`[daemon] shutdown observation failed: ${formatErr(error)}`); // console: stderr is the last-resort channel when shutdown observation fails.
      } finally {
        if (ownsExit) process.exit(exitCode);
      }
    };

    const failAfterAssemble = async (
      where: { module: string; phase: string },
      e: unknown,
    ): Promise<void> => {
      shutdownCoordinator.recordFailure(`post_assemble:${where.module}`, e);
      try {
        auditWriter.write(deps.auditEvents.preRuntimeFailed, `stage=${where.module}`, `phase=${where.phase}`, `reason=${formatErr(e)}`);
      } catch (auditError) {
        shutdownCoordinator.recordFailure(`post_assemble_audit:${where.module}`, auditError);
        console.error(`[daemon] post-assemble failure audit failed: ${formatErr(auditError)}`); // console: stderr is the last-resort channel after the post-assemble audit fails.
      }
      await shutdownAndExit(
        `post_assemble_failure:${where.module}`,
        { kind: 'existing_unbounded' },
        1,
      );
    };

    // Phase 1927 Step C：motion 随 activation 发布 LLM 身份业务事实——本进程实际
    // 消费的配置身份（与上方 verifyExpectedLLMIdentity 同源：同一 globalConfig object）。
    // start 消费侧（ensureMotionLLMIdentity）在 ready 后读 exact generation 事实比对；
    // 旧 daemon/watchdog winner 无事实 → 消费侧 fail-closed。generation env 缺失时
    // activation 先行失败，此处不构造（fact 自称的 generation 必须是激活身份）。
    const motionBusinessFact = isMotion && processGenerationId !== undefined
      ? encodeMotionLLMReadyFact({
          generationId: processGenerationId,
          llmIdentity: snapshotLLMConfig(globalConfig).operationalIdentity,
          committedAt: new Date().toISOString(),
        })
      : undefined;

    let heartbeatIdentity: { generationId: string; startTime: string } | undefined;
    try {
      const identity = admissionIdentity;
      if (
        identity.kind === 'captured'
        && processGenerationId !== undefined
        && identity.target.startTime !== undefined
      ) {
        heartbeatIdentity = {
          generationId: processGenerationId,
          startTime: identity.target.startTime,
        };
      }
      if (identity.kind !== 'captured') {
        auditWriter.write(
          DAEMON_AUDIT_EVENTS.PROCESS_IDENTITY_UNKNOWN,
          `kind=${identity.kind}`,
          `reason=${identity.kind === 'unknown' ? identity.reason : 'process_gone'}`,
          `evidence=${JSON.stringify(identity.evidence)}`,
        );
      }
      const activationResult = await instances.processManager.activateChildGeneration(daemonDir, {
        generationId: processGenerationId,
        pid: process.pid,
        startTime: identity.kind === 'captured' ? identity.target.startTime : undefined,
        processRef: identity.kind === 'captured' ? identity.value : undefined,
        businessFact: motionBusinessFact,
        admission: {
          identityDigest: childAdmission.identityDigest,
          evidenceId: childAdmission.evidenceId,
        },
      });
      if (activationResult.kind !== 'activated') {
        throw new Error(activationResult.reason);
      }
    } catch (e) {
      // phase 2280 E05: exit publication happens in the shutdown coordinator; no live retire here.
      await failAfterAssemble({ module: 'generation_activation', phase: 'post_assemble' }, e);
      return;
    }

    // phase 1873 Step C: EventLoop 构造/初始化归 Assembly（instances.eventLoop 已就绪）；
    // daemon 只驱动（run/abort）。

    const auditAbsPath = preAssembleFs.resolve(AUDIT_FILE);
    const interruptionMessage = summarizeLastExit(
      preAssembleFs,
      auditAbsPath,
      (error) => auditWriter.write(
        DAEMON_AUDIT_EVENTS.LAST_EXIT_SUMMARY_READ_FAILED,
        `path=${auditAbsPath}`,
        `reason=${formatErr(error)}`,
      ),
    ) ?? undefined;

    try {
      await runtime.initialize({ interruptionMessage });
    } catch (e) {
      // 兜底：Runtime 侧若已精确 audit（如 inboxReader.init / sessionManager.save）此行幂等重复；
      // Runtime 侧漏网的失败由此行唯一覆盖，postmortem 信号"需补精确 audit"
      // phase 1873 Step D: dispose + retire 后再退出（不再裸 exit 弃置 session）。
      await failAfterAssemble({ module: 'runtime', phase: 'post_assemble_init' }, e);
      return;
    }

    // Phase 2135 Step B：activation + Runtime 初始化均成功后、驱动前收束上次 active。
    // 不在装配期写；旁路事实失败只审计，不阻断 daemon 启动。
    try {
      const previous = turnState.reconcileIdle();
      if (previous.kind === 'corrupt') {
        auditWriter.write(
          DAEMON_AUDIT_EVENTS.TURN_STATE_RECONCILE_DEGRADED,
          `reason=${previous.error}`,
        );
      }
    } catch (error) {
      try {
        auditWriter.write(
          DAEMON_AUDIT_EVENTS.TURN_STATE_RECONCILE_FAILED,
          `reason=${formatErr(error)}`,
        );
      } catch { /* silent: 启动继续；audit 自身失败不升级为 daemon 失败 */ }
    }

    // 清理残留心跳（上次 daemon 的遗留，重启后无需立即巡查）
    // phase 1804: Messaging owner capability —— daemon 不见目录/文件名/删除动作；
    // typed identity（解码 meta.type）替代 '_heartbeat_' 文件名 substring 判断。
    {
      const inboxMaintenance = createInboxReader(preAssembleFs, preAssembleAudit, dir);
      const cleanup = await inboxMaintenance.cleanupPendingByType('heartbeat');
      if (cleanup.kind === 'partial') {
        auditWriter.write(
          DAEMON_AUDIT_EVENTS.CLEANUP_HEARTBEAT_FAILED,
          `removed=${cleanup.removed}`,
          `reason=${cleanup.failures.map(f => f.error).join('; ')}`,
        );
      }
    }
    // phase 1873 Step E（daemon-audit-session-not-disposed）：preAssemble 审计职责段
    // 到此结束（业务已转入主 auditWriter）——成功路径同错误路径对称 dispose（flush）。
    preAssembleAudit.dispose?.();

    // daemon_start: 计算 AGENTS.md 的 sha256 前 6 位作为 system prompt 版本标识
    let promptHash = 'n/a';
    try {
      const agentsContent = preAssembleFs.readSync(CLAW_SPEC_FILE);
      promptHash = sha256ShortHex(agentsContent, 6);
    } catch { /* silent: AGENTS.md is optional, missing is expected */ }
    // phase 719: 'sha256:' algo prefix 不是 audit col key= prefix、forensic 解析无法 join、改 'prompt_hash=' key
    auditWriter.write(deps.auditEvents.daemonStart, `prompt_hash=sha256:${promptHash}`);
    // generation activation 已完成；legacy status/ready 不再由 daemon 写（Step E 删除 legacy 路径）。

    // daemon-start commit（不阻塞启动）
    snapshot.commit(`daemon-start ${new Date().toISOString()}`).then((result) => {
      if (!result.ok) {
        if (result.error.kind === 'uncategorized') {
          auditWriter.write(DAEMON_AUDIT_EVENTS.SNAPSHOT_COMMIT_UNCATEGORIZED, `context=daemon-start`, `exitCode=${result.error.exitCode}`);
        } else {
          auditWriter.write(DAEMON_AUDIT_EVENTS.SNAPSHOT_COMMIT_FAILED, `context=daemon-start`, `kind=${result.error.kind}`);
        }
      }
    }).catch((err: unknown) => {
      // 不可预期失败：audit 已在 snapshot 内写
      auditWriter.write(DAEMON_AUDIT_EVENTS.SNAPSHOT_COMMIT_FAILED, `context=daemon-start`, `reason=${formatErr(err)}`);
    });


    // 注册 uncaughtException / unhandledRejection 处理程序
    const writeCrash = (reason: unknown): void => {
      const msg = reason instanceof Error
        ? `${reason.message}\n${reason.stack ?? ''}`
        : String(reason);
      auditWriter.write(deps.auditEvents.daemonCrash, `error=${msg}`);
    };

    const targets = createInterruptTargets(auditWriter);
    const interruptDelivery = createInterruptDelivery({
      fs: preAssembleFs,
      clawId,
      audit: auditWriter,
      targets,
    });
    driver = startDaemonLoop({
      fsFactory: deps.fsFactory,
      eventLoop,
      agentDir: dir,
      clawId: clawId,
      label: isMotion ? '[motion daemon]' : '[daemon]',
      audit: auditWriter,
      turnState,
      interrupts: {
        targets,
        delivery: interruptDelivery,
        currentTarget: () => runtime.getCurrentTraceId(),
        ...(processGenerationId !== undefined ? { processGenerationId } : {}),
      },
      ...(heartbeatIdentity !== undefined ? { heartbeatIdentity } : {}),
      motion: isMotion ? { heartbeat: heartbeat ?? undefined } : undefined,
      // phase 1873 Step I: fatal 恢复预算耗尽 → 走既有 teardown 语义（gracefulShutdown
      // 的 dispose→retire 链）后退出，交 Watchdog 重启接管。
      onFatalExhausted: async () => {
        await shutdownAndExit('loop_fatal_exhausted', { kind: 'deadline', timeoutMs: DAEMON_CRASH_SHUTDOWN_DEADLINE_MS }, 1);
      },
    });

    // phase 175: idempotent install
    unsubscribeFatalErrors?.();
    const onUncaughtException = (err: Error): void | Promise<void> => {
      writeCrash(err);
      // phase 1124: crash 记录优先于 guard（独立 crash 均需留痕）
      return shutdownAndExit('uncaughtException', { kind: 'deadline', timeoutMs: DAEMON_CRASH_SHUTDOWN_DEADLINE_MS }, 1);
    };
    const onUnhandledRejection = (reason: unknown): void | Promise<void> => {
      writeCrash(reason);
      // phase 1124: crash 记录优先于 guard
      return shutdownAndExit('unhandledRejection', { kind: 'deadline', timeoutMs: DAEMON_CRASH_SHUTDOWN_DEADLINE_MS }, 1);
    };
    unsubscribeFatalErrors = subscribeHostFatalErrors({ onUncaughtException, onUnhandledRejection });
    // phase 1873 Step F: 内层 graceful handler 已就绪（含 dispose→retire→exit 链）——
    // shim 让位（移除自身监听 + dispose shimAudit）；此后未捕获错误走内层、不再被 harsh exit 截断。
    deps.shimStandDown?.();

    // shutdown (SIGTERM/SIGINT) — host signal ownership belongs to ProcessExec.
    const shutdown = async (signal: string): Promise<void> => {
      await shutdownAndExit(signal, { kind: 'deadline', timeoutMs: DAEMON_SHUTDOWN_DEADLINE_MS }, 0);
    };
    unsubscribeHostExit?.();
    try {
      unsubscribeHostExit = subscribeHostExit(
        (event) => shutdown(event.evidence.signal),
        (error, event) => {
          auditWriter.write(
            DAEMON_AUDIT_EVENTS.HOST_EXIT_NOTIFICATION_FAILED,
            `signal=${event.evidence.signal}`,
            `reason=${formatErr(error)}`,
          );
          return shutdown(`host-exit-notification-failed: ${formatErr(error)}`);
        },
      );
    } catch (error) {
      await failAfterAssemble({ module: 'host_exit_subscription', phase: 'post_assemble_init' }, error);
      return;
    }

    await driver.promise;
  };
}

