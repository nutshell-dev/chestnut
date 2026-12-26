import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { IGNORE_PATTERN } from '../../../src/foundation/fs/atomic.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const payloadA = 'A'.repeat(65_536);
const payloadB = 'B'.repeat(65_536);

function expectCompletePayload(value: string): void {
  expect(value === payloadA || value === payloadB).toBe(true);
}

describe('atomic write reader visibility (FS-VISIBLE)', () => {
  it('never exposes partial or mixed content to concurrent sync/async readers', async () => {
    const root = fs.realpathSync(await createTrackedTempDir('atomic-reader-visibility-'));
    try {
      const nodeFs = new NodeFileSystem({ baseDir: root });
      await nodeFs.writeAtomic('state.dat', payloadA);

      for (let i = 0; i < 24; i += 1) {
        const nextPayload = i % 2 === 0 ? payloadB : payloadA;
        const writePromise = nodeFs.writeAtomic('state.dat', nextPayload);
        const asyncReads = Array.from({ length: 16 }, () =>
          nodeFs.read('state.dat').then(expectCompletePayload),
        );
        for (let r = 0; r < 4; r += 1) {
          expectCompletePayload(nodeFs.readSync('state.dat'));
        }
        await Promise.all([writePromise, ...asyncReads]);
      }

      expectCompletePayload(nodeFs.readSync('state.dat'));
      expect(fs.readdirSync(root).filter((name) => name.startsWith(IGNORE_PATTERN))).toEqual([]);
    } finally {
      await cleanupTempDir(root);
    }
  });

  it('writeAtomicSync leaves complete content and no temporary residue on immediate read', async () => {
    const root = fs.realpathSync(await createTrackedTempDir('atomic-writer-sync-visibility-'));
    try {
      const nodeFs = new NodeFileSystem({ baseDir: root });
      for (let i = 0; i < 24; i += 1) {
        const nextPayload = i % 2 === 0 ? payloadB : payloadA;
        nodeFs.writeAtomicSync('state.dat', nextPayload);
        expectCompletePayload(nodeFs.readSync('state.dat'));
        expect(nodeFs.readSync('state.dat')).toBe(nextPayload);
      }
      expect(fs.readdirSync(root).filter((name) => name.startsWith(IGNORE_PATTERN))).toEqual([]);
    } finally {
      await cleanupTempDir(root);
    }
  });
});
