/**
 * Phase 2417 Step B/D：instance-paths 纯函数契约矩阵（零 env / 零 cwd 隐式读取）。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  makeChestnutRoot,
  resolveChestnutRootFromHost,
  resolveNamedSubrootDir,
  resolveClawDir,
  resolveClawConfigPath,
  getRelativeClawDir,
} from '../../../src/foundation/claw-identity/index.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('纯函数 host-root 路径原语 (Phase 2417)', () => {
  it('resolveChestnutRootFromHost：无 env 用 cwd/.chestnut，且 0 次读取 process.cwd', () => {
    const cwdSpy = vi.spyOn(process, 'cwd');
    expect(resolveChestnutRootFromHost(undefined, '/work/alpha')).toBe('/work/alpha/.chestnut');
    expect(cwdSpy).not.toHaveBeenCalled();
  });

  it('resolveChestnutRootFromHost：绝对 env、相对 env、空串 env、尾分隔符、冗余 ..', () => {
    expect(resolveChestnutRootFromHost('/env/root', '/unrelated/cwd')).toBe('/env/root/.chestnut');
    expect(resolveChestnutRootFromHost('rel/root', '/work/beta')).toBe('/work/beta/rel/root/.chestnut');
    expect(resolveChestnutRootFromHost('', '/work/gamma')).toBe('/work/gamma/.chestnut');
    expect(resolveChestnutRootFromHost('/a/b/', '/work')).toBe('/a/b/.chestnut');
    expect(resolveChestnutRootFromHost('/a/x/../b', '/work')).toBe('/a/b/.chestnut');
  });

  it('resolveChestnutRootFromHost：多实例相互独立且恒过 brand 验证', () => {
    const one = resolveChestnutRootFromHost('/inst/one', '/cwd');
    const two = resolveChestnutRootFromHost('/inst/two', '/cwd');
    expect(one).toBe('/inst/one/.chestnut');
    expect(two).toBe('/inst/two/.chestnut');
    expect(one).not.toBe(two);
    expect(() => makeChestnutRoot(one)).not.toThrow();
  });

  it('resolveChestnutRootFromHost：与旧 wrapper 解析结果一致（7 条边界等价）', () => {
    const envRoot = '/ws/env';
    const cwd = '/ws/cwd';
    expect(resolveChestnutRootFromHost(envRoot, cwd)).toBe('/ws/env/.chestnut');
    expect(resolveChestnutRootFromHost(undefined, cwd)).toBe('/ws/cwd/.chestnut');
  });

  it('resolveNamedSubrootDir / resolveClawDir / resolveClawConfigPath 从显式 root 派生且不读 cwd', () => {
    // @verifies ClawIdentity-ROOT
    const root = makeChestnutRoot('/inst/one/.chestnut');
    const cwdSpy = vi.spyOn(process, 'cwd');
    expect(resolveNamedSubrootDir(root, 'motion')).toBe('/inst/one/.chestnut/motion');
    expect(resolveClawDir(root, 'claw-1')).toBe('/inst/one/.chestnut/claws/claw-1');
    expect(resolveClawConfigPath(root, 'claw-1')).toBe('/inst/one/.chestnut/claws/claw-1/config.yaml');
    expect(getRelativeClawDir('claw-1')).toBe('claws/claw-1');
    expect(cwdSpy).not.toHaveBeenCalled();
  });

  it('resolveClawDir / resolveClawConfigPath / getRelativeClawDir 拒收非法 clawId', () => {
    // @verifies ClawIdentity-INPUT
    const root = makeChestnutRoot('/inst/one/.chestnut');
    for (const bad of ['', '.', '.hidden', '../x', 'a/b', 'a\\b', 'a\0b', 'a..b']) {
      expect(() => resolveClawDir(root, bad)).toThrow(/Invalid claw id/);
      expect(() => resolveClawConfigPath(root, bad)).toThrow(/Invalid claw id/);
      expect(() => getRelativeClawDir(bad)).toThrow(/Invalid claw id/);
    }
  });
});
