/**
 * phase 2280 D02: the wide argv termination path and the reverse beforeSignal
 * callback are retired from L1. Production disposition advances one own-record
 * target at a time.
 */
import fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.join(process.cwd(), 'src');
const REMOVED_SURFACES = ['terminateMatchingProcesses', 'beforeSignal'];

function listTypeScriptFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listTypeScriptFiles(absolute));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(absolute);
  }
  return files;
}

describe('process disposition public surface', () => {
  it('has zero production references to wide matcher cleanup or beforeSignal callbacks', () => {
    const violations: string[] = [];
    for (const file of listTypeScriptFiles(SRC)) {
      const content = fs.readFileSync(file, 'utf8');
      for (const surface of REMOVED_SURFACES) {
        if (content.includes(surface)) {
          violations.push(`${path.relative(process.cwd(), file)}: ${surface}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps the neutral observation helper available for diagnostics', () => {
    const targetSource = fs.readFileSync(
      path.join(SRC, 'foundation', 'process-exec', 'process-target.ts'),
      'utf8',
    );
    expect(targetSource).toContain('processCommandContainsToken');
    expect(targetSource).not.toContain('ProcessMatchCleanupOptions');
  });
});
