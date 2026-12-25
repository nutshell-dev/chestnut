import {
  resolveChestnutRootFromHost,
  resolveNamedSubrootDir,
  resolveClawDir,
  resolveClawConfigPath,
  type ChestnutRoot,
} from '../foundation/claw-identity/index.js';

export function getCliChestnutRoot(): ChestnutRoot {
  return resolveChestnutRootFromHost(process.env.CHESTNUT_ROOT, process.cwd());
}

export function getCliNamedSubrootDir(name: string): string {
  return resolveNamedSubrootDir(getCliChestnutRoot(), name);
}

export function getCliClawDir(name: string): string {
  return resolveClawDir(getCliChestnutRoot(), name);
}

export function getCliClawConfigPath(name: string): string {
  return resolveClawConfigPath(getCliChestnutRoot(), name);
}
