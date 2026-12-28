import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createSkillInstallations } from '../../src/foundation/skill-system/index.js';
import { createAuditWriter } from '../../src/foundation/audit/index.js';
import { createAuditReader, type AuditRecord } from '../../src/foundation/audit/reader.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const fsFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });

async function readAudit(fsImpl: FileSystem): Promise<AuditRecord[]> {
  const reader = createAuditReader(fsImpl, 'audit.tsv');
  const records: AuditRecord[] = [];
  try {
    for await (const record of reader.read()) records.push(record);
  } finally {
    reader.close();
  }
  return records;
}

describe('Phase 2340 Step D integration: create-only directory installation', () => {
  let root: string;
  let userTarget: string;
  let sourceDir: string;
  let sourceBytes: string;
  let io: FileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeAll(async () => {
    root = await createTrackedTempDir('skill-install-create-integration-');
    io = fsFactory(root);
    audit = createAuditWriter(io, 'audit.tsv', null);
    const localSkillsDirectory = path.join(root, 'motion', 'skills');
    userTarget = path.join(localSkillsDirectory, 'alpha');
    sourceDir = path.join(root, 'source', 'alpha');
    sourceBytes = '---\nname: alpha\ndescription: alpha description\n---\n# exact published bytes\n';
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'SKILL.md'), sourceBytes);
    fs.writeFileSync(path.join(sourceDir, 'asset.txt'), 'exact asset bytes\n');
    const installations = createSkillInstallations({
      fsFactory,
      audit,
      localSkillsDirectory,
      snapshotDirectory: path.join(root, 'snapshots'),
    });
    await installations.installFromDirectory({ sourceDirectory: sourceDir });
  });

  afterAll(async () => {
    const disposal = audit.disposeWithOutcome();
    expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(root);
  });

  // @verifies SkillSystem-INSTALL-COPY-FIDELITY
  // @verifies SkillSystem-AUDIT-CORRELATION
  it('local install creates an independently editable copy with exact source bytes and a real audit event', async () => {
    expect(fs.readFileSync(path.join(userTarget, 'SKILL.md'), 'utf8')).toBe(sourceBytes);
    expect(fs.readFileSync(path.join(userTarget, 'asset.txt'), 'utf8')).toBe('exact asset bytes\n');

    fs.writeFileSync(path.join(userTarget, 'asset.txt'), 'edited delivered copy\n');
    expect(fs.readFileSync(path.join(sourceDir, 'asset.txt'), 'utf8')).toBe('exact asset bytes\n');
    expect(fs.readFileSync(path.join(userTarget, 'asset.txt'), 'utf8')).toBe('edited delivered copy\n');
    const installRecords = (await readAudit(io)).filter(record => record.type.startsWith('skill_install_'));
    expect(installRecords.map(record => record.type)).toEqual([
      'skill_install_requested', 'skill_install_source_fixed', 'skill_install_target',
      'skill_install_cleanup', 'skill_install_completed',
    ]);
    const requestIds = installRecords.map(record => record.cols[0]);
    expect(requestIds[0]).toMatch(/^request_id=.+/);
    expect(new Set(requestIds).size).toBe(1);
  });
});
