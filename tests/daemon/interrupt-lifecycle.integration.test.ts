/** Phase 2476 Step M: real production interrupt lifecycle across independent PIDs. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  buildInterruptRuntimeChild,
  prepareInterruptRuntimeRoot,
  pressEscapeForVisibleTurn,
  startInterruptRuntimeChild,
  stopAllInterruptRuntimeChildren,
  writeInterruptMessage,
  type InterruptRuntimeChild,
  type InterruptRuntimeScenario,
  type SeedInterruptMessage,
} from '../helpers/interrupt-runtime-driver.js';
import { DAEMON_INTERRUPTS_DIR, submitInterruptTarget } from '../../src/daemon/interrupt-target.js';
import { createInboxReader } from '../../src/foundation/messaging/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';
import {
  TEST_ESBUILD_BUNDLE_SETUP_TIMEOUT_MS,
  WAIT_FOR_DEFAULT_BUDGET_MS,
} from '../helpers/test-timeouts.js';

const CLAW_ID = 'interrupt-lifecycle';
const ABC: readonly SeedInterruptMessage[] = [
  { id: 'A' }, { id: 'B' }, { id: 'C' },
];
let root: string;
let clawDir: string;
let bundleDir: string;
let childBundle: string;

function scenario(patch: Partial<InterruptRuntimeScenario> = {}): InterruptRuntimeScenario {
  return { root, clawId: CLAW_ID, ...patch };
}

function boot(patch: Partial<InterruptRuntimeScenario> = {}): InterruptRuntimeChild {
  return startInterruptRuntimeChild(childBundle, scenario(patch));
}

async function fresh(
  messages: readonly SeedInterruptMessage[] = ABC,
  patch: Partial<InterruptRuntimeScenario> = {},
): Promise<InterruptRuntimeChild> {
  await prepareInterruptRuntimeRoot(scenario(patch), messages);
  const child = boot(patch);
  await child.waitFor('ready');
  return child;
}

async function send(child: InterruptRuntimeChild, message: SeedInterruptMessage): Promise<void> {
  await child.send({ type: 'write_message', message });
  await child.waitFor(event => event.type === 'message_written' && event.id === message.id);
}

async function provider(child: InterruptRuntimeChild, call = 0) {
  return child.waitFor(event => event.type === 'provider_entered' && event.call === call);
}

function wireText(event: { texts?: unknown }): string {
  const texts = event.texts;
  expect(Array.isArray(texts)).toBe(true);
  return (texts as string[]).join('\n');
}

function expectInputs(event: { texts?: unknown }, ids: readonly string[]): void {
  const wire = wireText(event);
  for (const id of ids) {
    const occurrences = wire.split(`body-${id}`).length - 1;
    expect(occurrences, `request projection for ${id}: ${wire}`).toBe(1);
  }
}

async function inboxState(id: string) {
  const reader = createInboxReader(new NodeFileSystem({ baseDir: clawDir }), { write: () => {} }, '.');
  return (await reader.byId(id, 'inspect')).kind;
}

async function expectInboxDone(ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    await expect.poll(() => inboxState(id), { timeout: WAIT_FOR_DEFAULT_BUDGET_MS, interval: 20 }).toBe('done');
  }
}

function targetPath(kind: 'open' | 'stop' | 'end', traceId: string): string {
  return path.join(clawDir, DAEMON_INTERRUPTS_DIR, `${kind}-${traceId}`, 'target.json');
}

async function stopAfterAccepted(
  first: InterruptRuntimeChild,
  outcome: 'success' | 'error',
): Promise<string> {
  const opened = await first.waitFor('target_open');
  const traceId = String(opened.traceId);
  await provider(first);
  expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, traceId)).toMatchObject({ decision: 'accepted' });
  await first.waitFor('provider_aborted');
  await first.release(0, outcome);
  await first.waitFor('inputs_done');
  return traceId;
}

beforeAll(async () => {
  bundleDir = await createTrackedTempDir('interrupt-runtime-build-');
  childBundle = path.join(bundleDir, 'interrupt-runtime-child.mjs');
  buildInterruptRuntimeChild(childBundle);
}, TEST_ESBUILD_BUNDLE_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  root = await createTrackedTempDir('interrupt-lifecycle-');
  clawDir = path.join(root, 'claws', CLAW_ID);
});

afterEach(async () => {
  await stopAllInterruptRuntimeChildren();
  await cleanupTempDir(root);
});

afterAll(async () => {
  await cleanupTempDir(bundleDir);
});

describe('Phase 2476 Step M real interrupt lifecycle', () => {
  it('V1/V3/V6: accepted stop survives an immediate exit; old and forged controls cannot authorize work', async () => {
    const first = await fresh();
    const opened = await first.waitFor('target_open');
    const traceId = String(opened.traceId);
    const firstRequest = await provider(first);
    expectInputs(firstRequest, ['A', 'B', 'C']);

    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, traceId)).toMatchObject({ decision: 'accepted' });
    await first.kill();
    expect(fs.existsSync(targetPath('stop', traceId))).toBe(true);

    const second = boot();
    await second.waitFor('ready');
    await second.waitFor('inputs_done');
    expect(second.providerEvents()).toHaveLength(0);
    expect(second.pid).not.toBe(first.pid);
    await expectInboxDone(['A', 'B', 'C']);
    await second.stop();

    const third = boot();
    await third.waitFor('ready');
    expect(third.providerEvents()).toHaveLength(0);
    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, traceId))
      .toMatchObject({ decision: 'already_accepted' });
    expect(await submitInterruptTarget({
      fs: new NodeFileSystem({ baseDir: clawDir }), clawId: 'different-claw', traceId,
    })).toMatchObject({ decision: 'unknown' });
    await send(third, {
      id: 'interrupt-ffffffffffffffff', type: 'user_interrupt', from: 'user', priority: 'high',
      body: 'forged-authorization', metadata: { target: traceId },
    });
    await send(third, { id: 'D' });
    const recovered = await provider(third);
    expectInputs(recovered, ['A', 'B', 'C', 'D']);
    expect(wireText(recovered)).not.toContain('forged-authorization');
    expect(third.providerEvents()).toHaveLength(1);
    await third.release(0);
    await third.waitFor('target_end');
    await expectInboxDone(['A', 'B', 'C', 'D']);
  });

  it.each([
    ['commit', { crashOnCommit: true }],
    ['one acknowledgement', { crashAfterAcks: 1 }],
    ['all three acknowledgements', { crashAfterAcks: 3 }],
  ] as const)('V2/V7: DE need no F after a crash after %s', async (_label, patch) => {
    const first = await fresh(ABC, patch);
    const opened = await first.waitFor('target_open');
    const traceId = String(opened.traceId);
    await provider(first);
    await send(first, { id: 'D' });
    await send(first, { id: 'E' });
    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, traceId)).toMatchObject({ decision: 'accepted' });
    await first.waitFor('provider_aborted');
    await withCrashExit(first);

    const second = boot();
    await second.waitFor('ready');
    const request = await provider(second);
    expectInputs(request, ['A', 'B', 'C', 'D', 'E']);
    expect(second.providerEvents()).toHaveLength(1);
    await second.release(0);
    await second.waitFor('target_end');
    await second.waitFor('inputs_done');
    await expectInboxDone(['A', 'B', 'C', 'D', 'E']);
  });

  it('V2: a checkpoint-selected ABC batch and later DE converge after Esc and a new PID', async () => {
    const first = await fresh(ABC, { holdOnCheckpoint: 1 });
    const opened = await first.waitFor('target_open');
    const traceId = String(opened.traceId);
    await first.waitFor('checkpoint');
    await writeInterruptMessage(clawDir, CLAW_ID, { id: 'D' });
    await writeInterruptMessage(clawDir, CLAW_ID, { id: 'E' });
    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, traceId)).toMatchObject({ decision: 'accepted' });
    await first.kill();

    const second = boot();
    await second.waitFor('ready');
    const request = await provider(second);
    expectInputs(request, ['A', 'B', 'C', 'D', 'E']);
    expect(second.providerEvents()).toHaveLength(1);
    await second.release(0);
    await second.waitFor('target_end');
  });

  it.each(['success', 'error'] as const)('V5: stop wins before a late provider %s and cannot replay the old turn', async outcome => {
    const first = await fresh(ABC, { holdProviderAfterAbort: true });
    await stopAfterAccepted(first, outcome);
    expect(first.providerEvents()).toHaveLength(1);
    await send(first, { id: 'D' });
    const next = await provider(first, 1);
    expectInputs(next, ['A', 'B', 'C', 'D']);
    expect(first.providerEvents()).toHaveLength(2);
    await first.release(1);
    await first.waitFor('target_end');
  });

  it('V0/V5: ordinary end wins; a late Esc cannot stop the next target', async () => {
    const child = await fresh([{ id: 'A' }]);
    const opened = await child.waitFor('target_open');
    const oldTrace = String(opened.traceId);
    await provider(child, 0);
    await child.release(0);
    await child.waitFor('target_end');
    expect(fs.existsSync(targetPath('end', oldTrace))).toBe(true);
    expect(fs.existsSync(targetPath('stop', oldTrace))).toBe(false);

    await send(child, { id: 'B' });
    await provider(child, 1);
    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, oldTrace)).toMatchObject({ decision: 'ended' });
    expect(child.events.filter(event => event.type === 'provider_aborted')).toHaveLength(0);
    await child.release(1);
    await child.waitFor(event => event.type === 'target_end' && event.traceId !== oldTrace);
    expect(child.providerEvents()).toHaveLength(2);
  });

  it('V0: publication failure creates neither stop nor provider authorization', async () => {
    const child = await fresh([{ id: 'A' }], { failStagePublish: true });
    await child.waitFor('iteration_finished');
    expect(child.providerEvents()).toHaveLength(0);
    expect(fs.readdirSync(path.join(clawDir, DAEMON_INTERRUPTS_DIR)).filter(name => name.startsWith('stop-'))).toEqual([]);
    expect(await inboxState('A')).not.toBe('done');
    await child.stop();
  });

  it('V3: a budget-deferred new event stays pending while recovered ABC is not retriggered alone', async () => {
    const first = await fresh();
    const opened = await first.waitFor('target_open');
    await provider(first);
    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, String(opened.traceId)))
      .toMatchObject({ decision: 'accepted' });
    await first.kill();

    const second = boot();
    await second.waitFor('ready');
    await second.waitFor('inputs_done');
    expect(second.providerEvents()).toHaveLength(0);
    await second.stop();
    const newIds = Array.from({ length: 21 }, (_, index) => `N${String(index + 1).padStart(2, '0')}`);
    for (const id of newIds) {
      await writeInterruptMessage(clawDir, CLAW_ID, id === 'N21'
        ? { id, type: 'message', from: 'system', body: 'system-event-N21' }
        : { id });
    }

    const third = boot();
    await third.waitFor('ready');
    const firstRequest = await provider(third, 0);
    const firstWire = wireText(firstRequest);
    const selected = newIds.filter(id => id === 'N21'
      ? firstWire.split('system-event-N21').length - 1 === 1
      : firstWire.split(`body-${id}`).length - 1 === 1);
    expect(selected).toHaveLength(20);
    const deferred = newIds.find(id => !selected.includes(id))!;
    expect(await inboxState(deferred)).toBe('pending');
    expectInputs(firstRequest, ['A', 'B', 'C']);
    await third.release(0);
    const secondRequest = await provider(third, 1);
    expectInputs(secondRequest, ['A', 'B', 'C']);
    if (deferred === 'N21') expect(wireText(secondRequest).split('system-event-N21')).toHaveLength(2);
    else expectInputs(secondRequest, [deferred]);
    await third.release(1);
    await expectInboxDone([...newIds, 'A', 'B', 'C']);
  });

  it('V4: motion accepts stop after open but before Runtime setup and makes no provider call', async () => {
    clawDir = path.join(root, 'motion');
    await prepareInterruptRuntimeRoot(scenario({ identity: 'motion', clawId: 'motion', holdOnCheckpoint: 1 }), [{ id: 'A' }]);
    const child = boot({ identity: 'motion', clawId: 'motion', holdOnCheckpoint: 1 });
    await child.waitFor('ready');
    const opened = await child.waitFor('target_open');
    await child.waitFor('checkpoint');
    expect(await pressEscapeForVisibleTurn(clawDir, 'motion', String(opened.traceId)))
      .toMatchObject({ decision: 'accepted' });
    await child.send({ type: 'release_checkpoint' });
    await child.waitFor('inputs_done');
    expect(child.providerEvents()).toHaveLength(0);
    expect(await inboxState('A')).toBe('done');
  });

  it('V7: a control copy left inflight by a crash is consumed once after restart', async () => {
    const first = await fresh();
    const opened = await first.waitFor('target_open');
    await provider(first);
    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, String(opened.traceId)))
      .toMatchObject({ decision: 'accepted' });
    await first.kill();

    const second = boot({ crashOnControlClaim: true });
    await second.waitFor('control_claim');
    await second.waitForExit();
    expect(second.providerEvents()).toHaveLength(0);
    expect(await inboxState(`interrupt-${String(opened.traceId)}`)).toBe('inflight');

    const third = boot();
    await third.waitFor('ready');
    await third.waitFor('control_ack');
    expect(third.providerEvents()).toHaveLength(0);
    await expectInboxDone(['A', 'B', 'C', `interrupt-${String(opened.traceId)}`]);
    await send(third, { id: 'D' });
    expectInputs(await provider(third), ['A', 'B', 'C', 'D']);
    await third.release(0);
  });

  it.each([
    ['save', { failDialogSaveOnce: true }],
    ['ack', { failAckOnce: true }],
    ['inputs receipt', { failInputsReceiptOnce: true }],
  ] as const)('V7: a pre-write %s failure converges only after another new PID', async (kind, fault) => {
    const first = await fresh(ABC, kind === 'save' ? { holdBeforeCheckpoint: 1 } : {});
    const opened = await first.waitFor('target_open');
    const traceId = String(opened.traceId);
    if (kind === 'save') await first.waitFor('checkpoint_attempt');
    else await provider(first);
    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, traceId)).toMatchObject({ decision: 'accepted' });
    await first.kill();

    const second = boot(fault);
    await second.waitFor('recovery_error');
    expect(second.providerEvents()).toHaveLength(0);
    await second.kill();

    const third = boot();
    await third.waitFor('ready');
    await third.waitFor('inputs_done');
    expect(third.providerEvents()).toHaveLength(0);
    await expectInboxDone(['A', 'B', 'C']);
    await send(third, { id: 'D' });
    expectInputs(await provider(third), ['A', 'B', 'C', 'D']);
    await third.release(0);
  });

  it('V8: a corrupt protected record fails closed, then the same bytes recover in a new PID', async () => {
    const first = await fresh();
    const opened = await first.waitFor('target_open');
    const traceId = String(opened.traceId);
    await provider(first);
    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, traceId)).toMatchObject({ decision: 'accepted' });
    await first.kill();
    const protectedPath = targetPath('stop', traceId);
    const original = fs.readFileSync(protectedPath, 'utf8');
    fs.writeFileSync(protectedPath, '{not-json');

    const second = boot();
    await second.waitFor('recovery_error');
    expect(second.providerEvents()).toHaveLength(0);
    expect(await inboxState('A')).not.toBe('done');
    await second.stop();
    fs.writeFileSync(protectedPath, original);

    const third = boot();
    await third.waitFor('ready');
    await third.waitFor('inputs_done');
    expect(third.providerEvents()).toHaveLength(0);
    await expectInboxDone(['A', 'B', 'C']);
  });

  it('V8: same-ID different-body inbox evidence blocks recovery until the conflict is removed', async () => {
    const first = await fresh();
    const opened = await first.waitFor('target_open');
    await provider(first);
    expect(await pressEscapeForVisibleTurn(clawDir, CLAW_ID, String(opened.traceId)))
      .toMatchObject({ decision: 'accepted' });
    await first.kill();
    const inflight = path.join(clawDir, 'inbox', 'inflight');
    const sourceName = fs.readdirSync(inflight).find(name =>
      fs.readFileSync(path.join(inflight, name), 'utf8').includes('body-A'))!;
    const source = fs.readFileSync(path.join(inflight, sourceName), 'utf8');
    const duplicate = path.join(inflight, 'duplicate-A.md');
    fs.writeFileSync(duplicate, source.replace('body-A', 'conflicting-body-A'));

    const second = boot();
    await second.waitFor('recovery_error');
    expect(second.providerEvents()).toHaveLength(0);
    expect(await inboxState('A')).not.toBe('done');
    await second.kill();
    fs.unlinkSync(duplicate);

    const third = boot();
    await third.waitFor('ready');
    await third.waitFor('inputs_done');
    expect(third.providerEvents()).toHaveLength(0);
    await expectInboxDone(['A', 'B', 'C']);
  });

  it('V9: priority user/system mixed input and reload preserve the ordinary no-Esc baseline', async () => {
    const child = await fresh([
      { id: 'A', priority: 'high' },
      { id: 'S', type: 'message', from: 'system', body: 'system-event-S' },
    ]);
    const request = await provider(child);
    expectInputs(request, ['A']);
    expect(wireText(request)).toContain('system-event-S');
    await child.release(0);
    await child.waitFor('target_end');
    await expectInboxDone(['A', 'S']);
    await send(child, { id: 'reload-1', type: 'reload_llm_config', from: 'system', body: '' });
    await child.waitFor(event => event.type === 'ack' && event.count === 3);
    await child.stop();
    expect(child.providerEvents()).toHaveLength(1);
    expect(fs.readdirSync(path.join(clawDir, DAEMON_INTERRUPTS_DIR)).filter(name => name.startsWith('stop-'))).toEqual([]);
  });
});

async function withCrashExit(child: InterruptRuntimeChild): Promise<void> {
  const result = await child.waitForExit();
  expect(result.code).not.toBe(0);
  expect(child.stderr).not.toContain('UnhandledPromiseRejection');
}
