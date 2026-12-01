import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import * as path from 'node:path';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';
import { describeAgentAccessOwner } from '../../../src/core/claw-topology/index.js';
import { cleanupTempDir, createTempDir } from '../../utils/temp.js';

const fs = { realpathSync: (value: string): string => realpathSync(value) };

function scopeOf(owner: { canonicalRoot: string; canonicalOwner: string }): string {
  return sha256Hex(JSON.stringify([
    'chestnut-agent-scope-v1',
    owner.canonicalRoot,
    owner.canonicalOwner,
  ]));
}

describe('describeAgentAccessOwner', () => {
  let tempDir: string;
  let root: string;
  let clawDir: string;

  beforeEach(async () => {
    tempDir = await createTempDir();
    root = path.join(tempDir, 'instance-a', '.chestnut');
    clawDir = path.join(root, 'claws', 'alpha');
    mkdirSync(clawDir, { recursive: true });
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('verifies an ordinary subject at root/claws/<id>', () => {
    const owner = describeAgentAccessOwner({
      chestnutRoot: root,
      clawId: 'alpha',
      clawDir,
      fs,
    });

    expect(owner.subject).toBe('alpha');
    expect(owner.canonicalRoot).toBe(realpathSync(root));
    expect(owner.canonicalOwner).toBe(realpathSync(clawDir));
    expect(owner.topologyRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(owner)).toBe(true);
  });

  it('uses the topology-owned Motion subroot only when explicitly requested', () => {
    const motionDir = path.join(root, 'motion');
    mkdirSync(motionDir, { recursive: true });
    const owner = describeAgentAccessOwner({
      chestnutRoot: root,
      clawId: 'motion',
      clawDir: motionDir,
      fs,
    });

    expect(owner.subject).toBe('motion');
    expect(owner.canonicalOwner).toBe(realpathSync(motionDir));
  });

  it('canonicalizes root and owner aliases to the same scope', () => {
    const direct = describeAgentAccessOwner({ chestnutRoot: root, clawId: 'alpha', clawDir, fs });
    const rootAlias = path.join(tempDir, 'root-alias');
    const ownerAlias = path.join(tempDir, 'owner-alias');
    symlinkSync(root, rootAlias, 'dir');
    symlinkSync(clawDir, ownerAlias, 'dir');

    const aliased = describeAgentAccessOwner({
      chestnutRoot: rootAlias,
      clawId: 'alpha',
      clawDir: ownerAlias,
      fs,
    });
    expect(aliased).toEqual(direct);
    expect(scopeOf(aliased)).toBe(scopeOf(direct));
  });

  it('distinguishes equal names in different real instances', () => {
    const otherRoot = path.join(tempDir, 'instance-b', '.chestnut');
    const otherClawDir = path.join(otherRoot, 'claws', 'alpha');
    mkdirSync(otherClawDir, { recursive: true });

    const first = describeAgentAccessOwner({ chestnutRoot: root, clawId: 'alpha', clawDir, fs });
    const second = describeAgentAccessOwner({
      chestnutRoot: otherRoot,
      clawId: 'alpha',
      clawDir: otherClawDir,
      fs,
    });
    expect(second.subject).toBe(first.subject);
    expect(second.topologyRevision).toBe(first.topologyRevision);
    expect(scopeOf(second)).not.toBe(scopeOf(first));
  });

  it('rejects cross-instance links and same-basename wrong locations', () => {
    const otherRoot = path.join(tempDir, 'instance-b', '.chestnut');
    const otherClawDir = path.join(otherRoot, 'claws', 'alpha');
    const wrongLocation = path.join(root, 'other', 'alpha');
    mkdirSync(otherClawDir, { recursive: true });
    mkdirSync(wrongLocation, { recursive: true });

    for (const candidate of [otherClawDir, wrongLocation]) {
      expect(() => describeAgentAccessOwner({
        chestnutRoot: root,
        clawId: 'alpha',
        clawDir: candidate,
        fs,
      })).toThrow(/owner mismatch/);
    }

    const linkedRoot = path.join(tempDir, 'linked-instance', '.chestnut');
    const linkedClawDir = path.join(linkedRoot, 'claws', 'alpha');
    mkdirSync(path.dirname(linkedClawDir), { recursive: true });
    symlinkSync(otherClawDir, linkedClawDir, 'dir');
    expect(() => describeAgentAccessOwner({
      chestnutRoot: linkedRoot,
      clawId: 'alpha',
      clawDir: linkedClawDir,
      fs,
    })).toThrow(/owner mismatch/);
  });

  it('rejects invalid ids and realpath failures instead of creating directories', () => {
    expect(() => describeAgentAccessOwner({
      chestnutRoot: root,
      clawId: '../alpha',
      clawDir,
      fs,
    })).toThrow(/invalid claw id/);
    expect(() => describeAgentAccessOwner({
      chestnutRoot: root,
      clawId: 'missing',
      clawDir: path.join(root, 'claws', 'missing'),
      fs,
    })).toThrow();
  });
});
