/**
 * Phase 1227 Step A: FileTool edit authority ratchet.
 *
 * FileTool edit no longer maintains per-(ctx, path) Promise-chain scheduling.
 * StepExecutor owns single-execution write ordering. This ratchet prevents the
 * queue from moving back into FileTool or being re-described as a global
 * lost-update prevention mechanism.
 */

import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import * as path from 'node:path';
import { grepTypeScript as grep } from '../../helpers/grep-source.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { withCleanupPreservingError } from '../../utils/child-process.js';

const repoRoot = path.resolve(__dirname, '../../..');
const srcRoot = path.join(repoRoot, 'src');
const testsRoot = path.join(repoRoot, 'tests');
const selfFile = path.resolve(__filename);

function fileOf(line: string): string {
  return path.resolve(repoRoot, line.split(':')[0]);
}

describe('Phase 1227 Step A: FileTool edit authority ratchet', () => {
  it('扫描缺根或非法 ERE 必须显式失败', async () => {
    const dir = await createTrackedTempDir('phase2270-scan-');
    await withCleanupPreservingError(async () => {
      const missing = path.join(dir, 'missing');
      expect(() => grep('phase2270_marker', [missing]))
        .toThrow(expect.objectContaining({ code: 'ENOENT', path: missing }));
      expect(() => grep('(', [dir]))
        .toThrow(expect.objectContaining({ status: 2, stderr: expect.stringMatching(/\S/) }));
    }, () => cleanupTempDir(dir));
  });

  // @verifies FileTool-NO-INTERNAL-QUEUE
  it('FileTool source and tests contain no per-path edit queue primitives', () => {
    const roots = [
      path.join(srcRoot, 'foundation', 'file-tool'),
      path.join(testsRoot, 'foundation', 'file-tool'),
    ];
    const patterns = [
      'contextQueues',
      'function enqueue',
      'serialization queues',
      'per-\\(ctx',
      'per-path queue',
      'critical section',
    ];
    const offenders: string[] = [];
    for (const pattern of patterns) {
      offenders.push(...grep(pattern, roots));
    }
    expect(offenders.filter(line => fileOf(line) !== selfFile)).toEqual([]);
  });

  // @verifies FileTool-NO-INTERNAL-QUEUE
  it('edit-commit.ts no longer exports or contains an enqueue helper', () => {
    const file = path.join(srcRoot, 'foundation', 'file-tool', 'edit-commit.ts');
    const text = execSync(`cat "${file}"`, { encoding: 'utf8' });
    expect(text).not.toContain('enqueue');
    expect(text).not.toContain('contextQueues');
    expect(text).not.toContain('Promise-chain');
  });
});
