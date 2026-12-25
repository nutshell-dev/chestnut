import {
  resolveChestnutRootFromHost,
  resolveNamedSubrootDir,
  resolveClawDir,
  resolveClawConfigPath,
  type ChestnutRoot,
} from '../foundation/claw-identity/index.js';

export function getDaemonChestnutRoot(): ChestnutRoot {
  return resolveChestnutRootFromHost(process.env.CHESTNUT_ROOT, process.cwd());
}

export function getDaemonNamedSubrootDir(name: string): string {
  return resolveNamedSubrootDir(getDaemonChestnutRoot(), name);
}

export function getDaemonClawDir(name: string): string {
  return resolveClawDir(getDaemonChestnutRoot(), name);
}

export function getDaemonClawConfigPath(name: string): string {
  return resolveClawConfigPath(getDaemonChestnutRoot(), name);
}
