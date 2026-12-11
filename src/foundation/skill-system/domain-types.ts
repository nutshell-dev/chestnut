/**
 * Phase 2336 Step C：稳定技能世代与 domain registry 公共契约。
 *
 * ID 只能由 registry 从持久记录读回或由它生成；品牌防止把技能名、域路径或
 * 任意字符串误当稳定身份。物理域与读写路由不属于登记合同。
 */

import type { VersionId } from '../version-store/index.js';

export type PoolId = string & { readonly __brand: 'PoolId' };
export type SkillId = string & { readonly __brand: 'SkillId' };
export type DomainId = string & { readonly __brand: 'DomainId' };

export type MemberState = 'preparing' | 'active' | 'retired';

export interface DomainRegistryMember {
  skillId: SkillId;
  name: string;
  domainId: DomainId;
  state: MemberState;
  createdAtEpoch: number;
  retiredAtEpoch?: number;
}

export interface PoolViewMember {
  skillId: SkillId;
  name: string;
  domainId: DomainId;
  version: VersionId;
}

/** 一次公开读取固定使用的不可变成员集合；epoch 是建立该视图时的登记 epoch。 */
export interface PoolView {
  viewId: string;
  epoch: number;
  members: PoolViewMember[];
}

export interface DomainRegistryRecord {
  schema: 1;
  poolId: PoolId;
  epoch: number;
  members: DomainRegistryMember[];
  /** 旧 schema 1 登记没有该字段；只有显式 advanceView 才建立或替换它。 */
  currentView?: PoolView;
}

export interface PrepareDomainMemberInput {
  name: string;
  requestId: string;
  expectedEpoch: number;
}

export interface TransitionDomainMemberInput {
  skillId: SkillId;
  requestId: string;
  expectedEpoch: number;
}

export interface PoolViewVersionInput {
  skillId: SkillId;
  version: VersionId;
}

/** 内部写能力：一次登记更新同时完成成员迁移与完整下一视图的固定。 */
export interface AdvancePoolViewInput {
  requestId: string;
  expectedEpoch: number;
  activate?: readonly SkillId[];
  retire?: readonly SkillId[];
  /** 必须恰好覆盖迁移后的全部 active 成员；不包含任何域 head 推导。 */
  versions: readonly PoolViewVersionInput[];
}

export type DomainRegistryErrorKind =
  | 'invalid_argument'
  | 'not_initialized'
  | 'not_found'
  | 'duplicate_name'
  | 'invalid_transition'
  | 'request_conflict'
  | 'epoch_conflict'
  | 'store_error';

export class DomainRegistryError extends Error {
  readonly kind: DomainRegistryErrorKind;
  readonly evidence: readonly string[];

  constructor(
    kind: DomainRegistryErrorKind,
    message: string,
    options?: { cause?: unknown; evidence?: readonly string[] },
  ) {
    super(message, options);
    this.name = 'DomainRegistryError';
    this.kind = kind;
    this.evidence = options?.evidence ?? [];
  }
}

export interface SkillDomainRegistry {
  /** 首次建立空登记；并发或重复初始化返回同一 poolId，不推进 epoch。 */
  initialize(): Promise<DomainRegistryRecord>;
  /** 缺席、损坏及未知 schema 均显式失败；绝不回退为空登记。 */
  snapshot(): Promise<DomainRegistryRecord>;
  /** 只返回 active 成员；preparing/retired 均不进入该可见集合。 */
  activeMembers(): Promise<readonly DomainRegistryMember[]>;
  /** 申请新世代，初始为 preparing；同名 preparing/active 占用会被拒绝。 */
  prepareMember(input: PrepareDomainMemberInput): Promise<DomainRegistryMember>;
  /** 首个 PoolView 前的 preparing → active；之后必须经 advanceView 原子推进。 */
  activateMember(input: TransitionDomainMemberInput): Promise<DomainRegistryMember>;
  /** 首个 PoolView 前的 preparing/active → retired；之后必须经 advanceView 原子推进。 */
  retireMember(input: TransitionDomainMemberInput): Promise<DomainRegistryMember>;
  /** 一次读取并复制持久视图；尚未显式建立视图时返回 null。 */
  captureView(expectedPoolId?: PoolId): Promise<PoolView | null>;
  /** 内部原子推进能力；公开读路径不调用，普通 C 写也不会隐式建立视图。 */
  advanceView(input: AdvancePoolViewInput): Promise<PoolView>;
}
