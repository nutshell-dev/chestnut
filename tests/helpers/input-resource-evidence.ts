import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { cleanupTempDir, createScopedTempDirSync } from '../utils/temp.js';
import { getRunRoot } from '../utils/run-root.js';

interface EvidenceCase {
  id: string;
  caseName: string;
  expected: unknown;
}

interface EvidenceFile {
  relativePath: string;
  sha256: string;
  bytes: number;
}

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function filesUnder(root: string): EvidenceFile[] {
  const files: EvidenceFile[] = [];
  const visit = (relative: string): void => {
    const entries = readdirSync(path.join(root, relative), { withFileTypes: true });
    for (const entry of entries) {
      const child = relative ? path.join(relative, entry.name) : entry.name;
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile()) {
        const absolute = path.join(root, child);
        files.push({ relativePath: child, sha256: sha256(absolute), bytes: statSync(absolute).size });
      }
    }
  };
  visit('');
  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

/** Run a synthetic disk case; retain a verified copy on failure or explicit export. */
export async function withInputResourceEvidence<T>(
  options: EvidenceCase,
  body: (dir: string) => Promise<T>,
): Promise<{ value?: T; manifestPath?: string; directory?: string }> {
  const { dir, retention } = createScopedTempDirSync(`phase2326-${options.id.toLowerCase()}-`);
  const commandId = process.env.CHESTNUT_TEST_PHASE2326_COMMAND_ID ?? 'direct';
  let value: T | undefined;
  let result = 'passed';
  let actual: unknown;
  let failure: unknown;
  try {
    value = await body(dir);
    actual = value;
  } catch (error) {
    result = 'failed';
    actual = { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
    failure = error;
  }

  const explicitArtifactRoot = process.env.CHESTNUT_TEST_PHASE2326_ARTIFACT_DIR;
  if (failure === undefined && !explicitArtifactRoot) {
    retention.complete();
    await cleanupTempDir(dir);
    return { value };
  }
  const artifactRoot = explicitArtifactRoot ?? path.join(getRunRoot() as string, 'phase2326-evidence');
  const target = path.join(
    artifactRoot, options.id,
    `${commandId}-${options.caseName.replace(/[^A-Za-z0-9_.-]/gu, '-')}-${randomUUID()}`,
  );

  try {
    mkdirSync(target, { recursive: true });
    cpSync(dir, target, { recursive: true });
    const sourceFiles = filesUnder(dir);
    for (const file of sourceFiles) {
      const copied = path.join(target, file.relativePath);
      if (sha256(copied) !== file.sha256 || statSync(copied).size !== file.bytes) {
        throw new Error(`Evidence copy verification failed: ${file.relativePath}`);
      }
    }
    const manifest = {
      schema: 1,
      sourceHead: process.env.CHESTNUT_TEST_PHASE2326_SOURCE_HEAD ?? 'unidentified',
      commandId,
      caseName: options.caseName,
      result,
      expected: options.expected,
      actual,
      sourceDirectory: dir,
      files: sourceFiles,
    };
    const manifestPath = path.join(target, 'manifest.json');
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    retention.complete();
    await cleanupTempDir(dir);
    if (failure !== undefined) throw failure;
    return { value, manifestPath, directory: target };
  } catch (error) {
    if (error === failure) throw error;
    retention.retain({
      code: 'phase2326_evidence_delivery_failed',
      error,
      evidence: { target, originalFailure: failure },
    });
    throw error;
  }
}
