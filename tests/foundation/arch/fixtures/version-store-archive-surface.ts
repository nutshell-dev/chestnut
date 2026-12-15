import type { VersionStoreArchive } from '../../../../src/foundation/version-store/index.js';

// Never executed: the compiler program below proves the archive facade cannot
// acquire write capabilities, and rejects unused @ts-expect-error directives.
export function rejectedArchiveWriteSurface(archive: VersionStoreArchive): void {
  // @ts-expect-error archives cannot create workspaces
  void archive.begin;
  // @ts-expect-error archives cannot save candidates
  void archive.save;
  // @ts-expect-error archives cannot publish a prefix
  void archive.publish;
  // @ts-expect-error archives cannot publish the root
  void archive.publishRoot;
}
