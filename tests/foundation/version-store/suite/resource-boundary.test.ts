import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VERSION_STORE_SNAPSHOT_IGNORE } from '../../../../src/foundation/version-store/index.js';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');
const VERSION_STORE = path.join(SRC, 'foundation', 'version-store');

function tsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return tsFiles(file);
    return entry.isFile() && file.endsWith('.ts') ? [file] : [];
  });
}

function specifiers(source: string): string[] {
  return Array.from(
    source.matchAll(/(?:import|export)[\s\S]*?from\s*['"]([^'"]+)['"]/g),
    match => match[1],
  );
}

function relative(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

describe('VS-RESOURCE-BOUNDARY: unique Assembly and consumer joints', () => {
  // Assembly composition check (VersionStore ignore declaration is verified independently in library-layout.test.ts).
  it('T: Assembly composes the owner-declared version-store ignore through the barrel', () => {
    expect(VERSION_STORE_SNAPSHOT_IGNORE).toEqual(['version-store/']);

    const assemblyFile = path.join(SRC, 'assembly', 'config', 'snapshot-patterns.ts');
    const assembly = fs.readFileSync(assemblyFile, 'utf8');
    expect(assembly).toContain(
      "import { VERSION_STORE_SNAPSHOT_IGNORE } from '../../foundation/version-store/index.js';",
    );
    expect(assembly).toContain('...VERSION_STORE_SNAPSHOT_IGNORE,');
    // Actual snapshot exclusion behavior belongs to Assembly tests; this is only the owner-to-Assembly joint.
  });

  // Consumer boundary check: callers consuming VersionStore do not bypass it with process commands or private Git/journal protocols.
  it('T: public business consumers neither accept process commands nor decode private Git/journal protocols', () => {
    const consumers = tsFiles(SRC).filter(file => {
      if (file.startsWith(`${VERSION_STORE}${path.sep}`)) return false;
      return specifiers(fs.readFileSync(file, 'utf8')).some(specifier =>
        /(?:^|\/)version-store\/index\.js$/.test(specifier));
    });
    expect(consumers.map(relative)).toEqual(expect.arrayContaining([
      'src/core/evolution-system/skill-pool.ts',
      'src/assembly/file-routing-aggregator.ts',
      'src/assembly/config/snapshot-patterns.ts',
    ]));

    const offenders: string[] = [];
    for (const file of consumers) {
      const source = fs.readFileSync(file, 'utf8');
      for (const specifier of specifiers(source)) {
        if (/(?:^|\/)(?:process-exec|child_process)(?:\/|$)/.test(specifier)
          || /(?:^|\/)version-store\/(?!index\.js$)[^'"]+\.js$/.test(specifier)) {
          offenders.push(`${relative(file)} -> ${specifier}`);
        }
      }
      if (/\b(?:update-ref|commit-tree|hash-object|rev-list)\b|refs\/version\/|decodeRefCommands|operationRef/.test(source)) {
        offenders.push(`${relative(file)} -> private command/ref protocol`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
