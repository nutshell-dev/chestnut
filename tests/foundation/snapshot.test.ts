import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { SNAPSHOT_IGNORE_PATTERNS } from '../../src/assembly/config/snapshot-patterns.js';
import { SNAPSHOT_AUDIT_EVENTS } from '../../src/foundation/snapshot/audit-events.js';
import { VersionEngineError } from '../../src/foundation/version-engine/index.js';
import { COMMIT_THROTTLE_MS } from '../../src/foundation/snapshot/snapshot.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import {
  createSnapshotFixture,
  wrapEngine,
  type SnapshotFixture,
} from './snapshot/helpers/fixture.js';

describe('Snapshot with memory VersionEngine', () => {
  let fixture: SnapshotFixture;

  beforeEach(async () => {
    fixture = await createSnapshotFixture('snap-test-');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture.cleanup();
  });

  function failingAppend(shouldFail: () => boolean) {
    let hits = 0;
    const engineProvider = wrapEngine(fixture.world, engine => ({
      ...engine,
      appendVersion: async input => {
        if (shouldFail()) {
          hits++;
          throw new VersionEngineError('engine_failure', 'injected append failure', { stage: 'append_version' });
        }
        return engine.appendVersion(input);
      },
    }));
    return { engineProvider, hits: () => hits };
  }

  // @verifies Snapshot-INIT-AND-OPEN
  // @verifies Snapshot-INIT-ENGINE
  it('init creates snapshot/store, JSON ignore rules and an initial version', async () => {
    const snapshot = fixture.makeSnapshot({
      ignorePatterns: ['stream.jsonl', 'audit.tsv', 'tasks/queues/results/'],
    });
    expect((await snapshot.init()).ok).toBe(true);
    expect(fsSync.existsSync(path.join(fixture.dir, 'snapshot', 'store'))).toBe(true);
    expect(fsSync.existsSync(path.join(fixture.dir, '.git'))).toBe(false);
    expect(fsSync.existsSync(path.join(fixture.dir, '.gitignore'))).toBe(false);
    const ignores = JSON.parse(await fsp.readFile(path.join(fixture.dir, 'snapshot', 'ignore-patterns.json'), 'utf8'));
    expect(ignores).toEqual(['stream.jsonl', 'audit.tsv', 'tasks/queues/results/', 'logs/', '*.tmp']);
    const engine = await fixture.openReadonly();
    expect((await engine.readLatest())?.summary).toBe('init');
  });

  // @verifies Snapshot-INIT-AND-OPEN
  // @verifies Snapshot-INIT-ENGINE
  it('init is idempotent and preserves business files', async () => {
    const snapshot = fixture.makeSnapshot();
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'marker.txt'), 'test');
    expect((await snapshot.init()).ok).toBe(true);
    expect(await fsp.readFile(path.join(fixture.dir, 'marker.txt'), 'utf8')).toBe('test');
  });

  it('init writes only default rules when no patterns are injected', async () => {
    await fixture.makeSnapshot().init();
    const ignores = JSON.parse(await fsp.readFile(path.join(fixture.dir, 'snapshot', 'ignore-patterns.json'), 'utf8'));
    expect(ignores).toEqual(['logs/', '*.tmp']);
  });

  it('init preserves duplicate injected patterns', async () => {
    await fixture.makeSnapshot({ ignorePatterns: ['x', 'x', 'y'] }).init();
    const ignores = JSON.parse(await fsp.readFile(path.join(fixture.dir, 'snapshot', 'ignore-patterns.json'), 'utf8'));
    expect(ignores).toEqual(['x', 'x', 'y', 'logs/', '*.tmp']);
  });

  it('init writes assembly patterns including tasks/subagents/', async () => {
    await fixture.makeSnapshot({ ignorePatterns: SNAPSHOT_IGNORE_PATTERNS }).init();
    const ignores = JSON.parse(await fsp.readFile(path.join(fixture.dir, 'snapshot', 'ignore-patterns.json'), 'utf8'));
    expect(ignores).toContain('tasks/subagents/');
  });

  // @verifies Snapshot-HISTORY-AND-NOCHANGE
  // @verifies Snapshot-COMMIT-AUDIT
  it('commit is a no-op when the captured tree is unchanged', async () => {
    const snapshot = fixture.makeSnapshot();
    await snapshot.init();
    const engine = await fixture.openReadonly();
    const before = (await engine.readLatest())?.id;
    expect((await snapshot.commit('should-not-appear')).ok).toBe(true);
    expect((await engine.readLatest())?.id).toBe(before);
    expect((await engine.listVersions())).toHaveLength(1);
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.COMMITTED)).toEqual([]);
  });

  // @verifies Snapshot-HISTORY-AND-NOCHANGE
  // @verifies Snapshot-COMMIT-AUDIT
  it('commit appends a version when business content changes', async () => {
    const snapshot = fixture.makeSnapshot();
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    expect((await snapshot.commit('add data')).ok).toBe(true);
    const engine = await fixture.openReadonly();
    expect((await engine.readLatest())?.summary).toBe('add data');
    expect((await engine.listVersions())).toHaveLength(2);
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.COMMITTED))
      .toEqual([[SNAPSHOT_AUDIT_EVENTS.COMMITTED, `dir=${fixture.dir}`, 'message=add data']]);
  });

  // @verifies Snapshot-COMMIT-FAILURE
  it('commit returns a structured error on an expected engine failure', async () => {
    const failure = failingAppend(() => true);
    let initialized = false;
    const snapshot = fixture.makeSnapshot({
      engineProvider: failingAppend(() => initialized).engineProvider,
    });
    expect(failure.hits()).toBe(0);
    await snapshot.init();
    initialized = true;
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    const result = await snapshot.commit('will-fail');
    expect(result).toMatchObject({ ok: false, error: { kind: 'uncategorized', persistFailed: false } });
  });

  it('commit preserves special-character messages', async () => {
    const snapshot = fixture.makeSnapshot();
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    const message = "fix: user's \"data\" file";
    expect((await snapshot.commit(message)).ok).toBe(true);
    expect((await (await fixture.openReadonly()).readLatest())?.summary).toBe(message);
  });

  // @verifies Snapshot-POST-COMMIT-CLEANUP
  it('commit cleans only whitelisted scratch directories', async () => {
    const scratchDir = path.join(fixture.dir, 'tasks', 'sync', 'exec');
    const lifecycleDir = path.join(fixture.dir, 'tasks', 'sync', 'shadow');
    await fixture.fs.ensureDir(scratchDir);
    await fixture.fs.ensureDir(lifecycleDir);
    const snapshot = fixture.makeSnapshot({ syncCleanupDirs: [scratchDir] });
    await snapshot.init();
    await fsp.writeFile(path.join(scratchDir, 'scratch.md'), 'scratch');
    await fsp.writeFile(path.join(lifecycleDir, 'lifecycle.md'), 'lifecycle');
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    expect((await snapshot.commit('test-whitelist')).ok).toBe(true);
    expect(await fsp.readdir(scratchDir)).toHaveLength(0);
    expect(await fsp.readdir(lifecycleDir)).toContain('lifecycle.md');
  });

  // @verifies Snapshot-POST-COMMIT-CLEANUP
  it('commit cleans multiple whitelisted directories independently', async () => {
    const execDir = path.join(fixture.dir, 'tasks', 'sync', 'exec');
    const writeDir = path.join(fixture.dir, 'tasks', 'sync', 'write');
    const spawnDir = path.join(fixture.dir, 'tasks', 'sync', 'spawn');
    for (const dir of [execDir, writeDir, spawnDir]) await fixture.fs.ensureDir(dir);
    const snapshot = fixture.makeSnapshot({ syncCleanupDirs: [execDir, writeDir] });
    await snapshot.init();
    await fsp.writeFile(path.join(execDir, 'a.md'), 'a');
    await fsp.writeFile(path.join(writeDir, 'b.md'), 'b');
    await fsp.writeFile(path.join(spawnDir, 'c.md'), 'c');
    expect((await snapshot.commit('test-multi-whitelist')).ok).toBe(true);
    expect(await fsp.readdir(execDir)).toHaveLength(0);
    expect(await fsp.readdir(writeDir)).toHaveLength(0);
    expect(await fsp.readdir(spawnDir)).toContain('c.md');
  });

  // @verifies Snapshot-POST-COMMIT-CLEANUP
  // @verifies Snapshot-CLEANUP-AUDIT
  // @verifies Snapshot-COMMIT-FINALITY
  it('skips cleanup and audits a cleanup dir equal to the Snapshot root', async () => {
    const snapshot = fixture.makeSnapshot({ syncCleanupDirs: [fixture.dir] });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'change');
    expect((await snapshot.commit('test-misconfig')).ok).toBe(true);
    const events = await fixture.readEvents();
    expect(events).toContainEqual([
      SNAPSHOT_AUDIT_EVENTS.SYNC_CLEAN_FAILED,
      `dir=${fixture.dir}`,
      'context=empty_or_escaping_relDir',
      `cleanupDir=${fixture.dir}`,
    ]);
  });

  // @verifies Snapshot-POST-COMMIT-CLEANUP
  // @verifies Snapshot-CLEANUP-AUDIT
  // @verifies Snapshot-COMMIT-FINALITY
  it('skips cleanup and audits when realpath(Snapshot root) fails', async () => {
    const baseFs = createNoFsyncFileSystem(fixture.dir);
    const failingFs = Object.create(baseFs) as typeof baseFs;
    failingFs.realpath = vi.fn().mockImplementation(async (dir: string) => {
      if (dir === fixture.dir) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return baseFs.realpath(dir);
    });
    const scratchDir = path.join(fixture.dir, 'tasks', 'sync', 'exec');
    const snapshot = fixture.makeSnapshot({ fs: failingFs, syncCleanupDirs: [scratchDir] });
    await snapshot.init();
    await baseFs.ensureDir(scratchDir);
    await fsp.writeFile(path.join(scratchDir, 'scratch.md'), 'scratch');
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    expect((await snapshot.commit('test-realpath-dir-fail')).ok).toBe(true);
    const events = await fixture.readEvents();
    expect(events.some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.REALPATH_FAILED
      && event.includes(`dir=${fixture.dir}`) && event.some(col => col.includes('EIO')))).toBe(true);
    expect(fsSync.existsSync(path.join(scratchDir, 'scratch.md'))).toBe(true);
  });

  // @verifies Snapshot-INIT-AND-OPEN
  // @verifies Snapshot-INIT-AUDIT
  it('init returns an expected engine error and cleans snapshot/', async () => {
    const engineProvider = {
      ...fixture.world,
      openVersionEngine: async () => {
        throw new VersionEngineError('engine_failure', 'injected open failure', { stage: 'open' });
      },
    };
    const result = await fixture.makeSnapshot({ engineProvider }).init();
    expect(result.ok).toBe(false);
    expect(fsSync.existsSync(path.join(fixture.dir, 'snapshot'))).toBe(false);
    expect((await fixture.readEvents()).some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.INIT_FAILED
      && event.includes('kind=uncategorized'))).toBe(true);
  });

  // @verifies Snapshot-INIT-AND-OPEN
  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('init rethrows an unexpected system error', async () => {
    const engineProvider = {
      ...fixture.world,
      openVersionEngine: async () => {
        throw Object.assign(new Error('ENOENT: engine unavailable'), { code: 'ENOENT' });
      },
    };
    await expect(fixture.makeSnapshot({ engineProvider }).init()).rejects.toThrow('ENOENT');
  });

  // @verifies Snapshot-INIT-AUDIT
  it('init preserves its result when best-effort cleanup also fails', async () => {
    const baseFs = createNoFsyncFileSystem(fixture.dir);
    const failingFs = Object.create(baseFs) as typeof baseFs;
    failingFs.removeDir = vi.fn().mockRejectedValue(new Error('mock cleanup failure'));
    const engineProvider = {
      ...fixture.world,
      openVersionEngine: async () => {
        throw new VersionEngineError('engine_failure', 'injected open failure', { stage: 'open' });
      },
    };
    const result = await fixture.makeSnapshot({ fs: failingFs, engineProvider }).init();
    expect(result.ok).toBe(false);
    const events = await fixture.readEvents();
    expect(events.some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.INIT_CLEANUP_FAILED
      && event.some(col => col.includes('mock cleanup failure')))).toBe(true);
    expect(events.some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.INIT_FAILED)).toBe(true);
  });

  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('emits snapshot_degraded exactly on the third consecutive failure', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let armed = false;
    const failure = failingAppend(() => armed);
    const snapshot = fixture.makeSnapshot({ engineProvider: failure.engineProvider });
    await snapshot.init();
    armed = true;
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    await snapshot.commit('fail-1');
    await snapshot.commit('fail-2');
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.DEGRADED)).toHaveLength(0);
    await snapshot.commit('fail-3');
    expect(failure.hits()).toBe(3);
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.DEGRADED))
      .toEqual([[SNAPSHOT_AUDIT_EVENTS.DEGRADED, `dir=${fixture.dir}`, 'consecutive=3']]);

    armed = false;
    now += COMMIT_THROTTLE_MS + 1;
    expect((await snapshot.commit('recover')).ok).toBe(true);
    expect(fsSync.existsSync(path.join(fixture.dir, 'snapshot', 'state.json'))).toBe(false);

    armed = true;
    now += COMMIT_THROTTLE_MS + 1;
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello again');
    await snapshot.commit('fail-4');
    await snapshot.commit('fail-5');
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.DEGRADED)).toHaveLength(1);
    await snapshot.commit('fail-6');
    expect(failure.hits()).toBe(6);
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.DEGRADED))
      .toEqual([
        [SNAPSHOT_AUDIT_EVENTS.DEGRADED, `dir=${fixture.dir}`, 'consecutive=3'],
        [SNAPSHOT_AUDIT_EVENTS.DEGRADED, `dir=${fixture.dir}`, 'consecutive=3'],
      ]);
  });

  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('does not repeat snapshot_degraded on fourth and later failures', async () => {
    let armed = false;
    const failure = failingAppend(() => armed);
    const snapshot = fixture.makeSnapshot({ engineProvider: failure.engineProvider });
    await snapshot.init();
    armed = true;
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    for (let index = 1; index <= 5; index++) await snapshot.commit(`fail-${index}`);
    expect(failure.hits()).toBe(5);
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.DEGRADED)).toHaveLength(1);
  });

  // @verifies Snapshot-POST-COMMIT-CLEANUP
  // @verifies Snapshot-CLEANUP-AUDIT
  // @verifies Snapshot-COMMIT-FINALITY
  it('emits restore failure before clean failure when cleanup has a double failure', async () => {
    const baseFs = createNoFsyncFileSystem(fixture.dir);
    const failingFs = Object.create(baseFs) as typeof baseFs;
    let armed = false;
    failingFs.realpath = vi.fn().mockImplementation(async (dir: string) => dir);
    failingFs.list = vi.fn().mockImplementation(async (dir: string, options?: object) => {
      if (armed) throw new Error('mock list failure');
      return baseFs.list(dir, options);
    });
    failingFs.ensureDir = vi.fn().mockImplementation(async (dir: string) => {
      if (armed) throw new Error('mock ensureDir failure');
      return baseFs.ensureDir(dir);
    });
    const scratchDir = path.join(fixture.dir, 'tasks', 'sync', 'exec');
    const snapshot = fixture.makeSnapshot({ fs: failingFs, syncCleanupDirs: [scratchDir] });
    await snapshot.init();
    await baseFs.ensureDir(scratchDir);
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    armed = true;
    expect((await snapshot.commit('test-double-fail')).ok).toBe(true);
    const types = (await fixture.readEvents()).map(event => event[0]);
    expect(types.indexOf('snapshot_sync_restore_failed')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('snapshot_sync_restore_failed')).toBeLessThan(types.indexOf('snapshot_sync_clean_failed'));
  });
});
