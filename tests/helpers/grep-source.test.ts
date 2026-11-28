import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { grepTypeScript, type SourceGrepResult } from './grep-source.js';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { withCleanupPreservingError } from '../utils/child-process.js';

interface SourceGrepError extends Error {
  args?: readonly string[];
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  rootError?: unknown;
}

function result(overrides: Partial<SourceGrepResult> = {}): SourceGrepResult {
  return {
    status: 0,
    signal: null,
    stdout: 'fixture.ts:1:phase2270_marker\n',
    stderr: '',
    ...overrides,
  };
}

function thrownBy(run: () => unknown): SourceGrepError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as SourceGrepError;
  }
  throw new Error('Expected source grep to throw');
}

async function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = await createTrackedTempDir('phase2270-grep-');
  await withCleanupPreservingError(async () => {
    await run(dir);
  }, () => cleanupTempDir(dir));
}

describe('grepTypeScript', () => {
  it('returns complete TypeScript matches and distinguishes a valid no-match', async () => {
    await withTempDir(dir => {
      const source = path.join(dir, 'fixture.ts');
      writeFileSync(source, 'const phase2270_marker = 1;\n');
      writeFileSync(path.join(dir, 'ignored.md'), 'phase2270_marker\n');

      expect(grepTypeScript('phase2270_marker', [dir])).toEqual([
        `${source}:1:const phase2270_marker = 1;`,
      ]);
      expect(grepTypeScript('absent_phase2270_marker', [dir])).toEqual([]);
    });
  });

  it('validates every root before invoking the runner', async () => {
    await withTempDir(dir => {
      const source = path.join(dir, 'fixture.ts');
      const missing = path.join(dir, 'missing');
      writeFileSync(source, 'export {};\n');
      const run = vi.fn();

      expect(() => grepTypeScript('x', [], run)).toThrow('source grep requires non-empty roots');
      expect(() => grepTypeScript('x', [''], run)).toThrow('source grep requires non-empty roots');
      expect(run).not.toHaveBeenCalled();

      const missingError = thrownBy(() => grepTypeScript('x', [dir, missing], run));
      expect(missingError).toMatchObject({ code: 'ENOENT', path: missing });
      expect(run).not.toHaveBeenCalled();
      expect(() => grepTypeScript('x', [source], run)).toThrow('root must be a directory');
      expect(run).not.toHaveBeenCalled();
    });
  });

  it('rejects an invalid ERE with status and stderr evidence', async () => {
    await withTempDir(dir => {
      const error = thrownBy(() => grepTypeScript('(', [dir]));
      expect(error.status).toBe(2);
      expect(error.stderr).toMatch(/\S/);
      expect(error.args).toEqual(expect.arrayContaining(['--', '(']));
    });
  });

  it('preserves roots containing spaces as single argv entries', async () => {
    await withTempDir(dir => {
      const spaced = path.join(dir, 'path with space');
      const source = path.join(spaced, 'fixture.ts');
      mkdirSync(spaced);
      writeFileSync(source, 'phase2270_marker\n');

      expect(grepTypeScript('phase2270_marker', [spaced])).toEqual([
        `${source}:1:phase2270_marker`,
      ]);
    });
  });

  it('retains real partial stdout and stderr when grep fails', async () => {
    await withTempDir(dir => {
      writeFileSync(path.join(dir, 'fixture.ts'), 'phase2270_marker\n');
      const missing = path.join(dir, 'missing.ts');
      const error = thrownBy(() => grepTypeScript('phase2270_marker', [dir], args =>
        spawnSync('grep', [...args, missing], { encoding: 'utf8' })));

      expect(error.status).toBe(2);
      expect(error.stdout).toContain('phase2270_marker');
      expect(error.stderr).toContain(missing);
    });
  });

  it('preserves a process launch error as the original cause', async () => {
    await withTempDir(dir => {
      const cause = Object.assign(new Error('controlled launch failure'), { code: 'ENOENT' });
      const error = thrownBy(() => grepTypeScript('x', [dir], () => result({
        status: null,
        stdout: '',
        error: cause,
      })));

      expect(error.cause).toBe(cause);
      expect(error.status).toBeNull();
      expect(error.stdout).toBe('');
      expect(error.args).toEqual(expect.arrayContaining([dir]));
    });
  });

  it('rejects termination by signal and retains the signal', async () => {
    await withTempDir(dir => {
      const error = thrownBy(() => grepTypeScript('x', [dir], () => result({
        status: null,
        signal: 'SIGTERM',
        stdout: '',
      })));
      expect(error.signal).toBe('SIGTERM');
      expect(error.status).toBeNull();
    });
  });

  it('rejects status zero with diagnostic stderr and retains both output streams', async () => {
    await withTempDir(dir => {
      const error = thrownBy(() => grepTypeScript('x', [dir], () => result({
        stderr: 'controlled warning',
      })));
      expect(error.stdout).toContain('phase2270_marker');
      expect(error.stderr).toBe('controlled warning');
    });
  });

  it.each([
    { status: 1, stdout: 'partial.ts:1:phase2270_marker\n' },
    { status: 0, stdout: '' },
  ])('rejects contradictory status $status and stdout results', async ({ status, stdout }) => {
    await withTempDir(dir => {
      const error = thrownBy(() => grepTypeScript('x', [dir], () => result({ status, stdout })));
      expect(error.status).toBe(status);
      expect(error.stdout).toBe(stdout);
    });
  });

  it('propagates a runner exception without wrapping it', async () => {
    await withTempDir(dir => {
      const cause = new Error('controlled runner failure');
      const error = thrownBy(() => grepTypeScript('x', [dir], () => {
        throw cause;
      }));
      expect(error).toBe(cause);
    });
  });

  it('retains output overflow cause and partial stdout', async () => {
    await withTempDir(dir => {
      const cause = Object.assign(new Error('controlled output overflow'), { code: 'ENOBUFS' });
      const error = thrownBy(() => grepTypeScript('x', [dir], () => result({
        status: null,
        stdout: 'partial output',
        error: cause,
      })));
      expect(error.cause).toBe(cause);
      expect(error.stdout).toBe('partial output');
    });
  });

  it('rejects a root that disappears during a real grep', async () => {
    await withTempDir(dir => {
      const root = path.join(dir, 'moving');
      mkdirSync(root);
      const error = thrownBy(() => grepTypeScript('x', [root], args => {
        renameSync(root, `${root}-old`);
        return spawnSync('grep', args, { encoding: 'utf8' });
      }));

      expect(error.rootError).toMatchObject({ code: 'ENOENT', path: root });
      expect(error.cause).toBe(error.rootError);
    });
  });

  it('rejects a root replaced by a different directory during a real grep', async () => {
    await withTempDir(dir => {
      const root = path.join(dir, 'replacement');
      mkdirSync(root);
      const error = thrownBy(() => grepTypeScript('x', [root], args => {
        renameSync(root, `${root}-old`);
        mkdirSync(root);
        return spawnSync('grep', args, { encoding: 'utf8' });
      }));

      expect(error.rootError).toBeInstanceOf(Error);
      expect((error.rootError as Error).message).toContain('root changed during scan');
      expect(error.cause).toBe(error.rootError);
    });
  });

  it('retains both process and root errors, with the process error as cause', async () => {
    await withTempDir(dir => {
      const root = path.join(dir, 'dual');
      const processError = Object.assign(new Error('controlled process failure'), { code: 'EIO' });
      mkdirSync(root);
      const error = thrownBy(() => grepTypeScript('x', [root], () => {
        renameSync(root, `${root}-old`);
        return result({ status: null, stdout: '', error: processError });
      }));

      expect(error.cause).toBe(processError);
      expect(error.rootError).toMatchObject({ code: 'ENOENT', path: root });
      expect(error.rootError).not.toBe(processError);
    });
  });
});
