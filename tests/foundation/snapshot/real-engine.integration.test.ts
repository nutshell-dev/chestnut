import { afterEach, describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createSnapshot, Snapshot } from '../../../src/foundation/snapshot/index.js';
import { openReadonlyVersionEngine } from '../../../src/foundation/version-engine/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { createRealAudit, type RealAuditHarness } from '../version-store/suite/helpers/repository-fixture.js';

interface RealLayout {
  root: string;
  dir: string;
  fs: NodeFileSystem;
  storeDir: string;
  audit: RealAuditHarness;
}

const layouts: RealLayout[] = [];
async function makeLayout(prefix: string): Promise<RealLayout> {
  const root = await createTrackedTempDir(prefix);
  const dir = path.join(root, 'agent');
  fsSync.mkdirSync(dir, { recursive: true });
  const layout: RealLayout = {
    root,
    dir,
    fs: new NodeFileSystem({ baseDir: dir }),
    storeDir: path.join(dir, 'snapshot', 'store'),
    audit: createRealAudit(root, 'real'),
  };
  layouts.push(layout);
  return layout;
}

afterEach(async () => {
  for (const layout of layouts.splice(0).reverse()) {
    layout.audit.dispose();
    await cleanupTempDir(layout.root);
  }
});

function openReadonly(layout: RealLayout) {
  return openReadonlyVersionEngine({ storeDir: layout.storeDir, fs: layout.fs });
}

function create(layout: RealLayout): Promise<Snapshot> {
  return createSnapshot(layout.dir, layout.fs, layout.audit.audit, []);
}

describe('Snapshot real L1 physical integration closure', () => {
  // @verifies Snapshot-LAYOUT-SELF-EXCLUDE
  // @verifies Snapshot-IGNORE-RULES
  it('uses only snapshot/ layout and excludes its own store, rules and state', async () => {
    const layout = await makeLayout('snapshot-real-layout-');
    await fsp.writeFile(path.join(layout.dir, 'business.txt'), 'business bytes\n');
    await create(layout);
    expect(fsSync.existsSync(path.join(layout.dir, '.git'))).toBe(false);
    expect(fsSync.existsSync(path.join(layout.dir, '.gitignore'))).toBe(false);
    expect(fsSync.statSync(path.join(layout.dir, 'snapshot', 'store')).isDirectory()).toBe(true);
    expect(fsSync.statSync(path.join(layout.dir, 'snapshot', 'ignore-patterns.json')).isFile()).toBe(true);
    const engine = await openReadonly(layout);
    const latest = await engine.readLatest();
    expect(latest).not.toBeNull();
    const entries = await engine.listEntries({ tree: latest!.tree });
    expect(entries.map(entry => entry.path)).toContain('business.txt');
    expect(entries.some(entry => entry.path === 'snapshot' || entry.path.startsWith('snapshot/'))).toBe(false);
    expect(new TextDecoder().decode((await engine.readFiles({ tree: latest!.tree, paths: ['business.txt'] })).get('business.txt')))
      .toBe('business bytes\n');
  });

  // @verifies Snapshot-HISTORY-AND-NOCHANGE
  it('appends changed content and skips an unchanged commit', async () => {
    const layout = await makeLayout('snapshot-real-commit-');
    const snapshot = await create(layout);
    const engine = await openReadonly(layout);
    const initial = await engine.readLatest();
    await fsp.writeFile(path.join(layout.dir, 'data.txt'), 'changed\n');
    expect((await snapshot.commit('msg-1')).ok).toBe(true);
    const changed = await engine.readLatest();
    expect(changed?.summary).toBe('msg-1');
    expect(changed?.id).not.toBe(initial?.id);
    const reopened = await create(layout);
    expect((await reopened.commit('msg-2')).ok).toBe(true);
    expect((await engine.readLatest())?.id).toBe(changed?.id);
    expect(await engine.listVersions()).toHaveLength(2);
    expect((await layout.audit.readEvents()).some(event => event[0] === 'snapshot_committed'
      && event.includes(`dir=${layout.dir}`) && event.includes('message=msg-1'))).toBe(true);
  });

  // @verifies Snapshot-STATE-RECOVERY
  it('restores persisted degraded state and clears it after a successful commit', async () => {
    const layout = await makeLayout('snapshot-real-recovery-');
    await create(layout);
    const statePath = path.join(layout.dir, 'snapshot', 'state.json');
    await fsp.writeFile(statePath, JSON.stringify({ kind: 'degraded', failures: 2, degradedAt: 4242 }));
    const reopened = await create(layout);
    expect(await layout.audit.readEvents()).toContainEqual([
      'snapshot_commit_failed',
      `dir=${layout.dir}`,
      'context=state_restored_from_disk',
      'consecutive=2',
    ]);
    await fsp.writeFile(path.join(layout.dir, 'recovered.txt'), 'recovered\n');
    expect((await reopened.commit('recovered')).ok).toBe(true);
    expect(fsSync.existsSync(statePath)).toBe(false);
    expect((await (await openReadonly(layout)).readLatest())?.summary).toBe('recovered');
  });

  // @verifies Snapshot-MAINTENANCE-AND-SPACE
  // @verifies Snapshot-MAINTENANCE-ENGINE
  it('runs real lossless maintenance and retains readable snapshot bytes', async () => {
    const layout = await makeLayout('snapshot-real-maintenance-');
    const snapshot = await create(layout);
    await fsp.writeFile(path.join(layout.dir, 'data.txt'), 'retained through maintenance\n');
    expect((await snapshot.commit('before maintenance')).ok).toBe(true);
    const engine = await openReadonly(layout);
    const before = await engine.readLatest();
    const beforeFiles = await engine.readFiles({ tree: before!.tree, paths: ['data.txt'] });
    expect(new TextDecoder().decode(beforeFiles.get('data.txt'))).toBe('retained through maintenance\n');
    const result = await snapshot.maintain();
    expect(result.kind).toBe('completed');
    if (result.kind === 'completed') {
      expect(result.after.gitBytes).toBeGreaterThan(0);
      expect(result.after.packBytes).toBeGreaterThan(0);
      expect(result.after.packCount).toBeGreaterThan(0);
      expect(result.after.diskAvailableBytes).toBeGreaterThan(0);
    }
    const after = await engine.readLatest();
    expect(after?.id).toBe(before?.id);
    const files = await engine.readFiles({ tree: after!.tree, paths: ['data.txt'] });
    expect(new TextDecoder().decode(files.get('data.txt'))).toBe('retained through maintenance\n');
  });
});
