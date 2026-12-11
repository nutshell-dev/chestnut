/**
 * SkillSystem 使用 VersionStore 的三个公开入口。依赖在构造期固定：生产装配只用
 * REAL_VERSION_STORE_ACCESS，只有测试经内部入口注入替身。类型取自 VersionStore 的公开函数，
 * 其签名变化会在这里被编译器报出。旧协议路径不经此端口。
 */
import {
  createVersionStore,
  inspectVersionRepository,
  openVersionStoreArchive,
} from '../version-store/index.js';

export interface VersionStoreAccess {
  inspectRepository: typeof inspectVersionRepository;
  openStore: typeof createVersionStore;
  openArchive: typeof openVersionStoreArchive;
}

export const REAL_VERSION_STORE_ACCESS: VersionStoreAccess = Object.freeze({
  inspectRepository: inspectVersionRepository,
  openStore: createVersionStore,
  openArchive: openVersionStoreArchive,
});
