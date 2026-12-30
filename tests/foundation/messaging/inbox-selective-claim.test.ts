import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import {
  createInboxReader,
  createInboxWriter,
  MESSAGING_WRITER_LIMITS_DEFAULT,
  type InboxIdentityResult,
  type InboxReader,
  type InboxWriter,
} from '../../../src/foundation/messaging/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const audit = { write() { /* noop */ } };

let root: string;
let pendingDir: string;
let inflightDir: string;
let doneDir: string;
let fs: FileSystem;
let reader: InboxReader;
let writer: InboxWriter;

beforeEach(async () => {
  root = await createTrackedTempDir('inbox-selective-claim-');
  pendingDir = path.join(root, 'inbox/pending');
  inflightDir = path.join(root, 'inbox/inflight');
  doneDir = path.join(root, 'inbox/done');
  fs = createNoFsyncFileSystem(root);
  reader = createInboxReader(fs, audit, root);
  writer = createInboxWriter(fs, '.', audit, MESSAGING_WRITER_LIMITS_DEFAULT);
  await reader.init();
});

afterEach(async () => {
  await cleanupTempDir(root);
});

async function writeMessage(
  id: string,
  content = `body-${id}`,
  metadata?: Record<string, string>,
): Promise<void> {
  await writer.write({
    id,
    type: 'message',
    from: 'sender',
    to: 'receiver',
    content,
    priority: 'normal',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...(metadata !== undefined && { metadata }),
  });
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const names = (await fsAsync.readdir(dir)).sort();
  return Object.fromEntries(await Promise.all(names.map(async name => [
    name,
    await fsAsync.readFile(path.join(dir, name), 'utf8'),
  ])));
}

function expectClaimed(result: InboxIdentityResult): Extract<InboxIdentityResult, { kind: 'claimed' }> {
  expect(result.kind).toBe('claimed');
  if (result.kind !== 'claimed') throw new Error('expected a claimed result');
  return result;
}

function wrapFs(overrides: Partial<FileSystem>): FileSystem {
  return new Proxy(fs, {
    get(target, prop) {
      if (prop in overrides) return overrides[prop as keyof FileSystem];
      return target[prop as keyof FileSystem];
    },
  });
}

describe('InboxReader exact-ID selective claim (phase 2476 Step F)', () => {
  it('inspects and claims only B, preserves A/C/D bytes and attempts, and observes done after ack', async () => {
    for (const id of ['A', 'B', 'C', 'D']) {
      await writeMessage(id, `body-${id}`, {
        idempotency_key: `key-${id}`,
        delivery_attempts: '3',
      });
    }
    const before = await snapshot(pendingDir);

    expect(await reader.byId('B', 'inspect')).toMatchObject({
      kind: 'pending',
      message: { id: 'B', metadata: { delivery_attempts: '3' } },
    });
    expect(await snapshot(pendingDir)).toEqual(before);

    const claimed = expectClaimed(await reader.byId('B', 'claim'));
    expect(claimed.message.id).toBe('B');
    expect(claimed.handle.filePath).toContain(`${path.sep}inflight${path.sep}`);

    const after = await snapshot(pendingDir);
    expect(Object.keys(after)).toHaveLength(3);
    for (const [name, raw] of Object.entries(before)) {
      if (raw.includes('id: B')) expect(after[name]).toBeUndefined();
      else expect(after[name]).toBe(raw);
    }
    expect(after).not.toEqual(before);

    const inflightBeforeRetry = await snapshot(inflightDir);
    expect(await reader.byId('B', 'claim')).toMatchObject({
      kind: 'inflight', message: { id: 'B' },
    });
    expect(await snapshot(inflightDir)).toEqual(inflightBeforeRetry);

    await reader.ack(claimed.handle);
    expect(await reader.byId('B', 'inspect')).toMatchObject({
      kind: 'done', message: { id: 'B' },
    });
    expect(await reader.byId('B', 'claim')).toMatchObject({
      kind: 'done', message: { id: 'B' },
    });
    expect(await fsAsync.readdir(doneDir)).toHaveLength(1);
  });

  it('returns absent only when every durable location is stably empty for the ID', async () => {
    await writeMessage('other');
    expect(await reader.byId('missing', 'inspect')).toEqual({ kind: 'absent' });
    expect(await reader.byId('missing', 'claim')).toEqual({ kind: 'absent' });
    expect((await snapshot(inflightDir))).toEqual({});
  });

  it('reclaims a dead legacy owner through the existing recovery path', async () => {
    await writeMessage('orphan');
    const [originalName] = await fsAsync.readdir(pendingDir);
    const source = path.join(pendingDir, originalName);
    const orphan = path.join(inflightDir, `99999_0_${originalName}`);
    await fsAsync.rename(source, orphan);
    const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await fsAsync.utimes(orphan, old, old);

    const result = expectClaimed(await reader.byId('orphan', 'claim'));
    expect(result.message.id).toBe('orphan');
    expect(result.handle.originalFileName).toBe(originalName);
    expect(await fsAsync.readdir(pendingDir)).toEqual([]);
    expect(await fsAsync.readFile(result.handle.filePath, 'utf8')).toContain('id: orphan');
  });

  it('does not steal a live legacy claim or create another copy', async () => {
    await writeMessage('held');
    const [originalName] = await fsAsync.readdir(pendingDir);
    const heldPath = path.join(inflightDir, `${process.pid}_0_${originalName}`);
    await fsAsync.rename(path.join(pendingDir, originalName), heldPath);
    const before = await fsAsync.readFile(heldPath, 'utf8');

    expect(await reader.byId('held', 'claim')).toMatchObject({
      kind: 'inflight', message: { id: 'held' },
    });
    expect(await fsAsync.readdir(inflightDir)).toEqual([path.basename(heldPath)]);
    expect(await fsAsync.readFile(heldPath, 'utf8')).toBe(before);
    expect(await fsAsync.readdir(pendingDir)).toEqual([]);
  });

  it('does not steal an inflight message whose claim ownership is unavailable', async () => {
    await writeMessage('unknown-owner');
    const [originalName] = await fsAsync.readdir(pendingDir);
    const claimName = 'mclaim_1_00000000-0000-4000-8000-000000000001.md';
    const heldPath = path.join(inflightDir, claimName);
    await fsAsync.rename(path.join(pendingDir, originalName), heldPath);
    const before = await fsAsync.readFile(heldPath, 'utf8');

    const result = await reader.byId('unknown-owner', 'claim');
    expect(result.kind).toBe('unknown');
    if (result.kind !== 'unknown') throw new Error('expected unavailable ownership evidence');
    expect(result.error).toMatchObject({ name: 'ClaimRecordUnavailableError' });
    expect(await fsAsync.readdir(inflightDir)).toEqual([claimName]);
    expect(await fsAsync.readFile(heldPath, 'utf8')).toBe(before);
    expect(await fsAsync.readdir(pendingDir)).toEqual([]);
  });

  it('fails closed on same-ID divergent bodies without moving either copy', async () => {
    await writeMessage('same-id', 'first body');
    await writeMessage('same-id', 'conflicting body');
    const before = await snapshot(pendingDir);

    const inspected = await reader.byId('same-id', 'inspect');
    expect(inspected.kind).toBe('conflict');
    const claimed = await reader.byId('same-id', 'claim');
    expect(claimed.kind).toBe('conflict');
    expect(await snapshot(pendingDir)).toEqual(before);
    expect(await snapshot(inflightDir)).toEqual({});
  });

  it('does not treat delivery bookkeeping as a business-body conflict', async () => {
    await writeMessage('retry-copy', 'same body', {
      idempotency_key: 'key', delivery_attempts: '1',
    });
    await writeMessage('retry-copy', 'same body', {
      idempotency_key: 'key', delivery_attempts: '9', last_redelivered_at: '2026-01-02T00:00:00.000Z',
    });

    const result = expectClaimed(await reader.byId('retry-copy', 'claim'));
    expect(result.message.content).toBe('same body');
    expect(await fsAsync.readdir(pendingDir)).toHaveLength(1);
    expect(await fsAsync.readdir(inflightDir)).toHaveLength(1);
  });

  it('preserves the original read error and never turns it into absent', async () => {
    await writeMessage('unreadable');
    const [name] = await fsAsync.readdir(pendingDir);
    const target = path.join(pendingDir, name);
    const before = await fsAsync.readFile(target, 'utf8');
    const boom = Object.assign(new Error('read denied'), { code: 'EACCES' });
    const faultFs = wrapFs({
      read: async filePath => {
        if (filePath === target) throw boom;
        return fs.read(filePath);
      },
    });
    const faultReader = createInboxReader(faultFs, audit, root);

    const result = await faultReader.byId('unreadable', 'inspect');
    expect(result).toEqual({ kind: 'unknown', error: boom });
    expect(await fsAsync.readFile(target, 'utf8')).toBe(before);
    expect(await snapshot(inflightDir)).toEqual({});
  });

  it('keeps pending bytes and claim evidence when the selective move fails', async () => {
    await writeMessage('A');
    await writeMessage('B');
    const before = await snapshot(pendingDir);
    const targetEntry = Object.entries(before).find(([, raw]) => raw.includes('id: B'));
    expect(targetEntry).toBeDefined();
    const target = path.join(pendingDir, targetEntry![0]);
    const boom = Object.assign(new Error('move failed'), { code: 'EIO' });
    const faultFs = wrapFs({
      move: async (source, destination) => {
        if (source === target) throw boom;
        return fs.move(source, destination);
      },
    });
    const faultReader = createInboxReader(faultFs, audit, root);

    expect(await faultReader.byId('B', 'claim')).toEqual({ kind: 'unknown', error: boom });
    expect(await snapshot(pendingDir)).toEqual(before);
    expect(await snapshot(inflightDir)).toEqual({});
    const claimEntries = await fsAsync.readdir(`${inflightDir}-claims`, { withFileTypes: true });
    expect(claimEntries.filter(entry => entry.isDirectory())).toHaveLength(1);
  });

  it('restores a post-move read failure so the next claim and ack converge in the same process', async () => {
    await writeMessage('partial');
    const boom = Object.assign(new Error('verification read failed'), { code: 'EIO' });
    let moved = false;
    let failPostMoveRead = true;
    const faultFs = wrapFs({
      move: async (source, destination) => {
        await fs.move(source, destination);
        if (source.startsWith(`${pendingDir}${path.sep}`)) moved = true;
      },
      read: async filePath => {
        if (moved && failPostMoveRead && filePath.startsWith(`${inflightDir}${path.sep}mclaim_`)) {
          failPostMoveRead = false;
          throw boom;
        }
        return fs.read(filePath);
      },
    });
    const faultReader = createInboxReader(faultFs, audit, root);

    expect(await faultReader.byId('partial', 'claim')).toEqual({ kind: 'unknown', error: boom });
    expect(await fsAsync.readdir(pendingDir)).toHaveLength(1);
    expect(await fsAsync.readdir(inflightDir)).toEqual([]);

    const retry = expectClaimed(await faultReader.byId('partial', 'claim'));
    expect(retry.message.id).toBe('partial');
    await faultReader.ack(retry.handle);
    expect(await faultReader.byId('partial', 'inspect')).toMatchObject({
      kind: 'done', message: { id: 'partial' },
    });
    expect(await fsAsync.readdir(pendingDir)).toEqual([]);
    expect(await fsAsync.readdir(inflightDir)).toEqual([]);
  });
});
