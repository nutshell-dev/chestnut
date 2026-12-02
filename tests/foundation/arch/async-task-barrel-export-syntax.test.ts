/**
 * phase 1863 (AT-D10)：AsyncTaskSystem barrel 公共面锁 —— 导出语法。
 *
 * wildcard re-export 会让“实际导出”超出显式白名单；导出别名会让同一能力出现
 * 两个公共名字。两者都必须为零，故与集合权威分开单锁。
 */
import { describe, expect, it } from 'vitest';
import {
  collectBarrelExports,
  readBarrelSource,
} from './async-task-barrel-surface-helpers.js';

describe('phase 1863 (AT-D10): AsyncTaskSystem barrel export syntax', () => {
  it('无 wildcard re-export、无导出别名', () => {
    const { wildcard, aliases } = collectBarrelExports(readBarrelSource());
    expect(wildcard).toBe(false);
    expect(aliases).toEqual([]);
  });
});
