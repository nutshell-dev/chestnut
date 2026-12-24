import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { VersionEngineError } from '../../../src/foundation/version-engine/index.js';
import {
  assertPositiveIntegerOrUndefined,
  assertSafeSymlinkTarget,
  assertValidSlotName,
  normalizeRelativeTreePath,
} from '../../../src/foundation/version-engine/validation.js';

const MODULE_DIR = path.resolve(__dirname, '../../../src/foundation/version-engine');

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

function extractImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const re = /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(re)) specs.push(match[1]);
  return specs;
}

describe('L1 VersionEngine boundary and contract guards', () => {
  it('public surface files (types, errors, barrel) contain zero backend-specific vocabulary', () => {
    const forbidden = /\b(git|worktree|ZERO_SHA|GIT_AUTHOR|core\.fsync|exitCode)\b|refs\/|\.git/i;
    for (const file of ['types.ts', 'errors.ts', 'index.ts']) {
      const text = fs.readFileSync(path.join(MODULE_DIR, file), 'utf8');
      expect(text, `${file} must not leak backend vocabulary`).not.toMatch(forbidden);
    }
  });

  it('all module sources avoid direct node:fs/child_process/crypto, AuditLog and L2+ imports', () => {
    const files = listTsFiles(MODULE_DIR);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(text)) {
        expect(spec).not.toMatch(/^(node:)?(fs|fs\/promises|child_process|crypto)(\/|$)/);
        expect(spec).not.toContain('/audit/');
        expect(spec).not.toContain('../audit');
        expect(spec).not.toMatch(/core\//);
        if (spec.startsWith('.')) {
          const resolved = path.relative(MODULE_DIR, path.resolve(path.dirname(file), spec));
          if (resolved.startsWith('..')) {
            expect(
              resolved === '../fs/index.js'
                || resolved === '../process-exec/index.js'
                || resolved === '../node-utils/index.js',
              `forbidden cross-module dependency ${spec} in ${file}`,
            ).toBe(true);
          }
        }
      }
    }
  });

  it('rejects traversal paths, absolute paths and malformed slot names with outcome not_applied', () => {
    for (const badPath of ['../escape', '/abs/path', 'a/../../b', './dot', 'a//b', 'a/./b', 'C:/win']) {
      let caught: unknown;
      try {
        normalizeRelativeTreePath(badPath, 'boundary_test');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(VersionEngineError);
      expect((caught as VersionEngineError).outcome).toBe('not_applied');
    }

    for (const [link, target] of [
      ['link', '/abs/target'],
      ['sub/link', '../../escape'],
      ['a/b/link', '../../../outside'],
      ['link', 'C:\\absolute'],
      ['link', ''],
    ] as const) {
      let caught: unknown;
      try {
        assertSafeSymlinkTarget(link, target, 'boundary_test');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(VersionEngineError);
      expect((caught as VersionEngineError).outcome).toBe('not_applied');
    }

    for (const badSlot of ['', ' leading', 'trailing ', 'bad\0slot', 'x'.repeat(257)]) {
      let caught: unknown;
      try {
        assertValidSlotName(badSlot, 'boundary_test');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(VersionEngineError);
      expect((caught as VersionEngineError).kind).toBe('invalid_input');
      expect((caught as VersionEngineError).outcome).toBe('not_applied');
    }

    expect(() => assertPositiveIntegerOrUndefined(0, 'limit', 'boundary_test')).toThrow(VersionEngineError);
    expect(() => assertPositiveIntegerOrUndefined(-1, 'limit', 'boundary_test')).toThrow(VersionEngineError);
    expect(() => assertPositiveIntegerOrUndefined(1.5, 'limit', 'boundary_test')).toThrow(VersionEngineError);

    // Valid counterparts succeed.
    expect(normalizeRelativeTreePath('a/b.txt', 'boundary_test')).toBe('a/b.txt');
    expect(() => assertSafeSymlinkTarget('sub/link', '../target.txt', 'boundary_test')).not.toThrow();
    expect(() => assertValidSlotName('op-1', 'boundary_test')).not.toThrow();
  });
});
