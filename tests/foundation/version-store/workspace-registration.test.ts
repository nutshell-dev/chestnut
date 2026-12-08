import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import { exec as realExec } from '../../../src/foundation/process-exec/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { operationRef } from '../../../src/foundation/version-store/operation-journal.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { readOperationFact, versionGit } from './operation-test-helper.js';

function treeFact(root: string): string {
  const rows: string[] = [];
  const visit = (file: string): void => {
    const stat = fs.lstatSync(file);
    rows.push(`${file}:${stat.mode}:${stat.mtimeMs}`);
    if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name));
    else rows.push(stat.isSymbolicLink() ? fs.readlinkSync(file) :
      createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  };
  visit(root);
  return rows.join('\n');
}

function causes(error: unknown): unknown[] {
  if (error === null || typeof error !== 'object') return [error];
  const cause = (error as { cause?: unknown }).cause;
  return [error, ...(error instanceof AggregateError ? error.errors.flatMap(causes) : []),
    ...(cause === undefined ? [] : causes(cause))];
}

describe('Phase2329 G 工作区注册事实校验', () => {
  let root: string;
  beforeEach(async () => { root = await createTrackedTempDir('workspace-registration-'); });
  afterEach(async () => { await cleanupTempDir(root); });
  const repo = () => path.join(root, 'repo');
  const parent = () => path.join(root, 'workspaces');
  async function open(execute = realExec, fileSystem: FileSystem = new NodeFileSystem({ baseDir: repo() }),
    workspaceParent = parent(), audit = makeAudit().audit) {
    return createGitVersionStore({ repositoryDir: repo(), workspaceParent, fs: fileSystem,
      audit, openMode: 'create-if-absent' }, execute);
  }

  for (const mutation of ['path', 'nested-path', 'copied-gitfile', 'gitDir', 'traversal', 'base', 'other-workspace'] as const) {
    it(`拒绝目标字段 ${mutation} 损坏：只读零写，begin不重建，save不捕获`, async () => {
      let captures = 0;
      const store = await open(async (file, args, options) => {
        if (args.includes('add') && args.includes('-A')) captures++;
        return realExec(file, args, options);
      });
      const base = await store.readPublished();
      const ws = await store.begin({ operationId: 'begin', base });
      const foreign = path.join(root, 'foreign');
      fs.mkdirSync(foreign); fs.writeFileSync(path.join(foreign, 'foreign.txt'), 'must not capture');
      const fact = await readOperationFact(repo(), 'begin');
      if (fact.record.kind !== 'begin' || fact.record.state !== 'ready') throw new Error('ready required');
      const record = structuredClone(fact.record);
      if (mutation === 'path') record.data.path = foreign;
      if (mutation === 'nested-path') {
        record.data.path = path.join(ws.path, 'nested'); fs.mkdirSync(record.data.path);
      }
      if (mutation === 'copied-gitfile') {
        fs.copyFileSync(path.join(ws.path, '.git'), path.join(foreign, '.git'));
        record.data.path = foreign;
      }
      if (mutation === 'gitDir') record.data.gitDir = path.join(foreign, '.git');
      if (mutation === 'traversal') record.data.gitDir += '/../' + path.basename(record.data.gitDir);
      if (mutation === 'base') record.input.base = record.data.base = 'e'.repeat(40);
      if (mutation === 'other-workspace') {
        await store.begin({ operationId: 'other', base });
        const other = await readOperationFact(repo(), 'other');
        if (other.record.kind !== 'begin' || other.record.state !== 'ready') throw new Error('other ready required');
        record.data.path = other.record.data.path;
        record.data.gitDir = other.record.data.gitDir;
      }
      const inputGit = (input: string, ...args: string[]) => execFileSync('git', args,
        { cwd: repo(), input, encoding: 'utf8' }).trim();
      const blob = inputGit(JSON.stringify(record), 'hash-object', '-w', '--stdin');
      const tree = inputGit(`100644 blob ${blob}\trecord.json\n`, 'mktree');
      const revision = versionGit(repo(), 'commit-tree', tree, '-p', fact.revision, '-m', 'controlled corruption');
      versionGit(repo(), 'update-ref', operationRef('begin'), revision, fact.revision);
      versionGit(repo(), 'update-ref', `refs/version/workspace-records/${ws.id}`,
        versionGit(repo(), 'rev-parse', operationRef('begin')));
      const before = treeFact(root);
      await expect(store.inspectOperation('begin')).rejects.toHaveProperty('kind');
      expect(treeFact(root)).toBe(before);
      await expect(store.begin({ operationId: 'begin', base })).rejects.toHaveProperty('kind');
      const actionBefore = treeFact(root);
      await expect(store.save({ workspaceId: ws.id, operationId: 'reject-save', message: 'reject' }))
        .rejects.toHaveProperty('kind');
      expect(captures).toBe(0);
      expect(versionGit(repo(), 'for-each-ref', '--format=%(refname)', operationRef('reject-save'))).toBe('');
      expect(treeFact(root)).toBe(actionBefore);
    });
  }

  it('真实路径、符号链接父目录、LF路径和更换workspaceParent均保留旧工作区', async () => {
    const real = path.join(root, 'real\nparent '); fs.mkdirSync(real);
    const alias = path.join(root, 'alias'); fs.symlinkSync(real, alias);
    const first = await open(realExec, undefined, alias);
    const base = await first.readPublished();
    const ws = await first.begin({ operationId: 'alias-begin', base });
    fs.writeFileSync(path.join(ws.path, 'one.txt'), 'first');
    const saved = await first.save({ workspaceId: ws.id, operationId: 'first-save', message: 'first' });
    const again = await open(realExec, undefined, path.join(root, 'new-parent'));
    await expect(again.begin({ operationId: 'alias-begin', base })).resolves.toEqual(ws);
    await expect(again.inspectOperation('alias-begin')).resolves.toMatchObject({ path: ws.path, base });
    await expect(again.save({ workspaceId: ws.id, operationId: 'first-save', message: 'first' })).resolves.toBe(saved);
    fs.writeFileSync(path.join(ws.path, 'two.txt'), 'second');
    const next = await again.save({ workspaceId: ws.id, operationId: 'second-save', message: 'second' });
    expect(next).not.toBe(saved);
  });

  it('注册反向指针矛盾与FS读取失败保留区别；错误不成为缺席', async () => {
    let fail = false; let hits = 0;
    const original = new Error('registration EIO');
    const target = new NodeFileSystem({ baseDir: repo() });
    const faulty = new Proxy(target, { get(object, key) {
      if (key === 'read') return async (file: string) => {
        if (fail && file.endsWith('/gitdir')) { hits++; throw original; }
        return object.read(file);
      };
      const value = Reflect.get(object, key) as unknown;
      return typeof value === 'function' ? value.bind(object) : value;
    } });
    const store = await open(realExec, faulty);
    const base = await store.readPublished(); const ws = await store.begin({ operationId: 'begin', base });
    fail = true;
    const before = treeFact(root);
    await expect(store.inspectOperation('begin')).rejects.toMatchObject({ kind: 'observation_failed', cause: original });
    expect(hits).toBe(1); expect(treeFact(root)).toBe(before);
    fail = false;
    const fact = await readOperationFact(repo(), 'begin');
    if (fact.record.kind !== 'begin' || fact.record.state !== 'ready') throw new Error('ready required');
    fs.writeFileSync(path.join(fact.record.data.gitDir, 'gitdir'), path.join(root, 'wrong', '.git') + '\n');
    await expect(store.save({ workspaceId: ws.id, operationId: 'bad-backlink', message: 'bad' })).rejects.toMatchObject({ kind: 'record_corrupt' });
  });

  for (const fault of ['warning', 'exit', 'signal', 'overflow'] as const) {
    it(`注册查询${fault}保留失败，inspect不写诊断、不fsync`, async () => {
      let armed = false; let hits = 0; let syncs = 0;
      const target = new NodeFileSystem({ baseDir: repo() });
      const observed = new Proxy(target, { get(object, key) {
        const value = Reflect.get(object, key) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (armed && key === 'syncSync') syncs++;
          return Reflect.apply(value, object, args) as unknown;
        };
      } });
      const original = Object.assign(new Error(`registration ${fault}`), {
        ...(fault === 'exit' ? { exitCode: 42, stdout: 'partial', stderr: 'raw diagnostic' } : {}),
        ...(fault === 'signal' ? { exitCode: 1, signal: 'SIGTERM', stdout: 'partial', stderr: 'raw diagnostic' } : {}),
        ...(fault === 'overflow' ? { maxBufferExceeded: true, stdout: 'partial', stderr: 'raw diagnostic' } : {}),
      });
      const store = await open(async (file, args, options) => {
        if (armed && args.includes('--show-prefix')) {
          hits++;
          if (fault === 'warning') return { ...await realExec(file, args, options), stderr: 'registration warning' };
          throw original;
        }
        return realExec(file, args, options);
      }, observed);
      const base = await store.readPublished(); await store.begin({ operationId: 'begin', base });
      armed = true; const before = treeFact(root);
      let failure: unknown;
      try { await store.inspectOperation('begin'); } catch (error) { failure = error; }
      expect(failure).toHaveProperty('kind');
      if (fault !== 'warning') expect(causes(failure)).toContain(original);
      expect(hits).toBe(1); expect(syncs).toBe(0); expect(treeFact(root)).toBe(before);
    });
  }

  it('owned查询warning与审计双失败同时保留原因', async () => {
    let armed = false; let hits = 0;
    const auditFailure = new Error('registration audit failed');
    const audit = makeAudit().audit;
    const brokenAudit = new Proxy(audit, { get(object, key) {
      if (key === 'write') return (...args: unknown[]) => {
        if (armed) throw auditFailure;
        return Reflect.apply(object.write, object, args);
      };
      const value = Reflect.get(object, key) as unknown;
      return typeof value === 'function' ? value.bind(object) : value;
    } });
    const store = await open(async (file, args, options) => {
      const result = await realExec(file, args, options);
      if (armed && args.includes('--show-prefix')) { hits++; return { ...result, stderr: 'registration warning' }; }
      return result;
    }, undefined, undefined, brokenAudit);
    const base = await store.readPublished(); const ws = await store.begin({ operationId: 'begin', base });
    armed = true;
    let failure: unknown;
    try { await store.save({ workspaceId: ws.id, operationId: 'save', message: 'save' }); } catch (e) { failure = e; }
    expect(hits).toBe(1); expect(failure).toBeDefined();
    expect(causes(failure)).toContain(auditFailure);
    const diagnostics = path.join(repo(), '.git/version-store/diagnostics');
    const bodies = fs.readdirSync(diagnostics).map(name => fs.readFileSync(path.join(diagnostics, name), 'utf8'));
    expect(bodies.some(body => body.includes('registration warning'))).toBe(true);
    expect(versionGit(repo(), 'for-each-ref', '--format=%(refname)', operationRef('save'))).toBe('');
  });
  it('L: 每次只读检查只读一次目标树和正文，不跨调用缓存', async () => {
    let commands: string[][] = [];
    const store = await open(async (file, args, options) => {
      commands.push([...args]); return realExec(file, args, options);
    });
    const base = await store.readPublished(); const ws = await store.begin({ operationId: 'begin', base });
    for (let repeat = 0; repeat < 2; repeat++) {
      commands = [];
      await expect(store.inspectOperation('begin')).resolves.toMatchObject({ workspaceId: ws.id });
      expect(commands).toHaveLength(7); // 5 creation reads + 1 locator + 1 registration.
      expect(commands.filter(args => args.includes('ls-tree'))).toHaveLength(1);
      expect(commands.filter(args => args.includes('cat-file') && args.includes('blob'))).toHaveLength(1);
      expect(commands.filter(args => args.includes('for-each-ref'))).toHaveLength(1);
    }
    const before = treeFact(root);
    versionGit(repo(), 'update-ref', '-d', `refs/version/workspace-records/${ws.id}`);
    const missing = treeFact(root);
    expect(missing).not.toBe(before);
    await expect(store.inspectOperation('begin')).rejects.toMatchObject({ kind: 'observation_failed',
      message: 'workspace locator publication is incomplete' });
    expect(treeFact(root)).toBe(missing);
  });

  it('L: 定位指向另一个合法创建提交也必须拒绝，不能仅检查资源字段', async () => {
    const store = await open(); const base = await store.readPublished();
    const ws = await store.begin({ operationId: 'first', base });
    await store.begin({ operationId: 'other', base });
    const other = versionGit(repo(), 'rev-parse', operationRef('other'));
    versionGit(repo(), 'update-ref', `refs/version/workspace-records/${ws.id}`, other);
    const before = treeFact(root);
    await expect(store.inspectOperation('first')).rejects.toMatchObject({ kind: 'record_corrupt' });
    expect(treeFact(root)).toBe(before);
  });

});
