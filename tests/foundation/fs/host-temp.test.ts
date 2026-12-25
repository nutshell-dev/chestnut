import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import type { PathGuardError as PathGuardErrorType } from '../../../src/foundation/fs/types.js';
import { cleanupTempDirSync, createTrackedTempDirSync } from '../../utils/temp.js';

type HostTempPrimitives = typeof import('../../../src/foundation/fs/host-temp.js');

const mockTmpdir = vi.hoisted(() => vi.fn<() => string>());
const osState = vi.hoisted(() => ({ realTmpdir: undefined as (() => string) | undefined }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  osState.realTmpdir = actual.tmpdir;
  return {
    ...actual,
    tmpdir: mockTmpdir,
  };
});

describe('host-temp primitives', () => {
  let tempDir: string;
  let getHostTempDirectory: HostTempPrimitives['getHostTempDirectory'];
  let writeHostTempFileSync: HostTempPrimitives['writeHostTempFileSync'];
  let fsyncHostTempFileSync: HostTempPrimitives['fsyncHostTempFileSync'];
  let listHostTempEntriesSync: HostTempPrimitives['listHostTempEntriesSync'];
  let readHostTempFileSync: HostTempPrimitives['readHostTempFileSync'];
  let statHostTempFileSync: HostTempPrimitives['statHostTempFileSync'];
  let deleteHostTempFileSync: HostTempPrimitives['deleteHostTempFileSync'];
  let replaceHostTempFile: HostTempPrimitives['replaceHostTempFile'];
  let PathGuardErrorClass: typeof PathGuardErrorType;

  beforeEach(async () => {
    vi.resetModules();
    mockTmpdir.mockImplementation(() => osState.realTmpdir!());
    tempDir = createTrackedTempDirSync('phase2402-host-temp-');
    mockTmpdir.mockReturnValue(tempDir);
    const primitives = await import('../../../src/foundation/fs/host-temp.js');
    ({ PathGuardError: PathGuardErrorClass } = await import('../../../src/foundation/fs/types.js'));
    ({ getHostTempDirectory, writeHostTempFileSync, fsyncHostTempFileSync,
      listHostTempEntriesSync, readHostTempFileSync, statHostTempFileSync,
      deleteHostTempFileSync, replaceHostTempFile } = primitives);
  });

  afterEach(() => {
    mockTmpdir.mockImplementation(() => osState.realTmpdir!());
    cleanupTempDirSync(path.join(tempDir, '..', 'p2402-guard-probe'));
    cleanupTempDirSync(tempDir);
    mockTmpdir.mockReset();
  });

  describe('getHostTempDirectory', () => {
    it('returns the absolute host temp directory unchanged', () => {
      expect(getHostTempDirectory()).toBe(tempDir);
    });

    it.each(['', path.join('relative', 'tmp')])('rejects empty or relative tmpdir %j', (value) => {
      mockTmpdir.mockReturnValue(value);
      expect(() => getHostTempDirectory()).toThrow('Host temp directory is unavailable');
    });

    it('propagates the original OS exception object', () => {
      const failure = new Error('tmpdir failed');
      mockTmpdir.mockImplementation(() => { throw failure; });
      try {
        getHostTempDirectory();
        expect.unreachable('expected tmpdir failure to propagate');
      } catch (error) {
        expect(error).toBe(failure);
      }
    });

    it('resolves tmpdir dynamically on each call without module-level caching', () => {
      const secondDir = path.join(tempDir, 'nested');
      expect(getHostTempDirectory()).toBe(tempDir);
      mockTmpdir.mockReturnValue(secondDir);
      expect(getHostTempDirectory()).toBe(secondDir);
    });
  });

  describe('path guards', () => {
    const badNames = ['', '.', '..', '../p2402-guard-probe', 'sub/file.tsv', 'sub\\file.tsv', 'a\0b.tsv', path.resolve(path.sep, 'outside-abs.tsv')];

    it.each(badNames)('rejects invalid entry name %j on entry primitives', async (name) => {
      expect(() => writeHostTempFileSync(name, 'x')).toThrow(PathGuardErrorClass);
      expect(() => readHostTempFileSync(name)).toThrow(PathGuardErrorClass);
      expect(() => statHostTempFileSync(name)).toThrow(PathGuardErrorClass);
      expect(() => deleteHostTempFileSync(name)).toThrow(PathGuardErrorClass);
      await expect(replaceHostTempFile(name, 'x')).rejects.toBeInstanceOf(PathGuardErrorClass);
    });

    it('rejects fsync paths outside the host temp root or relative paths', () => {
      expect(() => fsyncHostTempFileSync(path.join(tempDir, '..', 'escape.tsv'))).toThrow(PathGuardErrorClass);
      expect(() => fsyncHostTempFileSync(path.join(tempDir, 'sub', 'nested.tsv'))).toThrow(PathGuardErrorClass);
      expect(() => fsyncHostTempFileSync('relative.tsv')).toThrow(PathGuardErrorClass);
    });
  });

  describe('lifecycle in isolated mocked tmpdir', () => {
    it('supports write -> fsync -> list -> stat -> read -> replace -> delete', async () => {
      const fileName = 'chestnut-audit-fallback-123-456.tsv';
      const writtenPath = writeHostTempFileSync(fileName, 'hello');
      expect(writtenPath).toBe(path.join(tempDir, fileName));

      fsyncHostTempFileSync(writtenPath);
      expect(listHostTempEntriesSync()).toContain(fileName);

      const info = statHostTempFileSync(fileName);
      expect(info.size).toBe(5);
      expect(info.isFile).toBe(true);
      expect(info.isDirectory).toBe(false);
      expect(typeof info.mode).toBe('number');
      expect(info.mtime).toBeInstanceOf(Date);
      expect(info.ctime).toBeInstanceOf(Date);
      expect(readHostTempFileSync(fileName)).toBe('hello');

      await replaceHostTempFile(fileName, 'replaced-content');
      expect(readHostTempFileSync(fileName)).toBe('replaced-content');
      expect(listHostTempEntriesSync()).not.toContain(`${fileName}.next`);

      deleteHostTempFileSync(fileName);
      expect(listHostTempEntriesSync()).not.toContain(fileName);
    });

    it('preserves raw ENOENT errno errors without wrapping', () => {
      try {
        fsyncHostTempFileSync(path.join(tempDir, 'missing.tsv'));
        expect.unreachable('expected missing file fsync to throw');
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
      }
      try {
        readHostTempFileSync('missing.tsv');
        expect.unreachable('expected missing file read to throw');
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
      }
    });
  });
});
