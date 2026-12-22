import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { InheritedAccessFixture, type RootHandle } from '../helpers/inherited-access-fixture.js';
import { cloneExecContext } from '../../src/foundation/tools/context.js';
import { createCanonicalToolManifest, decodeAgentAccessBinding } from '../../src/foundation/tools/index.js';
import { runSpawnSync } from '../../src/core/spawn-system/system.js';
import { runShadow } from '../../src/core/shadow-system/system.js';
import {
  createSubagentExecutionRunner,
  inspectSubagentInputAccess,
  prepareLegacySubagentInput,
  prepareSubagentInput,
  projectSubagentResult,
  SUBAGENT_EXECUTION_CONTEXT_MESSAGE,
  SUBAGENT_RECOVERY_BLOCKED_MESSAGE,
} from '../../src/core/subagent/index.js';
import { SUBAGENT_LONG_TIMEOUT_MS } from '../helpers/test-timeouts.js';

// Split from subagent-inherited-access.test.ts in Phase 2373 Step B.
/** A single real inherited-access chain gets 60s of runner/cleanup slack, including fast-pool hooks. */
const INHERITED_ACCESS_RUNNER_TIMEOUT_MS = 60_000;

afterEach(() => {
  vi.restoreAllMocks();
}, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

function shadowCompatibilityContext(root: RootHandle) {
  return cloneExecContext(root.ctx, { currentToolUseId: 'toolu_phase2284_shadow_compat' });
}

function ownerOutcome(clawDir: string, execution: { resultDir: string }): {
  outcomePath: string;
  outcome: Record<string, unknown>;
} {
  const attemptsDir = path.join(clawDir, execution.resultDir, 'execution', 'attempts');
  const entries = readdirSync(attemptsDir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name === 'outcome.json')
    .map(entry => path.join(entry.parentPath, entry.name))
    .sort();
  const outcomePath = entries.at(-1);
  if (outcomePath === undefined) throw new Error(`no owner outcome under ${attemptsDir}`);
  return { outcomePath, outcome: JSON.parse(readFileSync(outcomePath, 'utf8')) as Record<string, unknown> };
}

interface SubagentExecutionIdentityLike {
  readonly runId: string;
  readonly resultDir: string;
  readonly attemptId: string;
}

function relativeResultDir(clawDir: string, absolute: string): string {
  return path.relative(clawDir, absolute).split(path.sep).join('/');
}

function shadowSnapshot(root: RootHandle) {
  return {
    systemPrompt: 'Phase 2284 real parent snapshot',
    tools: root.runtime.getToolsForLLM(),
    messages: [],
    manifestRevision: root.registry.getManifest?.().revision,
  };
}

describe('V21-V24 sync execution context boundaries', () => {
  let v21Fixture: InheritedAccessFixture;
  let alpha: RootHandle;

  beforeAll(async () => {
    v21Fixture = await InheritedAccessFixture.create({ motion: false, lifecycle: 'suite' });
    alpha = await v21Fixture.root('alpha');
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

  afterAll(async () => {
    await v21Fixture?.disposeAndFinalize();
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

  it('V21/E: accepted SubAgent M02 reaches sync Spawn runner and compatibility content verbatim', async () => {
    onTestFailed(() => v21Fixture.markFailed());
    const fixture = v21Fixture;
    const tag = 'v21-spawn-context-m02';
    const mismatched = decodeAgentAccessBinding({ ...alpha.access, scope: 'c'.repeat(64) });
    const createAttempt = vi.fn(() => { throw new Error('createAttempt must not run for admission rejection'); });
    const makeRunner = () => createSubagentExecutionRunner({
      fs: alpha.ctx.fs,
      boundAccess: mismatched,
      newAttemptId: () => randomUUID(),
      driver: {
        inspectInput: request => inspectSubagentInputAccess(request.input, mismatched, { resume: request.resume }),
        createAttempt,
      },
    });

    const runnerResult = await runSpawnSync({
      intent: `E2E:${tag}-runner`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
      systemPrompt: 'Phase 2286 spawn runner context', ctx: alpha.ctx, subagentRunner: makeRunner(),
    });
    expect(runnerResult.success).toBe(false);
    expect(runnerResult.error).toBe('spawn_sync_failed');
    expect(runnerResult.content).toBe(SUBAGENT_EXECUTION_CONTEXT_MESSAGE);
    const runnerIdentity = runnerResult.metadata?.execution as SubagentExecutionIdentityLike;
    const runnerOwner = ownerOutcome(alpha.clawDir, runnerIdentity);
    expect(runnerOwner.outcome).toMatchObject({
      kind: 'failed', recovery: 'execution_context', content: SUBAGENT_EXECUTION_CONTEXT_MESSAGE,
      cause: { code: 'scope_mismatch', stage: 'input_admission' },
    });
    expect(runnerResult.content).toBe(runnerOwner.outcome.content);
    expect(runnerResult.metadata).toMatchObject({
      execution: { attemptId: runnerIdentity.attemptId },
      outcomeKind: 'failed',
      executionRecovery: 'execution_context',
      executionEvidenceRef: expect.stringContaining('outcome.json'),
      executionPersistence: { outcome: { kind: 'durable', persisted: true, durable: true } },
    });
    expect(createAttempt).not.toHaveBeenCalled();
    expect(fixture.network.callCount(`${tag}-runner`)).toBe(0);

    const compatRunner = makeRunner();
    const compatResult = await runSpawnSync({
      intent: `E2E:${tag}-compat`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
      systemPrompt: 'Phase 2286 spawn compat context', ctx: alpha.ctx,
      runSubagent: async opts => {
        const input = prepareSubagentInput({
          inheritedAccess: opts.boundAccess,
          parentActorId: opts.parentActorId,
          prompt: opts.prompt,
          systemPrompt: opts.systemPrompt,
          tools: { manifest: createCanonicalToolManifest(opts.registry.getAll()) },
          toolProfile: opts.toolProfile,
          budget: {
            timeoutMs: opts.timeoutMs,
            ...(opts.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
          },
        });
        const ref = await compatRunner.start({
          runId: opts.agentId,
          resultDir: relativeResultDir(alpha.clawDir, opts.resultDir),
          input,
          signal: opts.signal,
          deadlineAtMs: Date.now() + opts.timeoutMs,
        });
        return projectSubagentResult(await ref.completion);
      },
    });
    expect(compatResult.success).toBe(false);
    expect(compatResult.error).toBe('spawn_sync_failed');
    expect(compatResult.content).toBe(SUBAGENT_EXECUTION_CONTEXT_MESSAGE);
    const compatIdentity = compatResult.metadata?.execution as SubagentExecutionIdentityLike;
    const compatOwner = ownerOutcome(alpha.clawDir, compatIdentity);
    expect(compatResult.content).toBe(compatOwner.outcome.content);
    expect(createAttempt).not.toHaveBeenCalled();
    expect(fixture.network.callCount(`${tag}-compat`)).toBe(0);
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

  it('V22/E: an existing real-resume M03 ref is delivered verbatim by sync Spawn', async () => {
    onTestFailed(() => v21Fixture.markFailed());
    const fixture = v21Fixture;
    const tag = 'v22-spawn-context-m03';
    const legacy = prepareLegacySubagentInput({
      prompt: `E2E:${tag}`,
      tools: { manifest: createCanonicalToolManifest(alpha.registry.getAll()) },
      budget: { timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4 },
    });
    const realRunner = createSubagentExecutionRunner({
      fs: alpha.ctx.fs,
      boundAccess: alpha.access,
      newAttemptId: () => randomUUID(),
      driver: {
        inspectInput: request => inspectSubagentInputAccess(request.input, alpha.access, { resume: request.resume }),
        createAttempt: vi.fn(() => { throw new Error('legacy rejection must not create an attempt'); }),
      },
    });
    const sourceDir = `tasks/sync/spawn/${tag}-source`;
    const first = await realRunner.start({ runId: `${tag}-source`, resultDir: sourceDir, input: legacy });
    const firstOutcome = await first.completion;
    expect(firstOutcome).toMatchObject({
      kind: 'failed', recovery: 'execution_context', content: SUBAGENT_RECOVERY_BLOCKED_MESSAGE,
    });
    const resumed = await realRunner.resume({
      runId: `${tag}-source`, resultDir: sourceDir, input: legacy,
      previousAttemptId: first.identity.attemptId,
    });
    const owner = await resumed.completion;
    expect(owner).toMatchObject({
      kind: 'failed', recovery: 'execution_context', content: SUBAGENT_RECOVERY_BLOCKED_MESSAGE,
    });
    const resumedOwner = ownerOutcome(alpha.clawDir, resumed.identity);
    expect(resumedOwner.outcome.content).toBe(SUBAGENT_RECOVERY_BLOCKED_MESSAGE);

    // Consumption boundary: the tool receives the already-created real owner ref;
    // it does not gain a new resume API or start a fabricated recovery attempt.
    const result = await runSpawnSync({
      intent: `E2E:${tag}-consume`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
      systemPrompt: 'Phase 2286 spawn M03 consumption', ctx: alpha.ctx,
      subagentRunner: { start: async () => resumed },
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('spawn_sync_failed');
    expect(result.content).toBe(SUBAGENT_RECOVERY_BLOCKED_MESSAGE);
    expect(result.metadata).toMatchObject({
      execution: { attemptId: resumed.identity.attemptId },
      outcomeKind: 'failed',
      executionRecovery: 'execution_context',
    });
    expect(fixture.network.callCount(tag)).toBe(0);
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

  it('V23/F: accepted SubAgent M02 reaches sync Shadow runner and compatibility content verbatim', async () => {
    onTestFailed(() => v21Fixture.markFailed());
    const fixture = v21Fixture;
    const tag = 'v23-shadow-context-m02';
    const mismatched = decodeAgentAccessBinding({ ...alpha.access, scope: 'c'.repeat(64) });
    const createAttempt = vi.fn(() => { throw new Error('createAttempt must not run for admission rejection'); });
    const makeRunner = () => createSubagentExecutionRunner({
      fs: alpha.ctx.fs,
      boundAccess: mismatched,
      newAttemptId: () => randomUUID(),
      driver: {
        inspectInput: request => inspectSubagentInputAccess(request.input, mismatched, { resume: request.resume }),
        createAttempt,
      },
    });
    const shadowCtx = shadowCompatibilityContext(alpha);
    const runnerResult = await runShadow({
      task: `E2E:${tag}-runner`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
      ctx: shadowCtx, mainMessages: [], turnSnapshot: shadowSnapshot(alpha),
      subagentRunner: makeRunner(),
    });
    expect(runnerResult.success).toBe(false);
    expect(runnerResult.error).toBe('subagent_access_binding');
    expect(runnerResult.content).toBe(SUBAGENT_EXECUTION_CONTEXT_MESSAGE);
    expect(runnerResult.metadata).toMatchObject({
      outcomeKind: 'failed',
      executionRecovery: 'execution_context',
      executionPersistence: { outcome: { kind: 'durable', persisted: true, durable: true } },
    });
    expect(createAttempt).not.toHaveBeenCalled();
    expect(fixture.network.callCount(`${tag}-runner`)).toBe(0);

    const compatRunner = makeRunner();
    const compatResult = await runShadow({
      task: `E2E:${tag}-compat`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
      ctx: shadowCompatibilityContext(alpha), mainMessages: [], turnSnapshot: shadowSnapshot(alpha),
      runSubagent: async opts => {
        const input = prepareSubagentInput({
          inheritedAccess: opts.boundAccess,
          parentActorId: opts.parentActorId,
          prompt: opts.prompt,
          systemPrompt: opts.systemPrompt,
          messages: opts.messages,
          tools: { manifest: createCanonicalToolManifest(opts.registry.getAll()) },
          toolProfile: opts.toolProfile,
          budget: {
            timeoutMs: opts.timeoutMs,
            ...(opts.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
          },
          resultCapture: { toolName: opts.resultTool ?? 'done' },
        });
        const ref = await compatRunner.start({
          runId: opts.agentId,
          resultDir: relativeResultDir(alpha.clawDir, opts.resultDir),
          input,
          signal: opts.signal,
          deadlineAtMs: Date.now() + opts.timeoutMs,
        });
        return projectSubagentResult(await ref.completion);
      },
    });
    expect(compatResult.success).toBe(false);
    expect(compatResult.error).toBe('subagent_access_binding');
    expect(compatResult.content).toBe(SUBAGENT_EXECUTION_CONTEXT_MESSAGE);
    expect(createAttempt).not.toHaveBeenCalled();
    expect(fixture.network.callCount(`${tag}-compat`)).toBe(0);
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

  it('V24/F: an existing real-resume M03 ref is delivered verbatim by sync Shadow', async () => {
    onTestFailed(() => v21Fixture.markFailed());
    const fixture = v21Fixture;
    const tag = 'v24-shadow-context-m03';
    const legacy = prepareLegacySubagentInput({
      prompt: `E2E:${tag}`,
      tools: { manifest: createCanonicalToolManifest(alpha.registry.getAll()) },
      budget: { timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4 },
    });
    const realRunner = createSubagentExecutionRunner({
      fs: alpha.ctx.fs,
      boundAccess: alpha.access,
      newAttemptId: () => randomUUID(),
      driver: {
        inspectInput: request => inspectSubagentInputAccess(request.input, alpha.access, { resume: request.resume }),
        createAttempt: vi.fn(() => { throw new Error('legacy rejection must not create an attempt'); }),
      },
    });
    const sourceDir = `tasks/sync/shadow/${tag}-source`;
    const first = await realRunner.start({ runId: `${tag}-source`, resultDir: sourceDir, input: legacy });
    await first.completion;
    const resumed = await realRunner.resume({
      runId: `${tag}-source`, resultDir: sourceDir, input: legacy,
      previousAttemptId: first.identity.attemptId,
    });
    const owner = await resumed.completion;
    expect(owner).toMatchObject({
      kind: 'failed', recovery: 'execution_context', content: SUBAGENT_RECOVERY_BLOCKED_MESSAGE,
    });

    const result = await runShadow({
      task: `E2E:${tag}-consume`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
      ctx: shadowCompatibilityContext(alpha), mainMessages: [], turnSnapshot: shadowSnapshot(alpha),
      subagentRunner: { start: async () => resumed },
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('subagent_access_binding');
    expect(result.content).toBe(SUBAGENT_RECOVERY_BLOCKED_MESSAGE);
    expect(result.metadata).toMatchObject({
      execution: { attemptId: resumed.identity.attemptId },
      outcomeKind: 'failed',
      executionRecovery: 'execution_context',
    });
    expect(fixture.network.callCount(tag)).toBe(0);
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);
});
