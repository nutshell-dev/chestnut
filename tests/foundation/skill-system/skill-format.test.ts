import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { validateSkillDirectory } from '../../../src/foundation/skill-system/index.js';
import { SkillParseError } from '../../../src/foundation/skill-system/skill-format.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const fsFactory = (baseDir: string) => createNoFsyncFileSystem(baseDir);

describe('validateSkillDirectory', () => {
  let root: string;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-format-');
  });

  afterEach(async () => {
    await cleanupTempDir(root);
  });

  function source(name: string, content: string): string {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), content);
    return directory;
  }

  // @verifies SkillSystem-VALID-FORMAT
  it('accepts a valid quoted namespace and a valid directory-name fallback', async () => {
    const namespaced = source('namespaced', '---\nname: "author/skill"\n---\n');
    const fallback = source('simple-name', '---\ndescription: no name\n---\n');

    await expect(validateSkillDirectory(namespaced, fsFactory)).resolves.toBeUndefined();
    await expect(validateSkillDirectory(fallback, fsFactory)).resolves.toBeUndefined();
  });

  // @verifies SkillSystem-VALID-NAME
  it('rejects an invalid skill namespace', async () => {
    const directory = source('invalid', '---\nname: Invalid_Name\n---\n');

    const error = await validateSkillDirectory(directory, fsFactory).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillParseError);
    expect(error).toMatchObject({ skillDir: directory });
    expect((error as Error).message).toContain('Skill name namespace invalid: Invalid_Name');
  });

  // @verifies SkillSystem-VALID-FORMAT
  it('wraps malformed frontmatter with the directory as evidence', async () => {
    const directory = source('malformed', '---\nname: valid\n');

    const error = await validateSkillDirectory(directory, fsFactory).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillParseError);
    expect(error).toMatchObject({ skillDir: directory });
    expect((error as Error).message).toContain('failed to parse frontmatter');
  });
});
