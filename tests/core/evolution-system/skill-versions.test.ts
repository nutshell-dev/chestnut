import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createSkillVersions } from '../../../src/core/evolution-system/skill-versions.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir } from '../../utils/temp.js';

const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });

describe('SkillVersions delete facade', () => {
  it('audits completed deletion after removing the skill directory', async () => {
    const root = await createTrackedTempDir('skill-versions-delete-');
    const poolDir = path.join(root, 'pool');
    await fs.mkdir(path.join(poolDir, 'alpha'), { recursive: true });
    const { audit, events } = makeAudit();
    const versions = await createSkillVersions({ poolDir, versionStoreRoot: root, rosterPath: path.join(root, 'clawspace', 'evolution', 'dispatch-skills.json'), fsFactory, audit });

    await versions.deleteSkill('alpha');

    await expect(fs.stat(path.join(poolDir, 'alpha'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(events.filter(event => event[0] === 'skill_delete_completed')).toHaveLength(1);
    expect(events.some(event => event[0] === 'skill_delete_failed')).toBe(false);
  });

  it('audits failed deletion and preserves the typed error', async () => {
    const root = await createTrackedTempDir('skill-versions-delete-failed-');
    const { audit, events } = makeAudit();
    const versions = await createSkillVersions({ poolDir: path.join(root, 'pool'), versionStoreRoot: root, rosterPath: path.join(root, 'clawspace', 'evolution', 'dispatch-skills.json'), fsFactory, audit });

    await expect(versions.deleteSkill('missing')).rejects.toMatchObject({ kind: 'not_found' });

    expect(events.filter(event => event[0] === 'skill_delete_failed')).toHaveLength(1);
    expect(events.some(event => event[0] === 'skill_delete_completed')).toBe(false);
  });

  it('failed deletion audit records the cause and residual skill directory', async () => {
    const root = await createTrackedTempDir('skill-versions-delete-incomplete-');
    const poolDir = path.join(root, 'pool');
    await fs.mkdir(path.join(poolDir, 'alpha'), { recursive: true });
    const injected = new Error('EBUSY: injected remove failure');
    const failingFsFactory = (baseDir: string): NodeFileSystem => {
      const real = fsFactory(baseDir);
      if (path.resolve(baseDir) === path.resolve(poolDir)) {
        real.removeDir = async (relative: string) => {
          if (relative === 'alpha') throw injected;
          throw new Error(`unexpected removeDir: ${relative}`);
        };
      }
      return real;
    };
    const { audit, events } = makeAudit();
    const versions = await createSkillVersions({ poolDir, versionStoreRoot: root, rosterPath: path.join(root, 'clawspace', 'evolution', 'dispatch-skills.json'), fsFactory: failingFsFactory, audit });

    await expect(versions.deleteSkill('alpha')).rejects.toMatchObject({
      kind: 'store_error',
      cause: injected,
      evidence: [path.join(poolDir, 'alpha')],
    });

    const failed = events.filter(event => event[0] === 'skill_delete_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.slice(1, 3)).toEqual(['skill=alpha', `dir=${poolDir}`]);
    expect(failed[0]?.[3]).toContain('reason=');
    expect(failed[0]?.[3]).toContain('delete incomplete');
    expect(failed[0]?.[3]).toContain(injected.message);
    expect(events.filter(event => event[0] === 'skill_delete_completed')).toHaveLength(0);
    expect((await fs.stat(path.join(poolDir, 'alpha'))).isDirectory()).toBe(true);
  });
});
