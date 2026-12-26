import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as fsBarrel from '../../../src/foundation/fs/index.js';

const fsDir = resolve('src/foundation/fs');
const ALLOWED_EXTERNAL = new Set([
  'fs',
  'node:fs',
  'node:fs/promises',
  'path',
  'node:path',
  'os',
  'node:os',
  '../node-utils/index.js',
]);

describe('L1 FileSystem leaf dependency and single-source boundary (FS-OWNER)', () => {
  it('imports only local files, NodeUtils barrel, and native fs/path/os builtins', () => {
    const files = readdirSync(fsDir).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const content = readFileSync(join(fsDir, name), 'utf8');
      const imports = [...content.matchAll(/\b(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)];
      for (const match of imports) {
        const spec = match[1] ?? '';
        const allowed = spec.startsWith('./') || ALLOWED_EXTERNAL.has(spec);
        expect(allowed, `${name} imported disallowed specifier "${spec}"`).toBe(true);
      }
    }
  });

  it('exports IGNORE_PATTERN from the FileSystem barrel as a non-empty temp prefix', () => {
    expect(typeof fsBarrel.IGNORE_PATTERN).toBe('string');
    expect(fsBarrel.IGNORE_PATTERN.length).toBeGreaterThan(0);
    expect(fsBarrel.IGNORE_PATTERN).toBe('.tmp_');
  });
});
