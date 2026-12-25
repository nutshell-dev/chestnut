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
