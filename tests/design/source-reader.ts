import { promises as fs } from 'node:fs';
import * as path from 'node:path';

export interface SourceEntry {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

export interface SourceReaderIO {
  readdir(directory: string): Promise<readonly SourceEntry[]>;
  readFile(file: string): Promise<string>;
}

export interface SourceLines {
  readonly relative: string;
  readonly lines: readonly string[];
}

const diskIO: SourceReaderIO = {
  readdir: directory => fs.readdir(directory, { withFileTypes: true }),
  readFile: file => fs.readFile(file, 'utf8'),
};

/** Each factory owns one suite's lazy directory/file reads; no global cache. */
export function createTypeScriptSourceReader(root: string, io: SourceReaderIO = diskIO) {
  let files: Promise<readonly string[]> | undefined;
  const contents = new Map<string, Promise<SourceLines>>();

  async function collect(directory: string, output: string[]): Promise<void> {
    for (const entry of await io.readdir(directory)) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await collect(file, output);
      else if (entry.isFile() && entry.name.endsWith('.ts')) output.push(file);
    }
  }

  return async function* readSources(excluded: ReadonlySet<string>): AsyncGenerator<SourceLines> {
    files ??= (async () => {
      const result: string[] = [];
      await collect(root, result);
      return Object.freeze(result);
    })();
    for (const file of await files) {
      const relative = path.relative(root, file);
      if (excluded.has(relative)) continue;
      let pending = contents.get(file);
      if (pending === undefined) {
        pending = Promise.resolve().then(async () => Object.freeze({
          relative,
          lines: Object.freeze((await io.readFile(file)).split('\n')),
        }));
        contents.set(file, pending);
      }
      yield await pending;
    }
  };
}
