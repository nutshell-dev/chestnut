import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { SNAPSHOT_AUDIT_EVENTS } from '../../../src/foundation/snapshot/audit-events.js';
import {
  SNAPSHOT_MAINTENANCE_DEFAULT_DISK_AVAILABLE_WARN_BYTES,
  SNAPSHOT_MAINTENANCE_DEFAULT_GIT_WARN_BYTES,
  SNAPSHOT_MAINTENANCE_DEFAULT_LOOSE_OBJECT_WARN_COUNT,
} from '../../../src/foundation/snapshot/maintenance.js';
import { createSnapshotFixture, wrapEngine, type SnapshotFixture } from './helpers/fixture.js';

describe('Snapshot maintenance with memory VersionEngine', () => {
  let fixture: SnapshotFixture;

  beforeEach(async () => {
    fixture = await createSnapshotFixture('snapshot-maintenance-');
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  // @verifies Snapshot-MAINTENANCE-AND-SPACE
  // @verifies Snapshot-MAINTENANCE-ENGINE
  // @verifies Snapshot-MAINTENANCE-AUDIT
  it('maps engine storage facts, preserves history and emits completion', async () => {
    const engineProvider = wrapEngine(fixture.world, engine => ({
      ...engine,
      maintain: async () => ({
        kind: 'completed' as const,
        before: { storeBytes: 100, uncompactedObjectCount: 2, compactedBytes: 30, compactedSegmentCount: 1 },
        after: { storeBytes: 120, uncompactedObjectCount: 1, compactedBytes: 100, compactedSegmentCount: 1 },
      }),
    }));
    const snapshot = fixture.makeSnapshot({ engineProvider });
    await snapshot.init();
    const beforeHead = (await (await fixture.openReadonly()).readLatest())?.id;
    const result = await snapshot.maintain();
    expect(result.kind).toBe('completed');
    if (result.kind === 'completed') {
      expect(result.before).toMatchObject({ gitBytes: 100, looseObjectCount: 2, packBytes: 30, packCount: 1 });
      expect(result.after).toMatchObject({ gitBytes: 120, looseObjectCount: 1, packBytes: 100, packCount: 1 });
      expect(result.after.diskAvailableBytes).toBeGreaterThan(0);
      const expectedWarnings = result.before.diskAvailableBytes <= SNAPSHOT_MAINTENANCE_DEFAULT_DISK_AVAILABLE_WARN_BYTES
        ? [{ kind: 'disk_available' as const, actual: result.before.diskAvailableBytes,
          threshold: SNAPSHOT_MAINTENANCE_DEFAULT_DISK_AVAILABLE_WARN_BYTES }]
        : [];
      expect(result.warnings).toEqual(expectedWarnings);
    }
    expect((await (await fixture.openReadonly()).readLatest())?.id).toBe(beforeHead);
    expect((await fixture.readEvents()).some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.MAINTENANCE_COMPLETED
      && event.includes('before_git_bytes=100') && event.includes('after_git_bytes=120')
      && event.includes('pack_bytes=100'))).toBe(true);
  });

  // @verifies Snapshot-MAINTENANCE-AND-SPACE
  // @verifies Snapshot-MAINTENANCE-ENGINE
  // @verifies Snapshot-MAINTENANCE-AUDIT
  it('emits all actionable threshold warnings with actual values', async () => {
    const snapshot = fixture.makeSnapshot();
    await snapshot.init();
    const result = await snapshot.maintain({ thresholds: {
      gitWarnBytes: 0,
      looseObjectWarnCount: 1,
      diskAvailableWarnBytes: Number.MAX_SAFE_INTEGER,
    } });
    expect(result.kind).toBe('completed');
    if (result.kind === 'completed') {
      expect(result.warnings.map(warning => warning.kind)).toEqual(['git_size', 'loose_objects', 'disk_available']);
    }
    expect((await fixture.readEvents()).some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.SPACE_WARNING
      && event.includes('kind=disk_available') && event.includes(`threshold=${Number.MAX_SAFE_INTEGER}`))).toBe(true);
    expect(SNAPSHOT_MAINTENANCE_DEFAULT_GIT_WARN_BYTES).toBeGreaterThan(0);
    expect(SNAPSHOT_MAINTENANCE_DEFAULT_LOOSE_OBJECT_WARN_COUNT).toBeGreaterThan(0);
  });

  // @verifies Snapshot-MAINTENANCE-AND-SPACE
  it('returns a typed timeout and preserves failure evidence', async () => {
    let hits = 0;
    const engineProvider = wrapEngine(fixture.world, engine => ({
      ...engine,
      maintain: async () => {
        hits++;
        throw Object.assign(new Error('mock gc timeout'), { termination: { trigger: 'timeout' } });
      },
    }));
    const snapshot = fixture.makeSnapshot({ engineProvider });
    await snapshot.init();
    const result = await snapshot.maintain();
    expect(result).toMatchObject({ kind: 'failed', reason: 'timeout', error: expect.stringContaining('mock gc timeout') });
    expect(hits).toBe(1);
    expect((await fixture.readEvents()).some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.MAINTENANCE_FAILED
      && event.includes('kind=timeout') && event.some(col => col.includes('mock gc timeout')))).toBe(true);
  });

  // @verifies Snapshot-MAINTENANCE-AND-SPACE
  it('does not start maintenance when already cancelled', async () => {
    let hits = 0;
    const engineProvider = wrapEngine(fixture.world, engine => ({
      ...engine,
      maintain: async input => { hits++; return engine.maintain(input); },
    }));
    const snapshot = fixture.makeSnapshot({ engineProvider });
    await snapshot.init();
    const controller = new AbortController();
    controller.abort();
    await expect(snapshot.maintain({ signal: controller.signal })).resolves.toEqual({ kind: 'skipped', reason: 'cancelled' });
    expect(hits).toBe(0);
    expect((await fixture.readEvents()).some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.MAINTENANCE_SKIPPED
      && event.includes('reason=cancelled'))).toBe(true);
  });

  // @verifies Snapshot-SERIAL-QUEUE
  it('serializes maintenance and commit operations', async () => {
    let active = 0;
    let maxActive = 0;
    let captures = 0;
    const seenOps: string[] = [];
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const engineProvider = wrapEngine(fixture.world, engine => ({
      ...engine,
      maintain: async input => {
        active++;
        maxActive = Math.max(maxActive, active);
        seenOps.push('maintain');
        markEntered();
        try {
          await gate;
          return await engine.maintain(input);
        } finally {
          active--;
        }
      },
      captureDirectory: async input => {
        active++;
        captures++;
        maxActive = Math.max(maxActive, active);
        seenOps.push('capture');
        try {
          return await engine.captureDirectory(input);
        } finally {
          active--;
        }
      },
    }));
    const snapshot = fixture.makeSnapshot({ engineProvider });
    await snapshot.init();
    captures = 0;
    seenOps.length = 0;
    await writeFile(path.join(fixture.dir, 'data.txt'), 'commit during maintenance\n');
    const maintenanceP = snapshot.maintain();
    let commitP!: ReturnType<typeof snapshot.commit>;
    try {
      await entered;
      commitP = snapshot.commit('serialized commit');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(active).toBe(1);
      expect(maxActive).toBe(1);
      expect(captures).toBe(0);
    } finally {
      release();
    }
    const [maintenance, commit] = await Promise.all([maintenanceP, commitP]);
    expect(maintenance.kind).toBe('completed');
    expect(commit.ok).toBe(true);
    expect(maxActive).toBe(1);
    expect(captures).toBe(1);
    expect(seenOps).toEqual(['maintain', 'capture']);
  });
});
