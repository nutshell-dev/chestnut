import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createSkillVersions } from '../../../src/foundation/skill-system/skill-versions.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir } from '../../utils/temp.js';

const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });

describe('SkillVersions delete facade', () => {
  it('audits completed deletion after removing the skill directory', async () => {
    const root = await createTrackedTempDir('skill-versions-delete-');
    const poolDir = path.join(root, 'pool');
    await fs.mkdir(path.join(poolDir, 'alpha'), { recursive: true });
    const { audit, events } = makeAudit();
    const versions = await createSkillVersions({ poolDir, fsFactory, audit });

    await versions.deleteSkill('alpha');

    await expect(fs.stat(path.join(poolDir, 'alpha'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(events.filter(event => event[0] === 'skill_delete_completed')).toHaveLength(1);
    expect(events.some(event => event[0] === 'skill_delete_failed')).toBe(false);
  });

  it('audits failed deletion and preserves the typed error', async () => {
    const root = await createTrackedTempDir('skill-versions-delete-failed-');
    const { audit, events } = makeAudit();
    const versions = await createSkillVersions({ poolDir: path.join(root, 'pool'), fsFactory, audit });

    await expect(versions.deleteSkill('missing')).rejects.toMatchObject({ kind: 'not_found' });

    expect(events.filter(event => event[0] === 'skill_delete_failed')).toHaveLength(1);
    expect(events.some(event => event[0] === 'skill_delete_completed')).toBe(false);
  });
});
