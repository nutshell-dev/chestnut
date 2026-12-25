/**
 * @module L4.ContractSystem.Verification.Execution
 * Execution engine — script backend + LLM backend
 */

import { hostPath } from '../../foundation/fs/index.js';
import type { VerificationContext } from './verification-types.js';
import type { VerificationResult, SubtaskId } from './types.js';
import {
  exec as defaultExec,
  ProcessExecError,
  resolveHostScript,
} from '../../foundation/process-exec/index.js';
import { CONTRACT_SCRIPT_TIMEOUT_MS } from './constants.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { DEFAULT_LLM_IDLE_TIMEOUT_MS } from '../../foundation/llm-orchestrator/index.js';
import type { ContractId } from './types.js';
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { PathGuardError } from '../../foundation/fs/index.js';
// phase 1490: 不再传 maxSteps、VerifierConfig.maxSteps optional / undefined 透传到 SubAgent boundary fallback。
// phase 1376: contractAbsDir is clawDir, branded
import {
  emitContractVerificationScriptStarted,
  emitContractVerificationTimeout,
} from './audit-emit.js';
import {
  llmNotConfiguredFeedback,
  promptFileEscapedClawFeedback,
  promptFilePathRejectedFeedback,
  promptFileReadFailedFeedback,
  scriptFilePathRejectedFeedback,
  scriptVerificationFailedFeedback,
  scriptVerificationPassedFeedback,
} from '../../templates/messages/index.js';

export function checkPathContainment(fs: FileSystem, container: string, relativePath: string): string | null {
  const resolved = hostPath.resolveFrom(container, relativePath);
  let realPath: string;
  try {
    realPath = fs.realpathSync(resolved);
  } catch (err) {
    if (err instanceof PathGuardError) {
      return null; // containment failed — caller decides
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return null; // file doesn't exist yet (path is within container, just not created)
    }
    throw err; // EACCES, EIO — propagate
  }
  const realContainer = fs.realpathSync(container);
  if (realPath === realContainer || !hostPath.isWithin(realContainer, realPath)) {
    return null; // outside container
  }
  return realPath;
}

export async function runScriptVerification(
  ctx: VerificationContext,
  scriptFile: string,
  contractAbsDir: string,
): Promise<VerificationResult> {
  const resolved = checkPathContainment(ctx.fs, contractAbsDir, scriptFile);
  if (!resolved) {
    return { passed: false, feedback: scriptFilePathRejectedFeedback() };
  }
  // Resolve the realpath after containment so a symlink alias cannot disguise
  // an unsupported script type. Unsupported errors propagate before started/exec
  // and follow the existing execution_unavailable pipeline.
  const hostScript = resolveHostScript(resolved);
  emitContractVerificationScriptStarted(
    ctx.audit,
    { script: scriptFile, cwd: ctx.clawDir },
  );
  // Audit sinks can synchronously re-enter close; exec is the final side-effect boundary.
  ctx.assertVerificationOpen();
  try {
    await (ctx.exec ?? defaultExec)(hostScript.executable, hostScript.args, {
      cwd: ctx.clawDir,
      timeout: CONTRACT_SCRIPT_TIMEOUT_MS,
      signal: ctx.signal, // Phase 963: propagate cancellation to script execution
      windowsVerbatimArguments: hostScript.windowsVerbatimArguments,
    });
    return { passed: true, feedback: scriptVerificationPassedFeedback() };
  } catch (err) {
    // Phase 965: abort is not a verification failure — don't convert to passed:false.
    if (ctx.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
    // Phase 1934 Step E（F-09）：执行不可用不是 verifier 否决——spawn 故障
    // （非 ProcessExecError）与超时（killed）原样上抛，由 background pipeline 落
    // execution_unavailable 事实；仅真实 script 非零退出生成 passed:false。
    if (!(err instanceof ProcessExecError)) {
      throw err;
    }
    if (err.killed) {
      throw err;
    }
    const detail = err.output || err.message;
    const firstLine = detail.split('\n').find(l => l.trim()) ?? detail.trim();
    return { passed: false, feedback: scriptVerificationFailedFeedback(firstLine) };
  }
}

export async function runLLMVerification(
  ctx: VerificationContext,
  promptFile: string,
  contractAbsDir: string,
  contractId: ContractId,
  subtaskId: SubtaskId,
  subtaskDesc: string,
  evidence: string,
  artifacts: string[],
  verificationAttemptId: string,
): Promise<VerificationResult> {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (typeof verificationAttemptId !== 'string' || !uuidPattern.test(verificationAttemptId)) {
    throw new Error('accepted verification attempt identity must be a UUID');
  }
  if (!ctx.llm) {
    return { passed: false, feedback: llmNotConfiguredFeedback() };
  }
  const resolved = checkPathContainment(ctx.fs, contractAbsDir, promptFile);
  if (!resolved) {
    return { passed: false, feedback: promptFilePathRejectedFeedback() };
  }
  // Phase 1934 Step E：LLM/工具/子代理异常（含 abort）一律原样上抛——执行不可用
  // 不转换为 passed:false（不消耗业务拒绝预算）；真实否决只能来自 verifier 结论。
  // Phase 965: resolved is realPath; compare against realpath'd clawDir to avoid symlink mismatch on macOS (/var vs /private).
  const realClawDir = ctx.fs.realpathSync(ctx.clawDir);
  const relativePath = hostPath.relative(realClawDir, resolved);
  if (relativePath.startsWith('..')) {
    return { passed: false, feedback: promptFileEscapedClawFeedback() };
  }
  let promptTemplate: string;
  try {
    promptTemplate = await ctx.fs.read(relativePath);
  } catch (readErr) {
    // Phase 1934 Step E：ENOENT 是契约配置缺陷（prompt 文件缺席），确定性反馈；
    // 其余 I/O 故障（EIO/EACCES）属执行不可用，上抛不伪造否决。
    if (isFileNotFound(readErr)) {
      return { passed: false, feedback: promptFileReadFailedFeedback(relativePath, formatErr(readErr)) };
    }
    throw readErr;
  }
  const filledPrompt = promptTemplate
    .replace(/\{\{evidence\}\}/g, evidence)
    .replace(/\{\{artifacts\}\}/g, artifacts.join(', '))
    .replace(/\{\{subtask_description\}\}/g, subtaskDesc);

  const compactAttemptId = verificationAttemptId.replaceAll('-', '');
  ctx.assertVerificationOpen();
  return ctx.runVerifierWithCancel(contractId, {
    access: ctx.access,
    permissionChecker: ctx.permissionChecker,
    agentId: `verifier-${contractId}-${compactAttemptId}`,
    contractId,
    prompt: filledPrompt,
    clawDir: contractAbsDir,
    clawId: ctx.clawId,
    llm: ctx.llm!,
    fs: ctx.fs,
    audit: ctx.audit,
    // phase 1490: maxSteps 不传、SubAgent boundary fallback to agent-executor DEFAULT_MAX_STEPS
    idleTimeoutMs: DEFAULT_LLM_IDLE_TIMEOUT_MS,
    onIdleTimeout: () => {
      emitContractVerificationTimeout(
        ctx.audit,
        { contractId, subtaskId, claw: ctx.clawId },
      );
    },
    toolRegistry: ctx.toolRegistry,
    toolTimeoutMs: ctx.toolTimeoutMs,
  });
}
