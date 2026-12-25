/** @module L1.FileSystem */
import * as path from 'node:path';

const VIRTUAL_REL_BASE = path.join(path.parse(path.resolve('/')).root, '__chestnut_virtual_base__');

function computeRelative(from: string, to: string): string {
  return path.relative(
    path.resolve(VIRTUAL_REL_BASE, from),
    path.resolve(VIRTUAL_REL_BASE, to),
  );
}

export interface HostPathPrimitives {
  readonly join: (...segments: string[]) => string;
  readonly dirname: (p: string) => string;
  readonly basename: (p: string, suffix?: string) => string;
  readonly relative: (from: string, to: string) => string;
  readonly normalize: (p: string) => string;
  readonly isAbsolute: (p: string) => boolean;
  readonly root: (p: string) => string;
  readonly resolveFrom: (baseDir: string, ...segments: string[]) => string;
  readonly isWithin: (rootDir: string, targetPath: string) => boolean;
  readonly splitSegments: (p: string) => string[];
  readonly toPortableRelative: (from: string, to: string) => string | null;
}

export const hostPath: HostPathPrimitives = Object.freeze({
  join: (...segments: string[]): string => path.join(...segments),
  dirname: (p: string): string => path.dirname(p),
  basename: (p: string, suffix?: string): string => path.basename(p, suffix),
  relative: (from: string, to: string): string => path.relative(from, to),
  normalize: (p: string): string => path.normalize(p),
  isAbsolute: (p: string): boolean => path.isAbsolute(p),
  root: (p: string): string => path.parse(p).root,
  resolveFrom: (baseDir: string, ...segments: string[]): string => {
    if (!path.isAbsolute(baseDir)) {
      throw new RangeError(`baseDir must be an absolute host path, got ${JSON.stringify(baseDir)}`);
    }
    return path.resolve(baseDir, ...segments);
  },
  isWithin: (rootDir: string, targetPath: string): boolean => {
    const rootAbs = path.isAbsolute(rootDir);
    const targetAbs = path.isAbsolute(targetPath);
    if (rootAbs !== targetAbs) return false;
    const rel = rootAbs
      ? path.relative(rootDir, targetPath)
      : computeRelative(rootDir, targetPath);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  },
  splitSegments: (p: string): string[] => p.split(path.sep).filter((segment) => segment.length > 0),
  toPortableRelative: (from: string, to: string): string | null => {
    if (path.isAbsolute(from) !== path.isAbsolute(to)) return null;
    const rel = path.isAbsolute(from)
      ? path.relative(from, to)
      : computeRelative(from, to);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return rel === '' ? '' : rel.split(path.sep).join(path.posix.sep);
  },
});
