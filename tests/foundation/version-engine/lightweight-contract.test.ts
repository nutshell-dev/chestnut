import { describe, expect, it } from 'vitest';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { createMemoryVersionEngineWorld } from '../../utils/memory-version-engine.js';
import { registerVersionEngineContractSuite } from './contract.suite.js';

registerVersionEngineContractSuite('L6 Lightweight VersionEngine', () => {
  const world = createMemoryVersionEngineWorld();
  return {
    inspectVersionStore: world.inspectVersionStore,
    openVersionEngine: world.openVersionEngine,
    openReadonlyVersionEngine: world.openReadonlyVersionEngine,
    seedIncompleteStore: (storeDir: string) => world.seedIncompleteStore(storeDir),
    emitTestDiagnostic: world.emitTestDiagnostic,
  };
});

describe('L6 Lightweight VersionEngine subprocess-free guarantee', () => {
  it('substitute source imports neither child_process nor ProcessExec', () => {
    const sourcePath = path.resolve(__dirname, '../../utils/memory-version-engine.ts');
    const source = nodeFs.readFileSync(sourcePath, 'utf8');
    const importSpecs = Array.from(source.matchAll(/from\s+['"]([^'"]+)['"]/g)).map(m => m[1]);
    for (const spec of importSpecs) {
      expect(spec).not.toContain('child_process');
      expect(spec).not.toContain('process-exec');
    }
  });
});
