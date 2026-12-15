import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

/** Minimal real format-1 repository used only by legacy history tests. */
export function seedLegacyHistoryRepository(repositoryDir: string, metadata: string | undefined) {
  fs.mkdirSync(repositoryDir, { recursive: true });
  const git = (args: string[], input?: string): string => execFileSync('git', ['-c', 'core.fsync=none', ...args], {
    cwd: repositoryDir,
    input,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

  git(['init', '-q']);
  const config = [
    ['user.name', 'chestnut'],
    ['user.email', 'chestnut@local'],
    ['chestnut.versionstore', '1918'],
    ['core.fsync', 'all'],
    ['core.fsyncMethod', 'fsync'],
  ];
  for (const [key, value] of config) git(['config', '--local', key, value]);

  const empty = git(['mktree'], '');
  const base = git(['commit-tree', empty, '-m', 'legacy baseline']);
  const bytes = '---\nname: alpha\ndescription: alpha desc\n---\n# Legacy alpha\n';
  const blob = git(['hash-object', '-w', '--stdin'], bytes);
  const subtree = git(['mktree'], `100644 blob ${blob}\tSKILL.md\n`);
  const tree = git(['mktree'], `040000 tree ${subtree}\talpha\n`);
  const candidate = git(['commit-tree', tree, '-p', base, '-m', 'legacy candidate']);
  const operationId = 'legacy-history-alpha';
  const originalMetadata = metadata ?? '{"historical":"metadata no longer reported"}';
  const metadataSha256 = hash(originalMetadata);
  const version = git([
    'commit-tree', tree, '-p', base, '-m',
    `publish alpha\n\noperation-id: ${operationId}\nmetadata-sha256: ${metadataSha256}\n`,
  ]);
  git(['update-ref', 'refs/version/published', version]);
  git(['symbolic-ref', 'HEAD', 'refs/version/published']);

  const oldHash = hash(`publish:${operationId}`);
  git(['update-ref', `refs/version/attempts/publish-${oldHash.slice(0, 16)}-0`, version]);
  git(['update-ref', 'refs/version/workspaces/legacy-history-candidate', candidate]);
  const record = {
    schema: 1,
    kind: 'publish',
    operationId,
    candidate,
    prefix: 'alpha',
    expectedPathRevision: null,
    metadataSha256,
    ...(metadata === undefined ? {} : { metadata }),
    status: 'completed',
    attempts: [{ commit: version, base }],
    result: { kind: 'published', version },
  };
  const dir = path.join(repositoryDir, '.git', 'version-store', 'publishes');
  fs.mkdirSync(dir, { recursive: true });
  const legacyRecordPath = path.join(dir, `${oldHash}.json`);
  const legacyRecordBytes = JSON.stringify(record);
  fs.writeFileSync(legacyRecordPath, legacyRecordBytes);
  fs.writeFileSync(path.join(repositoryDir, '.version-store-repository.json'), JSON.stringify({
    schema: 1,
    repositoryId: 'legacy-history-fixture',
    backend: 'git',
    state: 'ready',
    storageFormat: 1,
  }));
  return { operationId, version, bytes, legacyRecordPath, legacyRecordBytes };
}
