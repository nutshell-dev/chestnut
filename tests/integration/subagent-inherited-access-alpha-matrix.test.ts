import { describeAgentExecutionAccess } from '../../src/assembly/agent-access.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  fixedText,
  fixedTool,
  InheritedAccessFixture,
  type ExecutionObservation,
  type RootHandle,
} from '../helpers/inherited-access-fixture.js';
import { cloneExecContext } from '../../src/foundation/tools/context.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { runSpawnSync } from '../../src/core/spawn-system/system.js';
import { runShadow } from '../../src/core/shadow-system/system.js';
import { SUBAGENT_LONG_TIMEOUT_MS } from '../helpers/test-timeouts.js';

// Split from subagent-inherited-access.test.ts in Phase 2373 Step B.
/** A single real inherited-access chain gets 60s of runner/cleanup slack. */
const INHERITED_ACCESS_RUNNER_TIMEOUT_MS = 60_000;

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

function shadowCompatibilityContext(root: RootHandle) {
  return cloneExecContext(root.ctx, { currentToolUseId: 'toolu_phase2284_shadow_compat' });
}

function shadowSnapshot(root: RootHandle) {
  return {
    systemPrompt: 'Phase 2284 real parent snapshot',
    tools: root.runtime.getToolsForLLM(),
    messages: [],
    manifestRevision: root.registry.getManifest?.().revision,
  };
}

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
