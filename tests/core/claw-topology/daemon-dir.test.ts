import { getClawDir, getChestnutRoot } from '../../helpers/instance-root.js';
/**
 * phase 694 Step A: resolveClawDaemonDir 单测
 */
import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { resolveClawDaemonDir } from '../../../src/core/claw-topology/daemon-dir.js';
import { resolveClawLocation } from '../../../src/core/claw-topology/location.js';
import { MOTION_CLAW_ID } from '../../../src/core/claw-topology/motion-claw-id.js';
import { makeClawId } from '../../../src/foundation/claw-identity/index.js';
import { makeDaemonDirFromLocation } from '../../../src/foundation/process-manager/index.js';
import { createUserMotionAccess } from '../../../src/core/claw-topology/motion-access.js';

describe('resolveClawDaemonDir', () => {
  it('motion clawId → motion subroot', () => {
    const dir = resolveClawDaemonDir(getChestnutRoot(), MOTION_CLAW_ID, createUserMotionAccess('read'));
    // motion 路径 = <workspaceRoot>/.chestnut/motion
    expect(dir.endsWith(path.join('.chestnut', 'motion'))).toBe(true);
  });

  it('regular clawId → claws/<id>', () => {
    const dir = resolveClawDaemonDir(getChestnutRoot(), makeClawId('test-claw'));
    expect(dir.endsWith(path.join('.chestnut', 'claws', 'test-claw'))).toBe(true);
  });

  it('brand 构造经 PM adapter（phase 1864 Step D / CT-D4）', () => {
    // 位置解析归拓扑、brand 构造归 PM——两者对同一位置事实必须等价。
    expect(resolveClawDaemonDir(getChestnutRoot(), makeClawId('test-claw')))
      .toBe(makeDaemonDirFromLocation({ kind: 'local', clawDir: getClawDir('test-claw') }));
  });

  it('invalid clawId throws (path traversal guard)', () => {
    expect(() => resolveClawDaemonDir(getChestnutRoot(), makeClawId('../escape'))).toThrow(/invalid claw id/i);
  });

  it('empty clawId throws', () => {
    expect(() => resolveClawDaemonDir(getChestnutRoot(), makeClawId(''))).toThrow(/invalid claw id/i);
  });

  it('clawId with slash throws', () => {
    expect(() => resolveClawDaemonDir(getChestnutRoot(), makeClawId('foo/bar'))).toThrow(/invalid claw id/i);
  });
});

describe('resolveClawLocation (phase 1986 Step B)', () => {
  it('motion clawId → kind motion + <root>/motion', () => {
    const loc = resolveClawLocation(getChestnutRoot(), MOTION_CLAW_ID, createUserMotionAccess('read'));
    expect(loc.kind).toBe('motion');
    expect(loc.clawDir.endsWith(path.join('.chestnut', 'motion'))).toBe(true);
  });

  it('regular clawId → kind claw + <root>/claws/<id>', () => {
    const loc = resolveClawLocation(getChestnutRoot(), makeClawId('test-claw'));
    expect(loc.kind).toBe('claw');
    expect(loc.clawDir).toBe(getClawDir('test-claw'));
    expect(loc.clawDir.endsWith(path.join('.chestnut', 'claws', 'test-claw'))).toBe(true);
  });

  it('与 resolveClawDaemonDir 位置事实等价（motion + regular）', () => {
    for (const id of [MOTION_CLAW_ID, makeClawId('test-claw')]) {
      const access = createUserMotionAccess('read');
      expect(resolveClawDaemonDir(getChestnutRoot(), id, access)).toBe(
        makeDaemonDirFromLocation({ kind: 'local', clawDir: resolveClawLocation(getChestnutRoot(), id, access).clawDir }),
      );
    }
  });
});
