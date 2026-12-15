/**
 * phase 1866 Step E（SU-D4）：summon 失败分层专测。
 * Phase 2289 Step C（C01–C08）：失败消息携带源任务报告，但创建事实仍只由
 * claim + ContractSystem query 决定；系统故障保持 typed throw / ATS defer。
 *
 * - creation_rejected（owner: 创建决策面）：无 claim —— 创建未成立（delivered typed 结果）；
 * - execution_failed（owner: 执行面）：claim 在但契约未提交（delivered typed 结果）；
 * - system_fault（owner: 系统面）：读/查询故障 —— typed throw + audit（保 defer/retry）；
 * - 报告逐字保留（含内部词/换行/空白/长文本），固定 header 不替报告做净化或抽取。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { makeAudit } from '../../helpers/audit.js';
import { createSummonCreationClaimStore } from '../../../src/core/summon-system/creation-claim-store.js';
import {
  createSummonContractExtractPostProcessor,
  SummonSystemFaultError,
} from '../../../src/core/summon-system/post-processors/contract-extract.js';

const M02 = 'Summon failed: no contract was created.';
const M03 = 'Summon failed: the contract creation did not complete.';
const REPORT = (content: string) => `\n\nTask report:\n${content}`;

describe('Phase 2289 Step C: summon failure layering carries the task report', () => {
  let tempDir: string;
  let fs: FileSystem;

  beforeEach(async () => {
    tempDir = await createTempDir();
    fs = createNoFsyncFileSystem(tempDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tempDir);
  });

  function make(claimStore: ReturnType<typeof createSummonCreationClaimStore>, exists: () => Promise<boolean>) {
    const { audit, events } = makeAudit();
    const existsSpy = vi.fn(exists);
    const postProcessor = createSummonContractExtractPostProcessor({
      claimStore,
      contractQuery: { exists: existsSpy },
    });
    return { postProcessor, audit, events, existsSpy };
  }

  function writeSubAudit(taskId: string, rows: readonly string[]) {
    return fs.ensureDir(`tasks/queues/results/${taskId}`).then(() =>
      fs.writeAtomic(`tasks/queues/results/${taskId}/audit.tsv`, rows.join('\n') + '\n'));
  }

  function execOkRow(seq: number, summary: string): string {
    return `2026-01-01T00:00:00.000Z\t${seq}\ttool_exec\texec\tok\telapsed_ms=1\tsummary=${summary}`;
  }

  const matrixCases = [
    { id: 'whitespace', content: ' \n\t ' },
    { id: 'multiline', content: 'line 1\nline 2\n' },
    { id: 'unicode', content: '中文 ✓🙂' },
    { id: 'internal-words', content: 'subagent claw shadow retry 恢复' },
    { id: 'long', content: '多行报告\n'.repeat(200) + 'END-2289' },
  ] as const;
  const matrixFacts = ['no_claim', 'claim_without_contract'] as const;
  const matrixSourceErrors = [false, true] as const;

  async function runMatrixCase(
    fact: (typeof matrixFacts)[number],
    report: (typeof matrixCases)[number],
    sourceError: boolean,
  ) {
    const taskId = `task-r2-${fact}-${report.id}-${sourceError}`;
    const claimStore = createSummonCreationClaimStore({ fs });
    if (fact === 'claim_without_contract') {
      await claimStore.claim({
        summonId: taskId,
        targetExecutorId: 'claw-a',
        contractId: 'c-matrix',
      });
    }
    const { postProcessor, audit, existsSpy } = make(claimStore, async () => fact === 'no_claim');

    const result = await postProcessor(
      { content: report.content, sourceIsError: sourceError },
      { id: taskId } as never,
      fs,
      audit,
    );

    const header = fact === 'no_claim' ? M02 : M03;
    const metadata = fact === 'no_claim'
      ? { kind: 'creation_rejected', cause: 'no_contract_created', sourceError: String(sourceError) }
      : { kind: 'execution_failed', reason: 'contract_not_committed', sourceError: String(sourceError) };
    expect(result).toEqual({
      schema_version: 1,
      content: header + REPORT(report.content),
      isError: true,
      metadata,
    });
    expect(result.content.slice((header + '\n\nTask report:\n').length)).toBe(report.content);

    if (fact === 'no_claim') {
      expect(existsSpy).not.toHaveBeenCalled();
    } else {
      expect(existsSpy).toHaveBeenCalledTimes(1);
      expect(existsSpy).toHaveBeenCalledWith('claw-a', 'c-matrix');
    }
    if (report.id === 'long') {
      expect(result.content.endsWith('END-2289')).toBe(true);
      expect(result.content.length).toBe(header.length + '\n\nTask report:\n'.length + report.content.length);
    }
    return result;
  }

  it.each([false, true])('C01: no claim + non-empty report (sourceError=%s) returns exact M02 + report', async sourceError => {
    const claimStore = createSummonCreationClaimStore({ fs });
    const { postProcessor, audit, existsSpy } = make(claimStore, async () => true);
    const report = sourceError ? 'boom\npermission denied' : 'Permission denied.\nNo files changed.';

    const result = await postProcessor(
      { content: report, sourceIsError: sourceError },
      { id: `task-c01-${sourceError}` } as never,
      fs,
      audit,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toBe(M02 + REPORT(report));
    expect(result.metadata).toEqual({
      kind: 'creation_rejected',
      cause: 'no_contract_created',
      sourceError: String(sourceError),
    });
    expect(existsSpy).not.toHaveBeenCalled();
  });

  it.each([false, true])('C02: claim exists but query false (sourceError=%s) returns exact M03 + report', async sourceError => {
    const claimStore = createSummonCreationClaimStore({ fs });
    await claimStore.claim({ summonId: `task-c02-${sourceError}`, targetExecutorId: 'claw-a', contractId: 'c-x' });
    const { postProcessor, audit, existsSpy } = make(claimStore, async () => false);

    const result = await postProcessor(
      { content: 'partial work left in queue', sourceIsError: sourceError },
      { id: `task-c02-${sourceError}` } as never,
      fs,
      audit,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toBe(M03 + REPORT('partial work left in queue'));
    expect(result.metadata).toEqual({
      kind: 'execution_failed',
      reason: 'contract_not_committed',
      sourceError: String(sourceError),
    });
    expect(existsSpy).toHaveBeenCalledTimes(1);
  });

  it('C03: both failure kinds with an empty report return only the fixed header', async () => {
    const claimStore = createSummonCreationClaimStore({ fs });
    const noClaim = make(claimStore, async () => true);
    const rejected = await noClaim.postProcessor(
      { content: '', sourceIsError: false }, { id: 'task-c03-no-claim' } as never, fs, noClaim.audit,
    );
    expect(rejected.content).toBe(M02);
    expect(rejected.content).not.toContain('Task report');

    await claimStore.claim({ summonId: 'task-c03-query', targetExecutorId: 'claw-a', contractId: 'c-n' });
    const missing = make(claimStore, async () => false);
    const failed = await missing.postProcessor(
      { content: '', sourceIsError: false }, { id: 'task-c03-query' } as never, fs, missing.audit,
    );
    expect(failed.content).toBe(M03);
    expect(failed.content).not.toContain('Task report');
  });

  const matrixRows = (reports: readonly (typeof matrixCases)[number][]) => reports.flatMap(report =>
    matrixFacts.flatMap(fact => matrixSourceErrors.map(sourceError => ({
      fact,
      report,
      sourceError,
      label: `${fact}/${report.id}/sourceError=${sourceError}`,
    }))));
  const shortMatrix = matrixRows(matrixCases.filter(report => report.id !== 'long'));
  const longMatrix = matrixRows(matrixCases.filter(report => report.id === 'long'));

  it.each(shortMatrix)(
    'C04: $label preserves the exact report and metadata',
    async ({ fact, report, sourceError }) => {
      await runMatrixCase(fact, report, sourceError);
    },
  );

  it.each(longMatrix)(
    'C05: $label keeps the full long report and sentinel',
    async ({ fact, report, sourceError }) => {
      await runMatrixCase(fact, report, sourceError);
    },
  );

  it.each([false, true])('C06: claim + query true stays success even with a contradictory error report (sourceError=%s)', async sourceError => {
    const claimStore = createSummonCreationClaimStore({ fs });
    await claimStore.claim({ summonId: `task-c06-${sourceError}`, targetExecutorId: 'claw-a', contractId: 'c-created' });
    const { postProcessor, audit } = make(claimStore, async () => true);

    const result = await postProcessor(
      { content: 'Contract created: c-fake\nsubagent claims failure', sourceIsError: sourceError },
      { id: `task-c06-${sourceError}` } as never,
      fs,
      audit,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toBe('Contract created: c-created');
    expect(result.metadata).toEqual({ contractId: 'c-created' });
    expect(result.content).not.toContain('Task report');
  });

  it('C07: a report or audit claiming success cannot manufacture a creation fact', async () => {
    const claimStore = createSummonCreationClaimStore({ fs });
    const noClaim = make(claimStore, async () => true);
    await writeSubAudit('task-c07-no-claim', [execOkRow(1, 'Contract created: c-orphan for claw claw-x')]);
    const rejected = await noClaim.postProcessor(
      { content: 'Contract created: c-orphan', sourceIsError: false },
      { id: 'task-c07-no-claim' } as never,
      fs,
      noClaim.audit,
    );
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toBe(M02 + REPORT('Contract created: c-orphan'));
    expect(rejected.metadata).toMatchObject({ kind: 'creation_rejected' });
    expect(noClaim.existsSpy).not.toHaveBeenCalled();
    expect(noClaim.events).toContainEqual([
      'summon_creation_evidence_mismatch',
      'taskId=task-c07-no-claim',
      'claimContractId=(none)',
      'evidenceContractIds=c-orphan',
    ]);

    await claimStore.claim({ summonId: 'task-c07-query', targetExecutorId: 'claw-a', contractId: 'c-real' });
    const missing = make(claimStore, async () => false);
    await writeSubAudit('task-c07-query', [execOkRow(1, 'Contract created: c-real for claw claw-a')]);
    const failed = await missing.postProcessor(
      { content: 'Contract created: c-real', sourceIsError: false },
      { id: 'task-c07-query' } as never,
      fs,
      missing.audit,
    );
    expect(failed.isError).toBe(true);
    expect(failed.content).toBe(M03 + REPORT('Contract created: c-real'));
    expect(failed.metadata).toMatchObject({ kind: 'execution_failed' });
  });

  it('C08: claim read failure stays a typed system fault, not M02/M03', async () => {
    const claimStore = createSummonCreationClaimStore({ fs });
    const broken = { ...claimStore, read: vi.fn(async () => { throw new Error('claim io boom'); }) };
    const { postProcessor, audit, events } = make(broken as never, async () => true);

    await expect(
      postProcessor({ content: 'Done.', sourceIsError: false }, { id: 'task-c08-claim-io' } as never, fs, audit),
    ).rejects.toBeInstanceOf(SummonSystemFaultError);
    expect(events).toContainEqual([
      'summon_system_fault',
      'taskId=task-c08-claim-io',
      'stage=claim_read',
      'error=claim io boom',
    ]);
  });

  it('C08: contract query failure stays a typed system fault, not M02/M03', async () => {
    const claimStore = createSummonCreationClaimStore({ fs });
    await claimStore.claim({ summonId: 'task-c08-query-io', targetExecutorId: 'claw-a', contractId: 'c-q' });
    const { postProcessor, audit, events } = make(claimStore, async () => { throw new Error('query io boom'); });

    await expect(
      postProcessor({ content: 'Done.', sourceIsError: false }, { id: 'task-c08-query-io' } as never, fs, audit),
    ).rejects.toBeInstanceOf(SummonSystemFaultError);
    expect(events).toContainEqual([
      'summon_system_fault',
      'taskId=task-c08-query-io',
      'stage=contract_query',
      'error=query io boom',
    ]);
  });

  it('C08: a non-FNF audit read failure is audited and does not change the failure fact', async () => {
    const claimStore = createSummonCreationClaimStore({ fs });
    const { postProcessor, audit, events } = make(claimStore, async () => true);
    const originalRead = fs.read.bind(fs);
    vi.spyOn(fs, 'read').mockImplementation(async (recordPath: string) => {
      if (recordPath.endsWith('audit.tsv')) {
        throw Object.assign(new Error('EACCES: audit denied'), { code: 'EACCES' });
      }
      return originalRead(recordPath);
    });

    const result = await postProcessor(
      { content: 'audit is unreadable but the report survives', sourceIsError: false },
      { id: 'task-c08-audit-io' } as never,
      fs,
      audit,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toBe(M02 + REPORT('audit is unreadable but the report survives'));
    const auditRow = events.find(row => row[0] === 'summon_sub_audit_read_failed');
    expect(auditRow).toBeDefined();
    expect(auditRow).toContain('taskId=task-c08-audit-io');
    expect(auditRow).toContain('path=tasks/queues/results/task-c08-audit-io/audit.tsv');
    expect(auditRow!.join(' ')).toContain('error=[EACCES] EACCES: audit denied');
  });
});
