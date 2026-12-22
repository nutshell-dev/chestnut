// Split from subagent-inherited-access.test.ts in Phase 2374 Step C.
import { createMemoryCompletionGate } from '../../src/assembly/motion-addons.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  fixedText,
  fixedTool,
  InheritedAccessFixture,
  type ExecutionObservation,
  type RootHandle,
} from '../helpers/inherited-access-fixture.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { makeChestnutRoot } from '../../src/foundation/claw-identity/index.js';
import { runRandomDream } from '../../src/core/memory/random-dream.js';
import { MEMORY_AUDIT_EVENTS } from '../../src/core/memory/audit-events.js';
import { createClawTopology, makeClawNotifyTargetResolver } from '../../src/core/claw-topology/index.js';
import { readFullTaskId } from '../../src/core/async-task-system/index.js';
import { createClawNotifier } from '../../src/foundation/messaging/index.js';
import { scheduleRetro } from '../../src/core/evolution-system/retro-scheduler.js';
import { runContractVerifier } from '../../src/core/contract/verifier-job.js';
import { makeSubtaskId } from '../../src/core/contract/types.js';
import { makeContractYaml } from '../helpers/contract-yaml.js';
import { completeSubtask } from '../helpers/contract-subtask.js';
import { SUBAGENT_LONG_TIMEOUT_MS } from '../helpers/test-timeouts.js';

/** A single real inherited-access chain gets 60s of runner/cleanup slack. */
const INHERITED_ACCESS_RUNNER_TIMEOUT_MS = 60_000;
/** Multi-chain cases run several real subprocess/LLM sequences in one test. */
const INHERITED_ACCESS_LONG_RUNNER_TIMEOUT_MS = 90_000;
/** Nested/gated chains need more than the ordinary 10s subagent budget. */
const INHERITED_ACCESS_EXTENDED_TIMEOUT_MS = 15_000;

afterEach(() => {
  vi.restoreAllMocks();
}, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

function expectInherited(observation: ExecutionObservation, root: RootHandle, parentActorId = root.ctx.clawId): void {
  expect(observation.actorId).not.toBe(root.ctx.clawId);
  expect(observation.parentActorId).toBe(parentActorId);
  expect(observation.access).toEqual(root.access);
  expect(observation.inputDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(observation.outcome).toMatchObject({ kind: 'completed' });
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

describe('Phase 2284 Step G real inherited-access dual-root chains', () => {
  describe('Motion + Alpha dual-root inherited-access chains', () => {
    let dualFixture: InheritedAccessFixture;
    let motion: RootHandle;
    let alpha: RootHandle;

    beforeAll(async () => {
      dualFixture = await InheritedAccessFixture.create({ lifecycle: 'suite' });
      motion = await dualFixture.root('motion');
      alpha = await dualFixture.root('alpha');
    }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

    afterAll(async () => {
      await dualFixture?.disposeAndFinalize();
    }, INHERITED_ACCESS_RUNNER_TIMEOUT_MS);

    it('V03/V16: Motion and ordinary shadow → synchronous spawn preserve two actor levels and reject shadow recursion', async () => {
      onTestFailed(() => dualFixture.markFailed());
      const fixture = dualFixture;
      const betaNeedle = 'phase2286-nested-beta-needle';
      const alphaNeedle = 'phase2286-nested-alpha-needle';
      writeFileSync(path.join(fixture.chestnutRoot, 'claws', 'beta', 'clawspace', 'needle.txt'), betaNeedle);
      writeFileSync(path.join(fixture.chestnutRoot, 'claws', 'alpha', 'clawspace', 'needle.txt'), alphaNeedle);
      for (const id of ['motion', 'alpha'] as const) {
        const root = id === 'motion' ? motion : alpha;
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

    it('V17: Memory dream and Evolution retro persist the Motion binding; Contract verifier executes a real readonly tool with the ordinary binding', async () => {
      onTestFailed(() => dualFixture.markFailed());
      const fixture = dualFixture;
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
  });
});
