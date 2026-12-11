import * as fs from 'node:fs';
import * as path from 'node:path';
import { noopAuditLog } from '../../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../../src/foundation/fs/node-fs.js';
import {
  createSkillVersions,
  type SkillBasis,
  type SkillEditHandle,
} from '../../../../src/foundation/skill-system/index.js';

interface Scenario {
  repositoryDir: string;
  workspaceParent: string;
  stateDir: string;
  routingDir: string;
  barrierDir: string;
}
interface OperationResult {
  operation: string;
  ok: boolean;
  error?: { name?: string; message?: string };
}

const HANG_LIMIT_MS = 25_000;
const POLL_MS = 10;
const unattributed: SkillBasis = { actor: 'unattributed', reason: 'fence fixture', sourceRefs: [] };
const good: SkillBasis = { actor: 'phase2336-f2b', reason: 'write fence regression', sourceRefs: ['phase2336:F-2b'] };
const skill = (body: string) => `---\nname: alpha\ndescription: fence fixture\n---\n${body}\n`;

const scenarioPath = process.argv[2];
if (!scenarioPath) throw new Error('usage: write-fence-old-writer <scenario.json>');
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) as Scenario;

async function waitFor(pathname: string): Promise<void> {
  const deadline = Date.now() + HANG_LIMIT_MS;
  while (!fs.existsSync(pathname)) {
    if (Date.now() >= deadline) throw new Error(`barrier timeout: ${pathname}`);
    await new Promise<void>(resolve => setTimeout(resolve, POLL_MS));
  }
}

async function main(): Promise<void> {
  fs.mkdirSync(path.join(scenario.repositoryDir, 'alpha'), { recursive: true });
  fs.writeFileSync(path.join(scenario.repositoryDir, 'alpha', 'SKILL.md'), skill('# baseline\n'));
  const service = await createSkillVersions({
    ...scenario,
    fsFactory: (baseDir: string) => new NodeFileSystem({ baseDir }),
    audit: noopAuditLog,
  });

  async function savedEdit(requestId: string): Promise<SkillEditHandle> {
    const handle = await service.beginEdit({ skillName: 'alpha', requestId, basis: unattributed });
    fs.writeFileSync(path.join(handle.path, 'SKILL.md'), skill(`# ${requestId}\n`));
    const result = await service.submitEdit(handle.editId);
    if (result.kind !== 'basis_required') throw new Error(`expected basis_required: ${JSON.stringify(result)}`);
    return handle;
  }

  const amendTarget = await savedEdit('amend-target');
  const cancelTarget = await savedEdit('cancel-target');
  fs.writeFileSync(path.join(scenario.barrierDir, 'ready.json'), JSON.stringify({ pid: process.pid }));
  await waitFor(path.join(scenario.barrierDir, 'go'));

  const results: OperationResult[] = [];
  const operations: Array<[string, () => Promise<unknown>]> = [
    ['amendEditBasis', () => service.amendEditBasis({ editId: amendTarget.editId, requestId: 'post-fence-amend', basis: good })],
    ['cancelEdit', () => service.cancelEdit(cancelTarget.editId)],
    ['beginEdit', () => service.beginEdit({ skillName: 'alpha', requestId: 'post-fence-begin', basis: good })],
  ];
  for (const [operation, invoke] of operations) {
    try {
      await invoke();
      results.push({ operation, ok: true });
    } catch (error) {
      const fact = error as { name?: string; message?: string };
      results.push({ operation, ok: false, error: { name: fact.name, message: fact.message } });
    }
  }
  fs.writeFileSync(path.join(scenario.barrierDir, 'done.json'), JSON.stringify({ results }));
  await waitFor(path.join(scenario.barrierDir, 'finish'));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
