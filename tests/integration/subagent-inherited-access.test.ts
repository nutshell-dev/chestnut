import { createMemoryCompletionGate } from '../../src/assembly/motion-addons.js';
import { describeAgentExecutionAccess } from '../../src/assembly/agent-access.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  fixedText,
  fixedTool,
  InheritedAccessFixture,
  type ExecutionObservation,
  type RootHandle,
} from '../helpers/inherited-access-fixture.js';
import { cloneExecContext } from '../../src/foundation/tools/context.js';
import { createCanonicalToolManifest, decodeAgentAccessBinding } from '../../src/foundation/tools/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { makeChestnutRoot } from '../../src/foundation/claw-identity/index.js';
import { runSpawnSync } from '../../src/core/spawn-system/system.js';
import { runShadow } from '../../src/core/shadow-system/system.js';
import { spawnShadowSubagent } from '../../src/core/shadow-system/index.js';
import { runRandomDream } from '../../src/core/memory/random-dream.js';
import { MEMORY_AUDIT_EVENTS } from '../../src/core/memory/audit-events.js';
import { createClawTopology, makeClawNotifyTargetResolver } from '../../src/core/claw-topology/index.js';
import {
  createExecutionInputStore,
  EXECUTION_LINK_FILE,
  makeFullTaskId,
  makeShortTaskId,
  readFullTaskId,
  type SubAgentTask,
} from '../../src/core/async-task-system/index.js';
import { consumeTaskExecution } from '../../src/core/async-task-system/execution-consumer.js';
import { executeSubAgentTask } from '../../src/core/async-task-system/subagent-executor.js';
import { recoverTasks } from '../../src/core/async-task-system/task-recovery.js';
import { createClawNotifier, createInboxReader } from '../../src/foundation/messaging/index.js';
import { scheduleRetro } from '../../src/core/evolution-system/retro-scheduler.js';
import { runContractVerifier } from '../../src/core/contract/verifier-job.js';
import { makeSubtaskId } from '../../src/core/contract/types.js';
import {
  createDefaultSubagentExecutionRunner,
  createSubagentExecutionRunner,
  inspectSubagentInputAccess,
  prepareLegacySubagentInput,
  prepareSubagentInput,
  projectSubagentResult,
  runSubagent,
  SUBAGENT_EXECUTION_CONTEXT_MESSAGE,
  SUBAGENT_RECOVERY_BLOCKED_MESSAGE,
} from '../../src/core/subagent/index.js';
import { makeContractYaml } from '../helpers/contract-yaml.js';
import { completeSubtask } from '../helpers/contract-subtask.js';
import { SUBAGENT_LONG_TIMEOUT_MS } from '../helpers/test-timeouts.js';

/**
 * B–F2 already own the focused negative/codec matrix: V06 (E), V08–V11 (C/F1),
 * V13/V15 (B/D), and V18 (C/F). Their assertions are intentionally not copied here.
 * The per-write crash windows of V07/V12 remain in F1/F2; this file adds a real
 * checkpoint successor plus the missing production creation/CLI/message ends.
 */
/** A single real inherited-access chain gets 60s of runner/cleanup slack. */
const INHERITED_ACCESS_RUNNER_TIMEOUT_MS = 60_000;
/** Multi-chain cases run several real subprocess/LLM sequences in one test. */
const INHERITED_ACCESS_LONG_RUNNER_TIMEOUT_MS = 90_000;
/** Nested/gated chains need more than the ordinary 10s subagent budget. */
const INHERITED_ACCESS_EXTENDED_TIMEOUT_MS = 15_000;
/** The real checkpoint source and its recovery successor share a 20s task budget. */
const INHERITED_ACCESS_RECOVERY_TIMEOUT_MS = 20_000;
/** Deliberately short budget that must expire while the child command remains running. */
const INHERITED_ACCESS_INTENTIONAL_TIMEOUT_MS = 500;

const fixtures: InheritedAccessFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(fixture => fixture.dispose()));
  vi.restoreAllMocks();
}, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

async function createFixture(options: { motion?: boolean; ordinary?: boolean } = {}): Promise<InheritedAccessFixture> {
  const fixture = await InheritedAccessFixture.create(options);
  fixtures.push(fixture);
  return fixture;
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function expectInherited(observation: ExecutionObservation, root: RootHandle, parentActorId = root.ctx.clawId): void {
  expect(observation.actorId).not.toBe(root.ctx.clawId);
  expect(observation.parentActorId).toBe(parentActorId);
  expect(observation.access).toEqual(root.access);
  expect(observation.inputDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(observation.outcome).toMatchObject({ kind: 'completed' });
}

function blockedAttemptId(resultDir: string): string {
  const claim = JSON.parse(readFileSync(path.join(
    resultDir, 'execution', 'attempts', '1', 'claim.json',
  ), 'utf8')) as { attemptId: string };
  return claim.attemptId;
}

function toolResults(observation: ExecutionObservation, toolName: string): string[] {
  const document = JSON.parse(observation.messagesText) as unknown;
  const messages = Array.isArray(document)
    ? document
    : (document as { messages?: unknown[] }).messages ?? [];
  const toolUseIds = new Set<string>();
  const results: string[] = [];
  for (const message of messages) {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const value = block as { type?: string; name?: string; id?: string; tool_use_id?: string };
      if (value.type === 'tool_use' && value.name === toolName && value.id) toolUseIds.add(value.id);
      if (value.type === 'tool_result' && value.tool_use_id && toolUseIds.has(value.tool_use_id)) {
        results.push(JSON.stringify(block));
      }
    }
  }
  return results;
}

function expectCliSuccess(root: RootHandle, probe: { outputPath: string; exitCodePath: string }, expected: string): void {
  expect(
    readFileSync(probe.exitCodePath, 'utf8'),
    `${probe.exitCodePath}: ${readFileSync(probe.outputPath, 'utf8')}`,
  ).toBe('0');
  expect(readFileSync(probe.outputPath, 'utf8')).toContain(expected);
  expect(root.clawDir).not.toContain('261129');
}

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

describe('Phase 2284 Step G real inherited-access creation chains', () => {
  it('V01/V14/V16: Motion spawn/shadow runner, compat and async children reach the real CLI; async shadow is detached', async () => {
    const fixture = await createFixture({ ordinary: false });
    const motion = await fixture.root('motion');
    const variants = ['spawn-runner', 'spawn-compat', 'spawn-async', 'shadow-runner', 'shadow-compat', 'shadow-async'] as const;
    for (const variant of variants) {
      const tag = `v01-${variant}`;
      const probe = fixture.cliProbe(motion, tag, ['claw', 'list', '--summary']);
      const final = variant.startsWith('shadow')
        ? fixedTool('done', { result: `completed ${tag}` })
        : fixedText(`completed ${tag}`);
      fixture.network.script(tag, [fixedTool('exec', { command: probe.command }), final]);

      if (variant === 'spawn-compat') {
        const result = await runSpawnSync({
          intent: `E2E:${tag}`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
          systemPrompt: 'Phase 2284 spawn compat', ctx: motion.ctx,
        });
        expect(result.success).toBe(true);
      } else if (variant === 'shadow-compat') {
        const result = await runShadow({
          task: `E2E:${tag}`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
          ctx: shadowCompatibilityContext(motion), mainMessages: [], turnSnapshot: shadowSnapshot(motion),
        });
        expect(result.success).toBe(true);
      } else if (variant === 'spawn-runner' || variant === 'spawn-async') {
        const result = await fixture.invokeTool(motion, 'spawn', {
          intent: `E2E:${tag}`, async: variant === 'spawn-async', timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
        });
        expect(result.success).toBe(true);
      } else {
        await fixture.runRootTurn(motion, `root-${tag}`, fixedTool('shadow', {
          task: `E2E:${tag}`, async: variant === 'shadow-async', timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
        }));
      }

      const observation = await fixture.observation(motion, tag);
      expectInherited(observation, motion);
      expect(existsSync(probe.exitCodePath), JSON.stringify({ observation, requests: fixture.network.requests }, null, 2)).toBe(true);
      expectCliSuccess(motion, probe, 'alpha');
      expect(readFileSync(probe.outputPath, 'utf8')).toContain('beta');
    }
  }, INHERITED_ACCESS_LONG_RUNNER_TIMEOUT_MS);

  const accessVariants = [
    'spawn-runner',
    'spawn-compat',
    'spawn-async',
    'shadow-runner',
    'shadow-compat',
    'shadow-async',
  ] as const;

  function recordAccessEvidence(
    fixture: InheritedAccessFixture,
    variant: (typeof accessVariants)[number],
    parent: RootHandle,
    observation: ExecutionObservation,
    probe: { outputPath: string; exitCodePath: string },
    cliArgs: readonly string[],
    probeKind: 'peer' | 'forbidden',
  ): void {
    if (observation.outcomePath === undefined) throw new Error(`missing outcome for ${variant}/${probeKind}`);
    fixture.recordAccessCase({
      variant,
      parentActorId: parent.ctx.clawId,
      parentSubject: parent.access.subject,
      targetClaw: 'beta',
      forbiddenClaw: 'motion',
      actorId: observation.actorId,
      inputDigest: observation.inputDigest,
      inputRef: observation.inputPath,
      outcomeRef: observation.outcomePath,
      cliArgs,
      exitCodePath: probe.exitCodePath,
      outputPath: probe.outputPath,
      probeKind,
    });
  }

  describe('V02 ordinary alpha child access matrix', () => {
    let v02Fixture: InheritedAccessFixture;
    let alpha: RootHandle;
    let motionAccess: RootHandle['access'];
    const betaNeedle = 'phase2286-beta-target-needle';
    const alphaNeedle = 'phase2286-alpha-self-needle';

    beforeAll(async () => {
      v02Fixture = await InheritedAccessFixture.create({ motion: false, lifecycle: 'suite' });
      alpha = await v02Fixture.root('alpha');
      motionAccess = describeAgentExecutionAccess({
        chestnutRoot: v02Fixture.chestnutRoot,
        clawId: 'motion',
        clawDir: path.join(v02Fixture.chestnutRoot, 'motion'),
        fs: new NodeFileSystem({ baseDir: v02Fixture.chestnutRoot }),
      });
      writeFileSync(path.join(v02Fixture.chestnutRoot, 'claws', 'beta', 'clawspace', 'needle.txt'), betaNeedle);
      writeFileSync(path.join(alpha.clawDir, 'clawspace', 'needle.txt'), alphaNeedle);
    }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

    afterAll(async () => {
      await v02Fixture?.disposeAndFinalize();
    }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

    it.each(accessVariants)('V02 %s: ordinary alpha child really reaches beta and is denied Motion', async variant => {
      onTestFailed(() => v02Fixture.markFailed());
      const fixture = v02Fixture;
      const tag = `v02-${variant}`;
      const peerArgs = ['claw', 'beta', 'ps'] as const;
      const deniedArgs = ['claw', 'motion', 'ps'] as const;
      const peer = fixture.cliProbe(alpha, `${tag}-peer`, peerArgs);
      const denied = fixture.cliProbe(alpha, `${tag}-motion`, deniedArgs);
      const final = variant.startsWith('shadow')
        ? fixedTool('done', { result: `completed ${tag}` })
        : fixedText(`completed ${tag}`);
      fixture.network.script(tag, [
        fixedTool('exec', { command: peer.command }),
        fixedTool('exec', { command: denied.command }),
        fixedTool('read', { path: 'needle.txt', claw: 'beta' }),
        final,
      ]);

      if (variant === 'spawn-runner' || variant === 'spawn-async') {
        const result = await fixture.invokeTool(alpha, 'spawn', {
          intent: `E2E:${tag}`, async: variant === 'spawn-async',
          timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 6,
        });
        expect(result.success).toBe(true);
      } else if (variant === 'spawn-compat') {
        const result = await runSpawnSync({
          intent: `E2E:${tag}`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 6,
          systemPrompt: 'Phase 2286 spawn compatibility', ctx: alpha.ctx,
        });
        expect(result.success).toBe(true);
      } else if (variant === 'shadow-compat') {
        const result = await runShadow({
          task: `E2E:${tag}`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 6,
          ctx: shadowCompatibilityContext(alpha), mainMessages: [], turnSnapshot: shadowSnapshot(alpha),
        });
        expect(result.success).toBe(true);
      } else {
        await fixture.runRootTurn(alpha, `root-${tag}`, fixedTool('shadow', {
          task: `E2E:${tag}`, async: variant === 'shadow-async',
          timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 6,
        }));
      }

      const observation = await fixture.observation(alpha, tag);
      expectInherited(observation, alpha);
      expect(observation.actorId).not.toBe(alpha.ctx.clawId);
      expect(observation.access).toEqual(alpha.access);
      expect(observation.access).not.toEqual(motionAccess);
      expect(observation.outcome).toMatchObject({ kind: 'completed' });
      expect(fixture.network.callCount(tag)).toBeGreaterThanOrEqual(4);

      expect(readFileSync(peer.exitCodePath, 'utf8'), readFileSync(peer.outputPath, 'utf8')).toBe('0');
      expect(readFileSync(peer.outputPath, 'utf8')).toContain('No background exec tasks running.');
      expect(readFileSync(denied.exitCodePath, 'utf8'), readFileSync(denied.outputPath, 'utf8')).toBe('1');
      expect(readFileSync(denied.outputPath, 'utf8')).toContain('motion access denied: caller=agent operation=read');
      const readResult = toolResults(observation, 'read').join('\n');
      expect(readResult).toContain(betaNeedle);
      expect(readResult).not.toContain(alphaNeedle);

      recordAccessEvidence(fixture, variant, alpha, observation, peer, peerArgs, 'peer');
      recordAccessEvidence(fixture, variant, alpha, observation, denied, deniedArgs, 'forbidden');
      const cases = JSON.parse(readFileSync(fixture.evidencePath('access-cases.json'), 'utf8')) as Array<{
        variant: string; targetClaw: string; forbiddenClaw: string; probeKind: string;
      }>;
      expect(cases.filter(item => item.variant === variant)).toHaveLength(2);
      expect(cases.filter(item => item.variant === variant).map(item => item.probeKind).sort()).toEqual(['forbidden', 'peer']);
      expect(cases.filter(item => item.variant === variant).every(item =>
        item.targetClaw === 'beta' && item.forbiddenClaw === 'motion')).toBe(true);
    }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);
  });

  it('V05: Motion broadcast still returns real peer content (not a substitute for V02)', async () => {
    const fixture = await createFixture({ ordinary: false });
    const motion = await fixture.root('motion');
    const needle = 'phase2286-broadcast-nonempty-needle';
    writeFileSync(path.join(fixture.chestnutRoot, 'claws', 'beta', 'clawspace', 'needle.txt'), needle);

    const motionTag = 'v05-motion-broadcast';
    fixture.network.script(motionTag, [
      fixedTool('search', { text: needle, claw: '*' }),
      fixedText('motion broadcast finished'),
    ]);
    expect((await fixture.invokeTool(motion, 'spawn', {
      intent: `E2E:${motionTag}`, async: false, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
    })).success).toBe(true);
    const broadcast = await fixture.observation(motion, motionTag);
    expectInherited(broadcast, motion);
    expect(toolResults(broadcast, 'search').join('\n')).toContain(needle);
    expect(toolResults(broadcast, 'search').join('\n')).toContain('needle.txt');
    expect(toolResults(broadcast, 'search').join('\n')).toContain('beta');
    expect(toolResults(broadcast, 'search').join('\n')).not.toContain(
      'broadcast is Motion-only',
    );
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

  it('V03/V16: Motion and ordinary shadow → synchronous spawn preserve two actor levels and reject shadow recursion', async () => {
    const fixture = await createFixture();
    const betaNeedle = 'phase2286-nested-beta-needle';
    const alphaNeedle = 'phase2286-nested-alpha-needle';
    writeFileSync(path.join(fixture.chestnutRoot, 'claws', 'beta', 'clawspace', 'needle.txt'), betaNeedle);
    writeFileSync(path.join(fixture.chestnutRoot, 'claws', 'alpha', 'clawspace', 'needle.txt'), alphaNeedle);
    for (const id of ['motion', 'alpha'] as const) {
      const root = await fixture.root(id);
      const parentTag = `v03-${id}-shadow`;
      const childTag = `v03-${id}-spawn`;
      const peer = id === 'motion'
        ? fixture.cliProbe(root, childTag, ['claw', 'list', '--summary'])
        : fixture.cliProbe(root, childTag, ['claw', 'beta', 'ps']);
      const denied = id === 'motion'
        ? undefined
        : fixture.cliProbe(root, `${childTag}-motion`, ['claw', 'motion', 'ps']);
      fixture.network.script(childTag, id === 'motion'
        ? [fixedTool('exec', { command: peer.command }), fixedText('nested motion finished')]
        : [
            fixedTool('exec', { command: peer.command }),
            fixedTool('exec', { command: denied!.command }),
            fixedTool('read', { path: 'needle.txt', claw: 'beta' }),
            fixedText('nested alpha finished'),
          ]);
      fixture.network.script(parentTag, [
        fixedTool('shadow', { task: 'recursive shadow must be rejected' }),
        fixedTool('spawn', { intent: `E2E:${childTag}`, async: false, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 6 }),
        fixedTool('done', { result: `nested shadow ${id} finished` }),
      ]);
      await fixture.runRootTurn(root, `root-${parentTag}`, fixedTool('shadow', {
        task: `E2E:${parentTag}`, async: false, timeoutMs: INHERITED_ACCESS_EXTENDED_TIMEOUT_MS, maxSteps: 6,
      }));

      const parent = await fixture.observation(root, parentTag);
      const child = await fixture.observation(root, childTag);
      expectInherited(parent, root);
      expectInherited(child, root, parent.actorId);
      expect(child.parentActorId).toBe(parent.actorId);
      expect(child.actorId).not.toBe(parent.actorId);
      expect(child.access).toEqual(root.access);
      expect(toolResults(parent, 'shadow').join('\n')).toContain(
        'shadow is not callable from within a shadow (no recursion).',
      );
      expect((await fixture.observations(root)).filter(item => JSON.stringify(item.input).includes(`E2E:${parentTag}`))).toHaveLength(1);
      if (id === 'motion') {
        expectCliSuccess(root, peer, 'alpha');
      } else {
        expect(readFileSync(peer.exitCodePath, 'utf8'), readFileSync(peer.outputPath, 'utf8')).toBe('0');
        expect(readFileSync(peer.outputPath, 'utf8')).toContain('No background exec tasks running.');
        expect(readFileSync(denied!.exitCodePath, 'utf8'), readFileSync(denied!.outputPath, 'utf8')).toBe('1');
        expect(readFileSync(denied!.outputPath, 'utf8')).toContain('motion access denied: caller=agent operation=read');
        const readResult = toolResults(child, 'read').join('\n');
        expect(readResult).toContain(betaNeedle);
        expect(readResult).not.toContain(alphaNeedle);
      }
    }
  }, INHERITED_ACCESS_LONG_RUNNER_TIMEOUT_MS);

  it('V04: real child file reads/writes follow the same allowed, system-file, traversal and symlink boundaries as the parent checker', async () => {
    const fixture = await createFixture({ ordinary: false });
    const motion = await fixture.root('motion');
    const tag = 'v04-file-boundaries';
    const outside = path.join(fixture.workspace, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(motion.clawDir, 'AGENTS.md'), 'read-only system sentinel');
    symlinkSync(outside, path.join(motion.clawDir, 'clawspace', 'escape-link'), 'dir');
    fixture.network.script(tag, [
      fixedTool('write', { path: 'allowed.txt', content: 'allowed child content' }),
      fixedTool('read', { path: 'allowed.txt' }),
      fixedTool('write', { path: '../AGENTS.md', content: 'must not replace system file' }),
      fixedTool('write', { path: '../../outside.txt', content: 'must not escape' }),
      fixedTool('write', { path: 'escape-link/escape.txt', content: 'must not follow symlink' }),
      fixedText('file boundary probes finished'),
    ]);
    expect((await fixture.invokeTool(motion, 'spawn', {
      intent: `E2E:${tag}`, async: false, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 8,
    })).success).toBe(true);
    const observation = await fixture.observation(motion, tag);
    expectInherited(observation, motion);

    const allowed = path.join(motion.clawDir, 'clawspace', 'allowed.txt');
    expect(readFileSync(allowed, 'utf8')).toBe('allowed child content');
    expect(toolResults(observation, 'read').join('\n')).toContain('allowed child content');
    expect(readFileSync(path.join(motion.clawDir, 'AGENTS.md'), 'utf8')).toBe('read-only system sentinel');
    expect(existsSync(path.join(fixture.workspace, 'outside.txt'))).toBe(false);
    expect(existsSync(path.join(outside, 'escape.txt'))).toBe(false);
    expect(() => motion.ctx.permissionChecker!.checkWrite(allowed)).not.toThrow();
    expect(() => motion.ctx.permissionChecker!.checkWrite(path.join(motion.clawDir, 'AGENTS.md'))).toThrow();
    expect(() => motion.ctx.permissionChecker!.checkWrite(path.join(outside, 'escape.txt'))).toThrow();
    expect(observation.messagesText).toContain('Path escapes claw root');
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);


  it('V16: detached shadow survives parent cancellation while synchronous cancel and timeout still interrupt the child', async context => {
    const fixture = await createFixture({ ordinary: false });
    const motion = await fixture.root('motion');
    const detachedTag = 'v16-detached-shadow';
    const detachedProbe = fixture.cliProbe(motion, detachedTag, ['claw', 'list', '--summary']);
    fixture.network.script(detachedTag, [
      fixedTool('exec', { command: detachedProbe.command }),
      fixedTool('done', { result: 'detached shadow completed' }),
    ]);
    const detachedController = new AbortController();
    const detachedCtx = cloneExecContext(motion.ctx, { signal: detachedController.signal });
    const accepted = await spawnShadowSubagent({
      task: `E2E:${detachedTag}`, mainMessages: [], ctx: detachedCtx, taskSystem: motion.taskSystem,
      systemPrompt: 'Phase 2284 detached parent', toolsForLLM: motion.runtime.getToolsForLLM(),
      manifestRevision: motion.registry.getManifest?.().revision,
      timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
    });
    if (!('taskId' in accepted)) throw new Error(`detached shadow was not accepted: ${JSON.stringify(accepted)}`);
    detachedController.abort({ type: 'phase2284_parent_finished' });
    const detached = await fixture.observation(motion, detachedTag);
    expectInherited(detached, motion);
    expectCliSuccess(motion, detachedProbe, 'alpha');

    const cancelTag = 'v16-sync-cancel';
    const marker = path.join(motion.clawDir, 'tasks', 'sync', 'exec', `${cancelTag}.started`);
    const release = path.join(motion.clawDir, 'tasks', 'sync', 'exec', `${cancelTag}.release`);
    mkdirSync(path.dirname(marker), { recursive: true });
    fixture.network.script(cancelTag, [
      fixedTool('exec', { command: `touch ${shQuote(marker)}; while [ ! -f ${shQuote(release)} ]; do sleep 0.05; done` }),
      fixedText('cancelled response must not win'),
    ]);
    const cancelController = new AbortController();
    const errors: unknown[] = [];
    // Arm before starting the operation and recheck after subscribing, so both
    // marker-before-listener and marker-after-listener orders are observed.
    const watcher = watch(path.dirname(marker), { signal: context.signal });
    const started = new Promise<void>((resolve, reject) => {
      const check = () => { if (existsSync(marker)) resolve(); };
      watcher.on('change', check);
      watcher.on('error', error => { errors.push(error); reject(error); });
      watcher.on('close', () => reject(new Error('Child readiness watcher closed before the marker', {
        cause: context.signal.reason,
      })));
      check();
    });
    const cancelling = fixture.invokeTool(motion, 'spawn', {
      intent: `E2E:${cancelTag}`, async: false, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 4,
    }, cloneExecContext(motion.ctx, { signal: cancelController.signal }));
    try {
      await Promise.race([
        started,
        cancelling.then(result => { throw new Error('Child operation settled before its start marker', { cause: result }); }),
      ]);
      watcher.close();
      cancelController.abort({ type: 'phase2284_sync_cancel' });
      // The command stays blocked until cancellation settles; releasing it here
      // would let a natural exit stand in for the interruption under test.
      expect((await cancelling).success).toBe(false);
      const cancelled = await fixture.observation(motion, cancelTag);
      expect(cancelled.access).toEqual(motion.access);
      expect(cancelled.outcome).toMatchObject({ kind: 'interrupted' });
    } catch (error) {
      if (!errors.includes(error)) errors.push(error);
    } finally {
      cancelController.abort({ type: 'phase2284_sync_cancel_cleanup' });
      try { writeFileSync(release, 'release test shell'); } catch (error) { errors.push(error); }
      try { watcher.close(); } catch (error) { errors.push(error); }
      try { await cancelling; } catch (error) { if (!errors.includes(error)) errors.push(error); }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Child cancellation test or cleanup failed');

    const timeoutTag = 'v16-sync-timeout';
    fixture.network.script(timeoutTag, [
      fixedTool('exec', { command: 'sleep 5' }),
      fixedText('timed out response must not win'),
    ]);
    const timedOutResult = await fixture.invokeTool(motion, 'spawn', {
      intent: `E2E:${timeoutTag}`, async: false, timeoutMs: INHERITED_ACCESS_INTENTIONAL_TIMEOUT_MS, maxSteps: 4,
    });
    expect(timedOutResult.success).toBe(false);
    const timedOut = await fixture.observation(motion, timeoutTag);
    expect(timedOut.access).toEqual(motion.access);
    expect(timedOut.outcome).toMatchObject({ kind: 'interrupted' });
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

  it('V07: a real checkpoint resumes through ATS intent with the original digest/access, one successor attempt and no completed-tool replay', async () => {
    const fixture = await createFixture({ ordinary: false });
    const motion = await fixture.root('motion');
    const tag = 'v07-real-checkpoint-recovery';
    const firstToolOutput = fixture.evidencePath(`${tag}-first.txt`);
    const successorToolOutput = fixture.evidencePath(`${tag}-successor.txt`);
    fixture.network.script(tag, [
      fixedTool('exec', { command: `printf 'first\\n' >> ${shQuote(firstToolOutput)}` }),
      fixedText('source execution completed after committing its checkpoint'),
      fixedTool('exec', { command: `printf 'successor\\n' >> ${shQuote(successorToolOutput)}` }),
      fixedText('recovery successor completed'),
    ]);

    // Produce checkpoint/conversation bytes with a complete real SubAgent execution.
    // Only those non-terminal progress artifacts seed the independent recovery task;
    // no outcome, binding, contract or tool result is handwritten into that task.
    const sourceResultDir = path.join(motion.clawDir, 'tasks', 'sync', 'subagent', `${tag}-source`);
    // Direct SubAgent runs must use the base registry. The root runtime registry
    // intentionally binds the parent-only async exec override.
    const subagentRegistry = motion.ctx.baseRegistry ?? motion.registry;
    await runSubagent({
      agentId: `${tag}-source`,
      parentActorId: motion.ctx.clawId,
      boundAccess: motion.access,
      permissionChecker: motion.ctx.permissionChecker!,
      clawDir: motion.clawDir,
      fs: motion.ctx.fs,
      llm: motion.ctx.llm!,
      registry: subagentRegistry,
      prompt: `E2E:${tag}`,
      systemPrompt: 'Phase 2284 real recovery source',
      resultDir: sourceResultDir,
      syncDir: motion.ctx.syncDir,
      timeoutMs: SUBAGENT_LONG_TIMEOUT_MS,
      maxSteps: 4,
    });
    expect(fixture.network.callCount(tag)).toBe(2);
    expect(readFileSync(firstToolOutput, 'utf8')).toBe('first\n');
    expect(existsSync(successorToolOutput)).toBe(false);

    // Stop the live dispatcher before driving the independent on-disk recovery owner.
    await motion.taskSystem.shutdown(1);
    const id = randomUUID();
    const task: SubAgentTask = {
      kind: 'subagent',
      id: makeFullTaskId(id),
      shortId: makeShortTaskId(id.slice(0, 8)),
      intent: `E2E:${tag}`,
      timeoutMs: INHERITED_ACCESS_RECOVERY_TIMEOUT_MS,
      maxSteps: 4,
      parentClawId: motion.ctx.clawId,
      createdAt: new Date().toISOString(),
      executionInput: {
        schema_version: 1,
        input: prepareSubagentInput({
          inheritedAccess: motion.ctx.access,
          parentActorId: motion.ctx.clawId,
          prompt: `E2E:${tag}`,
          systemPrompt: 'Phase 2284 real recovery source',
          tools: { manifest: createCanonicalToolManifest(subagentRegistry.getAll()) },
          toolProfile: 'subagent',
          budget: { timeoutMs: INHERITED_ACCESS_RECOVERY_TIMEOUT_MS, maxSteps: 4 },
        }),
      },
    };
    const resultDir = `tasks/queues/results/${task.id}`;
    const absoluteResultDir = path.join(motion.clawDir, resultDir);
    mkdirSync(absoluteResultDir, { recursive: true });
    cpSync(path.join(sourceResultDir, 'messages.json'), path.join(absoluteResultDir, 'messages.json'));
    cpSync(path.join(sourceResultDir, 'recovery'), path.join(absoluteResultDir, 'recovery'), { recursive: true });
    const runningPath = path.join(motion.clawDir, 'tasks', 'queues', 'running', `${task.id}.json`);
    writeFileSync(runningPath, JSON.stringify(task, null, 2));

    const runner = (access = motion.access) => createDefaultSubagentExecutionRunner({
      clawDir: motion.clawDir,
      syncDir: motion.ctx.syncDir,
      fs: motion.ctx.fs,
      llm: motion.ctx.llm!,
      registry: subagentRegistry,
      boundAccess: access,
      permissionChecker: motion.ctx.permissionChecker!,
    });
    const moveDone = vi.fn();
    const moveFailed = vi.fn();
    await executeSubAgentTask(task, new AbortController().signal, {
      fs: motion.ctx.fs,
      auditWriter: motion.instances.auditWriter,
      postProcessors: new Map(),
      moveTaskToDone: moveDone,
      moveTaskToFailed: moveFailed,
      execution: runner(decodeAgentAccessBinding({ ...motion.access, scope: 'c'.repeat(64) })),
      inputStore: createExecutionInputStore(motion.ctx.fs),
      deliverySink: { deliver: vi.fn() },
    });
    expect(moveDone).not.toHaveBeenCalled();
    expect(moveFailed).not.toHaveBeenCalled();
    expect(fixture.network.callCount(tag)).toBe(2);
    const inputPath = path.join(absoluteResultDir, 'execution', 'input.json');
    const before = JSON.parse(readFileSync(inputPath, 'utf8')) as { inputDigest: string; input: unknown };
    expect(before.inputDigest).toMatch(/^[a-f0-9]{64}$/);

    const restored = runner();
    const resume = vi.spyOn(restored, 'resume');
    await recoverTasks({
      fs: motion.ctx.fs,
      auditWriter: motion.instances.auditWriter,
      execution: restored,
    });
    expect(resume).not.toHaveBeenCalled();
    expect(existsSync(path.join(motion.clawDir, 'tasks', 'queues', 'pending', `${task.id}.json`))).toBe(true);
    expect(existsSync(runningPath)).toBe(false);
    const outcome = await consumeTaskExecution(task, new AbortController().signal, {
      fs: motion.ctx.fs,
      execution: restored,
      inputStore: createExecutionInputStore(motion.ctx.fs),
    });
    expect(outcome).toMatchObject({ sourceIsError: false, content: 'recovery successor completed' });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(fixture.network.callCount(tag)).toBe(4);
    expect(readFileSync(firstToolOutput, 'utf8')).toBe('first\n');
    expect(readFileSync(successorToolOutput, 'utf8')).toBe('successor\n');
    const after = JSON.parse(readFileSync(inputPath, 'utf8')) as { inputDigest: string; input: { inheritedAccess: unknown } };
    expect(after.inputDigest).toBe(before.inputDigest);
    expect(after.input).toEqual(before.input);
    expect(after.input.inheritedAccess).toEqual(motion.access);
    const link = JSON.parse(readFileSync(path.join(absoluteResultDir, EXECUTION_LINK_FILE), 'utf8')) as { attemptId: string };
    expect(link.attemptId).not.toBe(blockedAttemptId(absoluteResultDir));
    expect(JSON.parse(readFileSync(path.join(
      absoluteResultDir, 'execution', 'attempts', '2', 'claim.json',
    ), 'utf8'))).toMatchObject({
      startBasis: { kind: 'resume', previousAttemptId: blockedAttemptId(absoluteResultDir) },
      deadlineAtMs: Date.parse(task.createdAt) + task.timeoutMs,
    });
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

  it('V17: Memory dream and Evolution retro persist the Motion binding; Contract verifier executes a real readonly tool with the ordinary binding', async () => {
    const fixture = await createFixture();
    const motion = await fixture.root('motion');
    const alpha = await fixture.root('alpha');
    const dreamTag = 'v17-memory-dream';
    const dreamContract = makeContractYaml({
      id: dreamTag,
      title: `E2E:${dreamTag}`,
      goal: 'Produce a real archived source for RandomDream',
      subtasks: [{ id: 'task-1', description: 'complete before dream' }],
      verification: [],
    });
    const dreamContractId = await alpha.contractManager.create(dreamContract);
    await completeSubtask(alpha.contractManager, {
      contractId: dreamContractId, subtaskId: makeSubtaskId('task-1'), evidence: 'dream source completed',
    });
    await vi.waitFor(() => expect(existsSync(path.join(
      alpha.clawDir, 'contract', 'archive', 'completed', dreamContractId,
    ))).toBe(true));

    const motionFs = new NodeFileSystem({ baseDir: motion.clawDir });
    const chestnutFs = new NodeFileSystem({ baseDir: fixture.chestnutRoot });
    const topology = createClawTopology({
      fs: chestnutFs,
      chestnutRoot: makeChestnutRoot(fixture.chestnutRoot),
      motionDir: 'motion',
      sink: motion.instances.auditWriter,
    });
    fixture.network.script(dreamTag, [fixedText(
      `[DREAM_OUTPUT contract_id="${dreamContractId}"]Real dream output[/DREAM_OUTPUT]`,
    )]);
    const clawNotifier = createClawNotifier({
      fs: chestnutFs,
      audit: motion.instances.auditWriter,
      resolveTarget: makeClawNotifyTargetResolver(makeChestnutRoot(fixture.chestnutRoot)),
    });
    const dreamAuditSpy = vi.spyOn(motion.instances.auditWriter, 'write');
    try {
      await runRandomDream({
        clawTopology: topology,
        motionDir: motion.clawDir,
        taskSystem: motion.taskSystem,
        prepareSubagentInput: declaration => fixture.prepareRootInput(motion, declaration),
        fs: chestnutFs,
        motionFs,
        completionGate: createMemoryCompletionGate(motionFs),
        audit: motion.instances.auditWriter,
        pulseIntervalMs: 10,
        subagentTimeoutMs: 10_000,
        subagentMaxSteps: 2,
        notifyMotion: message => clawNotifier.notifyAsync('motion', message),
        shortIdIndex: {
          resolve: shortId => readFullTaskId(motion.taskSystem.resolveFullTaskId(shortId)),
        },
      });
      expect(dreamAuditSpy.mock.calls.some(
        call => call[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_JOB && call.includes('step=finished'),
      )).toBe(true);
      expect(dreamAuditSpy.mock.calls.some(
        call => call[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_WAIT_TIMEOUT
          || call[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_LATE_SETTLE_PENDING,
      )).toBe(false);
    } finally {
      dreamAuditSpy.mockRestore();
    }
    const dream = await fixture.observation(motion, dreamTag);
    expectInherited(dream, motion);
    expect(dream.input.toolProfile).toBe('subagent');

    const retroTag = 'v17-evolution-retro';
    fixture.network.script(retroTag, [fixedText('retro declaration completed')]);
    await scheduleRetro({
      targetClaw: 'alpha',
      contractId: dreamContractId,
      contractYaml: `title: E2E:${retroTag}\ngoal: real retrospective declaration`,
      motionFs,
      motionAudit: motion.instances.auditWriter,
      motionBaseDir: motion.clawDir,
      audit: motion.instances.auditWriter,
      retroSubagentTimeoutMs: 10_000,
      taskSystem: motion.taskSystem,
      prepareSubagentInput: declaration => fixture.prepareRootInput(motion, declaration),
    });
    const retro = await fixture.observation(motion, retroTag);
    expectInherited(retro, motion);
    expect(retro.input.toolProfile).toBe('subagent');

    const verifierTag = 'v17-contract-verifier';
    const verifierContractId = await alpha.contractManager.create(makeContractYaml({
      title: 'Phase 2284 verifier source',
      goal: 'Verify through a real readonly tool',
      subtasks: [{ id: 'task-1', description: 'verifier reads progress' }],
      verification: [],
    }));
    fixture.network.script(verifierTag, [
      fixedTool('read', { path: `../contract/active/${verifierContractId}/progress.json` }),
      fixedTool('done', { result: JSON.stringify({ passed: true, reason: 'real readonly evidence read' }) }),
    ]);
    const verdict = await runContractVerifier({
      access: alpha.access,
      permissionChecker: alpha.ctx.permissionChecker!,
      agentId: 'verifier-phase2284-v17',
      clawId: 'alpha',
      clawDir: alpha.clawDir,
      contractId: verifierContractId,
      fs: alpha.ctx.fs,
      llm: alpha.ctx.llm!,
      audit: alpha.instances.auditWriter,
      prompt: `E2E:${verifierTag}`,
      toolRegistry: alpha.registry,
      fsFactory: baseDir => new NodeFileSystem({ baseDir }),
      maxSteps: 4,
    });
    expect(verdict).toMatchObject({ passed: true, structured: { reason: 'real readonly evidence read' } });
    const verifier = await fixture.observation(alpha, verifierTag);
    expectInherited(verifier, alpha);
    expect(verifier.input.toolProfile).toBe('readonly');
    expect(verifier.input.execution).toMatchObject({ callerKind: 'contract_verifier', allowShadow: false, allowSummon: false });
    expect(toolResults(verifier, 'read').join('\n')).toContain('subtasks');
  }, INHERITED_ACCESS_LONG_RUNNER_TIMEOUT_MS);

  it('V19: Summon → Shadow → ATS → SubAgent → CommandTool → real CLI creates the claimed legal contract', async () => {
    const fixture = await createFixture({ ordinary: false });
    const motion = await fixture.root('motion');
    const rootTag = 'v19-summon-root';
    const childTag = 'v19-summon-child';
    const contractId = 'phase2284-summon-contract';
    const source = path.join(motion.clawDir, 'clawspace', 'summon-contract.yaml');
    const { dump } = await import('js-yaml');
    writeFileSync(source, dump(makeContractYaml({
      id: contractId,
      title: 'Phase 2284 real Summon contract',
      goal: 'Created only by the production CLI action',
      subtasks: [{ id: 'task-1', description: 'real summoned work' }],
      verification: [],
    })));
    const list = fixture.cliProbe(motion, `${childTag}-list`, ['claw', 'list', '--summary']);
    const create = fixture.cliProbe(motion, `${childTag}-create`, [
      'contract', 'create', '--claw', 'alpha', '--file', source,
    ]);
    fixture.network.script(childTag, [
      fixedTool('exec', { command: list.command }),
      fixedTool('exec', { command: create.command }),
      fixedTool('done', { result: `created ${contractId}` }),
    ]);
    await fixture.runRootTurn(motion, rootTag, fixedTool('summon', {
      goal: `E2E:${childTag} create contract ${contractId} for alpha`,
    }));
    const summoned = await fixture.observation(motion, childTag);
    expectInherited(summoned, motion);
    expect(readFileSync(list.exitCodePath, 'utf8')).toBe('0');
    expect(readFileSync(list.outputPath, 'utf8')).toContain('alpha');
    expect(readFileSync(create.exitCodePath, 'utf8'), readFileSync(create.outputPath, 'utf8')).toBe('0');
    expect(readFileSync(create.outputPath, 'utf8')).toContain(`Contract created: ${contractId} for claw alpha`);

    const contractPath = path.join(
      fixture.chestnutRoot, 'claws', 'alpha', 'contract', 'active', contractId, 'contract.yaml',
    );
    expect(existsSync(contractPath)).toBe(true);
    const claimPath = path.join(fixture.chestnutRoot, 'summons', summoned.actorId, 'creation-claim.json');
    expect(JSON.parse(readFileSync(claimPath, 'utf8'))).toMatchObject({
      summonId: summoned.actorId, targetExecutorId: 'alpha', contractId,
    });
    await vi.waitFor(() => expect(existsSync(path.join(
      motion.clawDir, 'tasks', 'queues', 'done', `${summoned.actorId}.json`,
    ))).toBe(true));
    expect(existsSync(path.join(motion.clawDir, 'tasks', 'queues', 'failed', `${summoned.actorId}.json`))).toBe(false);
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);


  it('V10/V12/V20: accepted Summon scope mismatch blocks before LLM, reaches real CLI status and parent inbox without terminal settlement or post-processing', async () => {
    const fixture = await createFixture({ ordinary: false });
    const motion = await fixture.root('motion');
    const gateTag = 'v20-dispatch-gate';
    const release = path.join(motion.clawDir, 'tasks', 'sync', 'exec', `${gateTag}.release`);
    mkdirSync(path.dirname(release), { recursive: true });
    fixture.network.script(gateTag, [
      fixedTool('exec', { command: `while [ ! -f ${shQuote(release)} ]; do sleep 0.05; done` }),
      fixedText('dispatch gate released'),
    ]);
    const acceptedGate = await fixture.invokeTool(motion, 'spawn', {
      intent: `E2E:${gateTag}`, async: true, timeoutMs: INHERITED_ACCESS_EXTENDED_TIMEOUT_MS, maxSteps: 4,
    });
    expect(acceptedGate.success).toBe(true);
    // The accepted task holds the single dispatch slot once the owner writes its
    // execution link. Waiting for the later LLM→exec marker made the gate depend
    // on a full model round-trip and Vitest's unowned 1s default; the prepared
    // input sidecar alone is too early (it exists before claim/admission). The
    // release file still keeps the child inside exec once it arrives.
    const gateExecution = await fixture.admittedObservation(motion, gateTag);
    expect(gateExecution.actorId).not.toBe(motion.ctx.clawId);
    expect(gateExecution.outcome).toBeUndefined();

    const blockedTag = 'v20-accepted-summon-blocked';
    await fixture.runRootTurn(motion, 'v20-summon-root', fixedTool('summon', { goal: `E2E:${blockedTag}` }));
    const pendingDir = path.join(motion.clawDir, 'tasks', 'queues', 'pending');
    const pendingName = readdirSync(pendingDir).find(name => {
      if (!name.endsWith('.json')) return false;
      return readFileSync(path.join(pendingDir, name), 'utf8').includes(`E2E:${blockedTag}`);
    });
    expect(pendingName).toBeDefined();
    const pendingPath = path.join(pendingDir, pendingName!);
    const originalBytes = readFileSync(pendingPath, 'utf8');
    const evidencePath = path.join(motion.clawDir, 'tasks', 'sync', 'exec', `${blockedTag}.original-task.json`);
    writeFileSync(evidencePath, originalBytes);
    const pendingTask = JSON.parse(originalBytes) as {
      postProcessor?: string;
      executionInput: { input: { inheritedAccess: { scope: string } } };
    };
    expect(pendingTask.postProcessor).toBe('summon-contract-extract');
    pendingTask.executionInput.input.inheritedAccess.scope = 'f'.repeat(64);
    writeFileSync(pendingPath, JSON.stringify(pendingTask, null, 2));
    expect(readFileSync(evidencePath, 'utf8')).toBe(originalBytes);
    writeFileSync(release, 'release dispatch gate');

    const blocked = await fixture.observation(motion, blockedTag);
    expect(blocked.outcome).toMatchObject({
      kind: 'failed',
      recovery: 'execution_context',
      cause: { code: 'scope_mismatch', stage: 'input_admission' },
    });
    expect(blocked.access.scope).toBe('f'.repeat(64));
    expect(fixture.network.callCount(blockedTag)).toBe(0);
    expect(readFileSync(evidencePath, 'utf8')).toBe(originalBytes);
    expect(existsSync(path.join(blocked.resultPath, 'post-process-input.json'))).toBe(false);
    expect(existsSync(path.join(motion.clawDir, 'tasks', 'queues', 'done', `${blocked.actorId}.json`))).toBe(false);
    expect(existsSync(path.join(motion.clawDir, 'tasks', 'queues', 'failed', `${blocked.actorId}.json`))).toBe(false);
    expect(existsSync(path.join(motion.clawDir, 'tasks', 'queues', 'running', `${blocked.actorId}.json`))).toBe(true);

    const noticePath = path.join(blocked.resultPath, 'execution-context-notice.json');
    await vi.waitFor(() => expect(JSON.parse(readFileSync(noticePath, 'utf8'))).toMatchObject({
      code: 'scope_mismatch', receipt: { kind: 'accepted' },
    }));
    const reader = createInboxReader(
      new NodeFileSystem({ baseDir: motion.clawDir }), motion.instances.auditWriter, '.',
    );
    expect(await reader.init()).toMatchObject({ kind: 'ready' });
    const inbox = await reader.drainAndDeliver();
    expect(inbox.kind).toBe('complete');
    if (inbox.kind !== 'complete') throw new Error('blocked notice inbox was not readable');
    const messages = inbox.entries.map(entry => entry.message);
    const notice = messages.find(message => message.metadata?.taskId === blocked.actorId);
    expect(notice).toMatchObject({
      type: 'task_execution_blocked', from: 'system', to: 'motion', content: blocked.outcome!.content,
      metadata: { status: 'blocked', attemptId: expect.any(String), evidenceRef: expect.any(String) },
    });
    expect(messages.some(message => message.type === 'task_result' && message.metadata?.taskId === blocked.actorId)).toBe(false);

    const cli = await fixture.realCli(['subagent', 'list', '--claw', 'motion', '--json']);
    expect(cli.status, `${cli.stdout}\n${cli.stderr}`).toBe(0);
    const projected = JSON.parse(cli.stdout) as {
      entries: Array<Record<string, unknown> & { identity?: { runId?: string } }>;
    };
    const entry = projected.entries.find(candidate => candidate.identity?.runId === blocked.actorId);
    expect(entry).toMatchObject({
      status: 'blocked', state: 'settled', blockedReason: blocked.outcome!.content,
      evidenceRef: blocked.outcome!.evidenceRef,
      outcome: { recovery: 'execution_context', cause: { code: 'scope_mismatch' } },
    });
  }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);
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

});
