/** Phase 2476 Step M: real production owners with one gated offline provider. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assemble, createRootConfig } from '../../src/assembly/index.js';
import { loadClawConfig } from '../../src/assembly/config/config-load.js';
import {
  DAEMON_FILE_ROUTING,
  DAEMON_INBOX_MESSAGE_TYPES,
} from '../../src/daemon/index.js';
import { createInterruptTargetStore } from '../../src/daemon/interrupt-target.js';
import { createInterruptDelivery } from '../../src/daemon/interrupt-delivery.js';
import { startDaemonLoop } from '../../src/daemon/daemon-loop.js';
import { createDaemonTurnStateStore } from '../../src/daemon/turn-state.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { resolveClawConfigPath } from '../../src/foundation/claw-identity/index.js';
import { writeInboxAsync } from '../../src/foundation/messaging/index.js';
import { legacyProviderFactory } from '../foundation/llm-orchestrator/provider-test-fixtures.js';

const scenario = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const identity = scenario.identity ?? 'claw';
const rootConfig = createRootConfig({
  fsFactory: baseDir => new NodeFileSystem({ baseDir }),
  chestnutRoot: scenario.root,
  env: process.env,
});
const globalConfig = rootConfig.loadGlobal();
const clawDir = identity === 'motion'
  ? path.join(scenario.root, 'motion')
  : path.join(scenario.root, 'claws', scenario.clawId);
const clawConfig = identity === 'claw'
  ? loadClawConfig(
      { fsFactory: baseDir => new NodeFileSystem({ baseDir }), chestnutRoot: scenario.root, env: process.env },
      resolveClawConfigPath(scenario.root, scenario.clawId),
    )
  : undefined;
if (identity === 'claw' && !clawConfig) throw new Error('interrupt child claw config is missing');

function emit(type, fields = {}) {
  if (process.connected) process.send({ type, pid: process.pid, ...fields });
}

function crashAfterObservedOperation(type, fields, code) {
  return new Promise(() => {
    if (!process.connected) process.exit(code);
    process.send({ type, pid: process.pid, ...fields }, () => process.exit(code));
  });
}

const observations = { checkpointAttempts: 0, checkpoints: 0, commits: 0, acks: 0, controlClaims: 0 };
const faults = {
  dialogSave: scenario.failDialogSaveOnce === true,
  ack: scenario.failAckOnce === true,
  inputsReceipt: scenario.failInputsReceiptOnce === true,
};
let releaseCheckpoint;
const normalized = value => path.normalize(String(value));
const isAgentRelative = baseDir => path.resolve(baseDir) === path.resolve(clawDir);

function decorateFileSystem(baseDir) {
  const real = new NodeFileSystem({ baseDir });
  if (!isAgentRelative(baseDir)) return real;
  return new Proxy(real, {
    get(target, property) {
      if (property === 'writeAtomic' || property === 'writeAtomicExisting') {
        return async (relative, content) => {
          const file = normalized(relative);
          if (file === normalized('dialog/current.json') && content.includes('"inboxId"')) {
            observations.checkpointAttempts++;
            if (scenario.holdBeforeCheckpoint === observations.checkpointAttempts) {
              emit('checkpoint_attempt', { count: observations.checkpointAttempts });
              await new Promise(resolve => { releaseCheckpoint = resolve; });
            }
            if (faults.dialogSave) {
              faults.dialogSave = false;
              emit('save_fault', { count: observations.checkpointAttempts });
              throw Object.assign(new Error('injected interrupted save failure'), { code: 'EIO' });
            }
          }
          if (
            faults.inputsReceipt
            && file.includes(normalized('system/interrupts/stop-'))
            && file.endsWith('inputs.json')
          ) {
            faults.inputsReceipt = false;
            emit('receipt_fault', { path: file });
            throw Object.assign(new Error('injected inputs receipt failure'), { code: 'EIO' });
          }
          const result = await target[property](relative, content);
          if (file === normalized('dialog/current.json') && content.includes('"inboxId"')) {
            observations.checkpoints++;
            const fields = { count: observations.checkpoints };
            if (scenario.crashOnCheckpoint === observations.checkpoints) {
              return crashAfterObservedOperation('checkpoint', fields, 71);
            }
            emit('checkpoint', fields);
            if (scenario.holdOnCheckpoint === observations.checkpoints) {
              await new Promise(resolve => { releaseCheckpoint = resolve; });
            }
          }
          if (file === normalized('dialog/turn-transaction.json') && content.includes('"state": "committed"')) {
            observations.commits++;
            const fields = { count: observations.commits };
            if (scenario.crashOnCommit) return crashAfterObservedOperation('commit', fields, 72);
            emit('commit', fields);
          }
          if (file.includes(normalized('system/interrupts/stop-')) && file.endsWith('inputs.json')) {
            emit('inputs_done', { path: file });
          }
          if (file.includes(normalized('system/interrupts/stop-')) && file.endsWith('delivery.json')) {
            emit('delivery_done', { path: file });
          }
          return result;
        };
      }
      if (property === 'move' || property === 'moveDirAtomic') {
        return async (from, to) => {
          const source = normalized(from);
          const destination = normalized(to);
          if (scenario.failStagePublish && source.includes(`${path.sep}stage-`)) {
            throw Object.assign(new Error('injected stage publication failure'), { code: 'EIO' });
          }
          const acknowledging = source.includes(`${path.sep}inflight${path.sep}`)
            && destination.includes(`${path.sep}done${path.sep}`);
          const inboxRaw = acknowledging ? await target.read(source) : undefined;
          if (acknowledging && faults.ack && !inboxRaw.includes('type: user_interrupt')) {
            faults.ack = false;
            emit('ack_fault', { file: path.basename(source) });
            throw Object.assign(new Error('injected interrupted ack failure'), { code: 'EIO' });
          }
          await target[property](from, to);
          if (source.includes(`${path.sep}stage-`) && destination.includes(`${path.sep}open-`)) {
            emit('target_open', { traceId: path.basename(destination).slice('open-'.length) });
          }
          if (source.includes(`${path.sep}open-`) && destination.includes(`${path.sep}end-`)) {
            emit('target_end', { traceId: path.basename(destination).slice('end-'.length) });
          }
          if (source.includes(`${path.sep}inflight${path.sep}`) && destination.includes(`${path.sep}done${path.sep}`)) {
            const raw = inboxRaw ?? await target.read(destination);
            if (raw.includes('type: user_interrupt')) {
              emit('control_ack', { file: path.basename(destination) });
            } else {
              observations.acks++;
              const fields = { count: observations.acks, file: path.basename(destination) };
              if (scenario.crashAfterAcks === observations.acks) {
                return crashAfterObservedOperation('ack', fields, 73);
              }
              emit('ack', fields);
            }
          }
          if (source.includes(`${path.sep}pending${path.sep}`) && destination.includes(`${path.sep}inflight${path.sep}`)) {
            const raw = await target.read(destination);
            if (raw.includes('type: user_interrupt')) {
              observations.controlClaims++;
              const fields = { count: observations.controlClaims, file: path.basename(source) };
              if (scenario.crashOnControlClaim) {
                return crashAfterObservedOperation('control_claim', fields, 74);
              }
              emit('control_claim', fields);
            }
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const providerCalls = [];
function textContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(block => {
    if (block?.type === 'text') return block.text;
    if (block?.type === 'tool_result') return block.content;
    return '';
  }).filter(Boolean).join('\n');
}

function offlineMeter(model) {
  return {
    descriptor: {
      revision: 'interrupt-runtime-offline-v1', provider: model, model,
      api: 'offline', contextWindow: 1_000_000, profile: 'offline',
    },
    capability: { kind: 'complete_only' },
    measure: () => ({ kind: 'estimated', tokens: 1, method: 'deepseek-v41-text', reason: 'offline-test' }),
  };
}

async function waitForProviderRelease(call, options) {
  await new Promise((resolve, reject) => {
    call.release = outcome => {
      call.outcome = outcome;
      resolve();
    };
    const abort = () => {
      call.aborted = true;
      emit('provider_aborted', { call: call.index, reason: options.signal?.reason });
      if (!scenario.holdProviderAfterAbort) reject(new Error('offline provider aborted'));
    };
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
  });
}

function enterProvider(connection, options) {
  const call = {
    index: providerCalls.length,
    connection,
    texts: options.messages.map(message => textContent(message.content)),
    aborted: false,
    outcome: undefined,
    release: undefined,
  };
  providerCalls.push(call);
  emit('provider_entered', { call: call.index, texts: call.texts });
  return call;
}

const providerFactory = legacyProviderFactory(connection => ({
  name: connection.providerId,
  model: connection.model,
  prepareInputMeter: async () => offlineMeter(connection.model),
  call: async options => {
    const call = enterProvider(connection, options);
    await waitForProviderRelease(call, options);
    if (call.outcome === 'error') throw new Error('injected offline provider failure');
    return { content: [{ type: 'text', text: `offline-${call.index}` }], stop_reason: 'end_turn' };
  },
  stream: options => (async function* () {
    const call = enterProvider(connection, options);
    await waitForProviderRelease(call, options);
    if (call.outcome === 'error') throw new Error('injected offline provider failure');
    yield { type: 'text_delta', delta: `offline-${call.index}` };
    yield { type: 'done', stopReason: 'end_turn' };
  })(),
}));

let instances;
let driver;
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    if (driver) {
      driver.requestStop();
      await driver.promise;
    }
    if (instances) await instances.dispose('interrupt-runtime-test-shutdown');
    emit('stopped', { providerCalls: providerCalls.length });
    process.exit(0);
  } catch (error) {
    emit('fatal', { error: String(error), stage: 'shutdown' });
    process.exit(1);
  }
}

process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
process.on('message', message => {
  void (async () => {
    if (message.type === 'release_checkpoint') {
      releaseCheckpoint?.();
      releaseCheckpoint = undefined;
      return;
    }
    if (message.type === 'release_provider') {
      const call = providerCalls[message.call];
      if (!call) throw new Error(`Unknown provider call ${message.call}`);
      call.release?.(message.outcome);
      return;
    }
    if (message.type === 'write_message') {
      const agentFs = new NodeFileSystem({ baseDir: clawDir });
      const item = message.message;
      await writeInboxAsync(agentFs, '.', {
        id: item.id,
        type: item.type ?? 'user_chat',
        from: item.from ?? 'user',
        to: item.to ?? scenario.clawId,
        content: item.body ?? `body-${item.id}`,
        priority: item.priority ?? 'normal',
        timestamp: new Date().toISOString(),
        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
      }, instances.auditWriter);
      emit('message_written', { id: item.id });
      return;
    }
    if (message.type === 'shutdown') {
      await shutdown();
      return;
    }
    throw new Error(`Unknown interrupt child command ${message.type}`);
  })().catch(error => emit('command_error', { command: message.type, error: String(error) }));
});

try {
  const agentFs = decorateFileSystem(clawDir);
  const turnState = createDaemonTurnStateStore({ fs: agentFs, clawId: scenario.clawId, daemonPid: process.pid });
  const targets = createInterruptTargetStore({
    fs: agentFs,
    clawId: scenario.clawId,
    onWarning: error => emit('target_warning', { error: String(error) }),
  });
  const base = {
    clawId: scenario.clawId,
    clawDir,
    globalConfig,
    turnState,
    createInterruptTargets: () => targets,
  };
  const config = identity === 'motion'
    ? { ...base, identity: 'motion' }
    : { ...base, identity: 'claw', clawConfig };
  instances = await assemble(config, {
    auditFileRouting: [DAEMON_FILE_ROUTING],
    inboxMessageTypes: [...DAEMON_INBOX_MESSAGE_TYPES],
  }, { fsFactory: decorateFileSystem, providerFactory });
  await instances.runtime.initialize();
  turnState.reconcileIdle();
  const writeAudit = instances.auditWriter.write.bind(instances.auditWriter);
  instances.auditWriter.write = (type, ...columns) => {
    if (columns.includes('context=interrupt_settlement')) {
      emit('recovery_error', { auditType: type, columns });
    }
    return writeAudit(type, ...columns);
  };

  const originalRun = instances.eventLoop.run.bind(instances.eventLoop);
  instances.eventLoop.run = async () => {
    emit('iteration_started');
    try {
      await originalRun();
    } finally {
      emit('iteration_finished', { providerCalls: providerCalls.length });
    }
  };
  const delivery = createInterruptDelivery({
    fs: agentFs,
    clawId: scenario.clawId,
    audit: instances.auditWriter,
    targets,
  });
  driver = startDaemonLoop({
    fsFactory: decorateFileSystem,
    eventLoop: instances.eventLoop,
    agentDir: clawDir,
    clawId: scenario.clawId,
    label: '[interrupt lifecycle integration]',
    audit: instances.auditWriter,
    turnState,
    interrupts: {
      targets,
      delivery,
      currentTarget: () => instances.runtime.getCurrentTraceId(),
    },
    onFatalExhausted: async () => {
      emit('fatal', { error: 'daemon loop fatal budget exhausted' });
      await shutdown();
    },
  });
  emit('ready', { providerCalls: providerCalls.length });
  await driver.promise;
} catch (error) {
  emit('fatal', { error: String(error), stack: error?.stack });
  try { if (instances) await instances.dispose('interrupt-runtime-startup-failure'); } catch { /* preserve primary */ }
  process.exit(1);
}
