import {
  resolveChestnutRootFromHost,
  resolveNamedSubrootDir,
  type ChestnutRoot,
} from '../foundation/claw-identity/index.js';

export function getWatchdogChestnutRoot(): ChestnutRoot {
  return resolveChestnutRootFromHost(process.env.CHESTNUT_ROOT, process.cwd());
}

export function getWatchdogNamedSubrootDir(name: string): string {
  return resolveNamedSubrootDir(getWatchdogChestnutRoot(), name);
}
