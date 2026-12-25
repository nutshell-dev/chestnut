import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostPath, posixPath } from '../../../src/foundation/fs/index.js';

describe('hostPath and posixPath contract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('public surface', () => {
    it('exposes only the frozen hostPath primitive keys', () => {
      expect(Object.keys(hostPath).sort()).toEqual([
        'basename',
        'dirname',
        'isAbsolute',
        'isWithin',
        'join',
        'normalize',
        'relative',
        'resolveFrom',
        'root',
        'splitSegments',
        'toPortableRelative',
      ]);
      expect(Object.isFrozen(hostPath)).toBe(true);
    });

    it('exposes only the frozen posixPath primitive keys', () => {
      expect(Object.keys(posixPath).sort()).toEqual([
        'basename',
        'dirname',
        'isAbsolute',
        'join',
        'normalize',
      ]);
      expect(Object.isFrozen(posixPath)).toBe(true);
    });
  });

  describe('hostPath.resolveFrom', () => {
    it.each(['', '.', 'relative/dir', '../parent'])('rejects non-absolute baseDir %j with RangeError', (baseDir) => {
      expect(() => hostPath.resolveFrom(baseDir, 'c')).toThrow(RangeError);
    });

    it('resolves relative segments against an absolute baseDir', () => {
      expect(hostPath.resolveFrom('/a/b', 'c/d')).toBe('/a/b/c/d');
      expect(hostPath.resolveFrom('/a/b', '../e')).toBe('/a/e');
      expect(hostPath.resolveFrom('/a/b')).toBe('/a/b');
    });

    it('never reads process.cwd() in explicit-base and virtual-base operations', () => {
      const cwdSpy = vi.spyOn(process, 'cwd');
      expect(hostPath.resolveFrom('/a/b', 'c', '../d')).toBe('/a/b/d');
      expect(hostPath.isWithin('/a/b', '/a/b/c')).toBe(true);
      expect(hostPath.isWithin('a/b', 'a/b/c')).toBe(true);
      expect(hostPath.toPortableRelative('a/b', 'a/b/c')).toBe('c');
      expect(cwdSpy).toHaveBeenCalledTimes(0);
    });
  });

  describe('hostPath.isWithin', () => {
    it.each([
      ['/a/b', '/a/b'],
      ['/a/b/', '/a/b'],
      ['/a/b', '/a/b/'],
      ['/a/b', '/a/b/c/d'],
      ['/', '/a/b'],
      ['/', '/'],
      ['/a/b', '/a/b/..foo'],
      ['a/b', 'a/b/..foo'],
      ['.', 'a/b'],
      ['a/b', 'a/b/c'],
    ])('returns true for root %j and target %j', (rootDir, targetPath) => {
      expect(hostPath.isWithin(rootDir, targetPath)).toBe(true);
    });

    it.each([
      ['/a/b', '/a/bc'],
      ['a/b', 'a/bc'],
      ['/a/b', '/a/b/../c'],
      ['/a/b', '/a'],
      ['.', '../x'],
      ['/a/b', 'a/b'],
      ['a/b', '/a/b'],
    ])('returns false for root %j and target %j', (rootDir, targetPath) => {
      expect(hostPath.isWithin(rootDir, targetPath)).toBe(false);
    });
  });

  describe('hostPath basic and helper primitives', () => {
    it('supports join, dirname, basename, relative, normalize, isAbsolute and root', () => {
      expect(hostPath.join('/a', 'b', 'c.txt')).toBe('/a/b/c.txt');
      expect(hostPath.dirname('/a/b/c.txt')).toBe('/a/b');
      expect(hostPath.basename('/a/b/c.txt', '.txt')).toBe('c');
      expect(hostPath.relative('/a/b', '/a/c/d')).toBe('../c/d');
      expect(hostPath.normalize('/a//b/../c')).toBe('/a/c');
      expect(hostPath.isAbsolute('/a/b')).toBe(true);
      expect(hostPath.isAbsolute('a/b')).toBe(false);
      expect(hostPath.root('/a/b')).toBe('/');
      expect(hostPath.root('relative/a')).toBe('');
    });

    it('splits non-empty host segments', () => {
      expect(hostPath.splitSegments('/a/b/c/')).toEqual(['a', 'b', 'c']);
      expect(hostPath.splitSegments('')).toEqual([]);
    });

    it('computes portable relative paths and rejects escapes or mixed absoluteness', () => {
      expect(hostPath.toPortableRelative('/a/b', '/a/b/c/d')).toBe('c/d');
      expect(hostPath.toPortableRelative('a/b', 'a/b/c')).toBe('c');
      expect(hostPath.toPortableRelative('/a/b', '/a/b')).toBe('');
      expect(hostPath.toPortableRelative('a/b', 'a/b')).toBe('');
      expect(hostPath.toPortableRelative('/a/b', '/a/c')).toBeNull();
      expect(hostPath.toPortableRelative('a/b', '../c')).toBeNull();
      expect(hostPath.toPortableRelative('a/b', 'a/b/../../c')).toBeNull();
      expect(hostPath.toPortableRelative('/a/b', 'a/b')).toBeNull();
      expect(hostPath.toPortableRelative('a/b', '/a/b')).toBeNull();
    });
  });

  describe('posixPath primitives', () => {
    it('performs pure slash logical path operations', () => {
      expect(posixPath.join('tasks', 'sub/a', '../b.json')).toBe('tasks/sub/b.json');
      expect(posixPath.dirname('tasks/a.json')).toBe('tasks');
      expect(posixPath.dirname('a.json')).toBe('.');
      expect(posixPath.basename('tasks/a.json', '.json')).toBe('a');
      expect(posixPath.normalize('a//b/../c')).toBe('a/c');
      expect(posixPath.isAbsolute('/a')).toBe(true);
      expect(posixPath.isAbsolute('a/b')).toBe(false);
    });
  });
});
