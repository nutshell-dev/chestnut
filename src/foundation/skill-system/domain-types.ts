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

export interface DomainMigrationRoute {
  migrationId: string;
  poolId: PoolId;
  /** 原整池 live 位置；domain 路由仅用它表达身份，不读取该 marker 路径。 */
  legacyRepositoryDir: string;
  legacyStateArchive: string;
  legacyWorkspaceArchive: string;
  legacyRepositoryArchive: string;
  /** 本次路由生效的 registry epoch；视图本身可在此前已存在（rollback/recutover）。 */
  epoch: number;
  viewId: string;
}

export interface DomainFirstWriteIntent {
  requestId: string;
  operationId: string;
  operationKind: 'edit' | 'import' | 'retire';
  migrationId: string;
  poolId: PoolId;
  skillId: SkillId;
  domainId: DomainId;
  at: string;
}

export interface EnableDomainWritesInput {
  requestId: string;
  migrationId: string;
  expectedEpoch: number;
}

export interface DomainRegistryRecord {
  schema: 1;
  poolId: PoolId;
  epoch: number;
  members: DomainRegistryMember[];
  /** 旧登记缺省即 false；只有显式 enableWrites 才写入 true。 */
  writesEnabled?: boolean;
  /** 首条事实永久保留；崩溃后同样构成禁止直接回旧池的越界证据。 */
  firstWriteIntent?: DomainFirstWriteIntent;
  /** 旧 schema 1 登记没有该字段；只有显式 advanceView 才建立或替换它。 */
  currentView?: PoolView;
  /** F-4 唯一业务可见性权威；与成员/PoolView/epoch 在同一 domains.json 原子推进。 */
  migrationRoute?: DomainMigrationRoute;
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
export interface MigrationRouteBindingInput {
  migrationId: string;
  legacyRepositoryDir: string;
  legacyStateArchive: string;
  legacyWorkspaceArchive: string;
  legacyRepositoryArchive: string;
}

export interface AdvancePoolViewInput {
  requestId: string;
  expectedEpoch: number;
  activate?: readonly SkillId[];
  retire?: readonly SkillId[];
  /** 必须恰好覆盖迁移后的全部 active 成员；不包含任何域 head 推导。 */
  versions: readonly PoolViewVersionInput[];
  /** 仅迁移 owner 在初始视图同一原子记录中开启业务路由。 */
  migrationRoute?: MigrationRouteBindingInput;
}

export interface RestoreMigrationRouteInput extends MigrationRouteBindingInput {
  requestId: string;
  expectedEpoch: number;
  /** rollback 后只能恢复既有不可变视图，不能另造基线或视图。 */
  viewId: string;
}

export interface RollbackMigrationRouteInput {
  requestId: string;
  expectedEpoch: number;
  migrationId: string;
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
  /** 只有 migration cutover_read 编排可调用；开关本身不是业务写。 */
  enableWrites(input: EnableDomainWritesInput): Promise<DomainRegistryRecord>;
  /** 首次可能生效的域 VS 写之前调用；首条越界事实永不改写。 */
  recordFirstWriteIntent(input: DomainFirstWriteIntent): Promise<DomainFirstWriteIntent>;
  /** 只读迁移路由；registry 尚未初始化时返回 null，不隐式创建任何状态。 */
  migrationRoute(): Promise<DomainMigrationRoute | null>;
  /** rollback 后的 recutover 只恢复既有视图，expectedEpoch 防止并发覆盖。 */
  restoreMigrationRoute(input: RestoreMigrationRouteInput): Promise<PoolView>;
  /** 仅摘掉业务路由；active 成员、PoolView 与操作证据全部保留。 */
  rollbackMigrationRoute(input: RollbackMigrationRouteInput): Promise<PoolView>;
}
