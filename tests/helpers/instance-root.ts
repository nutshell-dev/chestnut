import {
  resolveChestnutRootFromHost,
  resolveNamedSubrootDir,
  resolveClawDir,
  resolveClawConfigPath,
  type ChestnutRoot,
} from '../../src/foundation/claw-identity/index.js';

export function getChestnutRoot(): ChestnutRoot {
  return resolveChestnutRootFromHost(process.env.CHESTNUT_ROOT, process.cwd());
}

export function getNamedSubrootDir(name: string): string {
  return resolveNamedSubrootDir(getChestnutRoot(), name);
}

export function getClawDir(name: string): string {
  return resolveClawDir(getChestnutRoot(), name);
}

export function getClawConfigPath(name: string): string {
  return resolveClawConfigPath(getChestnutRoot(), name);
}

/**
 * 为测试构造带实时 getter 的 RootConfigDeps（每次读取动态反映
 * process.env.CHESTNUT_ROOT / process.cwd() / process.env，避免模块顶层构造提前冻结）。
 */
export function withTestRootConfigHost<T extends object>(
  deps: T,
): T & {
  readonly chestnutRoot: ChestnutRoot;
  readonly env: Readonly<Record<string, string | undefined>>;
} {
  return Object.defineProperties(
    { ...deps },
    {
      chestnutRoot: { enumerable: true, get: () => getChestnutRoot() },
      env: { enumerable: true, get: () => process.env },
    },
  ) as T & {
    readonly chestnutRoot: ChestnutRoot;
    readonly env: Readonly<Record<string, string | undefined>>;
  };
}
