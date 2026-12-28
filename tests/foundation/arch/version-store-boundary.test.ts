import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');
const SNAPSHOT = path.join(SRC, 'foundation', 'snapshot');
const VERSION_STORE = path.join(SRC, 'foundation', 'version-store');
const SKILL_SYSTEM = path.join(SRC, 'foundation', 'skill-system');
const EVOLUTION_SYSTEM = path.join(SRC, 'core', 'evolution-system');

function tsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return tsFiles(file);
    return entry.isFile() && file.endsWith('.ts') ? [file] : [];
  });
}

function specifiers(file: string): string[] {
  const source = fs.readFileSync(file, 'utf8');
  return Array.from(source.matchAll(/(?:import|export)[\s\S]*?from\s*['"]([^'"]+)['"]/g), match => match[1]);
}

function relative(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

describe('Phase 2319 Step B: VersionStore ownership boundary', () => {
  // @verifies VersionStore-PUBLIC-SURFACE
  it('VersionStore barrel exposes the independent directory version library surface', async () => {
    const mod = await import('../../../src/foundation/version-store/index.js');
    expect(Object.keys(mod).sort()).toEqual([
      'VERSION_STORE_FILE_ROUTING',
      'VERSION_STORE_SNAPSHOT_IGNORE',
      'VersionStoreError',
      'createVersionStore',
      'deleteVersionStoreLibrary',
      'inspectVersionRepository',
    ]);
  });

  // Consumer import routing and retired Snapshot compatibility surface checks.
  it('production consumers use the independent barrel, never Snapshot compatibility exports', () => {
    const service = fs.readFileSync(path.join(EVOLUTION_SYSTEM, 'skill-pool.ts'), 'utf8');
    const assembly = fs.readFileSync(path.join(SRC, 'assembly', 'file-routing-aggregator.ts'), 'utf8');
    expect(service).toContain("from '../../foundation/version-store/index.js'");
    expect(assembly).toContain("from '../foundation/version-store/index.js'");

    const offenders: string[] = [];
    for (const file of tsFiles(SRC)) {
      if (file.startsWith(`${VERSION_STORE}${path.sep}`)) continue;
      for (const specifier of specifiers(file)) {
        if (/(?:^|\/)snapshot\/version-(?:store|types)\.js$/.test(specifier)
          || /(?:^|\/)version-store\/(?!index\.js$)[^'"]+\.js$/.test(specifier)) {
          offenders.push(`${relative(file)} -> ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);

    const snapshotBarrel = fs.readFileSync(path.join(SNAPSHOT, 'index.ts'), 'utf8');
    expect(snapshotBarrel).not.toMatch(/\b(?:createVersionStore|VersionStoreError|VersionStoreOptions|PublishResult|VersionId)\b/);
    expect(fs.existsSync(path.join(SNAPSHOT, 'version-store.ts'))).toBe(false);
    expect(fs.existsSync(path.join(SNAPSHOT, 'version-types.ts'))).toBe(false);
  });

  // @verifies VersionStore-DEPENDENCIES
  it('VersionStore has no direct dependency edge to Snapshot', () => {
    const offenders: string[] = [];
    for (const file of tsFiles(VERSION_STORE)) {
      for (const specifier of specifiers(file)) {
        if (specifier.includes('snapshot')) offenders.push(`${relative(file)} -> ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // Snapshot outbound boundary: Snapshot does not depend on VersionStore.
  it('Snapshot has no direct dependency edge to VersionStore', () => {
    const offenders: string[] = [];
    for (const file of tsFiles(SNAPSHOT)) {
      for (const specifier of specifiers(file)) {
        if (specifier.includes('version-store')) offenders.push(`${relative(file)} -> ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // @verifies VersionStore-DEPENDENCIES
  it('VersionStore consumes VersionEngine without process execution or private store probing', () => {
    const offenders: string[] = [];
    for (const file of tsFiles(VERSION_STORE)) {
      const source = fs.readFileSync(file, 'utf8');
      for (const specifier of specifiers(file)) {
        if (specifier.includes('process-exec')) offenders.push(`${relative(file)} -> ${specifier}`);
      }
      if (/(?:exec|execute|spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"]git['"]/i.test(source)
        || /['"][^'"]*\.git(?:\/|['"])/i.test(source)) {
        offenders.push(`${relative(file)} contains a direct command or private-store probe`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // @verifies SkillSystem-DEPENDENCIES
  it('SkillSystem no longer imports Snapshot', () => {
    const offenders: string[] = [];
    for (const file of tsFiles(SKILL_SYSTEM)) {
      for (const specifier of specifiers(file)) {
        if (specifier.includes('snapshot')) offenders.push(`${relative(file)} -> ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // @verifies VersionStore-AUDIT-AND-REAL-ENGINE
  it('version event strings and diagnostics have exactly one production owner', () => {
    const expected = [
      'snapshot_version_init_failed',
      'snapshot_version_workspace_began',
      'snapshot_version_saved',
      'snapshot_version_save_failed',
      'snapshot_version_published',
      'snapshot_version_publish_conflict',
      'snapshot_version_publish_busy',
      'snapshot_version_publish_failed',
      'snapshot_version_exported',
      'snapshot_version_export_failed',
    ];
    const owner = fs.readFileSync(path.join(VERSION_STORE, 'audit-events.ts'), 'utf8');
    for (const event of expected) expect(owner).toContain(`'${event}'`);
    expect(owner).toContain("'directory_version_backend_diagnostic'");

    const offenders: string[] = [];
    for (const file of tsFiles(SRC)) {
      if (file.startsWith(`${VERSION_STORE}${path.sep}`)) continue;
      const source = fs.readFileSync(file, 'utf8');
      if (/snapshot_version_|directory_version_backend_diagnostic/.test(source)) offenders.push(relative(file));
    }
    expect(offenders).toEqual([]);
  });
});
