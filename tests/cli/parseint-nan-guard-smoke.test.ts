/**
 * Layer B CLI integration smoke test — Layer B canary.
 * Layer A (parseIntOption validation) is tested by tests/cli/invariants.test.ts.
 *
 * Verifies that the built dist/cli.js boots, Commander parses --limit and
 * dispatches to auditQueryCommand, and a successful execution exits with code 0.
 * The child process owns its I/O budget; Vitest retains independent protection.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ChildProcessLifecycleError,
  type ChildProcessResult,
} from '../utils/child-process.js';
import { withBuiltCliCase } from './fixtures/built-cli-case.js';
import { PROCESS_EXEC_DEFAULT_TIMEOUT_MS } from '../../src/foundation/process-exec/constants.js';

/** Vitest protection budget only; the tested I/O has its own owner. */
const PARSEINT_SMOKE_RUNNER_TIMEOUT_MS = 120_000;
const CLI_ENTRY = path.resolve(process.cwd(), 'dist/cli.js');

// phase 1311 α-1: precondition fail-fast (mirror feedback_flaky_test_zero_tolerance / sister B.r1257 closed by phase 1257)
// phase 371 §5 (review-2026-06-13): augment with diagnostics — reviewer reported
// "CLI_ENTRY missing but dist/cli.js exists" oxymoron, hard to debug without state.
if (!fs.existsSync(CLI_ENTRY)) {
  const distDir = path.dirname(CLI_ENTRY);
  let distEntries: string[] = [];
  let distListErr: string | null = null;
  try {
    distEntries = fs.existsSync(distDir) ? fs.readdirSync(distDir).slice(0, 20) : [];
  } catch (err) {
    distListErr = err instanceof Error ? err.message : String(err);
  }
  throw new Error(
    `[phase1311-α-1] CLI_ENTRY missing: ${CLI_ENTRY}\n` +
    `  cwd:           ${process.cwd()}\n` +
    `  distDir:       ${distDir} (exists=${fs.existsSync(distDir)})\n` +
    `  distEntries:   ${distListErr ?? (distEntries.length > 0 ? distEntries.join(', ') : '(empty)')}\n` +
    `globalSetup at .config/vitest-global-setup.ts should auto-build dist/cli.js. ` +
    `If you see this in CI, the build failed silently — check workflow logs above. ` +
    `worktree-no-dist 根因 sister row B.r1257 closed by phase 1257 commit hook (run pnpm install hook trigger build).`,
  );
}

function recordFailure(root: string, args: string[], result: ChildProcessResult): void {
  const dumpPath = path.join(root, `phase1311-cli-smoke-fail-${process.pid}-${Date.now()}.json`);
  const data = {
    args,
    envKeys: ['CHESTNUT_ROOT'],
    CLI_ENTRY,
    cliEntryExists: fs.existsSync(CLI_ENTRY),
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    cwd: process.cwd(),
    timestamp: new Date().toISOString(),
  };
  console.error('[phase1145-β] CLI subprocess exitCode:', data.exitCode);
  console.error('[phase1145-β] STDOUT (full):\n' + data.stdout);
  console.error('[phase1145-β] STDERR (full):\n' + data.stderr);
  try {
    fs.writeFileSync(dumpPath, JSON.stringify(data, null, 2), { flag: 'wx' });
    console.error('[phase1311-α-2] diagnostic dump written to ' + dumpPath);
  } catch (writeError) {
    const primary = Object.assign(new Error('audit query exited ' + result.status), { result });
    throw new AggregateError([primary, writeError], 'CLI and diagnostic write failed at ' + dumpPath, {
      cause: primary,
    });
  }
}

function prepareRoot(root: string): void {
  fs.mkdirSync(path.join(root, '.chestnut', 'claws', 'test-claw', 'outbox', 'pending'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.chestnut', 'config.yaml'),
    'llm:\n  primary:\n    provider_id: anthropic\n    api_format: anthropic\n    auth_profile: api_key\n    label: main\n    model: claude-sonnet-4-5\n    api_key: ${PARSEINT_TEST_API_KEY}\n',
  );
  // Audit query is observe_only, so this canary does not spawn an outbox watchdog.
  fs.writeFileSync(
    path.join(root, '.chestnut', 'claws', 'test-claw', 'config.yaml'),
    'name: test-claw\npreset: anthropic\n',
  );
  fs.writeFileSync(
    path.join(root, '.chestnut', 'claws', 'test-claw', 'audit.tsv'),
    '2026-07-30T12:00:00.000Z\tseq=1\tsmoke_event\n',
  );
}

describe('CLI smoke - parseInt NaN guard Layer B canary', () => {
  it('audit query --limit 10 → exit 0, no NaN error (Layer B integration canary)',
    context => withBuiltCliCase(context, {
      prefix: 'phase915-smoke-',
      workMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
      commandMs: PROCESS_EXEC_DEFAULT_TIMEOUT_MS,
    }, async (root, run) => {
      prepareRoot(root);
      const args = ['audit', 'query', '-c', 'test-claw', '--limit', '10'];
      const env = {
        ...process.env,
        CHESTNUT_ROOT: root,
        PARSEINT_TEST_API_KEY: 'test',
        DEBUG: '*',
        NODE_OPTIONS: '--trace-warnings',
      };
      const result = await run({ args, env, cwd: process.cwd() }).catch((error: unknown) => {
        const failed = error instanceof ChildProcessLifecycleError ? error.details
          : error instanceof Error && 'result' in error ? error.result as ChildProcessResult : undefined;
        if (failed) {
          try {
            recordFailure(root, args, failed);
          } catch (secondary) {
            throw new AggregateError([error, secondary], 'CLI diagnostics failed', { cause: error });
          }
        }
        throw error;
      });
      if (result.status !== 0) recordFailure(root, args, result);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain('--limit must be a non-negative integer');
    }), PARSEINT_SMOKE_RUNNER_TIMEOUT_MS);
});
