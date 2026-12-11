/**
 * Phase 2336 Step E：不可变 PoolView 的域池摘要。
 *
 * 每次调用只捕获一次登记视图。成员名称、域身份与 VersionId 全部来自该副本；
 * 后续固定导出绝不读取域 published head，也不在登记锁内导出或解析。
 */

import { parseFrontmatterFrame } from '../messaging/index.js';
import {
  AVAILABLE_SKILLS_HEADING,
  NO_SKILLS_LOADED,
  SKILL_NO_DESCRIPTION,
  skillLine,
} from '../../templates/messages/index.js';
import type { PoolView, PoolViewMember } from './domain-types.js';
import { readFixedSkill, type FixedReadDependencies } from './fixed-read.js';
import type { PoolReadRoute, SkillVersionRefStore } from './version-ref.js';
import { SkillVersionError } from './version-types.js';

function viewEvidence(poolId: string, member?: PoolViewMember, view?: PoolView): string[] {
  return [
    `pool=${poolId}`,
    `view=${view?.viewId ?? 'absent'}`,
    ...(view !== undefined ? [`epoch=${view.epoch}`] : []),
    ...(member === undefined ? [] : [
      `member=${member.skillId}`,
      `name=${member.name}`,
      `domain=${member.domainId}`,
      `version=${member.version}`,
    ]),
  ];
}

function descriptionFromContent(content: string): string {
  const { meta } = parseFrontmatterFrame(content, { eofTolerant: true });
  return (meta.description ?? '').replace(/^["']|["']$/g, '') || SKILL_NO_DESCRIPTION;
}

/** 视图已捕获后，此函数只消费该副本及精确绑定，不再观察登记或域 head。 */
async function formatCapturedView(
  route: PoolReadRoute & { poolId: NonNullable<PoolReadRoute['poolId']> },
  view: PoolView,
  refs: SkillVersionRefStore,
  deps: FixedReadDependencies,
): Promise<string> {
  if (view.members.length === 0) return `${AVAILABLE_SKILLS_HEADING}\n${NO_SKILLS_LOADED}\n`;
  const lines = [AVAILABLE_SKILLS_HEADING];
  for (const member of view.members) {
    try {
      const domainRoute = await refs.domainStoreRoute(route, member);
      const content = await readFixedSkill({
        source: 'domain',
        version: member.version,
        prefix: 'content',
        repositoryDir: domainRoute.repositoryDir,
        poolId: route.poolId,
        skillId: member.skillId,
        domainId: member.domainId,
      }, deps);
      lines.push(skillLine(member.name, descriptionFromContent(content)));
    } catch (error) {
      const priorEvidence = error instanceof SkillVersionError ? error.evidence : [];
      throw new SkillVersionError(
        'store_error',
        `domain pool view summary failed: pool=${route.poolId}, view=${view.viewId}, member=${member.skillId}`,
        { cause: error, evidence: [...viewEvidence(route.poolId, member, view), ...priorEvidence] },
      );
    }
  }
  return lines.join('\n') + '\n';
}

export async function formatDomainPoolForContext(
  route: PoolReadRoute,
  refs: SkillVersionRefStore,
  deps: FixedReadDependencies,
): Promise<string> {
  if (route.source !== 'domain' || route.poolId === null) {
    throw new SkillVersionError('invalid_argument', 'PoolView formatting requires a domain route with poolId');
  }
  const view = await refs.capturePoolView(route);
  if (view === null) {
    throw new SkillVersionError(
      'store_error',
      `domain pool has no current PoolView: pool=${route.poolId}`,
      { evidence: viewEvidence(route.poolId) },
    );
  }
  const domainRoute = { ...route, poolId: route.poolId };
  return formatCapturedView(domainRoute, view, refs, deps);
}
