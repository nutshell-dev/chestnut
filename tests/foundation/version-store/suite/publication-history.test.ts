import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createRepositoryFixture,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import {
  beginEdit,
  createVersionLineage,
  publishCandidate,
  writeFiles,
} from './helpers/workspace-fixture.js';
import { exec as processExec } from '../../../../src/foundation/process-exec/index.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

const REAL_EXEC = processExec;

function historyWarningExec(): { execute: typeof REAL_EXEC; faultHit: () => boolean } {
  let hits = 0;
  const execute = (async (file: string, args: string[], options: unknown) => {
    const result = await REAL_EXEC(file as 'git', args, options as never);
    if (file === 'git' && args.includes('log')) {
      hits++;
      return { ...result, stderr: `${result.stderr ?? ''}warning: injected history diagnostic\n` };
    }
    return result;
  }) as typeof REAL_EXEC;
  return { execute, faultHit: () => hits === 1 };
}

describe('PUBLICATION-HISTORY', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  let fixture: RepositoryFixture;

  beforeEach(async () => {
    fixture = await createRepositoryFixture({ prefix: 'publication-history-' });
  });

  afterEach(async () => {
    await fixture?.cleanup();
  });

  it('returns newest-first publications only, excluding candidates, operation logs and retries despite warnings', async () => {
    const prefix = 'skills/a';
    const lineage = await createVersionLineage(fixture.store, 'history', prefix);
    const stale = await beginEdit(fixture.store, lineage.v2, 'history-conflict', root => {
      writeFiles(root, { [`${prefix}/SKILL.md`]: 'conflict candidate\n' });
    });
    const conflict = await publishCandidate(
      fixture.store,
      'history-conflict',
      stale.candidate,
      prefix,
      lineage.revision1,
    );
    expect(conflict).toEqual({
      kind: 'conflict',
      current: lineage.v2,
      retainedCandidate: stale.candidate,
    });

    const replay = await publishCandidate(
      fixture.store,
      'history-v2',
      lineage.candidate2,
      prefix,
      lineage.revision1,
    );
    expect(replay).toEqual({ kind: 'published', version: lineage.v2 });
    expect(await fixture.store.readPublished()).toBe(lineage.v2);

    const injection = historyWarningExec();
    const warned = await fixture.reopen({ exec: injection.execute, audit: fixture.audit });
    const history = await warned.history(prefix);
    expect(injection.faultHit()).toBe(true);
    expect(history.map(entry => entry.version)).toEqual([lineage.v2, lineage.v1]);
    expect(history.map(entry => entry.operationId)).toEqual([
      'history-v2-publish',
      'history-v1-publish',
    ]);
    expect(history).toHaveLength(2);
    expect(Date.parse(history[0].committedAt)).toBeGreaterThanOrEqual(Date.parse(history[1].committedAt));
    for (const entry of history) expect(Number.isNaN(Date.parse(entry.committedAt))).toBe(false);

    expect(await fixture.store.history('skills/never')).toEqual([]);
  });
});
