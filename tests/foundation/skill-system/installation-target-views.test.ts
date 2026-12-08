/**
 * Phase 2304 Step J：恢复目标事实映射逐格合同。
 *
 * 直接导入私有投影器；显式输入/期望值，不复制生产映射算法生成 expected。
 * 覆盖精确 ID / 旧单目标别名 / unknown 覆盖 / 多目标错位；历史 preState
 * 只保留在原始记录中，不产生公开显示字段。
 */

import { describe, expect, it } from 'vitest';
import {
  intentTargetViews,
  type SkillInstallIntent,
  type RunSkillInstallTarget,
} from '../../../src/foundation/skill-system/installation-protocol.js';
import type { SkillInstallationTarget } from '../../../src/foundation/skill-system/installation-types.js';

const binding: RunSkillInstallTarget = {
  id: 'target',
  absPath: '/fixture/receiver/sample',
  kind: 'directory',
};

function record(
  id: string,
  state: SkillInstallIntent['targets'][number]['state'],
  preState: SkillInstallIntent['targets'][number]['preState'] = 'absent',
): SkillInstallIntent {
  return {
    schema_version: 3,
    token: 'fixture-token',
    id: 'original-operation',
    skillName: 'sample',
    source: 'dispatch://sample',
    sourceVersion: 'fixed-version',
    pid: 99999,
    startedAt: '2026-12-04T00:00:00.000Z',
    manifest: [],
    targets: [{ id, state, preState }],
  };
}

function multiRecord(
  targets: SkillInstallIntent['targets'],
): SkillInstallIntent {
  return {
    schema_version: 3,
    token: 'fixture-token',
    id: 'original-operation',
    skillName: 'sample',
    source: 'dispatch://sample',
    sourceVersion: 'fixed-version',
    pid: 99999,
    startedAt: '2026-12-04T00:00:00.000Z',
    manifest: [],
    targets,
  };
}

const view = (state: SkillInstallationTarget['state']): SkillInstallationTarget => ({
  kind: 'directory',
  directory: binding.absPath,
  state,
});

describe('phase 2304 Step J target fact mapping', () => {
  it.each(['target', 'claw'])('J01 keeps published for %s', (id) => {
    expect(intentTargetViews(record(id, 'published'), [binding])).toEqual([view('published')]);
  });

  it.each(['target', 'claw'])('J01 maps pending to pending for %s', (id) => {
    expect(intentTargetViews(record(id, 'pending'), [binding])).toEqual([view('pending')]);
  });

  it.each(['target', 'claw'])('J01 maps publishing to unknown for %s', (id) => {
    expect(intentTargetViews(record(id, 'publishing'), [binding])).toEqual([view('unknown')]);
  });

  it.each(['target', 'claw'])('J01 maps committing to unknown for %s', (id) => {
    expect(intentTargetViews(record(id, 'committing'), [binding])).toEqual([view('unknown')]);
  });

  it('J02 forces unknown for the recorded legacy id', () => {
    expect(intentTargetViews(record('claw', 'published'), [binding], 'claw')[0]?.state).toBe('unknown');
  });

  it('J02 forces unknown for the bound id', () => {
    expect(intentTargetViews(record('claw', 'published'), [binding], 'target')[0]?.state).toBe('unknown');
  });

  it('J02 ignores an unrelated override id', () => {
    expect(intentTargetViews(record('claw', 'published'), [binding], 'other')[0]?.state).toBe('published');
  });

  it('J03 maps multiple targets by exact id regardless of order', () => {
    const targets: RunSkillInstallTarget[] = [
      { id: 'second', absPath: '/fixture/second', kind: 'directory' },
      { id: 'first', absPath: '/fixture/first', kind: 'directory' },
    ];
    const intent = multiRecord([
      { id: 'first', state: 'published', preState: 'absent' },
      { id: 'second', state: 'pending', preState: 'absent' },
    ]);
    expect(intentTargetViews(intent, targets)).toEqual([
      { kind: 'directory', directory: '/fixture/second', state: 'pending' },
      { kind: 'directory', directory: '/fixture/first', state: 'published' },
    ]);
  });

  it('J03 does not lend another record published state to an unmatched target', () => {
    const targets: RunSkillInstallTarget[] = [
      { id: 'first', absPath: '/fixture/first', kind: 'directory' },
      { id: 'other', absPath: '/fixture/other', kind: 'directory' },
    ];
    const intent = multiRecord([
      { id: 'first', state: 'published', preState: 'absent' },
      { id: 'second', state: 'published', preState: 'absent' },
    ]);
    expect(intentTargetViews(intent, targets)).toEqual([
      { kind: 'directory', directory: '/fixture/first', state: 'published' },
      { kind: 'directory', directory: '/fixture/other', state: 'pending' },
    ]);
  });

  it('J04 no matching record stays pending without a fabricated display field', () => {
    const targets: RunSkillInstallTarget[] = [
      { id: 'target', absPath: '/fixture/target', kind: 'directory' },
      { id: 'other', absPath: '/fixture/other', kind: 'directory' },
    ];
    const intent = multiRecord([
      { id: 'record-a', state: 'published', preState: 'absent' },
      { id: 'record-b', state: 'published', preState: { contentHash: 'hash' } },
    ]);
    expect(intentTargetViews(intent, targets)).toEqual([
      { kind: 'directory', directory: '/fixture/target', state: 'pending' },
      { kind: 'directory', directory: '/fixture/other', state: 'pending' },
    ]);
  });

  it('J04 historical preState neither produces a display field nor rewrites the record', () => {
    for (const preState of ['absent', { contentHash: 'h' }, undefined] as const) {
      const intent = record('target', 'published');
      if (preState === undefined) delete intent.targets[0].preState;
      else intent.targets[0].preState = preState;
      const before = JSON.stringify(intent);
      expect(intentTargetViews(intent, [binding])).toEqual([view('published')]);
      expect(JSON.stringify(intent)).toBe(before);
    }
  });
});
