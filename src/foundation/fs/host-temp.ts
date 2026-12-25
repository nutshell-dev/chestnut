/**
 * @module L1.FileSystem
 * Host temporary directory primitives (absolute OS tmpdir scope, single-level entry guard).
 */

import * as nodeFs from 'node:fs';
import * as nodeFsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PathGuardError, type StatInfo } from './types.js';

export function getHostTempDirectory(): string {
  const dir = tmpdir();
  if (!dir || !path.isAbsolute(dir)) {
    throw new Error('Host temp directory is unavailable');
  }
  return dir;
}

function resolveHostTempEntry(fileName: string): string {
  if (
    !fileName
    || fileName === '.'
    || fileName === '..'
    || fileName.includes('/')
    || fileName.includes('\\')
    || fileName.includes('\0')
    || path.basename(fileName) !== fileName
  ) {
    throw new PathGuardError('Host temp entry must be a single file name', fileName);
  }
  return path.join(getHostTempDirectory(), fileName);
}

function assertHostTempFilePath(filePath: string): string {
  if (
    !path.isAbsolute(filePath)
    || path.dirname(path.resolve(filePath)) !== path.resolve(getHostTempDirectory())
  ) {
    throw new PathGuardError('Path is outside host temp directory root', filePath);
  }
  return filePath;
}

export function writeHostTempFileSync(fileName: string, content: string): string {
  const filePath = resolveHostTempEntry(fileName);
  nodeFs.writeFileSync(filePath, content);
  return filePath;
}

export function fsyncHostTempFileSync(filePath: string): void {
  const checked = assertHostTempFilePath(filePath);
  const fd = nodeFs.openSync(checked, 'r+');
  try {
    nodeFs.fsyncSync(fd);
  } finally {
    nodeFs.closeSync(fd);
  }
}

export function listHostTempEntriesSync(): readonly string[] {
  return nodeFs.readdirSync(getHostTempDirectory());
}

export function readHostTempFileSync(fileName: string): string {
  return nodeFs.readFileSync(resolveHostTempEntry(fileName), 'utf8');
}

export function statHostTempFileSync(fileName: string): StatInfo {
  const stats = nodeFs.statSync(resolveHostTempEntry(fileName));
  return {
    size: stats.size,
    mtime: stats.mtime,
    ctime: stats.ctime,
    isFile: stats.isFile(),
    isDirectory: stats.isDirectory(),
    mode: stats.mode,
  };
}

export function deleteHostTempFileSync(fileName: string): void {
  nodeFs.unlinkSync(resolveHostTempEntry(fileName));
}

export async function replaceHostTempFile(fileName: string, content: string): Promise<void> {
  const target = resolveHostTempEntry(fileName);
  const next = `${target}.next`;
  await nodeFsPromises.writeFile(next, content);
  try {
    const fd = nodeFs.openSync(next, 'r+');
    try { nodeFs.fsyncSync(fd); } finally { nodeFs.closeSync(fd); }
  } catch {
    // silent: best-effort fsync — host fsync limits must not abort the atomic rename
  }
  nodeFs.renameSync(next, target);
}
