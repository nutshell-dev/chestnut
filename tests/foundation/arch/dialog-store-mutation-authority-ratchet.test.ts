/**
 * Phase 1218 Step B: DialogStore mutation authority ratchet.
 *
 * 目标：在删除底层 Promise-chain 前，守住每类 DialogStore 实例的唯一 mutation authority。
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

/**
 * Extract file path from a grep line like "src/foo.ts:123: ..."
 */
function fileOf(line: string): string {
  return path.resolve(repoRoot, line.split(':')[0]);
}

describe('Phase 1218 Step B: DialogStore mutation authority ratchet', () => {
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

  it('getFlushPromise 已从 src 与 tests 中移除（Phase 1218 Step C）', () => {
    const lines = grep('getFlushPromise', [srcRoot, testsRoot]);
    const allowed = new Set<string>([
      selfFile,
    ]);
    const offenders = lines.filter(line => !allowed.has(fileOf(line)));
    expect(offenders).toEqual([]);
  });

  it('production 中禁止 void dialogStore.save / void sessionManager.save / void messageStore.save 等 fire-and-forget', () => {
    const patterns = [
      'void\\s+\\w*Store\\.save\\(',
      'void\\s+sessionManager\\.save\\(',
      'void\\s+messageStore\\.save\\(',
      'void\\s+\\w*Store\\.archive\\(',
      'void\\s+sessionManager\\.archive\\(',
      'void\\s+messageStore\\.archive\\(',
    ];
    const offenders: string[] = [];
    for (const p of patterns) {
      const lines = grep(p, [srcRoot]);
      offenders.push(...lines);
    }
    expect(offenders).toEqual([]);
  });

  it('production DialogStore mutation caller 限制在 Runtime、ContextManager helper、SubAgent、DialogStore 内部 helper', () => {
    // Match method calls on DialogStore-like variables. We intentionally include
    // beginTurn/commitTurn/rollbackTurn because they are part of turn transaction
    // mutation surface.
    const lines = grep('\\.(save|archive|beginTurn|commitTurn|rollbackTurn)\\(', [srcRoot]);

    // Non-DialogStore .save() calls that happen to match the broad regex.
    const nonDialogStore = [
      'shortIdIndex.save',
      'blockIdIndex.save',
      'DialogStore.save',       // JSDoc references
      'DialogStore.archive',
      // Phase 1919: skill-system 版本服务持有的 Snapshot VersionStore（this.store）
      // 与 EditStore（this.editStore）不是 DialogStore——宽正则误伤排除
      'this.store.save',
      'editStore.save',
      // Phase 2336: legacy/domain VersionStore 与 routingDir EditStore 均不是 DialogStore。
      'legacyStore().save',
      'edits.save',
      'domain.store.save',
      'candidate = await store.save', // domain-migration 局部 VersionStore；不排除任意 store.save。
      // Phase 2340: per-skill pool edit saves through VersionStore, not DialogStore.
      'candidate = await lib.store.save',
      // Phase 2151: contract cancellation delivery persistence is not DialogStore.
      'cancellationDeliveryStore.save',
      // Phase 2155: supervisor recovery state persistence is not DialogStore.
      'recovery.save',
    ];
    const mutationLines = lines.filter(line => {
      const text = line.split(':').slice(2).join(':');
      return !nonDialogStore.some(pattern => text.includes(pattern));
    });

    const allowedFiles = new Set<string>([
      path.join(srcRoot, 'core', 'runtime', 'runtime.ts'),
      path.join(srcRoot, 'core', 'context_manager', 'trim-and-persist.ts'),
      path.join(srcRoot, 'core', 'subagent', 'agent.ts'),
      path.join(srcRoot, 'core', 'event-loop', 'execution-recovery.ts'),
      path.join(srcRoot, 'foundation', 'dialog-store', 'regime-switch.ts'),
      path.join(srcRoot, 'foundation', 'dialog-store', 'store.ts'),
      selfFile,
    ]);

    const offenders = mutationLines.filter(line => !allowedFiles.has(fileOf(line)));
    expect(offenders).toEqual([]);
  });

  it('SubAgent 的 step 与 finally save 必须 await（禁止 fire-and-forget）', () => {
    const agentFile = path.join(srcRoot, 'core', 'subagent', 'agent.ts');
    const text = execSync(`cat "${agentFile}"`, { encoding: 'utf8' });

    // Find occurrences of messageStore.save and ensure each is awaited.
    const lines = text.split('\n');
    const offenders: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes('this.messageStore.save(')) continue;
      const trimmed = line.trim();
      if (!trimmed.startsWith('await ')) {
        offenders.push(`${agentFile}:${i + 1}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
