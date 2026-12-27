import { describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { injectEngineFault } from './helpers/fault-injection.js';
import { beginEdit, expectBytes, publishFiles, writeFiles } from './helpers/workspace-fixture.js';

async function withRepository(run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-export-suite-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('VERSION-EXPORT', () => {
  // @verifies VersionStore-FIXED-READ-AND-EXPORT
  it('exports fixed bytes, modes and directories after publication advances', async () => {
    await withRepository(async fixture => {
      const prefix = 'skills/a';
      const binary = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x7f, 0x80]);
      const first = await beginEdit(fixture.store, fixture.published, 'export-fixed-v1', root => {
        writeFiles(root, {
          [`${prefix}/SKILL.md`]: 'v1\n',
          [`${prefix}/nested/deep/data.bin`]: binary,
          [`${prefix}/run.sh`]: '#!/bin/sh\necho v1\n',
        });
        fsSync.chmodSync(path.join(root, prefix, 'run.sh'), 0o755);
      });
      const published = await fixture.store.publish({
        operationId: 'export-fixed-v1-publish', candidate: first.candidate, expected: fixture.published, metadata: 'v1',
      });
      expect(published.kind).toBe('published');
      if (published.kind !== 'published') throw new Error('v1 required');
      const v2 = (await publishFiles(fixture.store, 'export-fixed-v2', {
        [`${prefix}/SKILL.md`]: 'v2\n',
      }, published.version)).version;
      const destination = path.join(fixture.root, 'export-fixed');
      fsSync.mkdirSync(destination, { recursive: true });
      fsSync.writeFileSync(path.join(destination, 'keep.txt'), 'caller-owned\n');
      await fixture.store.exportVersion(published.version, prefix, destination);
      expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe('v1\n');
      expect(fsSync.readFileSync(path.join(destination, 'nested/deep/data.bin'))).toEqual(binary);
      expect(fsSync.statSync(path.join(destination, 'run.sh')).mode & 0o111).not.toBe(0);
      expect(fsSync.readFileSync(path.join(destination, 'keep.txt'), 'utf8')).toBe('caller-owned\n');
      expect(await fixture.store.readPublished()).toBe(v2);
      expectBytes(await fixture.store.readFiles(published.version, [`${prefix}/SKILL.md`]), {
        [`${prefix}/SKILL.md`]: 'v1\n',
      });
      expectBytes(await fixture.store.readFiles(v2, [`${prefix}/SKILL.md`]), {
        [`${prefix}/SKILL.md`]: 'v2\n',
      });
    });
  });

  // @verifies VersionStore-FIXED-READ-AND-EXPORT
  it('materializes root-internal relative symlinks and rejects unsafe links during capture', async () => {
    await withRepository(async fixture => {
      const good = await beginEdit(fixture.store, fixture.published, 'export-good-link', root => {
        writeFiles(root, { 'skills/good/target.md': 'target\n' });
        fsSync.symlinkSync('target.md', path.join(root, 'skills/good/link.md'));
      });
      const destination = path.join(fixture.root, 'export-good');
      await fixture.store.exportVersion(good.candidate, 'skills/good', destination);
      expect(fsSync.lstatSync(path.join(destination, 'link.md')).isSymbolicLink()).toBe(true);
      expect(fsSync.readlinkSync(path.join(destination, 'link.md'))).toBe('target.md');
      expect(fsSync.readFileSync(path.join(destination, 'link.md'), 'utf8')).toBe('target\n');
      const outside = path.join(fixture.root, 'outside.txt');
      fsSync.writeFileSync(outside, 'outside\n');
      const workspace = await fixture.store.begin({ operationId: 'export-bad-link-begin', base: fixture.published });
      writeFiles(workspace.path, { 'skills/bad/target.md': 'bad\n' });
      fsSync.symlinkSync(outside, path.join(workspace.path, 'skills/bad/absolute.md'));
      await expect(fixture.store.save({
        workspaceId: workspace.id, operationId: 'export-bad-link-save', message: 'bad link',
      })).rejects.toMatchObject({ kind: 'invalid_input' });
    });
  });

  // @verifies VersionStore-FIXED-READ-AND-EXPORT
  it('rejects missing prefixes and invalid export arguments with typed errors', async () => {
    await withRepository(async fixture => {
      const published = await publishFiles(fixture.store, 'export-arguments', { 'skills/a/SKILL.md': 'content\n' });
      await expect(fixture.store.exportVersion(
        published.version, 'skills/never', path.join(fixture.root, 'export-missing'),
      )).rejects.toMatchObject({ kind: 'unknown_version' });
      await expect(fixture.store.exportVersion(published.version, 'skills/a', 'relative/destination'))
        .rejects.toMatchObject({ kind: 'invalid_input' });
      for (const prefix of ['', '/absolute', '../escape', 'skills/a/']) {
        await expect(fixture.store.exportVersion(
          published.version, prefix, path.join(fixture.root, 'export-invalid-prefix'),
        )).rejects.toMatchObject({ kind: 'invalid_input' });
      }
      await expect(fixture.store.readFiles(published.version, ['skills/a/missing.txt']))
        .rejects.toMatchObject({ kind: 'unknown_version' });
    });
  });

  // @verifies VersionStore-FIXED-READ-AND-EXPORT
  it('preserves fixed-version evidence on interruption without reporting completion', async () => {
    await withRepository(async fixture => {
      const prefix = 'skills/a';
      const published = await publishFiles(fixture.store, 'export-interrupted', {
        [`${prefix}/SKILL.md`]: 'fixed bytes\n',
      });
      const destination = path.join(fixture.root, 'export-interrupted');
      fsSync.mkdirSync(destination, { recursive: true });
      fsSync.writeFileSync(path.join(destination, 'keep.txt'), 'original destination\n');
      const cause = new Error('injected materialization interruption');
      const injection = injectEngineFault(fixture.engineProvider, 'materializeTree', () => true, cause);
      const sink = fixture.createAudit('export-interrupted-audit.tsv');
      const interrupted = await fixture.reopen({ engineProvider: injection.engineProvider, audit: sink.audit });
      await expect(interrupted.exportVersion(published.version, prefix, destination))
        .rejects.toMatchObject({ kind: 'engine_failure', cause });
      expect(injection.faultHit()).toBe(true);
      expect(fsSync.readFileSync(path.join(destination, 'keep.txt'), 'utf8')).toBe('original destination\n');
      expect((await sink.readEvents()).filter(([type]) => type === 'snapshot_version_exported')).toHaveLength(0);
      expect((await sink.readEvents()).filter(([type]) => type === 'snapshot_version_export_failed')).toHaveLength(1);
      expect(await fixture.store.readPublished()).toBe(published.version);
      const recovered = path.join(fixture.root, 'export-after-interruption');
      await fixture.store.exportVersion(published.version, prefix, recovered);
      expect(fsSync.readFileSync(path.join(recovered, 'SKILL.md'), 'utf8')).toBe('fixed bytes\n');
    });
  });
});
