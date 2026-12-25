/**
 * @module L4.ContractSystem.Verification
 * Verification pipeline — thin orchestration layer over 4 sub-file clusters
 * (phase 1237: functional module sub-file split / DAG / 0 public API change)
 */

import { hostPath } from '../../foundation/fs/index.js';
import type { ContractYaml, VerificationResult, SubtaskId } from './types.js';
import type { ContractNotification } from './notification.js';
import { ToolError } from '../../foundation/tools/index.js';
import { formatErr, newUuid } from '../../foundation/node-utils/index.js';
import { DEFAULT_VERIFICATION_ATTEMPTS } from './constants.js';
import {
  emitContractCompleteOnCancelled,
  emitContractPassed,
  emitContractProgressCorrupted,
  emitContractSubtaskCompleted,
  emitContractUnexpectedAsyncThrow,
  emitContractVerificationBackgroundDone,
  emitContractVerificationBackgroundFailed,
  emitContractSubtaskResetToTodo,
  emitContractVerificationFailed,
  emitContractVerificationResetFailed,
  emitContractVerificationStarted,
  emitContractVerifierPassed,
  emitSubtaskForceAccepted,
  emitVerificationOutcomeLate,
} from './audit-emit.js';
import { buildVerificationOutcome } from './verification-outcome.js';


import { archiveAndEmit, completeSubtaskSync } from './verification-lifecycle.js';
import { writeVerificationInbox, writeForceAcceptInbox, writeVerificationError, writeVerificationUnavailable, safeNotify, recordVerificationSideEffectFailure } from './verification-notify.js';
import { formatRejectionFeedback } from './verification-format.js';
import type { VerificationContext, VerificationFailureContext } from './verification-types.js';
import type { ContractId } from './types.js';
import {
  verificationConfigMissingPromptFileFeedback,
  verificationConfigMissingScriptFileFeedback,
} from '../../templates/messages/index.js';
import { writeHostStderr } from '../../foundation/process-exec/index.js';


export type { VerificationContext } from './verification-types.js';

type VerificationConfig =
  | { subtask_id: string; type: 'script'; script_file?: string }
  | { subtask_id: string; type: 'llm'; prompt_file?: string };

/**
 * phase 19 Step B: dispatch via handler registry (OCP).
 * New verification type = new entry in VERIFICATION_HANDLERS, no source-code branch change.
 */
type VerificationHandlerArgs = {
  contractAbsDir: string;
  contractId: ContractId;
  subtaskId: SubtaskId;
  subtaskDesc: string;
  evidence: string;
  artifacts: string[];
  verificationAttemptId: string;
};

type VerificationHandler<T extends VerificationConfig['type']> = (
  ctx: VerificationContext,
  cfg: Extract<VerificationConfig, { type: T }>,
  args: VerificationHandlerArgs,
) => Promise<VerificationResult>;

const VERIFICATION_HANDLERS: { [T in VerificationConfig['type']]: VerificationHandler<T> } = {
  script: async (ctx, cfg, args) => {
    if (!cfg.script_file) {
      emitContractVerificationResetFailed(ctx.audit, {
        context: 'ContractSystem.runVerificationByType',
        message: 'verification config missing script_file',
      });
      return { passed: false, feedback: verificationConfigMissingScriptFileFeedback() };
    }
    return ctx.runScriptVerification(cfg.script_file, args.contractAbsDir);
  },
  llm: async (ctx, cfg, args) => {
    if (!cfg.prompt_file) {
      emitContractVerificationResetFailed(ctx.audit, {
        context: 'ContractSystem.runVerificationByType',
        message: 'verification config missing prompt_file',
      });
      return { passed: false, feedback: verificationConfigMissingPromptFileFeedback() };
    }
    return ctx.runLLMVerification(
      cfg.prompt_file,
      args.contractAbsDir,
      args.contractId,
      args.subtaskId,
      args.subtaskDesc,
      args.evidence,
      args.artifacts,
      args.verificationAttemptId,
    );
  },
};

async function runVerificationByType(
  ctx: VerificationContext,
  verificationConfig: VerificationConfig,
  contractAbsDir: string,
  contractId: ContractId,
  subtaskId: SubtaskId,
  subtaskDesc: string,
  evidence: string,
  artifacts: string[],
  verificationAttemptId: string,
): Promise<VerificationResult> {
  const handler = VERIFICATION_HANDLERS[verificationConfig.type] as VerificationHandler<typeof verificationConfig.type>;
  return handler(ctx, verificationConfig as Extract<VerificationConfig, { type: typeof verificationConfig.type }>, {
    contractAbsDir, contractId, subtaskId, subtaskDesc, evidence, artifacts, verificationAttemptId,
  });
}

type ApplyOutcome =
  | { allCompleted: boolean | 'unknown'; passed: boolean }
  | { kind: 'cancelled' }
  | { kind: 'missing_subtask' }
  | { kind: 'skipped' }
  | { kind: 'late' };

/**
 * phase 1829 Z4 补修：完成度是独立的已提交后事实——单独先行读取；读取失败显式
 * 'unknown' 并记录，不以默认 false 冒充未完成，也不被后续通知/audit 副作用改写。
 */
async function readCompletionFact(
  ctx: VerificationContext,
  contractId: ContractId,
  progress: Parameters<VerificationContext['checkAllSubtasksCompleted']>[1],
  context: string,
): Promise<{ value: boolean | 'unknown' }> {
  try {
    return { value: await ctx.checkAllSubtasksCompleted(contractId, progress) };
  } catch (completionErr) {
    recordVerificationSideEffectFailure(ctx, { context, error: formatErr(completionErr) });
    return { value: 'unknown' };
  }
}

async function isContractActive(ctx: VerificationContext, contractId: ContractId): Promise<boolean> {
  return ctx.isActiveContract(contractId);
}

async function applyVerificationOutcome(
  ctx: VerificationContext,
  contractId: ContractId,
  subtaskId: SubtaskId,
  subtaskDesc: string,
  result: VerificationResult,
  contractYaml: ContractYaml,
  verificationConfig: VerificationConfig,
  attemptId: string,
  at: string,
): Promise<ApplyOutcome> {
  // Phase 1136 Step C: lifecycle guard based on physical active hostPath.
  if (!(await isContractActive(ctx, contractId))) {
    emitContractVerificationResetFailed(
      ctx.audit,
      {
        contractId,
        subtaskId,
        context: 'applyVerificationOutcome',
        message: 'contract no longer active, skip verification outcome write',
      },
    );
    return { kind: 'skipped' };
  }

  const progress = await ctx.getProgress(contractId);
  if (!progress) {
    throw new ToolError(`Contract "${contractId}" progress unavailable: schema corruption`);
  }

  const subtask = progress.subtasks[subtaskId];
  if (!subtask) {
    emitContractProgressCorrupted(
      ctx.audit,
      {
        context: 'ContractSystem.applyVerificationOutcome',
        contractId,
        subtaskId,
        error: 'subtask missing from progress after in_progress mark',
      },
    );
    return { kind: 'missing_subtask' };
  }

  if (result.passed) {
    const transitionResult = await ctx.transitionVerificationAttempt(
      contractId,
      subtaskId,
      { kind: 'pass', attemptId, at },
    );
    if (transitionResult.kind === 'late') {
      // Phase 1201 Step C: 旧 attempt outcome 晚到新 attempt —— durable fact 已
      // 保留，progress 不被覆盖，audit superseded。
      emitVerificationOutcomeLate(ctx.audit, {
        contractId,
        subtaskId,
        attemptId,
        outcomeKind: 'passed',
        ...(transitionResult.actualAttemptId !== undefined
          ? { actualAttemptId: transitionResult.actualAttemptId }
          : {}),
      });
      return { kind: 'late' };
    }
    if (transitionResult.kind !== 'updated') {
      return { kind: 'skipped' };
    }
    const updatedProgress = transitionResult.progress;
    // phase 1829 Z3/Z4 补修：已提交 pass——完成度事实先行固定；audit/onNotify/inbox
    // 副作用各自隔离，失败只记录（audit 失败降级 stderr），不改写已提交事实、
    // 不重入验收错误恢复链。
    const { value: allCompleted } = await readCompletionFact(
      ctx, contractId, updatedProgress,
      'applyVerificationOutcome.checkAllSubtasksCompleted',
    );
    safeNotify(ctx, {
      type: 'subtask_completed',
      contractId,
      subtaskId,
    } satisfies ContractNotification);
    const subtaskTotal = contractYaml.subtasks.length;
    const completedCount = Object.values(updatedProgress.subtasks).filter(s => s.status === 'completed').length;
    try {
      // Phase 968: emit completion audit AFTER transition commits
      emitContractSubtaskCompleted(
        ctx.audit,
        {
          contractId,
          subtaskId,
          progress: `${completedCount}/${subtaskTotal}`,
          claw: ctx.clawId,
        },
      );
      emitContractPassed(ctx.audit, { contractId, subtaskId });
    } catch (auditErr) {
      recordVerificationSideEffectFailure(ctx, {
        context: 'applyVerificationOutcome.completionAudit',
        error: formatErr(auditErr),
      });
    }
    try {
      writeVerificationInbox(ctx, contractId, subtaskId, 'passed', allCompleted, undefined, undefined, { attemptId, observedAt: at });
    } catch (inboxErr) {
      recordVerificationSideEffectFailure(ctx, { notifyType: 'verification_result', error: formatErr(inboxErr) });
    }

    return { allCompleted, passed: true };
  }

  const failureCause = verificationConfig.type === 'script' ? 'script_failed' : 'llm_rejected';
  const maxAttempts = contractYaml.verification_attempts ?? DEFAULT_VERIFICATION_ATTEMPTS;

  // Phase 1201 Step B: forceAccept 不再由 queue 外预读快照计算；transition 携带
  // maxAttempts，queued mutation 基于 fresh retry_count 决定，本函数按 commit 后
  // 的 updated progress 分支。
  const transitionResult = await ctx.transitionVerificationAttempt(
    contractId,
    subtaskId,
    {
      kind: 'reject',
      attemptId,
      at,
      feedback: result.feedback,
      cause: failureCause,
      maxAttempts,
    },
  );
  if (transitionResult.kind === 'late') {
    emitVerificationOutcomeLate(ctx.audit, {
      contractId,
      subtaskId,
      attemptId,
      outcomeKind: 'rejected',
      ...(transitionResult.actualAttemptId !== undefined
        ? { actualAttemptId: transitionResult.actualAttemptId }
        : {}),
    });
    return { kind: 'late' };
  }
  if (transitionResult.kind !== 'updated') {
    return { kind: 'skipped' };
  }

  // phase 1829 Z3/Z4 补修：已提交 reject——先固定已提交事实（重试计数/放行/
  // 完成度），audit/onNotify/inbox 副作用各自隔离；副作用失败只记录，不改写
  // 已提交事实、不二次 reject/计数、不重入错误恢复链。
  const updatedProgress = transitionResult.progress;
  const updatedSubtask = updatedProgress.subtasks[subtaskId];
  const retryCount = updatedSubtask?.retry_count ?? 1;
  const forceAccept = updatedSubtask?.force_accepted === true;
  const { value: allCompleted } = await readCompletionFact(
    ctx, contractId, updatedProgress,
    'applyVerificationOutcome.checkAllSubtasksCompleted',
  );

  try {
    // Phase 1142: verification_failed Audit must only be written after the reject transition commits.
    emitContractVerificationFailed(
      ctx.audit,
      // phase 217: 末端单次 .message 截、producer (verifier-job) 已不自截
      { contractId, subtaskId, feedback: ctx.audit.message(result.feedback) },
    );
  } catch (auditErr) {
    recordVerificationSideEffectFailure(ctx, {
      context: 'applyVerificationOutcome.verificationFailedAudit',
      error: formatErr(auditErr),
    });
  }

  if (forceAccept) {
    const lastFeedback = updatedSubtask?.last_failed_feedback?.feedback;
    safeNotify(ctx, {
      type: 'subtask_completed',
      contractId,
      subtaskId,
      forceAccepted: true,
    } satisfies ContractNotification);

    try {
      // Phase 968: emit force-accept audit AFTER transition commits
      emitSubtaskForceAccepted(ctx.audit, {
        contractId, subtaskId, retryCount, claw: ctx.clawId,
      });
    } catch (auditErr) {
      recordVerificationSideEffectFailure(ctx, {
        context: 'applyVerificationOutcome.forceAcceptAudit',
        error: formatErr(auditErr),
      });
    }

    try {
      // phase 1405: force-accept 必给 claw inbox 反馈、否则 submit_subtask async claw 永远等不到 verdict
      writeForceAcceptInbox(ctx, contractId, subtaskId, allCompleted, retryCount, lastFeedback, { attemptId, observedAt: at, maxAttempts });
    } catch (inboxErr) {
      recordVerificationSideEffectFailure(ctx, { notifyType: 'verification_result', error: formatErr(inboxErr) });
    }

    // archiveAndEmit 由 runVerificationInBackground 调用（避免在 outcome 提交内嵌套生命周期操作）；
    // 返回已固定的完成度事实，通知/audit 失败不将其改写为 false（Z4）。
    return { allCompleted, passed: true };
  }

  // retry_count < maxAttempts: 保留 retry 路径
  safeNotify(ctx, {
    type: 'verification_failed',
    contractId,
    subtaskId,
    cause: failureCause,
    feedback: result.feedback,
    retryCount,
    maxAttempts,
  } satisfies ContractNotification);
  try {
    // phase 425: retry path transition 完成 audit、tests 用此 event 等 state settle
    emitContractSubtaskResetToTodo(ctx.audit, {
      contractId, subtaskId, cause: failureCause, retryCount, maxAttempts,
    });
  } catch (auditErr) {
    recordVerificationSideEffectFailure(ctx, {
      context: 'applyVerificationOutcome.resetToTodoAudit',
      error: formatErr(auditErr),
    });
  }

  const verificationFile = verificationConfig.type === 'script'
    ? verificationConfig.script_file ?? 'unknown'
    : verificationConfig.prompt_file ?? 'unknown';
  const formattedFeedback = result.structured
    ? formatRejectionFeedback(
        subtaskId,
        subtaskDesc,
        result.structured.reason,
        result.structured.issues || [],
        retryCount,
        maxAttempts,
        verificationConfig.type,
        verificationFile,
      )
    : result.feedback;
  try {
    writeVerificationInbox(ctx, contractId, subtaskId, 'rejected', false, formattedFeedback, retryCount, { attemptId, observedAt: at });
  } catch (inboxErr) {
    recordVerificationSideEffectFailure(ctx, { notifyType: 'verification_rejection', error: formatErr(inboxErr) });
  }

  return { allCompleted: false, passed: false };
}

export async function runVerificationPipeline(
  ctx: VerificationContext,
  params: { contractId: ContractId; subtaskId: SubtaskId; evidence: string; artifacts?: string[] },
): Promise<VerificationResult> {
  const { contractId, subtaskId, evidence, artifacts } = params;

  const contractYaml = await ctx.loadContractYaml(contractId);
  if (!contractYaml) {
    throw new ToolError(`Contract "${contractId}" unloadable: contract.yaml schema corruption`);
  }

  // Phase 1132 Step D: lifecycle guard based on physical active path, not persisted status.
  if (!(await ctx.isActiveContract(contractId))) {
    emitContractVerificationResetFailed(
      ctx.audit,
      {
        contractId,
        subtaskId,
        context: 'runVerificationPipeline',
        message: 'contract is not active, verification cannot start',
      },
    );
    return {
      passed: false,
      feedback: `Contract "${contractId}" is not active, cannot start verification for subtask "${subtaskId}".`,
      allCompleted: false,
    };
  }

  const verificationConfig = contractYaml.verification?.find(a => a.subtask_id === subtaskId);

  // Phase 1201 Step D: 内存闸门已删除。duplicate async submit 完全由 queued
  // fresh-read start transition 的 status/attempt 规则决定（第二提交见
  // status=in_progress → skipped → ToolError）。
  if (!verificationConfig) {
    return await completeSubtaskSync(ctx, contractId, subtaskId, evidence, artifacts);
  }

  const attemptId = newUuid();
  const startedAt = new Date().toISOString();

  // Phase 1136 Step C: start is expressed as a typed attempt transition.
  // The gateway enforces subtask membership and status guards.
  const startResult = await ctx.transitionVerificationAttempt(
    contractId,
    subtaskId,
    {
      kind: 'start',
      attemptId,
      evidence,
      artifacts: artifacts ?? [],
      at: startedAt,
    },
  );
  if (startResult.kind !== 'updated') {
    emitContractVerificationResetFailed(
      ctx.audit,
      {
        contractId,
        subtaskId,
        context: 'runVerificationPipeline',
        message: startResult.kind === 'skipped' ? startResult.reason : 'start transition skipped',
      },
    );
    throw new ToolError(
      startResult.kind === 'skipped'
        ? `Cannot start verification for subtask "${subtaskId}": ${startResult.reason}`
        : `Cannot start verification for subtask "${subtaskId}": attempt id mismatch`,
    );
  }
  // The owner registers the complete operation before started audit or execution can
  // synchronously re-enter close. The async receipt is returned only after handoff.
  ctx.holdVerificationBackground(childCtx =>
    runVerificationInBackground(childCtx, { ...params, attemptId }, contractYaml, verificationConfig),
  );

  return { passed: false, feedback: '', async: true };
}

export async function runVerificationInBackground(
  ctx: VerificationContext,
  params: { contractId: ContractId; subtaskId: SubtaskId; evidence: string; artifacts?: string[]; attemptId: string },
  contractYaml: ContractYaml,
  verificationConfig: VerificationConfig,
): Promise<void> {
  const { contractId, subtaskId, evidence, artifacts = [], attemptId } = params;

  const controller = new AbortController();
  const signal = ctx.signal
    ? AbortSignal.any([controller.signal, ctx.signal])
    : controller.signal;
  ctx = { ...ctx, signal };
  let outcomeKind: 'passed' | 'failed' | 'error' | 'cancelled' | 'missing_subtask' | 'skipped' | 'late' = 'error';
  let cancelReason: string | undefined;
  let missingSubtaskId: string | undefined;
  // phase 1829 Z3 补修：结果提交后置位，外围 catch 据此禁止重入错误处置链。
  let outcomeCommitted = false;
  let knownVerdict: VerificationFailureContext['knownVerdict'] = 'unavailable';

  const isAbort = (err: unknown): boolean =>
    signal.aborted || (err instanceof Error && err.name === 'AbortError');

  // phase 1829: 统一异常处置入口。仅「未提交」阶段的异常进入错误 disposition 链；
  // 携带阶段与已知 verifier 结论，持久化/提交失败不覆盖已取得的验收结论。
  const handleFailure = async (err: unknown, failure: VerificationFailureContext): Promise<void> => {
    // Phase 961: audit failure must not block recovery. The subtask must always be reset from in_progress.
    try {
      if ([TypeError, ReferenceError, SyntaxError, RangeError].some(T => err instanceof T)) {
        emitContractUnexpectedAsyncThrow(
          ctx.audit,
          {
            context: 'ContractSystem.backgroundVerification',
            contractId,
            subtaskId,
            errorType: err instanceof Error ? err.constructor.name : typeof err,
            error: formatErr(err),
            stack: err instanceof Error ? err.stack ?? '' : '',
          },
        );
      } else {
        emitContractVerificationBackgroundFailed(
          ctx.audit,
          { contractId, subtaskId, error: formatErr(err) },
        );
      }
    } catch (auditErr) {
      writeHostStderr(`[verification] background failed audit error: ${formatErr(auditErr)}\n`);
    }
    // Phase 1934 Step E（F-09）：执行无结论（未取得 verifier verdict）不消耗业务
    // 拒绝预算——execution_unavailable 事实 + unavailable 释放，与 verdict 提交分离。
    if (failure.knownVerdict === 'unavailable') {
      try {
        await writeVerificationUnavailable(ctx, contractId, subtaskId, err, attemptId, failure);
      } catch (inboxErr) {
        recordVerificationSideEffectFailure(
          ctx,
          {
            context: 'ContractSystem.backgroundVerification.writeUnavailable',
            error: formatErr(inboxErr),
          },
        );
      }
      return;
    }
    try {
      const result = await writeVerificationError(ctx, contractId, subtaskId, err, attemptId, failure);
      // phase 1399: writeVerificationError 内防嵌套锁未调 archiveAndEmit，此处补调
      if (result.archived === false) {
        const progressAfterLock = await ctx.getProgress(contractId);
        if (progressAfterLock && (await isContractActive(ctx, contractId))) {
          await archiveAndEmit(ctx, contractId, contractYaml, 'ContractSystem.backgroundVerification.errorForceAccept');
        }
      }
    } catch (inboxErr) {
      // phase 1829 Z3 补修：writeVerificationError 内部已隔离投递/audit 失败；
      // 此兜底自身的 audit 也不得再向外抛（避免重入 handleFailure）。
      recordVerificationSideEffectFailure(
        ctx,
        {
          context: 'ContractSystem.backgroundVerification.writeError',
          error: formatErr(inboxErr),
        },
      );
    }
  };

  try {
    // Started audit belongs to the accepted background operation: if it throws or
    // re-enters close, the normal unavailable/interrupted settlement still runs.
    emitContractVerificationStarted(ctx.audit, { contractId, subtaskId });
    // Close the transition→background window: terminal lifecycle may commit
    // after the start transition but before this background turn begins.
    if (!(await ctx.isActiveContract(contractId))) {
      outcomeKind = 'cancelled';
      cancelReason = 'contract_not_active_before_verifier_start';
      return;
    }
    const subtaskDef = contractYaml.subtasks.find(st => st.id === subtaskId);
    const subtaskDesc = subtaskDef?.description || subtaskId;
    const contractAbsDir = hostPath.join(ctx.clawDir, await ctx.getContractRoot(contractId));

    // ── 执行阶段（phase 1829: 阶段隔离，捕获异常不等于 verifier 本身失败） ──
    let result: VerificationResult;
    try {
      result = await runVerificationByType(
        ctx,
        verificationConfig,
        contractAbsDir,
        contractId,
        subtaskId,
        subtaskDesc,
        evidence,
        artifacts,
        attemptId,
      );
    } catch (err) {
      if (isAbort(err)) throw err;
      await handleFailure(err, { stage: 'execution', knownVerdict: 'unavailable' });
      return;
    }

    // ── 结果持久化/提交阶段：先冻结完整 verdict，再分别观察审计、persist、apply ──
    knownVerdict = result.passed ? 'passed' : 'not_passed';
    const outcomeCompletedAt = new Date().toISOString();
    const resultFact = {
      passed: result.passed,
      feedback: result.feedback,
      ...(result.structured ? { structured: result.structured } : {}),
    };
    const serializedVerdict = JSON.stringify(resultFact);
    const outcomeIntent = buildVerificationOutcome(
      { contractId, subtaskId, attemptId, completedAt: outcomeCompletedAt },
      result.passed
        ? { kind: 'passed', result: resultFact }
        : {
            kind: 'rejected',
            result: resultFact,
            cause: verificationConfig.type === 'script' ? 'script_failed' : 'llm_rejected',
            maxAttempts: contractYaml.verification_attempts ?? DEFAULT_VERIFICATION_ATTEMPTS,
          },
    );
    let durableReceipt: 'not_attempted' | 'persisted' | 'idempotent' | 'unconfirmed' | 'conflict' = 'not_attempted';

    if (result.passed) {
      try {
        emitContractVerifierPassed(ctx.audit, {
          contractId,
          agentId: `verifier-${contractId}-${attemptId.replaceAll('-', '')}`,
        });
      } catch (auditErr) {
        // Audit failure is independently visible and must not prevent outcome persist.
        ctx.reportVerificationFailure({
          contractId,
          subtaskId,
          attemptId,
          stage: 'verdict_audit',
          error: `${formatErr(auditErr)}; knownVerdict=${knownVerdict}; verdict=${serializedVerdict}`,
        });
      }
    }

    let persistResult: Awaited<ReturnType<VerificationContext['persistVerificationOutcome']>>;
    try {
      persistResult = await ctx.persistVerificationOutcome(outcomeIntent);
    } catch (err) {
      durableReceipt = 'unconfirmed';
      outcomeKind = 'error';
      ctx.reportVerificationFailure({
        contractId,
        subtaskId,
        attemptId,
        stage: 'outcome_processing',
        error: `${formatErr(err)}; knownVerdict=${knownVerdict}; verdict=${serializedVerdict}; durableReceipt=${durableReceipt}; progressApply=not_attempted`,
      });
      return;
    }
    switch (persistResult) {
      case 'persisted':
      case 'idempotent':
        durableReceipt = persistResult;
        break;
      case 'conflict':
        durableReceipt = 'conflict';
        outcomeKind = 'error';
        ctx.reportVerificationFailure({
          contractId,
          subtaskId,
          attemptId,
          stage: 'outcome_processing',
          error: `durable outcome conflict; knownVerdict=${knownVerdict}; verdict=${serializedVerdict}; durableReceipt=conflict; progressApply=not_attempted`,
        });
        return;
    }

    let outcome: ApplyOutcome;
    try {
      outcome = await applyVerificationOutcome(
        ctx,
        contractId,
        subtaskId,
        subtaskDesc,
        result,
        contractYaml,
        verificationConfig,
        attemptId,
        outcomeCompletedAt,
      );
    } catch (err) {
      outcomeKind = 'error';
      ctx.reportVerificationFailure({
        contractId,
        subtaskId,
        attemptId,
        stage: 'outcome_processing',
        error: `${formatErr(err)}; knownVerdict=${knownVerdict}; verdict=${serializedVerdict}; durableReceipt=${durableReceipt}; progressApply=attempted_failed_or_unknown`,
      });
      return;
    }

    if ('kind' in outcome) {
      if (outcome.kind === 'cancelled') {
        outcomeKind = 'cancelled';
        cancelReason = 'contract_cancelled';
      } else if (outcome.kind === 'missing_subtask') {
        outcomeKind = 'missing_subtask';
        missingSubtaskId = subtaskId;
      } else if (outcome.kind === 'skipped') {
        outcomeKind = 'skipped';
      } else if (outcome.kind === 'late') {
        outcomeKind = 'late';
      }
    } else {
      outcomeKind = outcome.passed ? 'passed' : 'failed';
      // phase 1829 Z3 补修：结果已提交——此后（含归档段）任何异常都不得重入
      // 会重做 reject/计数的错误处置链。
      outcomeCommitted = true;
    }

    if (!('kind' in outcome) && outcome.passed && outcome.allCompleted === 'unknown') {
      // phase 1829 Z4 补修：完成度未能确认——不以 false 冒充未完成而静默跳过归档，
      // 也不盲目归档；记录待核实事实，由原 owner 核实后推进。
      recordVerificationSideEffectFailure(ctx, {
        context: 'runVerificationInBackground.completionUnknown',
        error: `completion unknown after committed pass for ${contractId}/${subtaskId}; archive deferred for owner verification`,
      });
    }

    if (!('kind' in outcome) && outcome.passed && outcome.allCompleted === true) {
      // Phase 1132 Step D: archiveAndEmit is the lifecycle commit point. If the contract was
      // cancelled while verification ran, the active path is gone and archiveAndEmit must not run.
      if (!(await isContractActive(ctx, contractId))) {
        emitContractCompleteOnCancelled(
          ctx.audit,
          { contractId, subtaskId, context: 'runVerificationInBackground' },
        );
        outcomeKind = 'cancelled';
        cancelReason = 'contract_cancelled_after_verification';
      } else {
        // phase 1829: 提交后阶段——pass 已提交，归档失败只记 audit，
        // 不得再次 reject/计数/写冲突 outcome；audit 自身失败降级 stderr（Z3）。
        try {
          await archiveAndEmit(ctx, contractId, contractYaml, 'ContractSystem._runVerificationInBackground');
        } catch (archiveErr) {
          recordVerificationSideEffectFailure(
            ctx,
            {
              context: 'ContractSystem.backgroundVerification.archive',
              error: formatErr(archiveErr),
            },
          );
        }
      }
    }
  } catch (err) {
    if (knownVerdict !== 'unavailable' || outcomeCommitted) {
      ctx.reportVerificationFailure({
        contractId,
        subtaskId,
        attemptId,
        stage: 'post_commit',
        error: `${formatErr(err)}; knownVerdict=${knownVerdict}`,
      });
      return;
    }
    // Only an execution with no verdict may become durable interrupted.
    if (isAbort(err)) {
      // Phase 1136 Step D: persist abort as an interrupted attempt when the contract is still active.
      try {
        if (await isContractActive(ctx, contractId)) {
          // Phase 1201 Step C: interrupted 也先落 durable outcome 再 queued transition。
          const persistResult = await ctx.persistVerificationOutcome(buildVerificationOutcome(
            { contractId, subtaskId, attemptId, completedAt: new Date().toISOString() },
            {
              kind: 'interrupted',
              reason: signal.aborted ? formatErr(signal.reason) : 'AbortError',
            },
          ));
          // Phase 1201 Step E: conflict fail-closed —— 不做 interrupt transition。
          switch (persistResult) {
            case 'persisted':
            case 'idempotent': {
              const transitionResult = await ctx.transitionVerificationAttempt(
                contractId,
                subtaskId,
                {
                  kind: 'interrupt',
                  attemptId,
                  at: new Date().toISOString(),
                },
              );
              if (transitionResult.kind === 'skipped') {
                ctx.reportVerificationFailure({
                  contractId,
                  subtaskId,
                  attemptId,
                  stage: 'interrupt_cleanup',
                  error: `interrupt progress apply skipped: ${transitionResult.reason}; durableReceipt=${persistResult}`,
                });
              }
              // late is a valid superseded-attempt outcome and must not overwrite it.
              break;
            }
            case 'conflict':
              ctx.reportVerificationFailure({
                contractId,
                subtaskId,
                attemptId,
                stage: 'interrupt_cleanup',
                error: 'interrupted outcome conflict; durableReceipt=conflict; progressApply=not_attempted',
              });
              break;
          }
        }
      } catch (cleanupErr) {
        ctx.reportVerificationFailure({
          contractId,
          subtaskId,
          attemptId,
          stage: 'interrupt_cleanup',
          error: formatErr(cleanupErr),
        });
      }
      throw err;
    }
    // 意外逸出（正常路径已按阶段在 inner catch 处理）：已提交结果的 post-commit
    // 异常绝不重入错误处置链（Z3）；未提交阶段的异常按未知阶段进入错误处置。
    await handleFailure(err, { stage: 'unspecified', knownVerdict: 'unavailable' });
  } finally {
    try {
      emitContractVerificationBackgroundDone(
        ctx.audit,
        { contractId, subtaskId, result: outcomeKind, cancelReason, missingSubtaskId },
      );
    } catch (auditErr) {
      ctx.reportVerificationFailure({
        contractId,
        subtaskId,
        attemptId,
        stage: 'background_done_audit',
        error: formatErr(auditErr),
      });
    }
  }
}

// re-export for backward compat (caller cascade: 2 test files via verification.js barrel — verification.test.ts + state-machine-integrity.test.ts)
export { runScriptVerification, runLLMVerification } from './verification-execution.js';
export { archiveAndEmit, completeSubtaskSync } from './verification-lifecycle.js';
export { writeVerificationInbox, writeForceAcceptInbox, writeVerificationError, safeNotify } from './verification-notify.js';
export { formatRejectionFeedback } from './verification-format.js';
