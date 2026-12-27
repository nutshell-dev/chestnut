import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SNAPSHOT = path.join(ROOT, 'src', 'foundation', 'snapshot');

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

describe('Phase 2400 Step B: Snapshot VersionEngine boundary', () => {
  // @verifies Snapshot-DEPENDENCIES
  it('has no process-exec, VersionStore or direct child-process dependency', () => {
    const offenders: string[] = [];
    for (const file of tsFiles(SNAPSHOT)) {
      const relative = path.relative(ROOT, file).split(path.sep).join('/');
      const source = fs.readFileSync(file, 'utf8');
      for (const specifier of specifiers(file)) {
        if (specifier.includes('process-exec')) {
          const importMatch = source.match(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*['"]${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`));
          const imported = (importMatch?.[1] ?? '').split(',').map(s => s.trim()).filter(Boolean);
          if (imported.length === 0 || imported.some(name => name !== 'writeHostStderr')) {
            offenders.push(`${relative} -> ${specifier}`);
          }
        }
        if (specifier.includes('version-store') || specifier.includes('child_process')) {
          offenders.push(`${relative} -> ${specifier}`);
        }
      }
      if (/(?:exec|execute|spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"]git['"]/i.test(source)) {
        offenders.push(`${relative} contains a direct Git command`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // @verifies Snapshot-LAYOUT-SELF-EXCLUDE
  it('retires legacy Git helpers and keeps all private layout under snapshot/', () => {
    expect(fs.existsSync(path.join(SNAPSHOT, 'git-errors.ts'))).toBe(false);
    expect(fs.existsSync(path.join(SNAPSHOT, 'git-diagnostics.ts'))).toBe(false);
    const source = fs.readFileSync(path.join(SNAPSHOT, 'snapshot.ts'), 'utf8');
    expect(source).toContain("hostPath.join(SNAPSHOT_DIR, 'store')");
    expect(source).toContain("hostPath.join(SNAPSHOT_DIR, 'ignore-patterns.json')");
    expect(source).toContain("hostPath.join(SNAPSHOT_DIR, 'state.json')");
    expect(source).toContain("'snapshot/'");
    expect(source).toContain("'snapshot/**'");
    expect(source).not.toMatch(/['"]\.git(?:\/|['"])/);
    expect(source).not.toMatch(/['"]\.gitignore['"]/);
  });
});
