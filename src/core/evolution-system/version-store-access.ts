/**
 * EvolutionSystem 使用 VersionStore 的四个公开入口。依赖在构造期固定：生产装配只用
 * REAL_VERSION_STORE_ACCESS，只有测试经内部入口注入替身。类型取自 VersionStore 的公开函数，
 * 其签名变化会在这里被编译器报出。默认实现按调用时转发到公开入口，保留公开工厂的
 * 拦截语义；旧协议路径不经此端口。
 */
import {
  createVersionStore,
  deleteVersionStoreLibrary,
  inspectVersionRepository,
  openVersionStoreArchive,
} from '../../foundation/version-store/index.js';

export interface VersionStoreAccess {
  inspectRepository: typeof inspectVersionRepository;
  openStore: typeof createVersionStore;
  openArchive: typeof openVersionStoreArchive;
  deleteLibrary: typeof deleteVersionStoreLibrary;
}

export const REAL_VERSION_STORE_ACCESS: VersionStoreAccess = Object.freeze({
  get inspectRepository() { return inspectVersionRepository; },
  get openStore() { return createVersionStore; },
  get openArchive() { return openVersionStoreArchive; },
  get deleteLibrary() { return deleteVersionStoreLibrary; },
} satisfies VersionStoreAccess);
