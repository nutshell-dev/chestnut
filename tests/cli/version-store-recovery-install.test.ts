import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { createSkillVersions } from '../../src/foundation/skill-system/index.js';
import { exec as realExec } from '../../src/foundation/process-exec/index.js';
import { skillEditStatusCommand } from '../../src/cli/commands/skill-edit.js';
import { skillInstallClawCommand } from '../../src/cli/commands/skill.js';
import { interceptVersionStoreExec } from '../helpers/version-store-exec.js';
import { decodeRefCommands } from '../foundation/version-store/operation-test-helper.js';
import { makeAudit } from '../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';

vi.mock('../../src/foundation/version-store/index.js', async original => ({
  ...await original<typeof import('../../src/foundation/version-store/index.js')>(),
}));

const TEST_BUDGET_MS = 120_000;
let root: string;
let oldRoot: string | undefined;

const disk = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
const repo = (): string => path.join(root, '.chestnut/motion/clawspace/dispatch-skills');
const state = (): string => path.join(root, '.chestnut/motion/clawspace/.dispatch-version-state');
const service = (): ReturnType<typeof createSkillVersions> => createSkillVersions({
  repositoryDir: repo(),
  workspaceParent: path.join(root, '.chestnut/motion/clawspace/.dispatch-workspaces'),
  stateDir: state(),
  routingDir: path.join(path.dirname(state()), '.dispatch-pool-routing'),
  fsFactory: disk,
  audit: makeAudit().audit,
});
const md = (name: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${name}\n---\n${body}\n`;

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repo(),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

beforeEach(async () => {
  root = await createTrackedTempDir('phase2319-q-');
  oldRoot = process.env.CHESTNUT_ROOT;
  process.env.CHESTNUT_ROOT = root;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (oldRoot === undefined) delete process.env.CHESTNUT_ROOT;
  else process.env.CHESTNUT_ROOT = oldRoot;
  await cleanupTempDir(root);
});

describe('Phase2319 后端回执到实际安装', () => {
  it('prepared 发布事实跨重启/35 条历史到 CLI 安装保持同版本和字节', async () => {
    fs.mkdirSync(path.join(repo(), 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(repo(), 'alpha/SKILL.md'), md('alpha', 'base'));
    const first = await service();
    const basis = { actor: 'test', reason: 'recovery', sourceRefs: ['phase2319-q'] };
    const edit = await first.beginEdit({ skillName: 'alpha', requestId: 'q-alpha', basis });
    const bytes = md('alpha', 'recovered');
    fs.writeFileSync(path.join(edit.path, 'SKILL.md'), bytes);

    const operationId = `edit-publish-${edit.editId}`;
    const opRef = `refs/version/operations/${createHash('sha256').update(operationId).digest('hex')}`;
    let injected = 0;
    const execute: typeof realExec = async (file, args, options) => {
      const stdin = typeof options?.stdin === 'string' ? options.stdin : undefined;
      const updates = decodeRefCommands(args, stdin).filter(command => command.kind === 'update');
      for (const update of updates) {
        if (update.ref !== opRef || update.next === undefined) continue;
        const record = JSON.parse(git('show', `${update.next}:record.json`));
        if (record.kind === 'publish' && record.data.status === 'completed') {
          injected++;
          throw new Error('phase2319-q-before-completed-operation-ref');
        }
      }
      return realExec(file, args, options);
    };
    const spy = interceptVersionStoreExec(repo(), execute);
    await expect((await service()).submitEdit(edit.editId)).rejects.toMatchObject({
      context: { commit: { kind: 'applied' } },
    });
    expect(injected).toBe(1);
    spy.mockRestore();

    const version = git('rev-parse', 'refs/version/published');
    expect(JSON.parse(git('show', `${opRef}:record.json`)).data.status).toBe('prepared');
    const editState = path.join(state(), 'edits', `${edit.editId}.json`);
    expect(JSON.parse(fs.readFileSync(editState, 'utf8')).status).toBe('saved');

    const beta = path.join(root, 'beta');
    fs.mkdirSync(beta);
    fs.writeFileSync(path.join(beta, 'SKILL.md'), md('beta', 'later'));
    const imported = await (await service()).importSkill({
      name: 'beta', source: beta, operationId: 'q-beta', basis,
    });
    expect(imported.kind).toBe('published');
    for (let i = 0; i < 35; i++) {
      const head = git('rev-parse', 'refs/version/published');
      const tree = git('rev-parse', `${head}^{tree}`);
      const commit = git('commit-tree', tree, '-p', head, '-m', `padding-${i}`);
      git('update-ref', 'refs/version/published', commit, head);
    }

    const head = git('rev-parse', 'refs/version/published');
    expect(Number(git('rev-list', '--count', `${version}..${head}`))).toBeGreaterThan(32);
    await skillEditStatusCommand({ fsFactory: disk }, edit.editId);
    expect(await (await service()).editStatus(edit.editId)).toMatchObject({
      status: 'published', version,
    });
    expect(git('rev-parse', 'refs/version/published')).toBe(head);

    fs.mkdirSync(path.join(root, '.chestnut/claws/bob'), { recursive: true });
    const { audit, events } = makeAudit();
    await skillInstallClawCommand({ fsFactory: disk }, 'bob', 'alpha', { audit });
    expect(fs.readFileSync(path.join(
      root, '.chestnut/claws/bob/skills/alpha/SKILL.md',
    ), 'utf8')).toBe(bytes);
    expect(await (await service()).readPublished('alpha')).toMatchObject({ sourceVersion: version });
    expect(JSON.stringify(events)).toContain(version);
    expect(git('rev-parse', 'refs/version/published')).toBe(head);
  }, TEST_BUDGET_MS);
});
