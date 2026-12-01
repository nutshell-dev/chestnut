import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import * as path from 'node:path';
import {
  describeAgentExecutionAccess,
  rootPermissionOptions,
} from '../../src/assembly/agent-access.js';
import { describeAgentAccessOwner } from '../../src/core/claw-topology/index.js';
import {
  createClawPermissionChecker,
  describeClawPermissionPolicy,
} from '../../src/core/permissions/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { sha256Hex } from '../../src/foundation/node-utils/index.js';
import { sameAgentAccess } from '../../src/foundation/tools/index.js';
import { makeMockAudit } from '../helpers/audit.js';
import { cleanupTempDir, createTempDir } from '../utils/temp.js';

const fs = { realpathSync: (value: string): string => realpathSync(value) };

describe('describeAgentExecutionAccess', () => {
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

  function input() {
    return { chestnutRoot: root, clawId: 'alpha', clawDir, fs };
  }

  it('combines canonical owner scope and the root permission policy', () => {
    const owner = describeAgentAccessOwner(input());
    const permission = describeClawPermissionPolicy(rootPermissionOptions(clawDir));
    const binding = describeAgentExecutionAccess(input());

    expect(binding).toEqual({
      schema_version: 1,
      subject: 'alpha',
      scope: sha256Hex(JSON.stringify([
        'chestnut-agent-scope-v1',
        owner.canonicalRoot,
        owner.canonicalOwner,
      ])),
      policyRevision: sha256Hex(JSON.stringify([
        'chestnut-agent-policy-v1',
        permission.revision,
        owner.topologyRevision,
      ])),
    });
  });

  it('keeps bindings equal across path aliases but not across real instances', () => {
    const direct = describeAgentExecutionAccess(input());
    const rootAlias = path.join(tempDir, 'root-alias');
    const ownerAlias = path.join(tempDir, 'owner-alias');
    symlinkSync(root, rootAlias, 'dir');
    symlinkSync(clawDir, ownerAlias, 'dir');
    const aliased = describeAgentExecutionAccess({
      chestnutRoot: rootAlias,
      clawId: 'alpha',
      clawDir: ownerAlias,
      fs,
    });
    expect(sameAgentAccess(direct, aliased)).toBe(true);

    const otherRoot = path.join(tempDir, 'instance-b', '.chestnut');
    const otherClawDir = path.join(otherRoot, 'claws', 'alpha');
    mkdirSync(otherClawDir, { recursive: true });
    const other = describeAgentExecutionAccess({
      chestnutRoot: otherRoot,
      clawId: 'alpha',
      clawDir: otherClawDir,
      fs,
    });
    expect(other.scope).not.toBe(direct.scope);
    expect(other.policyRevision).toBe(direct.policyRevision);
    expect(sameAgentAccess(direct, other)).toBe(false);
  });

  it('is synchronous and performs only the two required canonical reads', () => {
    const before = readdirSync(root, { recursive: true }).map(String).sort();
    const realpath = vi.fn((value: string): string => realpathSync(value));

    const binding = describeAgentExecutionAccess({ ...input(), fs: { realpathSync: realpath } });

    expect(binding.schema_version).toBe(1);
    expect(realpath).toHaveBeenCalledTimes(2);
    expect(realpath.mock.calls.map(call => call[0])).toEqual([root, clawDir]);
    expect(readdirSync(root, { recursive: true }).map(String).sort()).toEqual(before);

    const source = readFileSync(
      new URL('../../src/assembly/agent-access.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toMatch(
      /createDurableLLM|createAgentProcessManager|ensureWatchdog|createAsyncTaskSystem|new NodeFileSystem/,
    );
  });
});

describe('rootPermissionOptions', () => {
  it('is the single policy configuration consumed by the production root checker', () => {
    const source = readFileSync(
      new URL('../../src/assembly/core-infrastructure.ts', import.meta.url),
      'utf8',
    );
    expect(source).toMatch(/\.\.\.rootPermissionOptions\(clawDir\)/);
    expect(source).not.toMatch(/taskSyncDirs\s*:\s*\[/);
  });

  it('drives both policy revision and actual checker admission', () => {
    const tempRoot = '/tmp/phase2284-root-options';
    const options = rootPermissionOptions(tempRoot);
    const checker = createClawPermissionChecker({
      ...options,
      audit: makeMockAudit(),
      fs: new NodeFileSystem({ baseDir: tempRoot }),
    });

    expect(describeClawPermissionPolicy(options).revision).toMatch(/^[a-f0-9]{64}$/);
    for (const syncDir of options.taskSyncDirs ?? []) {
      expect(() => checker.checkWrite(path.join(tempRoot, syncDir, 'probe'))).not.toThrow();
    }
    expect(() => checker.checkWrite(path.join(tempRoot, 'AGENTS.md'))).toThrow();
  });
});
