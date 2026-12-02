/**
 * phase 1863 (AT-D10)：AsyncTaskSystem barrel 公共面锁 —— 机制面内化。
 *
 * result-store 实现、envelope 文件名与 SummonDecisionMetadata 是机制细节，不得
 * 从 barrel 重新导出；否则公共面会退化成实现面。与集合/语法锁分开，便于增删
 * 公共导出时独立审查。
 */
import { describe, expect, it } from 'vitest';
import { readBarrelSource } from './async-task-barrel-surface-helpers.js';

describe('phase 1863 (AT-D10): AsyncTaskSystem barrel internalized surface', () => {
  it('机制面已内化（result-store / envelope 文件名不在 barrel）', () => {
    const source = readBarrelSource();
    for (const internalized of [
      'createProcessedResultStore',
      'ProcessedResultStore',
      'ProcessedTaskResultSchema',
      'ProcessedResultReadError',
      'ProcessedResultCorruptError',
      'ProcessedResultUnsupportedVersionError',
      'POST_PROCESS_INPUT_FILE',
      'RESULT_META_FILE',
      'RESULT_ENVELOPE_FILE',
      'SummonDecisionMetadata',
    ]) {
      expect(source).not.toMatch(new RegExp(`export[^\\n]*\\b${internalized}\\b`));
    }
  });
});
