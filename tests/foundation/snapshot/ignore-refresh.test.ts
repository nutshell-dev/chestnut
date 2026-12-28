import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { SNAPSHOT_AUDIT_EVENTS } from '../../../src/foundation/snapshot/audit-events.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createSnapshotFixture, type SnapshotFixture } from './helpers/fixture.js';

describe('Snapshot ignore refresh with memory VersionEngine', () => {
  let fixture: SnapshotFixture;
  const ignorePath = () => path.join(fixture.dir, 'snapshot', 'ignore-patterns.json');

  beforeEach(async () => {
    fixture = await createSnapshotFixture('snapshot-ignore-refresh-');
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  // @verifies Snapshot-IGNORE-RULES
  // @verifies Snapshot-IGNORE-AUDIT
  it('preserves custom JSON rules, refreshes idempotently and excludes ignored files', async () => {
    await fixture.makeSnapshot().init();
    await writeFile(ignorePath(), JSON.stringify(['# local rule', 'local.tmp', 'logs/', '*.tmp'], null, 2));
    await writeFile(path.join(fixture.dir, 'viewport.tsv'), 'viewport-event\n');
    await writeFile(path.join(fixture.dir, 'local.tmp'), 'local\n');
    const snapshot = fixture.makeSnapshot({ ignorePatterns: ['viewport.tsv'] });
    expect((await snapshot.init()).ok).toBe(true);
    expect((await snapshot.commit('capture ignored rules')).ok).toBe(true);
    const first = JSON.parse(await readFile(ignorePath(), 'utf8')) as string[];
    expect(first).toEqual(['# local rule', 'local.tmp', 'logs/', '*.tmp', 'viewport.tsv']);
    expect(await readFile(path.join(fixture.dir, 'viewport.tsv'), 'utf8')).toBe('viewport-event\n');
    const engine = await fixture.openReadonly();
    const latest = await engine.readLatest();
    expect(latest).not.toBeNull();
    const entries = (await engine.listEntries({ tree: latest!.tree })).map(entry => entry.path);
    expect(entries).not.toContain('viewport.tsv');
    expect(entries).not.toContain('local.tmp');
    expect(entries.some(entry => entry.startsWith('snapshot/'))).toBe(false);
    await snapshot.init();
    expect(JSON.parse(await readFile(ignorePath(), 'utf8'))).toEqual(first);
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.IGNORE_REFRESHED))
      .toEqual([
        [SNAPSHOT_AUDIT_EVENTS.IGNORE_REFRESHED, `dir=${fixture.dir}`, 'added_patterns=2'],
        [SNAPSHOT_AUDIT_EVENTS.IGNORE_REFRESHED, `dir=${fixture.dir}`, 'added_patterns=1'],
      ]);
  });

  // @verifies Snapshot-SERIAL-QUEUE
  it('serializes concurrent refreshes and appends a missing rule exactly once', async () => {
    await fixture.makeSnapshot().init();
    const snapshot = fixture.makeSnapshot({ ignorePatterns: ['viewport.tsv'] });
    const results = await Promise.all([snapshot.refreshIgnorePatterns(), snapshot.refreshIgnorePatterns()]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(results.map(result => result.ok ? result.value.kind : 'failed')).toEqual(['updated', 'unchanged']);
    const content = JSON.parse(await readFile(ignorePath(), 'utf8')) as string[];
    expect(content.filter(pattern => pattern === 'viewport.tsv')).toHaveLength(1);
  });

  // @verifies Snapshot-IGNORE-AUDIT
  it('keeps the existing store and emits evidence when ignore writing fails', async () => {
    await fixture.makeSnapshot().init();
    const baseFs = createNoFsyncFileSystem(fixture.dir);
    const failingFs = Object.create(baseFs) as FileSystem;
    failingFs.writeAtomic = async () => { throw new Error('mock ignore write failure'); };
    const snapshot = fixture.makeSnapshot({ fs: failingFs, ignorePatterns: ['viewport.tsv'] });
    await expect(snapshot.init()).rejects.toThrow('mock ignore write failure');
    expect((await (await fixture.openReadonly()).readLatest())?.summary).toBe('init');
    expect((await fixture.readEvents()).some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.IGNORE_REFRESH_FAILED
      && event.includes('stage=write_ignore') && event.some(col => col.includes('mock ignore write failure')))).toBe(true);
  });
});
