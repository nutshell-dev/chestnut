import { hostPath } from '../fs/index.js';
import type { FileSystem } from '../fs/index.js';

export class DirectoryDurabilityError extends Error {
  constructor(readonly targetPath: string, cause: unknown) {
    super(`Directory durability sync failed at ${targetPath}`, { cause });
    this.name = 'DirectoryDurabilityError';
  }
}

/** Commit every newly created directory entry, ending at its existing parent. */
export function syncCreatedDirectoryChain(
  fs: FileSystem,
  directoryPath: string,
  firstCreatedPath: string,
): void {
  const target = hostPath.normalize(directoryPath);
  const firstCreated = hostPath.normalize(firstCreatedPath);
  if (!hostPath.isWithin(firstCreated, target)) {
    throw new TypeError(`Invalid first-created directory ${firstCreatedPath} for ${directoryPath}`);
  }

  let child = target;
  while (true) {
    const parent = hostPath.dirname(child);
    try {
      fs.syncSync(parent);
    } catch (cause) {
      throw new DirectoryDurabilityError(parent, cause);
    }
    if (child === firstCreated) return;
    child = parent;
  }
}
