import { describe, expect, it } from 'vitest';
import { checkL2Boundary } from '../../../scripts/check-l2-boundary.mjs';

describe('L2+ TypeScript compiler-level external boundary gate (phase 2402 step C)', () => {
  it('verifies the full repository non-L1 source tree with zero violations', () => {
    const result = checkL2Boundary();
    expect(result.checkedFiles).toBeGreaterThan(0);
    expect(result.violations).toEqual([]);
  });

  it('catches all module reference syntax forms and L1 whitelist stays exempt', () => {
    const fixturePath = 'src/core/__l2_boundary_fixture__.ts';
    const l1FixturePath = 'src/foundation/fs/__l1_boundary_fixture__.ts';
    const result = checkL2Boundary({
      extraFiles: {
        [fixturePath]: [
          "import * as fs from 'node:fs';",
          "import { tmpdir } from 'os';",
          "import type * as PiAi from '@earendil-works/pi-ai';",
          "export type LeakedStats = import('node:fs').Stats;",
          "export async function leak() { return import('chokidar'); }",
          "export { createHash } from 'node:crypto';",
          "export const viaRequire = require('node:net');",
          "import sock = require('node:child_process');",
          'export const _keep = [fs, tmpdir, sock]; export type _KeepPi = PiAi;',
        ].join('\n'),
        [l1FixturePath]: "import * as fs from 'node:fs';\nexport const l1Fs = fs;\n",
      },
    });

    const fixtureHits = result.violations.filter(v => v.file === fixturePath);
    const targets = fixtureHits.map(v => v.target);
    const kinds = new Set(fixtureHits.map(v => v.kind));
    for (const expectedTarget of [
      'node:fs', 'os', '@earendil-works/pi-ai', 'chokidar', 'node:crypto', 'node:net', 'node:child_process',
    ]) {
      expect(targets).toContain(expectedTarget);
    }
    for (const expectedKind of [
      'import', 'import-type-node', 'dynamic-import', 'export-from', 'require', 'import-equals-require',
    ]) {
      expect(kinds.has(expectedKind)).toBe(true);
    }
    expect(fixtureHits.find(v => v.kind === 'import-type-node')?.line).toBe(4);
    expect(result.violations.some(v => v.file === l1FixturePath)).toBe(false);
  });

  it('enforces TypeChecker process member restrictions precisely without false positives', () => {
    const fixturePath = 'src/core/__l2_process_fixture__.ts';
    const result = checkL2Boundary({
      extraFiles: {
        [fixturePath]: [
          'const p = process;',
          'export const x = p.platform;',
          'const { platform } = process;',
          'export const y = platform;',
          "const cfg = { platform: 'custom' };",
          'export const z = cfg.platform;',
        ].join('\n'),
      },
      forbiddenProcessMembers: new Set(['platform']),
    });

    const hits = result.violations.filter(v => v.file === fixturePath);
    expect(hits.map(v => v.line)).toEqual([2, 3]);
    expect(hits.every(v => v.kind === 'process-member')).toBe(true);
  });
});
