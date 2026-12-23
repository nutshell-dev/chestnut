import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInboxReader } from '../../../src/foundation/messaging/inbox-reader.js';
import { createOutboxReader } from '../../../src/foundation/messaging/outbox-reader.js';
import type { ClaimDescriptor } from '../../../src/foundation/messaging/claim-record.js';
import type { ClaimRecord } from '../../../src/foundation/messaging/claim-observation-store.js';
import { encodeInbox } from '../../../src/foundation/messaging/codec-inbox.js';
import { encodeOutbox } from '../../../src/foundation/messaging/codec-outbox.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { decodeProcessRef, inspectProcessRef, type ProcessRefCapture } from '../../../src/foundation/process-exec/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { WAIT_FOR_DEFAULT_POLL_MS } from '../../helpers/test-timeouts.js';
import { PROCESS_EXEC_DEFAULT_TIMEOUT_MS } from '../../../src/foundation/process-exec/constants.js';

/** Vitest protection budget only; the tested I/O has its own owner. */

const CHANNELS = ['inbox', 'outbox'] as const;
type Channel = typeof CHANNELS[number];
type ReadyFile = {
  pid: number;
  claimName: string;
  recordPath: string;
  recordRaw: string;
  selfCapture: ProcessRefCapture;
};
type ChildResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};
type ChildHandle = {
  child: ChildProcess;
  result: ChildResult;
  done: Promise<void>;
  barrierDir: string;
};

const ORIGINAL_NAME = 'phase2096-消息-🌰.md';
const MESSAGE_ID = 'phase2096-real-claim';
const MESSAGE_BODY = 'first line\n中文与 🌰\n\nlast line with trailing newline\n';
const noopAudit = { write: () => { /* audit is outside this process integration */ } };

let bundleDir: string;
let fixtureBundle: string;
let tempDir: string;
let children: ChildHandle[];

function resolveEsbuildBin(): string {
  const pnpmDir = path.resolve(process.cwd(), 'node_modules/.pnpm');
  const candidates = fs.readdirSync(pnpmDir).filter(name => name.startsWith('esbuild@')).sort();
  for (const candidate of candidates) {
    const bin = path.join(pnpmDir, candidate, 'node_modules/esbuild/bin/esbuild');
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('esbuild bin not found under node_modules/.pnpm');
}

function fixtureSource(): string {
  const inboxReader = path.resolve(process.cwd(), 'src/foundation/messaging/inbox-reader.ts');
  const outboxReader = path.resolve(process.cwd(), 'src/foundation/messaging/outbox-reader.ts');
  const nodeFs = path.resolve(process.cwd(), 'src/foundation/fs/node-fs.ts');
  const processExec = path.resolve(process.cwd(), 'src/foundation/process-exec/index.ts');
  return `
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInboxReader } from ${JSON.stringify(inboxReader)};
import { createOutboxReader } from ${JSON.stringify(outboxReader)};
import { NodeFileSystem } from ${JSON.stringify(nodeFs)};
import { captureCurrentProcessRef } from ${JSON.stringify(processExec)};

const scenario = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const readyPath = path.join(scenario.barrierDir, 'ready.json');
const releasePath = path.join(scenario.barrierDir, 'release');
const waitLimitMs = 30000;
const waitPollMs = 10;

async function waitForRelease() {
  const deadline = Date.now() + waitLimitMs;
  while (!fs.existsSync(releasePath)) {
    if (Date.now() >= deadline) throw new Error('release barrier timeout: ' + releasePath);
    await new Promise(resolve => setTimeout(resolve, waitPollMs));
  }
}

try {
  const selfCapture = captureCurrentProcessRef();
  if (selfCapture.kind !== 'captured') {
    throw new Error('real current-process capture failed: ' + JSON.stringify(selfCapture));
  }
  const fileSystem = new NodeFileSystem({ baseDir: scenario.rootDir });
  const audit = { write: () => { /* no audit sink needed in the child */ } };
  let claimName;
  if (scenario.channel === 'inbox') {
    const reader = createInboxReader(fileSystem, audit, scenario.rootDir);
    const drained = await reader.drainAndDeliver();
    if (drained.kind !== 'complete') {
      throw new Error('drainAndDeliver failed: ' + JSON.stringify(drained) + '; error=' + String(drained.error));
    }
    if (drained.entries.length !== 1 || drained.handles.length !== 1) {
      throw new Error('expected one entry/handle: ' + JSON.stringify(drained));
    }
    const entry = drained.entries[0];
    const handle = drained.handles[0];
    if (entry.message.id !== scenario.messageId || entry.message.content !== scenario.messageBody) {
      throw new Error('delivered message changed: ' + JSON.stringify(entry.message));
    }
    if (handle.originalFileName !== scenario.originalName || handle.filePath !== entry.filePath) {
      throw new Error('entry/handle identity mismatch: ' + JSON.stringify({ entry, handle }));
    }
    claimName = path.basename(handle.filePath);
  } else if (scenario.channel === 'outbox') {
    const reader = createOutboxReader({ clawRoot: scenario.clawDir, fs: fileSystem, audit });
    const claimed = await reader.claimNext();
    if (claimed.status !== 'claimed') {
      throw new Error('claimNext failed: ' + JSON.stringify(claimed));
    }
    if (claimed.filename !== scenario.originalName || claimed.content !== scenario.messageRaw) {
      throw new Error('claimed message changed: ' + JSON.stringify(claimed));
    }
    claimName = path.basename(claimed.claimPath);
  } else {
    throw new Error('unsupported channel: ' + scenario.channel);
  }
  const match = /^mclaim_1_([0-9a-f-]+)\.md$/i.exec(claimName);
  if (match === null) throw new Error('production claim is not mclaim_1: ' + claimName);
  const recordPath = path.join(scenario.inflightDir + '-claims', match[1], 'record.json');
  const ready = {
    pid: process.pid,
    claimName,
    recordPath,
    recordRaw: fs.readFileSync(recordPath, 'utf8'),
    selfCapture,
  };
  const temporary = readyPath + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(ready));
  fs.renameSync(temporary, readyPath);
  await waitForRelease();
  process.stdout.write('CLAIM_HOLDER|ok\\n');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
`;
}

function dirs(channel: Channel) {
  switch (channel) {
    case 'inbox': {
      const base = path.join(tempDir, 'inbox');
      return {
        clawDir: tempDir,
        pendingDir: path.join(base, 'pending'),
        doneDir: path.join(base, 'done'),
        failedDir: path.join(base, 'failed'),
        inflightDir: path.join(base, 'inflight'),
      };
    }
    case 'outbox': {
      const clawDir = path.join(tempDir, 'claw');
      const base = path.join(clawDir, 'outbox');
      return {
        clawDir,
        pendingDir: path.join(base, 'pending'),
        doneDir: path.join(base, 'done'),
        failedDir: path.join(base, 'failed'),
        inflightDir: path.join(base, 'processing'),
      };
    }
  }
}

async function initReader(channel: Channel) {
  const layout = dirs(channel);
  const fileSystem = new NodeFileSystem({ baseDir: tempDir });
  switch (channel) {
    case 'inbox':
      return createInboxReader(fileSystem, noopAudit, layout.clawDir).init();
    case 'outbox':
      return createOutboxReader({ clawRoot: layout.clawDir, fs: fileSystem, audit: noopAudit }).init();
  }
}

function childDetail(holder: ChildHandle): string {
  return `pid=${holder.child.pid}; code=${holder.result.code}; signal=${holder.result.signal}\n`
    + `stdout=${holder.result.stdout}\nstderr=${holder.result.stderr}`;
}

function startHolder(channel: Channel, messageRaw: string): ChildHandle {
  const layout = dirs(channel);
  const barrierDir = path.join(tempDir, `barrier-${channel}`);
  fs.mkdirSync(barrierDir, { recursive: true });
  const scenarioPath = path.join(barrierDir, 'scenario.json');
  fs.writeFileSync(scenarioPath, JSON.stringify({
    channel,
    rootDir: tempDir,
    ...layout,
    barrierDir,
    originalName: ORIGINAL_NAME,
    messageId: MESSAGE_ID,
    messageBody: MESSAGE_BODY,
    messageRaw,
  }));
  const child = spawn(process.execPath, [fixtureBundle, scenarioPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'test' },
  });
  const result: ChildResult = { code: null, signal: null, stdout: '', stderr: '' };
  child.stdout.on('data', (data: Buffer) => { result.stdout += data.toString(); });
  child.stderr.on('data', (data: Buffer) => { result.stderr += data.toString(); });
  const holder: ChildHandle = {
    child,
    result,
    barrierDir,
    done: new Promise<void>(resolve => {
      child.once('close', (code, signal) => {
        result.code = code;
        result.signal = signal;
        resolve();
      });
    }),
  };
  children.push(holder);
  return holder;
}

async function waitForReady(holder: ChildHandle): Promise<ReadyFile> {
  const readyPath = path.join(holder.barrierDir, 'ready.json');
  const deadline = Date.now() + PROCESS_EXEC_DEFAULT_TIMEOUT_MS;
  for (;;) {
    if (fs.existsSync(readyPath)) {
      return JSON.parse(fs.readFileSync(readyPath, 'utf8')) as ReadyFile;
    }
    if (holder.result.code !== null || holder.result.signal !== null) {
      throw new Error(`holder exited before ready\n${childDetail(holder)}`);
    }
    if (Date.now() >= deadline) throw new Error(`ready barrier timeout\n${childDetail(holder)}`);
    await new Promise<void>(resolve => setTimeout(resolve, WAIT_FOR_DEFAULT_POLL_MS));
  }
}

function releaseHolder(holder: ChildHandle): void {
  const releasePath = path.join(holder.barrierDir, 'release');
  const temporary = `${releasePath}.tmp`;
  fs.writeFileSync(temporary, 'release');
  fs.renameSync(temporary, releasePath);
}

function mdFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith('.md')).sort();
}

function descriptorFrom(ready: ReadyFile, channel: Channel): ClaimDescriptor {
  const descriptor = JSON.parse(ready.recordRaw) as ClaimDescriptor;
  expect(descriptor).toMatchObject({
    version: 1,
    channel,
    originalName: ORIGINAL_NAME,
    claimName: ready.claimName,
  });
  return descriptor;
}

function observationRecords(channel: Channel): ClaimRecord[] {
  const observationRoot = `${dirs(channel).inflightDir}-observations`;
  if (!fs.existsSync(observationRoot)) return [];
  const records: ClaimRecord[] = [];
  const attempts = fs.readdirSync(observationRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const attempt of attempts) {
    const attemptDir = path.join(observationRoot, attempt.name);
    const names = fs.readdirSync(attemptDir)
      .filter(name => /^\d+\.json$/.test(name))
      .sort((left, right) => parseInt(left, 10) - parseInt(right, 10));
    for (const name of names) {
      records.push(JSON.parse(fs.readFileSync(path.join(attemptDir, name), 'utf8')) as ClaimRecord);
    }
  }
  return records;
}

beforeAll(async () => {
  bundleDir = await createTrackedTempDir('messaging-claim-reference-build-');
  const fixtureSourcePath = path.join(bundleDir, 'claim-holder.ts');
  fixtureBundle = path.join(bundleDir, 'claim-holder.mjs');
  fs.writeFileSync(fixtureSourcePath, fixtureSource());
  execFileSync(resolveEsbuildBin(), [
    fixtureSourcePath,
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node20',
    `--outfile=${fixtureBundle}`,
  ], { stdio: 'pipe' });
}, PROCESS_EXEC_DEFAULT_TIMEOUT_MS * 2);

beforeEach(async () => {
  tempDir = await createTrackedTempDir('messaging-claim-reference-process-');
  children = [];
});

function seedPending(channel: Channel): Buffer {
  const common = {
    id: MESSAGE_ID,
    from: 'phase2096-integration',
    content: MESSAGE_BODY,
    priority: 'normal' as const,
    timestamp: '2026-11-10T12:00:00.000Z',
    metadata: { trace: 'real-process-claim' },
  };
  const messageBytes = Buffer.from(channel === 'inbox'
    ? encodeInbox({ ...common, type: 'message', to: 'claw' })
    : encodeOutbox({ ...common, type: 'report', to: 'motion' }));
  const layout = dirs(channel);
  fs.mkdirSync(layout.pendingDir, { recursive: true });
  fs.writeFileSync(path.join(layout.pendingDir, ORIGINAL_NAME), messageBytes);
  return messageBytes;
}

afterEach(async () => {
  for (const holder of children) {
    if (holder.child.exitCode === null && holder.child.signalCode === null) {
      holder.child.kill('SIGKILL');
    }
  }
  await Promise.all(children.map(holder => holder.done));
  await cleanupTempDir(tempDir);
});

afterAll(async () => {
  await cleanupTempDir(bundleDir);
});

describe('Messaging mclaim real process reference', () => {
  it.each(CHANNELS)('retains a live %s claim, then restores its original name, exact bytes, and record after normal exit', async channel => {
    const messageBytes = seedPending(channel);
    const layout = dirs(channel);
    const holder = startHolder(channel, messageBytes.toString('utf8'));
    const ready = await waitForReady(holder);
    expect(ready.pid).toBe(holder.child.pid);
    const claimPath = path.join(layout.inflightDir, ready.claimName);
    expect(mdFiles(layout.pendingDir)).toEqual([]);
    expect(mdFiles(layout.inflightDir)).toEqual([ready.claimName]);
    expect(fs.readFileSync(claimPath)).toEqual(messageBytes);
    const descriptor = descriptorFrom(ready, channel);
    if (descriptor.capture.kind !== 'captured') {
      throw new Error(`production claim was not captured: ${ready.recordRaw}`);
    }
    const decoded = decodeProcessRef(descriptor.capture.value);
    expect(decoded.kind, JSON.stringify(decoded)).toBe('decoded');
    if (decoded.kind !== 'decoded') throw new Error(JSON.stringify(decoded));
    expect(JSON.parse(decoded.value)).toMatchObject({ pid: ready.pid });
    expect(inspectProcessRef(decoded.value)).toMatchObject({ kind: 'alive' });
    if (ready.selfCapture.kind !== 'captured') {
      throw new Error(`child self-capture was not captured: ${JSON.stringify(ready.selfCapture)}`);
    }
    const selfDecoded = decodeProcessRef(ready.selfCapture.value);
    expect(selfDecoded.kind, JSON.stringify(selfDecoded)).toBe('decoded');
    if (selfDecoded.kind !== 'decoded') throw new Error(JSON.stringify(selfDecoded));
    expect(JSON.parse(selfDecoded.value)).toMatchObject({
      pid: ready.pid,
      startTime: JSON.parse(decoded.value).startTime,
    });

    const liveInit = await initReader(channel);
    if (channel === 'inbox') expect(liveInit).toEqual({ kind: 'ready', recovered: 0 });
    expect(mdFiles(layout.pendingDir)).toEqual([]);
    expect(mdFiles(layout.inflightDir)).toEqual([ready.claimName]);
    expect(fs.readFileSync(claimPath)).toEqual(messageBytes);
    expect(fs.readFileSync(ready.recordPath, 'utf8')).toBe(ready.recordRaw);
    const liveRecords = observationRecords(channel);
    expect(liveRecords.map(record => record.event)).toEqual(['process_observed', 'decision']);
    expect(liveRecords[0].process).toMatchObject({
      decoded: { kind: 'decoded', value: descriptor.capture.value },
      observed: { kind: 'alive' },
    });
    expect(liveRecords[1]).toMatchObject({ decision: { kind: 'retain', reason: 'alive' } });
    expect(liveRecords[1].process).toStrictEqual(liveRecords[0].process);

    releaseHolder(holder);
    await holder.done;
    expect(holder.result.code, childDetail(holder)).toBe(0);
    expect(holder.result.signal, childDetail(holder)).toBeNull();
    expect(holder.result.stdout, childDetail(holder)).toContain('CLAIM_HOLDER|ok');
    expect(inspectProcessRef(decoded.value)).toMatchObject({ kind: 'gone', reason: 'absent' });

    const recoveredInit = await initReader(channel);
    if (channel === 'inbox') expect(recoveredInit).toEqual({ kind: 'ready', recovered: 1 });
    expect(mdFiles(layout.inflightDir)).toEqual([]);
    expect(mdFiles(layout.pendingDir)).toEqual([ORIGINAL_NAME]);
    expect(fs.readFileSync(path.join(layout.pendingDir, ORIGINAL_NAME))).toEqual(messageBytes);
    expect(fs.readFileSync(ready.recordPath, 'utf8')).toBe(ready.recordRaw);
    expect(descriptorFrom(ready, channel)).toEqual(descriptor);
    const allRecords = observationRecords(channel);
    const goneObservation = allRecords.find(record =>
      record.event === 'process_observed' && record.process?.observed?.kind === 'gone');
    expect(goneObservation, JSON.stringify(allRecords)).toBeDefined();
    expect(goneObservation?.process).toMatchObject({
      decoded: { kind: 'decoded', value: descriptor.capture.value },
      observed: { kind: 'gone', reason: 'absent' },
    });
    const reclaimDecision = allRecords.find(record =>
      record.event === 'decision' && record.attemptId === goneObservation?.attemptId);
    expect(reclaimDecision, JSON.stringify(allRecords)).toMatchObject({
      event: 'decision',
      decision: { kind: 'reclaim', reason: 'process_gone' },
    });
    expect(reclaimDecision?.process).toStrictEqual(goneObservation?.process);
    expect(allRecords).toHaveLength(4);
    expect(allRecords).toEqual(expect.arrayContaining([
      ...liveRecords,
      goneObservation!,
      reclaimDecision!,
    ]));
  }, 60_000);
});
