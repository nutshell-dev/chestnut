import {
  resolveChestnutRootFromHost,
  resolveNamedSubrootDir,
  resolveClawDir,
  type ChestnutRoot,
} from '../../foundation/claw-identity/index.js';

export function getAssemblyChestnutRoot(): ChestnutRoot {
  return resolveChestnutRootFromHost(process.env.CHESTNUT_ROOT, process.cwd());
}

export function getAssemblyNamedSubrootDir(name: string): string {
  return resolveNamedSubrootDir(getAssemblyChestnutRoot(), name);
}

export function getAssemblyClawDir(name: string): string {
  return resolveClawDir(getAssemblyChestnutRoot(), name);
}
