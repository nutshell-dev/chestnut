import { describe, it, expect, vi } from 'vitest';
import { SkillSystem } from '../../../src/foundation/skill-system/registry.js';
import type { FileSystem, FileEntry } from '../../../src/foundation/fs/types.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';

function mockFs(files: Record<string, string>, dirs: string[]): FileSystem {
  return {
    exists: vi.fn(async (p: string) => p in files || dirs.includes(p)),
    read: vi.fn(async (p: string) => {
      if (!(p in files)) throw new Error(`mock: ${p} not found`);
      return files[p];
    }),
    list: vi.fn(async (p: string, _opts?: object) => {
      const children = dirs
        .filter(d => d.startsWith(p + '/'))
        .map(d => d.slice(p.length + 1))
        .filter(n => !n.includes('/'));
      return children.map(name => ({
        name,
        path: `${p}/${name}`,
        isDirectory: true,
        isFile: false,
        size: 0,
        mtime: new Date(),
      })) as FileEntry[];
    }),
    writeAtomic: vi.fn(),
    append: vi.fn(),
    delete: vi.fn(),
    move: vi.fn(),
    ensureDir: vi.fn(),
    removeDir: vi.fn(),
    isDirectory: vi.fn(async (p: string) => dirs.includes(p)),
    stat: vi.fn(),
    writeAtomicSync: vi.fn(),
    writeExclusiveSync: vi.fn(),
    readSync: vi.fn(),
    readBytesSync: vi.fn(),
    appendSync: vi.fn(),
    statSync: vi.fn(),
    moveSync: vi.fn(),
    existsSync: vi.fn(),
    ensureDirSync: vi.fn(),
    listSync: vi.fn(),
    deleteSync: vi.fn(),
    resolve: vi.fn((p: string) => p),
  } as unknown as FileSystem;
}

function mockAudit(): AuditLog & { calls: Array<[string, ...string[]]> } {
  const calls: Array<[string, ...string[]]> = [];
  return {
    write: vi.fn((type: string, ...args: string[]) => {
      calls.push([type, ...args]);
    }),
    calls,
  } as unknown as AuditLog & { calls: Array<[string, ...string[]]> };
}

describe('phase 1235 B.1: skill registry duplicate reject + namespace enforce', () => {
  it('reverse 1: invalid namespace pattern → throw + audit NAMESPACE_INVALID', async () => {
    const skillsDir = '/skills';
    const skillDir = '/skills/bad';
    const fs = mockFs(
      {
        [`${skillDir}/SKILL.md`]: '---\nname: Bad_Name_With_Underscore\n---\n',
      },
      [skillsDir, skillDir],
    );
    const audit = mockAudit();
    const sys = new SkillSystem(fs, skillsDir, audit);

    await expect(sys.register(skillDir)).rejects.toThrow('Skill name namespace invalid');

    const invalidAudit = audit.calls.find(c => c[0] === 'skill_namespace_invalid');
    expect(invalidAudit).toBeDefined();
    expect(invalidAudit!.slice(1)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^name=/)]),
    );
  });

  it('loadAll skips an invalid namespace, audits it, and retains the valid skill', async () => {
    const skillsDir = '/skills';
    const badDir = '/skills/bad';
    const goodDir = '/skills/good';
    const fs = mockFs(
      {
        [`${badDir}/SKILL.md`]: '---\nname: Bad_Name\ndescription: invalid\n---\n',
        [`${goodDir}/SKILL.md`]: '---\nname: good\ndescription: valid\nversion: 1.2.3\n---\n',
      },
      [skillsDir, badDir, goodDir],
    );
    const audit = mockAudit();
    const sys = new SkillSystem(fs, skillsDir, audit);

    await sys.loadAll();

    expect(sys.listMeta().map(skill => skill.name)).toEqual(['good']);
    expect(audit.calls).toContainEqual([
      'skill_namespace_invalid',
      'name=Bad_Name',
      'expected=<author>/<skill> or simple-kebab-name',
      `skillDir=${badDir}`,
    ]);
    const loadFailed = audit.calls.filter(call => call[0] === 'skill_load_failed');
    expect(loadFailed).toHaveLength(1);
    expect(loadFailed[0]?.slice(1)).toEqual(expect.arrayContaining([
      `skill_dir=${badDir}`,
      `skills_dir=${skillsDir}`,
    ]));
    expect(loadFailed[0]?.join('\n')).toContain('Bad_Name');
    expect(audit.calls).toContainEqual([
      'skill_registry_loaded',
      `skills_dir=${skillsDir}`,
      'count=1',
    ]);
  });

});
