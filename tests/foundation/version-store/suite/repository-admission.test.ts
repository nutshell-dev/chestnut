import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import {
  createVersionStore,
  inspectVersionRepository,
} from '../../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../../helpers/audit.js';
import { git, gitNoFsync, traceGit } from './helpers/git-trace.js';
import {
  createRepositoryLayout,
  openRepository,
  treeFact,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';

const DESCRIPTOR = '.version-store-repository.json';

describe('suite ADMISSION: production descriptor and legacy-marker rules', () => {
  let layout: RepositoryLayout;

  beforeEach(async () => {
    layout = await createRepositoryLayout('version-suite-admission-');
  });

  afterEach(async () => {
    await layout.cleanup();
  });

  it.each(['missing-marker', 'wrong-marker'] as const)(
    'a complete ready descriptor needs no runtime config or history query (%s)',
    async variant => {
      await openRepository(layout, { openMode: 'create-if-absent' });
      if (variant === 'missing-marker') {
        gitNoFsync(layout.repositoryDir, 'config', '--local', '--unset', 'chestnut.versionstore');
      } else {
        gitNoFsync(layout.repositoryDir, 'config', '--local', 'chestnut.versionstore', 'other');
      }
      const before = treeFact(layout.repositoryDir);
      const trace = traceGit();
      vi.spyOn(processExec, 'exec').mockImplementation(trace.execute);

      await expect(inspectVersionRepository({
        ownerRoot: layout.ownerRoot,
        libraryId: layout.libraryId,
        fsFactory: layout.fsFactory,
      })).resolves.toMatchObject({ kind: 'ready' });
      await expect(createVersionStore({
        ownerRoot: layout.ownerRoot,
        libraryId: layout.libraryId,
        fsFactory: layout.fsFactory,
        audit: makeAudit().audit,
        openMode: 'existing',
      })).resolves.toBeDefined();

      expect(trace.calls.filter(call => call.args.includes('config'))).toEqual([]);
      expect(trace.calls.filter(call => call.args.includes('for-each-ref'))).toEqual([]);
      expect(treeFact(layout.repositoryDir)).toBe(before);
    },
  );

  it.each([
    ['valid', '[chestnut]\n versionstore=1918\n', true],
    ['last-value-valid', '[chestnut]\n versionstore=old\n versionstore=1918\n', true],
    ['last-value-wrong', '[chestnut]\n versionstore=1918\n versionstore=old\n', false],
    ['multiline-not-marker', '[chestnut]\n versionstore="1918\\nother"\n', false],
  ] as const)('without a descriptor, only the final exact 1918 marker admits legacy adoption: %s',
    async (_name, extra, accepted) => {
      await openRepository(layout, { openMode: 'create-if-absent' });
      fsSync.rmSync(path.join(layout.repositoryDir, DESCRIPTOR));
      gitNoFsync(layout.repositoryDir, 'config', '--local', '--unset-all', 'chestnut.versionstore');
      fsSync.appendFileSync(path.join(layout.repositoryDir, '.git', 'config'), `\n${extra}`);
      const before = treeFact(layout.repositoryDir);
      const trace = traceGit();
      vi.spyOn(processExec, 'exec').mockImplementation(trace.execute);

      const result = await inspectVersionRepository({
        ownerRoot: layout.ownerRoot,
        libraryId: layout.libraryId,
        fsFactory: layout.fsFactory,
      });

      expect(result.kind).toBe(accepted ? 'incomplete' : 'incompatible');
      if (accepted) expect(result).toMatchObject({ evidence: ['legacy-adoption-required'] });
      expect(trace.calls.filter(call => call.args.includes('config'))).toHaveLength(1);
      expect(treeFact(layout.repositoryDir)).toBe(before);
    },
  );

  it('a partial descriptor never falls back to a valid legacy marker', async () => {
    await openRepository(layout, { openMode: 'create-if-absent' });
    fsSync.writeFileSync(path.join(layout.repositoryDir, DESCRIPTOR), JSON.stringify({
      schema: 1,
      backend: 'git',
    }));
    const before = treeFact(layout.repositoryDir);
    const trace = traceGit();
    vi.spyOn(processExec, 'exec').mockImplementation(trace.execute);

    await expect(inspectVersionRepository({
      ownerRoot: layout.ownerRoot,
      libraryId: layout.libraryId,
      fsFactory: layout.fsFactory,
    })).resolves.toMatchObject({
      kind: 'incomplete',
      evidence: ['partial-repository-descriptor'],
    });
    await expect(createVersionStore({
      ownerRoot: layout.ownerRoot,
      libraryId: layout.libraryId,
      fsFactory: layout.fsFactory,
      audit: makeAudit().audit,
      openMode: 'existing',
    })).rejects.toMatchObject({ kind: 'repository_incompatible' });

    expect(trace.calls.filter(call => call.args.includes('config'))).toEqual([]);
    expect(treeFact(layout.repositoryDir)).toBe(before);
  });
});
