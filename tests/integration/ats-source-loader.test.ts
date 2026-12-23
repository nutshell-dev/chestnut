import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { transpileLocalTypeScript } from './fixtures/ats-source-transpiler.mjs';

const FIXTURES_DIR = path.resolve(process.cwd(), 'tests/integration/fixtures');

describe('ats-source-loader Node 22/24/26+ compatibility', () => {
  it('never passes Node 26 removed mode:"transform" to stripTypeScriptTypes', () => {
    for (const file of ['ats-source-loader.mjs', 'ats-source-transpiler.mjs']) {
      const source = readFileSync(path.join(FIXTURES_DIR, file), 'utf8');
      expect(source).not.toMatch(/mode\s*:\s*['"]transform['"]/);
    }
  });

  it('strips erasable TypeScript syntax without relying on transform mode', () => {
    const output = transpileLocalTypeScript(
      [
        'import type { Stats } from "node:fs";',
        'export interface Pair { readonly a: number; readonly b: string; }',
        'export function format(p: Pair, _s?: Stats): string { return `${p.a}:${p.b}`; }',
      ].join('\n'),
      '/virtual/erasable.ts',
    );
    expect(output).toContain('export function format(p');
    expect(output).not.toContain('interface Pair');
  });

  it('falls back to esbuild for parameter properties while preserving json import attributes', () => {
    const output = transpileLocalTypeScript(
      [
        'import meta from "./provenance.json" with { type: "json" };',
        'export class Holder {',
        '  constructor(private readonly id: string) {}',
        '  read(): string { return `${this.id}:${String(meta)}`; }',
        '}',
      ].join('\n'),
      '/virtual/param-prop.ts',
    );
    expect(output).toContain('this.id = id');
    expect(output).toMatch(/with\s*\{\s*type:\s*["']json["']\s*\}/);
  });

  it('propagates real TypeScript syntax errors instead of swallowing them', () => {
    expect(() => transpileLocalTypeScript('export const broken = (;', '/virtual/broken.ts')).toThrow();
  });
});
