import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = fileURLToPath(new URL('../../../src', import.meta.url));

function listTsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listTsFiles(fullPath);
    return entry.isFile() && entry.name.endsWith('.ts') ? [fullPath] : [];
  });
}

function relative(file: string): string {
  return path.relative(SRC_ROOT, file).split(path.sep).join('/');
}

const productionFiles = listTsFiles(SRC_ROOT);
const syncOwners = new Set([
  'foundation/process-exec/find-by-pattern.ts',
  'foundation/process-manager/find.ts',
  'foundation/process-manager/manager.ts',
]);
// Phase 2280 B06: CLI stop no longer enumerates processes; only the status
// forum still uses a synchronous process-list read.
const cliSyncAllowlist = [
  'core/status-service/forum-aggregators.ts',
];

describe('Phase 2146 B8 process-list synchronization boundary', () => {
  it('daemon/Motion/Watchdog/PM and all other production files have no legacy synchronous API hits', () => {
    // Split the retired names so this guard does not itself become a source-scan hit.
    const legacyNames = [
      ['find', 'Processes'].join(''),
      ['find', 'ProcessesDetailed'].join(''),
      ['find', 'ByPattern'].join(''),
      ['find', 'ByLiteralPattern'].join(''),
    ];
    const offenders = productionFiles.filter((file) => {
      // ProcessExec owns the backend-neutral async contract with a similar name;
      // this guard targets legacy consumers outside that L1 implementation.
      if (relative(file).startsWith('foundation/process-exec/')) return false;
      const source = readFileSync(file, 'utf8');
      return legacyNames.some((name) => new RegExp(`\\b${name}\\b`).test(source));
    }).map(relative);

    expect(offenders).toEqual([]);
  });

  it('limits every synchronous process-list consumer to CLI stop and status forum', () => {
    const syncCall = /\b(?:findProcessesSyncForCli|findByPatternSyncForCli|findByLiteralPatternSyncForCli)\s*\(/;
    const consumers = productionFiles.filter((file) => {
      if (syncOwners.has(relative(file))) return false;
      return syncCall.test(readFileSync(file, 'utf8'));
    }).map(relative).sort();

    expect(consumers).toEqual(cliSyncAllowlist);
  });

  it('keeps Watchdog disposition on owner records without synchronous enumeration', () => {
    // Read-only inspection may still await the async facade; disposition itself
    // never enumerates host processes (phase 2280 B08).
    const sweep = readFileSync(path.join(SRC_ROOT, 'watchdog/orphan-sweep.ts'), 'utf8');
    expect(sweep).toContain('findProcessesAsync(');
    expect(sweep).not.toMatch(/\bfindProcessesSyncForCli\s*\(/);

    const control = readFileSync(path.join(SRC_ROOT, 'watchdog/watchdog-control.ts'), 'utf8');
    expect(control).not.toMatch(/\bfindProcesses(?:Async|Sync|SyncForCli)?\s*\(/);
  });
});
