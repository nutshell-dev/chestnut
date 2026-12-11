import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { noopAuditLog } from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import type { SkillPoolBinding } from '../../../src/foundation/skill-system/pool-binding.js';
import {
  acquirePoolFence,
  inspectPoolFence,
  planPoolFence,
  releasePoolFence,
  type PoolFenceDependencies,
  type PoolFenceRole,
} from '../../../src/foundation/skill-system/write-fence.js';
import { treeFact } from '../version-store/suite/helpers/repository-fixture.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const MIGRATION_ID = 'fence-test';
const ROLES: readonly PoolFenceRole[] = ['state', 'workspaces', 'repository'];
let root: string;
let clawspace: string;
let binding: SkillPoolBinding;
let deps: PoolFenceDependencies;

function livePath(role: PoolFenceRole): string {
  if (role === 'state') return binding.stateDir;
  return role === 'workspaces' ? binding.workspaceParent : binding.repositoryDir;
}

function archivePath(role: PoolFenceRole): string {
  return `${livePath(role)}.migration-${MIGRATION_ID}-archive`;
}

function migrationPath(): string {
  return path.join(binding.routingDir, 'migrations', `${MIGRATION_ID}.json`);
}

beforeEach(async () => {
  root = await createTrackedTempDir('skill-write-fence-');
  clawspace = path.join(root, 'clawspace');
  binding = {
    stateDir: path.join(clawspace, '.dispatch-version-state'),
    workspaceParent: path.join(clawspace, '.dispatch-workspaces'),
    repositoryDir: path.join(clawspace, 'dispatch-skills'),
    routingDir: path.join(clawspace, '.dispatch-pool-routing'),
  };
  for (const role of ROLES) {
    fs.mkdirSync(path.join(livePath(role), 'nested'), { recursive: true });
    fs.writeFileSync(path.join(livePath(role), 'nested', `${role}.txt`), `${role} bytes\n`);
  }
  deps = {
    fsFactory: (baseDir: string) => new NodeFileSystem({ baseDir }),
    audit: noopAuditLog,
  };
});

afterEach(async () => {
  await cleanupTempDir(root);
});

function crashingDeps(
  crashedRole: PoolFenceRole,
  crashedOperation: 'moveDir' | 'writeExclusive',
): PoolFenceDependencies {
  let fired = false;
  return {
    ...deps,
    fsFactory(baseDir: string): FileSystem {
      const inner = deps.fsFactory(baseDir);
      if (path.resolve(baseDir) !== path.resolve(clawspace)) return inner;
      return new Proxy(inner, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver) as unknown;
          if (property !== crashedOperation || typeof value !== 'function') return value;
          return async (...args: unknown[]) => {
            const result = await value.apply(target, args) as unknown;
            const liveName = path.basename(livePath(crashedRole));
            const matches = crashedOperation === 'moveDir'
              ? args[0] === liveName && args[1] === path.basename(archivePath(crashedRole))
              : args[0] === liveName;
            if (matches && !fired) {
              fired = true;
              throw new Error(`injected crash after ${crashedOperation} ${crashedRole}`);
            }
            return result;
          };
        },
      });
    },
  };
}

describe('Phase 2336 Step F-2b: pool write fence', () => {
  it('acquires state, workspaces and repository in order with durable markers and snapshots', async () => {
    expect(planPoolFence(binding, MIGRATION_ID).map(target => target.role)).toEqual(ROLES);
    expect((await inspectPoolFence(deps, binding, MIGRATION_ID)).status).toBe('absent');

    const acquired = await acquirePoolFence(deps, binding, MIGRATION_ID);

    expect(acquired).toMatchObject({ status: 'fenced', evidence: [] });
    for (const role of ROLES) {
      expect(fs.lstatSync(livePath(role)).isFile()).toBe(true);
      expect(fs.lstatSync(archivePath(role)).isDirectory()).toBe(true);
      expect(JSON.parse(fs.readFileSync(livePath(role), 'utf8'))).toEqual({
        schema: 1,
        kind: 'pool-write-fence',
        migrationId: MIGRATION_ID,
        role,
        archivePath: archivePath(role),
      });
    }
    const record = JSON.parse(fs.readFileSync(migrationPath(), 'utf8')) as {
      journal: Array<{ role: PoolFenceRole; operation: string }>;
      archiveTreeFacts: Record<PoolFenceRole, string>;
    };
    expect(record.journal.map(entry => `${entry.role}:${entry.operation}`)).toEqual([
      'state:move', 'state:marker',
      'workspaces:move', 'workspaces:marker',
      'repository:move', 'repository:marker',
    ]);
    expect(Object.keys(record.archiveTreeFacts).sort()).toEqual([...ROLES].sort());
    const beforeInspect = treeFact(clawspace);
    expect((await inspectPoolFence(deps, binding, MIGRATION_ID)).status).toBe('fenced');
    expect(treeFact(clawspace)).toBe(beforeInspect);
  });

  it.each(ROLES.flatMap(role => [
    { role, operation: 'moveDir' as const },
    { role, operation: 'writeExclusive' as const },
  ]))('reenters after a crash following $operation for $role', async ({ role, operation }) => {
    const crashed = await acquirePoolFence(crashingDeps(role, operation), binding, MIGRATION_ID);
    expect(crashed.status).toBe('partial');
    expect(crashed.evidence.join('\n')).toContain('injected crash');

    const reentered = await acquirePoolFence(deps, binding, MIGRATION_ID);

    expect(reentered.status).toBe('fenced');
    expect(fs.readdirSync(clawspace).filter(name => name.includes(`.migration-${MIGRATION_ID}-archive`))).toHaveLength(3);
    const record = JSON.parse(fs.readFileSync(migrationPath(), 'utf8')) as { journal: unknown[] };
    expect(record.journal).toHaveLength(6);
    expect((await inspectPoolFence(deps, binding, MIGRATION_ID)).status).toBe('fenced');
  });

  it('rejects a marker whose migrationId was tampered with', async () => {
    await acquirePoolFence(deps, binding, MIGRATION_ID);
    const marker = JSON.parse(fs.readFileSync(binding.stateDir, 'utf8')) as { migrationId: string };
    marker.migrationId = 'another-migration';
    fs.writeFileSync(binding.stateDir, JSON.stringify(marker));
    const before = treeFact(clawspace);

    const inspected = await inspectPoolFence(deps, binding, MIGRATION_ID);
    const acquired = await acquirePoolFence(deps, binding, MIGRATION_ID);

    expect(inspected.status).toBe('conflict');
    expect(inspected.evidence.join('\n')).toContain('state');
    expect(acquired.status).toBe('conflict');
    expect(treeFact(clawspace)).toBe(before);
  });

  it('detects an archive leak without refreezing it', async () => {
    await acquirePoolFence(deps, binding, MIGRATION_ID);
    const leakedFile = path.join(archivePath('workspaces'), 'leaked.json');
    fs.writeFileSync(leakedFile, '{"leaked":true}');
    const before = treeFact(clawspace);

    const inspected = await inspectPoolFence(deps, binding, MIGRATION_ID);

    expect(inspected.status).toBe('conflict');
    expect(inspected.evidence.join('\n')).toContain('workspaces');
    expect(inspected.evidence.join('\n')).toContain(archivePath('workspaces'));
    expect(treeFact(clawspace)).toBe(before);
  });

  it('releases reversibly with byte, listing and mtime equality to the original trees', async () => {
    const original = Object.fromEntries(ROLES.map(role => [role, treeFact(livePath(role))]));
    await acquirePoolFence(deps, binding, MIGRATION_ID);

    const released = await releasePoolFence(deps, binding, MIGRATION_ID);

    expect(released).toMatchObject({ status: 'absent' });
    for (const role of ROLES) {
      expect(fs.lstatSync(livePath(role)).isDirectory()).toBe(true);
      expect(fs.existsSync(archivePath(role))).toBe(false);
      expect(treeFact(livePath(role))).toBe(original[role]);
    }
    expect((await inspectPoolFence(deps, binding, MIGRATION_ID)).status).toBe('absent');
  });

  it('returns conflict without overwriting a live directory rebuilt beside an archive', async () => {
    await acquirePoolFence(deps, binding, MIGRATION_ID);
    fs.unlinkSync(binding.stateDir);
    fs.mkdirSync(binding.stateDir);
    fs.writeFileSync(path.join(binding.stateDir, 'other-writer.json'), '{}');
    const before = treeFact(clawspace);

    const acquired = await acquirePoolFence(deps, binding, MIGRATION_ID);

    expect(acquired.status).toBe('conflict');
    expect(acquired.evidence.join('\n')).toContain('state');
    expect(treeFact(clawspace)).toBe(before);
  });

  it('rejects cross-directory and symbolic-link bindings before any disk mutation', async () => {
    const crossDirectory = { ...binding, repositoryDir: path.join(root, 'elsewhere', 'repo') };
    expect(() => planPoolFence(crossDirectory, MIGRATION_ID)).toThrow('same parent');
    await expect(acquirePoolFence(deps, crossDirectory, MIGRATION_ID)).rejects.toThrow('same parent');

    const outside = path.join(root, 'outside-workspaces');
    fs.renameSync(binding.workspaceParent, outside);
    fs.symlinkSync(outside, binding.workspaceParent, 'dir');
    const before = treeFact(root);

    await expect(acquirePoolFence(deps, binding, MIGRATION_ID)).rejects.toThrow();
    expect(treeFact(root)).toBe(before);
    expect(fs.existsSync(migrationPath())).toBe(false);
  });
});
