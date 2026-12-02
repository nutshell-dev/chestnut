/**
 * phase 1863 (AT-D10)：AsyncTaskSystem barrel 公共面锁 —— 导出集合权威。
 *
 * 只锁“白名单 == 实际导出”这一条不变量；白名单数据与解析器在
 * `async-task-barrel-surface-helpers.ts`，避免 arch test 文件混装数据表。
 */
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_EXPORTS,
  collectBarrelExports,
  readBarrelSource,
} from './async-task-barrel-surface-helpers.js';

describe('phase 1863 (AT-D10): AsyncTaskSystem barrel surface lock', () => {
  it('白名单 == 实际导出（增删导出必须同步白名单）', () => {
    const { names } = collectBarrelExports(readBarrelSource());
    expect(names).toEqual([...ALLOWED_EXPORTS]);
  });
});
