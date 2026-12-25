/**
 * @module L1.FileSystem
 * Cross-platform owner-only permission primitives (no FileSystem interface expansion).
 */

import type { FileSystem } from './types.js';

export type OwnerOnlyTargetKind = 'file' | 'directory';

export type OwnerOnlyModeInspection =
  | { readonly supported: false }
  | { readonly supported: true; readonly ownerOnly: boolean; readonly mode: number };

const OWNER_ONLY_MODES: Readonly<Record<OwnerOnlyTargetKind, number>> = {
  file: 0o600,
  directory: 0o700,
};

const GROUP_OR_OTHER_MASK = 0o077;
const PERMISSION_BITS_MASK = 0o777;

export function restrictToOwnerSync(
  fs: FileSystem,
  targetPath: string,
  kind: OwnerOnlyTargetKind,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') return;
  fs.chmodSync(targetPath, OWNER_ONLY_MODES[kind]);
}

export function inspectOwnerOnlyMode(
  fs: FileSystem,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): OwnerOnlyModeInspection {
  if (platform === 'win32') return { supported: false };
  const rawMode = fs.statSync(targetPath).mode;
  const mode = rawMode & PERMISSION_BITS_MASK;
  return {
    supported: true,
    ownerOnly: (mode & GROUP_OR_OTHER_MASK) === 0,
    mode,
  };
}
