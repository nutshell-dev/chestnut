import { describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import {
  createRealAudit,
  createRepositoryFixture,
  publishedRef,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import {
  beginEdit,
  publishCandidate,
  publishFiles,
  writeFiles,
} from './helpers/workspace-fixture.js';
import { exec as processExec } from '../../../../src/foundation/process-exec/index.js';

const REAL_EXEC = processExec;

function checkoutInterruptionExec(cause: Error): { execute: typeof REAL_EXEC; faultHit: () => boolean } {
  let hits = 0;
  const execute = (async (file: string, args: string[], options: unknown) => {
    if (file === 'git' && hits === 0 && args.includes('checkout-index')) {
      hits++;
      throw cause;
    }
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof REAL_EXEC;
  return { execute, faultHit: () => hits === 1 };
}
import { git, gitNoFsync } from './helpers/git-trace.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

async function withRepository(
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-export-suite-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('VERSION-EXPORT', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('exports fixed bytes, modes and directories after publication advances without touching repository state', async () => {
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
      expect(await publishCandidate(
        fixture.store, 'export-fixed-v1', first.candidate, prefix, null,
      )).toMatchObject({ kind: 'published' });
      const v1 = await fixture.store.readPublished();
      const v2 = (await publishFiles(
        fixture.store,
        'export-fixed-v2',
        prefix,
        { [`${prefix}/SKILL.md`]: 'v2\n' },
        v1,
      )).version;

      const destination = path.join(fixture.root, 'export-fixed');
      fsSync.mkdirSync(destination, { recursive: true });
      fsSync.writeFileSync(path.join(destination, 'keep.txt'), 'caller-owned\n');
      const headBefore = git(fixture.repositoryDir, 'symbolic-ref', 'HEAD');
      const headCommitBefore = git(fixture.repositoryDir, 'rev-parse', 'HEAD');

      await fixture.store.exportVersion(v1, prefix, destination);

      // 可击穿反例：若导出错误改读 readPublished()，这里会得到 v2 而不是 v1。
      expect(git(fixture.repositoryDir, 'show', `${v2}:${prefix}/SKILL.md`)).toBe('v2');
      expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe('v1\n');
      expect(fsSync.readFileSync(path.join(destination, 'nested/deep/data.bin'))).toEqual(binary);
      expect(fsSync.readFileSync(path.join(destination, 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho v1\n');
      expect(fsSync.statSync(path.join(destination, 'run.sh')).mode & 0o111).not.toBe(0);
      expect(fsSync.readFileSync(path.join(destination, 'keep.txt'), 'utf8')).toBe('caller-owned\n');
      expect(publishedRef(fixture.repositoryDir)).toBe(v2);
      expect(await fixture.store.readPublished()).toBe(v2);
      expect(git(fixture.repositoryDir, 'symbolic-ref', 'HEAD')).toBe(headBefore);
      expect(git(fixture.repositoryDir, 'rev-parse', 'HEAD')).toBe(headCommitBefore);
      expect(fsSync.existsSync(path.join(fixture.repositoryDir, '.git', 'index'))).toBe(false);
      expect(fsSync.existsSync(path.join(fixture.repositoryDir, 'skills'))).toBe(false);
    });
  });

  it('materializes root-internal relative symlinks and rejects real absolute or escaping targets', async () => {
    await withRepository(async fixture => {
      const outside = path.join(fixture.root, 'outside', 'secret.txt');
      fsSync.mkdirSync(path.dirname(outside), { recursive: true });
      fsSync.writeFileSync(outside, 'outside secret\n');
      const edit = await beginEdit(fixture.store, fixture.published, 'export-links', root => {
        writeFiles(root, {
          'skills/good/target.md': 'target\n',
          'skills/evil/placeholder.md': 'evil\n',
          'skills/absolute/placeholder.md': 'absolute\n',
        });
        fsSync.symlinkSync('target.md', path.join(root, 'skills/good/link.md'));
        const escaping = path.join(root, 'skills/evil/escape.md');
        fsSync.symlinkSync(path.relative(path.dirname(escaping), outside), escaping);
        fsSync.symlinkSync(outside, path.join(root, 'skills/absolute/link.md'));
      });
      expect(await publishCandidate(
        fixture.store, 'export-links', edit.candidate, 'skills', null,
      )).toMatchObject({ kind: 'published' });
      const version = await fixture.store.readPublished();

      const good = path.join(fixture.root, 'export-good');
      await fixture.store.exportVersion(version, 'skills/good', good);
      expect(fsSync.lstatSync(path.join(good, 'link.md')).isSymbolicLink()).toBe(true);
      expect(fsSync.readlinkSync(path.join(good, 'link.md'))).toBe('target.md');
      expect(fsSync.readFileSync(path.join(good, 'link.md'), 'utf8')).toBe('target\n');

      await expect(fixture.store.exportVersion(
        version, 'skills/evil', path.join(fixture.root, 'export-escape'),
      )).rejects.toMatchObject({ kind: 'symlink_escape' });
      await expect(fixture.store.exportVersion(
        version, 'skills/absolute', path.join(fixture.root, 'export-absolute'),
      )).rejects.toMatchObject({ kind: 'symlink_escape' });
    });
  });

  it('rejects gitlinks, missing prefixes and unsafe destinations with typed errors', async () => {
    await withRepository(async fixture => {
      const prefix = 'skills/a';
      const edit = await beginEdit(fixture.store, fixture.published, 'export-gitlink', root => {
        writeFiles(root, { [`${prefix}/SKILL.md`]: 'content\n' });
        const linked = path.join(root, prefix, 'linked');
        gitNoFsync(root, 'init', '-q', `${prefix}/linked`);
        gitNoFsync(linked, 'config', 'user.name', 'export fixture');
        gitNoFsync(linked, 'config', 'user.email', 'export@example.invalid');
        gitNoFsync(linked, 'commit', '--allow-empty', '-qm', 'nested gitlink');
      });
      expect(git(fixture.repositoryDir, 'ls-tree', edit.candidate, '--', `${prefix}/linked`))
        .toContain('160000 commit');
      expect(await publishCandidate(
        fixture.store, 'export-gitlink', edit.candidate, prefix, null,
      )).toMatchObject({ kind: 'published' });
      const version = await fixture.store.readPublished();

      const unsupported = path.join(fixture.root, 'export-gitlink');
      await expect(fixture.store.exportVersion(version, prefix, unsupported))
        .rejects.toMatchObject({ kind: 'unsupported_entry' });
      expect(fsSync.existsSync(path.join(unsupported, 'SKILL.md'))).toBe(false);
      await expect(fixture.store.exportVersion(
        version, 'skills/never', path.join(fixture.root, 'export-missing'),
      )).rejects.toMatchObject({ kind: 'not_found' });
      await expect(fixture.store.exportVersion(version, prefix, 'relative/destination'))
        .rejects.toMatchObject({ kind: 'invalid_argument' });
      await expect(fixture.store.exportVersion(
        version, prefix, path.join(fixture.repositoryDir, '.git', 'destination'),
      )).rejects.toMatchObject({ kind: 'invalid_argument' });
    });
  });

  it('fails loudly on a missing historical object without substituting live bytes', async () => {
    await withRepository(async fixture => {
      const prefix = 'skills/a';
      const v1 = (await publishFiles(
        fixture.store, 'export-corrupt-v1', prefix, { [`${prefix}/SKILL.md`]: 'old bytes\n' }, null,
      )).version;
      const v2 = (await publishFiles(
        fixture.store, 'export-corrupt-v2', prefix, { [`${prefix}/SKILL.md`]: 'live bytes\n' }, v1,
      )).version;
      const blob = git(fixture.repositoryDir, 'rev-parse', `${v1}:${prefix}/SKILL.md`);
      fsSync.rmSync(path.join(fixture.repositoryDir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));

      const destination = path.join(fixture.root, 'export-corrupt');
      await expect(fixture.store.exportVersion(v1, prefix, destination))
        .rejects.toMatchObject({ kind: 'backend_failure' });
      expect(fsSync.existsSync(path.join(destination, 'SKILL.md'))).toBe(false);
      expect(publishedRef(fixture.repositoryDir)).toBe(v2);
      expect((await fixture.readEvents()).filter(([type]) => type === 'snapshot_version_exported')).toHaveLength(0);
    });
  });

  it('preserves the fixed version and partial evidence on interruption without reporting completion', async () => {
    await withRepository(async fixture => {
      const prefix = 'skills/a';
      const version = (await publishFiles(
        fixture.store, 'export-interrupted', prefix, { [`${prefix}/SKILL.md`]: 'fixed bytes\n' }, null,
      )).version;
      const destination = path.join(fixture.root, 'export-interrupted');
      fsSync.mkdirSync(destination, { recursive: true });
      fsSync.writeFileSync(path.join(destination, 'keep.txt'), 'original destination\n');
      const cause = new Error('injected checkout interruption');
      const injection = checkoutInterruptionExec(cause);
      const sink = createRealAudit(fixture.root, fixture.durability);
      const interrupted = await fixture.reopen({ exec: injection.execute, audit: sink.audit });

      await expect(interrupted.exportVersion(version, prefix, destination))
        .rejects.toMatchObject({ kind: 'backend_failure', cause });
      expect(injection.faultHit()).toBe(true);
      expect(fsSync.readFileSync(path.join(destination, 'keep.txt'), 'utf8'))
        .toBe('original destination\n');
      expect(fsSync.existsSync(path.join(destination, 'SKILL.md'))).toBe(false);
      expect((await sink.readEvents()).filter(([type]) => type === 'snapshot_version_exported')).toHaveLength(0);
      sink.dispose();
      expect(publishedRef(fixture.repositoryDir)).toBe(version);

      const recovered = path.join(fixture.root, 'export-after-interruption');
      await fixture.store.exportVersion(version, prefix, recovered);
      expect(fsSync.readFileSync(path.join(recovered, 'SKILL.md'), 'utf8')).toBe('fixed bytes\n');
    });
  });
});
