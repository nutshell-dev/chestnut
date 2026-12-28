import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clipPreview,
  clipMessage,
  clipSummary,
  createAuditWriter,
} from '../../../src/foundation/audit/index.js';
import type { ConfirmedAuditLog } from '../../../src/foundation/audit/types.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

describe('AuditLog clip helpers', () => {
  let tempDir: string;
  let aw: ConfirmedAuditLog;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('phase2460-audit-clip-');
    const fs = createNoFsyncFileSystem(tempDir);
    aw = createAuditWriter(fs, 'clip-audit.tsv', null);
  });

  afterEach(async () => {
    const disposal = aw.disposeWithOutcome();
    expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
  });

  // @verifies AuditLog-CLIP-TIERS
  it('公开纯函数与真实 AuditWriter 三档行为一致（上限 / 省略号 / 前导空白 / 换行）', () => {
    const tiers: Array<{
      cap: number;
      pure: (s: string) => string;
      viaWriter: (s: string) => string;
    }> = [
      { cap: 100, pure: clipPreview, viaWriter: s => aw.preview(s) },
      { cap: 200, pure: clipMessage, viaWriter: s => aw.message(s) },
      { cap: 500, pure: clipSummary, viaWriter: s => aw.summary(s) },
    ];

    for (const { cap, pure, viaWriter } of tiers) {
      // 恰等于上限：不加省略号
      const exact = 'a'.repeat(cap);
      expect(pure(exact)).toBe(exact);
      expect(viaWriter(exact)).toBe(exact);

      // 超过 1 字符：截到上限 + 省略号
      const over = 'b'.repeat(cap + 1);
      expect(pure(over)).toBe('b'.repeat(cap) + '…');
      expect(viaWriter(over)).toBe('b'.repeat(cap) + '…');

      // 前导空白裁剪（含裁剪后触发上限边界）
      expect(pure('   spaced')).toBe('spaced');
      expect(viaWriter('   spaced')).toBe('spaced');
      const padded = ` \t\n ${'c'.repeat(cap + 2)}`;
      expect(pure(padded)).toBe('c'.repeat(cap) + '…');
      expect(viaWriter(padded)).toBe('c'.repeat(cap) + '…');

      // 保留换行（由 AuditWriter esc 负责落盘转义）
      expect(pure('line1\nline2')).toBe('line1\nline2');
      expect(viaWriter('line1\nline2')).toBe('line1\nline2');
    }
  });

  // @verifies AuditLog-CLIP-LIMITS
  it('三档上限常量单源定义于 defaults.ts 且不通过公开入口对外暴露', async () => {
    const barrel = await import('../../../src/foundation/audit/index.js');
    const keys = Object.keys(barrel);
    for (const name of ['AUDIT_PREVIEW_LEN', 'AUDIT_MESSAGE_MAX_CHARS', 'SUMMARY_MAX_CHARS']) {
      expect(keys).not.toContain(name);
    }

    const auditDir = fileURLToPath(new URL('../../../src/foundation/audit/', import.meta.url));
    const tsFiles = readdirSync(auditDir).filter(f => f.endsWith('.ts'));
    expect(tsFiles).toContain('defaults.ts');

    for (const name of ['AUDIT_PREVIEW_LEN', 'AUDIT_MESSAGE_MAX_CHARS', 'SUMMARY_MAX_CHARS']) {
      const declRe = new RegExp(`\\bconst\\s+${name}\\b`);
      const declaringFiles = tsFiles.filter(f =>
        declRe.test(readFileSync(join(auditDir, f), 'utf-8')),
      );
      expect(declaringFiles).toEqual(['defaults.ts']);
    }
  });
});
