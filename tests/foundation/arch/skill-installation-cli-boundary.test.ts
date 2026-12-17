/**
 * Phase 2304 Step G：安装协议归属守卫（CLI 调用边界 / 唯一实现）。
 *
 * 1. 两个 CLI 安装入口只调用公开 install 能力，函数体内无 record/proof/manifest/
 *    版本发布流程；
 * 2. CLI 安装模块不含私有工件路径操作；
 * 3. 全 src 只有一份安装状态机实现；
 * 4. FileSystem confirmed copy 不新增 raw node:fs importer。
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PROTOCOL_FILE,
  ROOT,
  SKILL_COMMAND,
  SOURCE_FILES,
  moduleSpecifiers,
  namedFunctionText,
  stripComments,
} from './skill-installation-ownership-helpers.js';

describe('phase 2304 Step G: CLI installation boundary', () => {
  it('CLI install entrypoints only call public install capabilities', () => {
    const forbidden = [
      /\brunSkillInstall\b/,
      /\bSkillInstallIntent\b/,
      /\bSkillSourceManifestEntry\b/,
      /\bdispatchPublish\b/,
      /\bpinnedSource\b/,
      /\bexportSkillVersion\b/,
      /\bimportSkill\b/,
      /\breadPublished\b/,
      /\bcreateSkillVersions\b/,
      /\bcreateDispatchVersions\b/,
      /\.installing\b/,
      /SKILL_PUBLISH_MARKER/,
      /SKILL_COMMIT_PROOF/,
      /\.skill-publishing\b/,
      /\.skill-committed\b/,
    ];
    const userFn = namedFunctionText(SKILL_COMMAND, 'skillInstallUserCommand');
    const clawFn = namedFunctionText(SKILL_COMMAND, 'skillInstallClawCommand');
    expect(userFn).toContain('installFromDirectory');
    expect(clawFn).toContain('installFromDirectory');
    for (const [label, text] of [['skillInstallUserCommand', userFn], ['skillInstallClawCommand', clawFn]] as const) {
      for (const pattern of forbidden) {
        expect(pattern.test(text), `${label} must not match ${pattern}`).toBe(false);
      }
    }
  });

  it('CLI install module has no private record/proof file protocol operations', () => {
    const source = stripComments(fs.readFileSync(SKILL_COMMAND, 'utf-8'));
    for (const pattern of [
      /\.installing\b/,
      /\.skill-publishing\b/,
      /\.skill-committed\b/,
      /\.skill-srcsnap-/,
      /\bSkillInstallIntent\b/,
      /\brunSkillInstall\b/,
    ]) {
      expect(pattern.test(source), `src/cli/commands/skill.ts must not match ${pattern}`).toBe(false);
    }
  });

  it('only one installation state machine implementation exists in src', () => {
    const offenders: string[] = [];
    for (const file of SOURCE_FILES) {
      if (file === PROTOCOL_FILE) continue;
      const source = stripComments(fs.readFileSync(file, 'utf-8'));
      if (/\b(?:interface|type)\s+SkillInstallIntent\b/.test(source)
        || /\bfunction\s+runSkillInstall\b/.test(source)
        || /\bSkillSourceManifestEntry\b/.test(source)) {
        offenders.push(path.relative(ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('FileSystem confirmed copy adds no raw node:fs importer', () => {
    const file = path.join(ROOT, 'src', 'foundation', 'fs', 'copy-directory-confirmed.ts');
    const specifiers = moduleSpecifiers(file);
    expect(specifiers.some((s) => s === 'fs' || s === 'node:fs' || s === 'node:fs/promises')).toBe(false);
  });
});
