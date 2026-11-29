import fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeProcessRefCaptureForTest } from '../helpers/process-ref-inspector.js';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/process-evidence.js';
import type { WatchdogProcessDeps } from '../../src/watchdog/types.js';
import { inspectWatchdogRuntimeAuthority } from '../../src/watchdog/process-capabilities.js';
import { createTrackedTempDirSync, untrackTempDir } from '../utils/temp.js';

const ATTEMPT_ID = 'attempt-runtime';
const OWNER_TOKEN = 'token-runtime';
const PID = 8801;

let tempDir: string | undefined;
let nodeFs: NodeFileSystem;

function ownerRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const captured = makeProcessRefCaptureForTest(PID, 'Tue Nov 10 13:27:59 2026');
  return {
    schema_version: 2,
    attempt_id: ATTEMPT_ID,
    owner_token: OWNER_TOKEN,
    pid: PID,
    workspace_root: path.dirname(tempDir!),
    created_at: '2026-11-29T00:00:00.000Z',
    process_ref: captured.value,
    ...overrides,
  };
}

function writeActiveOwner(record: Record<string, unknown>): void {
  const dir = path.join(tempDir!, 'watchdog', 'active');
  nodeFs.ensureDirSync(dir);
  nodeFs.writeAtomicSync(path.join(dir, 'owner.json'), JSON.stringify(record));
}

function depsWithProbe(kind: 'alive' | 'gone' | 'unknown'): WatchdogProcessDeps {
  const evidence = encodeProcessEvidence(Date.now(), [{ operation: 'test', outcome: kind }]);
  return {
    inspectProcessRef: vi.fn(() => kind === 'alive'
      ? { kind: 'alive' as const, evidence }
      : kind === 'gone'
        ? { kind: 'gone' as const, reason: 'absent' as const, evidence }
        : { kind: 'unknown' as const, reason: 'query_failed' as const, evidence }),
  };
}

function authority(deps: WatchdogProcessDeps = depsWithProbe('alive')) {
  return inspectWatchdogRuntimeAuthority(
    nodeFs,
    { attemptId: ATTEMPT_ID, ownerToken: OWNER_TOKEN, pid: PID },
    deps,
  );
}

beforeEach(() => {
  tempDir = createTrackedTempDirSync('watchdog-runtime-authority-');
  nodeFs = new NodeFileSystem({ baseDir: tempDir });
  fs.mkdirSync(path.join(tempDir, 'watchdog'), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (tempDir !== undefined) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    untrackTempDir(tempDir);
  }
  tempDir = undefined;
});

describe('phase 2280 C03: watchdog runtime authority', () => {
  it('reports owned only while the exact active generation is alive', () => {
    writeActiveOwner(ownerRecord());
    expect(authority()).toMatchObject({ kind: 'owned' });
  });

  it('loses authority when a newer active generation supersedes this process', () => {
    writeActiveOwner(ownerRecord({ attempt_id: 'newer-attempt', owner_token: 'newer-token' }));
    expect(authority()).toMatchObject({ kind: 'lost', reason: 'superseded' });
  });

  it('reports retired or absent authority when the active slot no longer names it', () => {
    expect(authority()).toMatchObject({ kind: 'lost', reason: 'absent' });

    const retiredDir = path.join(tempDir!, 'watchdog', 'retired', OWNER_TOKEN);
    fs.mkdirSync(retiredDir, { recursive: true });
    expect(authority()).toMatchObject({ kind: 'lost', reason: 'retired' });
  });

  it('keeps malformed and unverified state explicit instead of healthy', () => {
    const activeDir = path.join(tempDir!, 'watchdog', 'active');
    nodeFs.ensureDirSync(activeDir);
    nodeFs.writeAtomicSync(path.join(activeDir, 'owner.json'), '{broken');
    expect(authority()).toMatchObject({ kind: 'unknown', reason: 'active_malformed' });

    writeActiveOwner(ownerRecord());
    expect(authority(depsWithProbe('gone'))).toMatchObject({
      kind: 'lost',
      reason: 'absent',
    });
    expect(authority(depsWithProbe('unknown'))).toMatchObject({
      kind: 'unknown',
      reason: 'query_failed',
    });
  });

  it('is checked before the first supervision side effect in the loop', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src', 'watchdog', 'watchdog.ts'),
      'utf8',
    );
    const authorityIdx = source.indexOf('inspectWatchdogRuntimeAuthority(');
    const checkEventIdx = source.indexOf('WATCHDOG_AUDIT_EVENTS.WATCHDOG_CHECK');
    const saveIdx = source.indexOf('saveWatchdogState(fsFactory);', authorityIdx);
    expect(authorityIdx).toBeGreaterThan(-1);
    expect(checkEventIdx).toBeGreaterThan(authorityIdx);
    expect(saveIdx).toBeGreaterThan(authorityIdx);
  });
});
