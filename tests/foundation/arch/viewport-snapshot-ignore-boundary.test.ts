import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');

describe('phase 2196 / 2420: viewport snapshot ignore policy single source without cycle', () => {
  it('Assembly spreads VIEWPORT_SNAPSHOT_IGNORE from cli-protocol and Viewport re-exports the same source', async () => {
    const patterns = read('src/assembly/config/snapshot-patterns.ts');
    expect(patterns).toMatch(/import\s+\{[^}]*VIEWPORT_SNAPSHOT_IGNORE[^}]*\}\s+from\s+['"]\.\.\/\.\.\/cli-protocol\/index\.js['"]/);
    expect(patterns).not.toMatch(/from\s+['"][^'"]*viewport\/index\.js['"]/);
    expect(patterns).toContain('...VIEWPORT_SNAPSHOT_IGNORE');
    const policy = read('src/viewport/viewport-audit-policy.ts');
    expect(policy).toMatch(/from\s+['"]\.\.\/cli-protocol\/index\.js['"]/);
    expect(policy).not.toContain("'viewport.tsv'");
    const { SNAPSHOT_IGNORE_PATTERNS } = await import('../../../src/assembly/config/snapshot-patterns.js');
    const { AUDIT_SNAPSHOT_IGNORE } = await import('../../../src/foundation/audit/index.js');
    expect(SNAPSHOT_IGNORE_PATTERNS.filter(pattern => pattern === 'viewport.tsv')).toHaveLength(1);
    expect(AUDIT_SNAPSHOT_IGNORE).not.toContain('viewport.tsv');
  });
});
