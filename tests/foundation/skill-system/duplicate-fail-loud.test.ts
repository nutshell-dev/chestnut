/**
 * Phase 1267 D.2: SkillDuplicateError fail-loud reverse test
 *
 * loadAll() must escalate SkillDuplicateError instead of swallowing it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { SkillSystem, SkillDuplicateError } from '../../../src/foundation/skill-system/registry.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';
import { SKILL_AUDIT_EVENTS } from '../../../src/foundation/skill-system/audit-events.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

async function readAudit(fsImpl: FileSystem, relPath = 'audit.tsv'): Promise<AuditRecord[]> {
  const reader = createAuditReader(fsImpl, relPath);
  const records: AuditRecord[] = [];
  try {
    for await (const rec of reader.read()) records.push(rec);
  } finally {
    reader.close();
  }
  return records;
}

describe('phase 1267 D.2: SkillDuplicateError fail-loud in loadAll', () => {
  let root: string;
  let io: FileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-duplicate-');
    io = createNoFsyncFileSystem(root);
    audit = createAuditWriter(io, 'audit.tsv', null);
  });

  afterEach(async () => {
    const disposal = audit.disposeWithOutcome();
    expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(root);
  });

  // @verifies SkillSystem-RESCAN-ISOLATION
  it('reverse 1: duplicate skill in loadAll → throws SkillDuplicateError (escalated, not swallowed)', async () => {
    await io.writeAtomic('skills/foo/SKILL.md', '---\nname: dup\n---\n');
    await io.writeAtomic('skills/bar/SKILL.md', '---\nname: dup\n---\n');
    const sys = new SkillSystem(io, 'skills', audit);

    await expect(sys.loadAll()).rejects.toThrow(SkillDuplicateError);
    expect((await readAudit(io)).some(record => record.type === SKILL_AUDIT_EVENTS.DUPLICATE_REJECTED)).toBe(true);
  });

  // @verifies SkillSystem-LOAD-SNAPSHOT
  it('reverse 2: SkillParseError in loadAll (frontmatter parse fail) → swallowed + LOAD_FAILED audit + continue', async () => {
    await io.writeAtomic('skills/bad/SKILL.md', '---\nname: broken\n');
    await io.writeAtomic('skills/good/SKILL.md', '---\nname: good-skill\n---\n');
    const sys = new SkillSystem(io, 'skills', audit);

    await sys.loadAll();

    const failed = (await readAudit(io)).find(record => record.type === SKILL_AUDIT_EVENTS.LOAD_FAILED);
    expect(failed).toBeDefined();
    expect(failed?.cols.join(' ')).toContain('failed to parse frontmatter');
    expect(sys.getMeta('good-skill')).toBeDefined();
  });

  // @verifies SkillSystem-RESCAN-ISOLATION
  it('reverse 4: unknown I/O error in loadAll (EACCES) → RESCAN_ABORTED audit + preserve old Map', async () => {
    await io.writeAtomic('skills/good/SKILL.md', '---\nname: good-skill\n---\n');
    const sys = new SkillSystem(io, 'skills', audit);
    await sys.loadAll();
    expect(sys.getMeta('good-skill')).toBeDefined();
    expect(sys.getMeta('bad-skill')).toBeUndefined();

    await io.writeAtomic('skills/bad/SKILL.md', '---\nname: bad-skill\n---\n');
    const read = io.read.bind(io);
    let faultHits = 0;
    io.read = async (relative: string) => {
      if (relative === 'skills/bad/SKILL.md') {
        faultHits += 1;
        const err = new Error('permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return read(relative);
    };

    await sys.loadAll();

    expect(faultHits).toBe(1);
    const aborted = (await readAudit(io)).find(record => record.type === SKILL_AUDIT_EVENTS.RESCAN_ABORTED);
    expect(aborted).toBeDefined();
    expect(aborted?.cols.join(' ')).toContain('EACCES');
    expect(sys.getMeta('good-skill')).toBeDefined();
    expect(sys.getMeta('bad-skill')).toBeUndefined();
  });

  // @verifies SkillSystem-RESCAN-ISOLATION
  it('reverse 3: single duplicate skill → loadAll rejects with SkillDuplicateError carrying correct metadata', async () => {
    await io.writeAtomic('skills/first/SKILL.md', '---\nname: collide\n---\n');
    await io.writeAtomic('skills/second/SKILL.md', '---\nname: collide\n---\n');
    const sys = new SkillSystem(io, 'skills', audit);

    let caught: Error | undefined;
    try {
      await sys.loadAll();
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toBeInstanceOf(SkillDuplicateError);
    const dup = caught as SkillDuplicateError;
    expect(dup.skillName).toBe('collide');
    expect(dup.existingDir).toBe('skills/first');
    expect(dup.attemptedDir).toBe('skills/second');
  });

  // phase 1128 P1-8: fire-and-forget _ensureLoaded() rejection must be observed
  it('sync accessor with failing loadAll (duplicate skill) → no unhandled rejection, error observable via audit + console', async () => {
    for (const dir of ['first', 'second']) {
      await io.writeAtomic(`skills/${dir}/SKILL.md`, '---\nname: collide\n---\n');
    }
    const sys = new SkillSystem(io, 'skills', audit);
    const errors = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      expect(sys.listMeta()).toEqual([]);
      await expect(sys.ensureLoaded()).rejects.toBeInstanceOf(SkillDuplicateError);
      await nextTurn();
      let records = await readAudit(io);
      expect(records.filter(record => record.type === SKILL_AUDIT_EVENTS.DUPLICATE_REJECTED)).toHaveLength(1);
      const background = records.filter(record =>
        record.type === SKILL_AUDIT_EVENTS.LOAD_FAILED && record.cols.includes('context=background_ensure_loaded'));
      expect(background).toHaveLength(1);
      expect(background[0]?.cols.join(' ')).toContain('collide');
      expect(errors.mock.calls.some(([message]) =>
        String(message).includes('background load failed') &&
        String(message).includes('Skill duplicate registration rejected'))).toBe(true);
      expect(unhandled).not.toHaveBeenCalled();
      await expect(sys.ensureLoaded()).rejects.toBeInstanceOf(SkillDuplicateError);
      records = await readAudit(io);
      expect(records.filter(record => record.type === SKILL_AUDIT_EVENTS.DUPLICATE_REJECTED)).toHaveLength(2);
    } finally {
      process.off('unhandledRejection', unhandled);
      errors.mockRestore();
    }
  });
});
