import * as path from 'path';
import {
  DISPATCH_POOL_ROUTING_DIR_NAME,
  DISPATCH_VERSION_STATE_DIR_NAME,
  DISPATCH_WORKSPACES_DIR_NAME,
} from './skill-paths.js';
import type { SkillVersionsOptions } from './version-service.js';

/** SkillVersions 消费的单池物理绑定；仅含路径，不执行 I/O。 */
export type SkillPoolBinding = Pick<
  SkillVersionsOptions,
  'repositoryDir' | 'workspaceParent' | 'stateDir' | 'routingDir'
>;

/**
 * 解析 Motion clawspace 内的单池路径四元组（Phase 2336 Step F-1/F-1b）。
 * repositoryDirName 仍由 EvolutionSystem owner 传入，避免 SkillSystem 反向依赖。
 */
export function resolveSkillPoolBinding(input: {
  clawspaceDir: string;
  repositoryDirName: string;
}): SkillPoolBinding {
  return {
    repositoryDir: path.join(input.clawspaceDir, input.repositoryDirName),
    workspaceParent: path.join(input.clawspaceDir, DISPATCH_WORKSPACES_DIR_NAME),
    stateDir: path.join(input.clawspaceDir, DISPATCH_VERSION_STATE_DIR_NAME),
    routingDir: path.join(input.clawspaceDir, DISPATCH_POOL_ROUTING_DIR_NAME),
  };
}
