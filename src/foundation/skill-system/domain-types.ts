/**
 * Phase 2336 Step C：稳定技能世代与 domain registry 公共契约。
 *
 * ID 只能由 registry 从持久记录读回或由它生成；品牌防止把技能名、域路径或
 * 任意字符串误当稳定身份。物理域、PoolView 与读写路由不属于本步合同。
 */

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

export interface DomainRegistryRecord {
  schema: 1;
  poolId: PoolId;
  epoch: number;
  members: DomainRegistryMember[];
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
  /** preparing → active；以 skillId 而非名称定位世代。 */
  activateMember(input: TransitionDomainMemberInput): Promise<DomainRegistryMember>;
  /** preparing/active → retired；保留全部 ID 与历史，不释放名称世代。 */
  retireMember(input: TransitionDomainMemberInput): Promise<DomainRegistryMember>;
}
