/** Zero-source-write access to ready format-1/2/3 VersionStore repositories. */
import * as path from 'path';
import { isFileNotFound, NodeFileSystem, type StatInfo } from '../fs/index.js';
import { exec as defaultExec } from '../process-exec/index.js';
import { openGitVersionStoreArchive } from './version-store.js';
import {
  VersionStoreError,
  type ArchiveOptions,
  type VersionStoreArchive,
} from './version-types.js';

function invalidArchiveArgument(message: string, cause?: unknown): VersionStoreError {
  return new VersionStoreError('invalid_argument', message, {
    cause,
    context: { stage: 'validate', evidence: [], commit: { kind: 'not_applied' } },
  });
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Resolve the destination through its longest existing ancestor, including symlink aliases. */
async function physicalDestination(hostFs: NodeFileSystem, destination: string): Promise<string> {
  const missing: string[] = [];
  let current = destination;
  while (true) {
    try {
      const existing = await hostFs.realpath(current);
      return path.join(existing, ...missing.reverse());
    } catch (cause) {
      if (!isFileNotFound(cause)) throw cause;
      const parent = path.dirname(current);
      if (parent === current) throw cause;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Open a read-only facade without entering createVersionStore's resume/upgrade path.
 * The caller owns scratchDir; it must exist and must resolve outside the source root.
 */
export async function openVersionStoreArchive(options: ArchiveOptions): Promise<VersionStoreArchive> {
  if (!path.isAbsolute(options.repositoryDir)) {
    throw invalidArchiveArgument(`repositoryDir must be absolute: ${options.repositoryDir}`);
  }
  if (!path.isAbsolute(options.scratchDir)) {
    throw invalidArchiveArgument(`scratchDir must be absolute: ${options.scratchDir}`);
  }
  if (options.originalRepositoryDir !== undefined &&
    (!path.isAbsolute(options.originalRepositoryDir) ||
      path.normalize(options.originalRepositoryDir) !== options.originalRepositoryDir)) {
    throw invalidArchiveArgument('originalRepositoryDir must be an absolute normalized path');
  }
  const repositoryDir = path.resolve(options.repositoryDir);
  const scratchDir = path.resolve(options.scratchDir);
  if (isInside(repositoryDir, scratchDir)) {
    throw invalidArchiveArgument('scratchDir must not be inside the repository directory');
  }

  const scratchFs = new NodeFileSystem({ baseDir: scratchDir });
  let stat: StatInfo;
  try {
    stat = await scratchFs.stat('.');
  } catch (cause) {
    throw invalidArchiveArgument(`scratchDir must already exist: ${scratchDir}`, cause);
  }
  if (!stat.isDirectory) throw invalidArchiveArgument(`scratchDir must be a directory: ${scratchDir}`);
  let realScratchDir: string;
  try {
    realScratchDir = await scratchFs.realpath('.');
  } catch (cause) {
    throw invalidArchiveArgument(`failed to resolve scratchDir: ${scratchDir}`, cause);
  }
  if (isInside(repositoryDir, realScratchDir)) {
    throw invalidArchiveArgument('scratchDir must resolve outside the repository directory');
  }

  const hostFs = new NodeFileSystem({ baseDir: path.parse(repositoryDir).root });
  const assertExportDestination = async (destination: string): Promise<void> => {
    try {
      const [realRepositoryDir, resolvedDestination] = await Promise.all([
        options.fs.realpath('.'),
        physicalDestination(hostFs, destination),
      ]);
      if (isInside(repositoryDir, resolvedDestination) || isInside(realRepositoryDir, resolvedDestination)) {
        throw invalidArchiveArgument('destination must resolve outside the repository directory');
      }
    } catch (cause) {
      if (cause instanceof VersionStoreError) throw cause;
      throw invalidArchiveArgument(`failed to resolve export destination: ${destination}`, cause);
    }
  };
  return openGitVersionStoreArchive(
    { ...options, scratchDir: realScratchDir }, scratchFs, defaultExec, assertExportDestination,
  );
}
