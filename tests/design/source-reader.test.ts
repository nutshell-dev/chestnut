import { it, type TestContext } from 'vitest';
import { rmSync } from 'node:fs';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { SourceEntry, SourceReaderIO, SourceLines } from './source-reader.js';
import { createTypeScriptSourceReader } from './source-reader.js';
import { createScopedTempDirSync, untrackTempDir } from '../utils/temp.js';

const root = '/source-root';
const file = (name: string): SourceEntry => ({
  name,
  isFile: () => true,
  isDirectory: () => false,
});
const directory = (name: string): SourceEntry => ({
  name,
  isFile: () => false,
  isDirectory: () => true,
});
const symlink = (name: string): SourceEntry => ({
  name,
  isFile: () => false,
  isDirectory: () => false,
});
const none = new Set<string>();

async function consume(
  read: ReturnType<typeof createTypeScriptSourceReader>,
  exclude: ReadonlySet<string> = none,
): Promise<SourceLines[]> {
  const result: SourceLines[] = [];
  for await (const source of read(exclude)) result.push(source);
  return result;
}

it('lazy, concurrent reuse, nested ordinary ts, non-ts and symlinks excluded', async () => {
  let dirs = 0;
  let reads = 0;
  const io: SourceReaderIO = {
    readdir: async dir => {
      dirs++;
      return dir === root
        ? [directory('nested'), file('root.ts'), file('note.md'), symlink('alias.ts'), symlink('linked-dir')]
        : [file('helper.ts')];
    },
    readFile: async f => {
      reads++;
      return f + '\n';
    },
  };
  const read = createTypeScriptSourceReader(root, io);
  assert.equal(dirs, 0);
  assert.equal(reads, 0);
  const [a, b] = await Promise.all([consume(read), consume(read)]);
  assert.deepEqual(a.map(e => e.relative), [path.join('nested', 'helper.ts'), 'root.ts']);
  assert.deepEqual(a, b);
  assert.equal(dirs, 2);
  assert.equal(reads, 2);
  assert.strictEqual(a[0], b[0]);
  assert.ok(Object.isFrozen(a[0]));
  assert.ok(Object.isFrozen(a[0].lines));
  assert.equal(Reflect.set(a[0].lines, '0', 'changed'), false);
  assert.equal(Reflect.set(a[0], 'relative', 'changed'), false);
});

it('exclusions remain caller-local and happen before read', async () => {
  const seen: string[] = [];
  const error = new Error('excluded unreadable file');
  const io: SourceReaderIO = {
    readdir: async () => [file('allowed.ts'), file('excluded.ts')],
    readFile: async f => {
      seen.push(f);
      if (f.endsWith('excluded.ts')) throw error;
      return 'ok';
    },
  };
  const read = createTypeScriptSourceReader(root, io);
  assert.deepEqual((await consume(read, new Set(['excluded.ts']))).map(x => x.relative), ['allowed.ts']);
  assert.deepEqual(seen, [path.join(root, 'allowed.ts')]);
  await assert.rejects(consume(read), e => e === error);
  await assert.rejects(consume(read), e => e === error);
  assert.equal(seen.length, 2);
  assert.equal((await consume(read, new Set(['excluded.ts']))).length, 1);
});

it('directory failure is reused with original error identity; no empty-success', async () => {
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES', path: root });
  let calls = 0;
  const read = createTypeScriptSourceReader(root, {
    readdir: async () => {
      calls++;
      throw error;
    },
    readFile: async () => {
      throw new Error('must not read');
    },
  });
  await assert.rejects(consume(read), e => e === error);
  await assert.rejects(consume(read), e => e === error);
  assert.equal(calls, 1);
});

it('partial read failure never publishes empty successful content', async () => {
  const error = Object.assign(new Error('read failed'), { code: 'EIO' });
  let reads = 0;
  const read = createTypeScriptSourceReader(root, {
    readdir: async () => [file('a.ts'), file('b.ts')],
    readFile: async f => {
      reads++;
      if (f.endsWith('b.ts')) throw error;
      return 'first\n';
    },
  });
  const a = read(none);
  const first = await a.next();
  assert.equal(first.done, false);
  if (first.done) throw new Error('first item missing');
  assert.equal(first.value.relative, 'a.ts');
  await assert.rejects(a.next(), e => e === error);
  await assert.rejects(consume(read), e => e === error);
  assert.equal(reads, 2);
});

it('synchronous adapter failure is observed and retained', async () => {
  const error = new Error('sync failure');
  let calls = 0;
  const read = createTypeScriptSourceReader(root, {
    readdir: async () => [file('a.ts')],
    readFile: () => {
      calls++;
      throw error;
    },
  });
  await assert.rejects(consume(read), e => e === error);
  await assert.rejects(consume(read), e => e === error);
  assert.equal(calls, 1);
});

it('same reader retains first contents; fresh factory sees changed files and text', async () => {
  let source = 'old';
  let names = [file('a.ts')];
  const io: SourceReaderIO = {
    readdir: async () => names,
    readFile: async () => source,
  };
  const first = createTypeScriptSourceReader(root, io);
  await consume(first);
  source = 'new';
  names = [file('a.ts'), file('b.ts')];
  assert.deepEqual(await consume(first), [{ relative: 'a.ts', lines: ['old'] }]);
  assert.deepEqual(
    (await consume(createTypeScriptSourceReader(root, io))).map(x => x.lines),
    [['new'], ['new']],
  );
});

async function withDiskFixture(
  context: TestContext,
  body: (dir: string) => Promise<void>,
): Promise<void> {
  const { dir, retention } = createScopedTempDirSync('design-source-reader-');
  let removed = false;
  try {
    await body(dir);
    context.signal.throwIfAborted();
    rmSync(dir, { recursive: true, force: true });
    removed = true;
    untrackTempDir(dir);
    retention.complete();
  } catch (primary) {
    try {
      retention.retain({
        code: 'source_reader_fixture_failed',
        error: primary,
        evidence: { removed },
      });
    } catch (recording) {
      throw new AggregateError(
        [primary, recording],
        'Source reader fixture and retention failed',
        { cause: primary },
      );
    }
    throw primary;
  }
}

it('real disk nested ts, CRLF and trailing lines; links excluded; new reader sees changes', async context => {
  await withDiskFixture(context, async dir => {
    await fs.mkdir(path.join(dir, 'nested'));
    await fs.writeFile(path.join(dir, 'a.ts'), 'one\r\ntwo\n');
    await fs.writeFile(path.join(dir, 'nested', 'helper.ts'), 'helper');
    await fs.writeFile(path.join(dir, 'note.txt'), 'ignored');
    await fs.symlink(path.join(dir, 'a.ts'), path.join(dir, 'alias.ts'));
    const read = createTypeScriptSourceReader(dir);
    const data = await consume(read);
    assert.deepEqual(data.map(x => x.relative).sort(), ['a.ts', path.join('nested', 'helper.ts')]);
    assert.deepEqual(data.find(x => x.relative === 'a.ts')?.lines, ['one\r', 'two', '']);
    await fs.writeFile(path.join(dir, 'a.ts'), 'changed');
    await fs.writeFile(path.join(dir, 'new.ts'), 'new');
    assert.deepEqual(await consume(read), data);
    const fresh = await consume(createTypeScriptSourceReader(dir));
    assert.deepEqual(
      fresh.map(x => x.relative).sort(),
      ['a.ts', path.join('nested', 'helper.ts'), 'new.ts'],
    );
    assert.deepEqual(fresh.find(x => x.relative === 'a.ts')?.lines, ['changed']);
  });
});
