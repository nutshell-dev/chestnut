import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as nodeUtilsBarrel from '../../../src/foundation/node-utils/index.js';

const nodeUtilsDir = resolve('src/foundation/node-utils');
const ALLOWED_NODE_BUILTINS = new Set(['node:crypto', 'node:util', 'node:string_decoder']);

const IMPORT_SPECIFIER_RE = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm;

function importSpecifiers(content: string): string[] {
  return [...content.matchAll(IMPORT_SPECIFIER_RE)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
}

describe('L1 NodeUtils static leaf boundary', () => {
  it('imports only local files and allowed Node builtins (zero Chestnut module dependencies)', () => {
    expect(importSpecifiers("import '../a.js'; import('../b.js'); import x from './c.js';"))
      .toEqual(['../a.js', '../b.js', './c.js']);
    const files = readdirSync(nodeUtilsDir).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const content = readFileSync(join(nodeUtilsDir, name), 'utf8');
      for (const spec of importSpecifiers(content)) {
        const allowed = spec.startsWith('./') || ALLOWED_NODE_BUILTINS.has(spec);
        expect(allowed, `${name} imported disallowed specifier "${spec}"`).toBe(true);
        expect(spec).not.toContain('../');
      }
    }
  });

  it('exposes the exact protocol-neutral runtime surface and keeps private constants internal', () => {
    expect(Object.keys(nodeUtilsBarrel).sort()).toEqual([
      'InvalidUnicodeStringError',
      'assertWellFormedUnicode',
      'createSha256Hasher',
      'createUtf8StreamDecoder',
      'decodeHexUtf8',
      'decodeUtf8Bytes',
      'decodeUtf8BytesStrict',
      'encodeUtf8Bytes',
      'formatErr',
      'getErrorCode',
      'newShortUuid',
      'newUuid',
      'randomHex',
      'sha1Hex',
      'sha256Hex',
      'sha256ShortHex',
      'truncateUtf8Prefix',
      'truncateUtf8Suffix',
      'utf8ByteLength',
      'uuidToShort',
    ]);
    expect((nodeUtilsBarrel as Record<string, unknown>).UUID_SHORT_LEN).toBeUndefined();
  });
});
