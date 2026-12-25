/** @module L1.FileSystem */
import * as path from 'node:path';

export interface PosixPathPrimitives {
  readonly join: (...segments: string[]) => string;
  readonly dirname: (p: string) => string;
  readonly basename: (p: string, suffix?: string) => string;
  readonly normalize: (p: string) => string;
  readonly isAbsolute: (p: string) => boolean;
}

export const posixPath: PosixPathPrimitives = Object.freeze({
  join: (...segments: string[]): string => path.posix.join(...segments),
  dirname: (p: string): string => path.posix.dirname(p),
  basename: (p: string, suffix?: string): string => path.posix.basename(p, suffix),
  normalize: (p: string): string => path.posix.normalize(p),
  isAbsolute: (p: string): boolean => path.posix.isAbsolute(p),
});
