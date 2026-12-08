import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import { exec as realExec } from '../../../src/foundation/process-exec/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { decodeRefCommands, failOperationRecordExec, readOperationFact, versionGit } from './operation-test-helper.js';

describe('Phase2329 H 在途操作跨格式2升级', () => {
  let root: string;
  beforeEach(async () => { root = await createTrackedTempDir('upgrade-inflight-'); });
  afterEach(async () => { await cleanupTempDir(root); });
  const repo = () => path.join(root, 'repo');
  const parent = () => path.join(root, 'workspaces');
  async function open(execute = realExec, workspaceParent = parent()) {
    return createGitVersionStore({ repositoryDir: repo(), workspaceParent,
      fs: new NodeFileSystem({ baseDir: repo() }), audit: makeAudit().audit,
      openMode: 'create-if-absent' }, execute);
  }
  function format2() {
    const file = path.join(repo(), '.version-store-repository.json');
    const descriptor = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...descriptor, storageFormat: 2 }));
    const refs = versionGit(repo(), 'for-each-ref', '--format=%(refname)', 'refs/version/workspace-records/');
    for (const ref of refs.split('\n').filter(Boolean)) versionGit(repo(), 'update-ref', '-d', ref);
    return descriptor.repositoryId;
  }
  function assertReady(id: unknown) {
    expect(JSON.parse(fs.readFileSync(path.join(repo(), '.version-store-repository.json'), 'utf8')))
      .toMatchObject({ repositoryId: id, state: 'ready', storageFormat: 3 });
  }

  for (const changedParent of [false, true]) for (const point of ['before-branch', 'before-ready']) {
    it(`${point}: planned begin跨升级保留原ID/路径，父目录${changedParent ? '变化' : '相同'}`, async () => {
      let hits = 0;
      const failReady = failOperationRecordExec({ value: point === 'before-ready' }, record => {
        const match = record.kind === 'begin' && record.state === 'ready';
        if (match) hits++;
        return match;
      });
      const interrupted = await open(async (file, args, options) => {
        if (point === 'before-branch' && decodeRefCommands(args, options?.stdin).some(command =>
          command.kind === 'update' && command.ref.startsWith('refs/version/workspaces/'))) {
          hits++; throw new Error('before workspace branch');
        }
        return failReady(file, args, options);
      });
      const base = await interrupted.readPublished();
      await expect(interrupted.begin({ operationId: 'begin', base })).rejects.toThrow(/before workspace branch|injected operation record failure/);
      expect(hits).toBe(1);
      const before = await readOperationFact(repo(), 'begin');
      if (before.record.kind !== 'begin' || before.record.state !== 'planned') throw new Error('planned required');
      expect(fs.existsSync(before.record.path)).toBe(point === 'before-ready');
      const id = format2();
      const newParent = changedParent ? path.join(root, 'new-parent') : parent();
      const reopened = await open(realExec, newParent);
      assertReady(id);
      expect((await readOperationFact(repo(), 'begin')).revision).toBe(before.revision);
      const recovered = await reopened.begin({ operationId: 'begin', base });
      expect(recovered).toEqual({ id: before.record.workspaceId, path: before.record.path, base });
      expect(fs.existsSync(path.join(recovered.path, '.git'))).toBe(true);
      if (changedParent) expect(fs.existsSync(newParent)).toBe(false);
      const ready = await readOperationFact(repo(), 'begin');
      expect(versionGit(repo(), 'rev-parse', `refs/version/workspace-records/${recovered.id}`)).toBe(ready.revision);
      const again = await open(realExec, newParent);
      await expect(again.begin({ operationId: 'begin', base })).resolves.toEqual(recovered);
      await expect(again.inspectOperation('begin')).resolves.toMatchObject({ kind: 'workspace', path: recovered.path });
    });
  }

});
