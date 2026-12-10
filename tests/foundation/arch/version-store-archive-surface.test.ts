import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { VersionStoreArchive } from '../../../src/foundation/version-store/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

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

describe('VersionStore archive public surface', () => {
  it('compiles the read methods while rejecting every write method', () => {
    const config = ts.readConfigFile(path.join(repoRoot, 'tsconfig.json'), ts.sys.readFile);
    expect(config.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, repoRoot);
    const program = ts.createProgram({
      rootNames: [fileURLToPath(import.meta.url)],
      options: { ...parsed.options, noEmit: true, rootDir: undefined },
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(diagnostics.map(diagnostic => ({
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    }))).toEqual([]);
  });
});
