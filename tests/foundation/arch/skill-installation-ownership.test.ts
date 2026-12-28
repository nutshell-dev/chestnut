/**
 * Phase 2304 Step G：安装协议归属守卫（owner / barrel / deep-import 面）。
 *
 * 1. SkillSystem 不反向 import CLI/core/assembly/daemon 层；
 * 2. SkillSystem 不持上层身份/目录查询（MOTION_CLAW_ID / getClawDir / getChestnutRoot）；
 * 3. SkillSystem 之外的生产模块不深 import installation-protocol / skill-paths /
 *    edit-store；
 * 4. barrel 不导出安装工件常量与编辑 store。
 */

import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import {
  ROOT,
  SKILL_SYSTEM_DIR,
  SOURCE_FILES,
  barrelExportedNames,
  isInside,
  moduleSpecifiers,
  resolveLocal,
  stripComments,
  walk,
} from './skill-installation-ownership-helpers.js';
import * as fs from 'node:fs';

describe('phase 2304 Step G: SkillSystem installation ownership surface', () => {
  // @verifies SkillSystem-DEPENDENCIES
  it('SkillSystem uses only fixed lower-layer dependencies without reverse imports', () => {
    const offenders: string[] = [];
    const allowedDirs = [
      'fs', 'process-exec', 'audit', 'node-utils', 'messaging', 'tools', 'tool-protocol',
    ].map((dir) => path.join(ROOT, 'src', 'foundation', dir));
    allowedDirs.push(path.join(ROOT, 'src', 'templates', 'messages'));
    for (const file of walk(SKILL_SYSTEM_DIR)) {
      for (const specifier of moduleSpecifiers(file)) {
        const resolved = resolveLocal(file, specifier);
        if (resolved !== undefined && !isInside(resolved, SKILL_SYSTEM_DIR)
            && !allowedDirs.some((dir) => isInside(resolved, dir))) {
          offenders.push(`${path.relative(ROOT, file)} -> ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  // @verifies SkillSystem-DEPENDENCIES
  it('SkillSystem does not own upper-layer identity or claw directory lookups', () => {
    const forbidden = /\b(MOTION_CLAW_ID|getClawDir|getChestnutRoot|getNamedSubrootDir)\b/;
    const offenders = walk(SKILL_SYSTEM_DIR)
      .filter((file) => forbidden.test(stripComments(fs.readFileSync(file, 'utf-8'))))
      .map((file) => path.relative(ROOT, file));
    expect(offenders).toEqual([]);
  });

  // Consumer-side deep-import check; constrains external callers, not SkillSystem's barrel contract.
  it('production modules outside SkillSystem do not deep import protocol internals', () => {
    const forbidden = [
      path.join(SKILL_SYSTEM_DIR, 'installation-protocol.ts'),
      path.join(SKILL_SYSTEM_DIR, 'skill-paths.ts'),
      path.join(SKILL_SYSTEM_DIR, 'edit-store.ts'),
    ];
    const offenders: string[] = [];
    for (const file of SOURCE_FILES) {
      if (isInside(file, SKILL_SYSTEM_DIR)) continue;
      for (const specifier of moduleSpecifiers(file)) {
        const resolved = resolveLocal(file, specifier);
        if (resolved !== undefined && forbidden.includes(resolved)) {
          offenders.push(`${path.relative(ROOT, file)} -> ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  // @verifies SkillSystem-ENTRY-BOUNDARY
  it('barrel does not export installation artifacts or the edit store', () => {
    const exported = barrelExportedNames();
    for (const name of [
      'SKILL_PUBLISH_MARKER',
      'SKILL_SOURCE_SNAPSHOT_PREFIX',
      'SKILL_COMMIT_PROOF',
      'createSkillEditStore',
      'skillEditId',
      'SkillEditRecord',
      'SkillEditStore',
      'runSkillInstall',
      'SkillInstallIntent',
    ]) {
      expect(exported.has(name), `barrel must not export ${name}`).toBe(false);
    }
    for (const name of [
      'SkillSystem', 'createSkillSystem', 'createSkillTool', 'createSkillInstallations',
      'validateSkillDirectory', 'SkillInstallationError', 'SKILLS_DIR_DEFAULT', 'BUNDLED_SKILLS_DIR_NAME',
    ]) {
      expect(exported.has(name), `barrel must keep ${name}`).toBe(true);
    }
  });
});
