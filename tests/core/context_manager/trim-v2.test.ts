import { describe, it, expect, vi } from 'vitest';
import {
  trimV2,
  type TrimV2Options,
  type AuditWriter,
  buildProactiveTrimPolicy,
  buildReactiveTrimPolicy,
} from '../../../src/core/context_manager/trim-v2.js';
import { estimateMessagesTokens } from '../../../src/foundation/llm-provider/token-estimator.js';
import * as llmProvider from '../../../src/foundation/llm-provider/index.js';
import { CONTEXT_TRIM_COMPLETED } from '../../../src/core/context_manager/audit-events.js';
import { assertWellFormedUnicode } from '../../../src/foundation/node-utils/utf8.js';

import type { Message } from '../../../src/foundation/dialog-store/index.js';
import { CONTEXT_TRIM_RECENT_WINDOW_MS } from '../../../src/core/context_manager/constants.js';

const NOW = 1_700_000_000_000; // 2023-11-14T22:13:20.000Z
const PREVIEW_BYTES = 100;

function makeTextMsg(text: string, opts?: Partial<Message>): Message {
  return {
    role: 'user',
    origin: 'user',
    content: text,
    addedAt: new Date(NOW).toISOString(),
    ...opts,
  };
}

function makeSystemMsg(text: string, subtype: string, addedAtMs: number): Message {
  return {
    role: 'user',
    content: text,
    origin: 'system',
    systemSubtype: subtype,
    addedAt: new Date(addedAtMs).toISOString(),
  };
}

function baseOpts(overrides?: Partial<TrimV2Options>): TrimV2Options {
  return {
    recentWindowMs: CONTEXT_TRIM_RECENT_WINDOW_MS,
    previewBytes: PREVIEW_BYTES,
    fixedTokens: 0,
    policy: buildProactiveTrimPolicy(10_000),
    now: NOW,
    // phase 1861 (CM-D3)：audit sink 必填（trim 事实不静默）。
    audit: { write: vi.fn() },
    ...overrides,
  };
}

/**
 * phase 757: trim-v2 anchor = latest_addedAt
 * 测试模拟「频繁用户 + 有老消息」场景需显式提供一个 NOW 时刻的 user message 当 anchor、
 * 让 threshold = NOW - RW、其余 addedAt = NOW - RW - X 的消息进 olderIdx。
 *
 * 返 [anchor, ...messages] 数组、anchor 在 newerIdx 保留、在 newMessages 末尾出现
 * （olderIdx 处理后 newOlder + summary + newerIdx 顺序）。
 */
function withAnchor(messages: Message[]): Message[] {
  const anchor: Message = makeTextMsg('anchor', { addedAt: new Date(NOW).toISOString() });
  return [...messages, anchor];
}

function makeMultiTurnTrimFixture(): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < 6; i++) {
    const addedAt = new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 100 + i).toISOString();
    messages.push(makeTextMsg(`old request ${i}`, { addedAt }));
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: `assistant ${i} ${'测'.repeat(400)}` },
        { type: 'tool_use', id: `ledger-send-${i}`, name: 'send', input: { content: `keep ${i}` } },
      ],
      addedAt,
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `ledger-send-${i}`, content: `sent ${i}` }],
      addedAt,
    });
  }
  messages.push(makeTextMsg('anchor'));
  return messages;
}

function findMessageWithToolUse(messages: readonly Message[], id: string): Message | undefined {
  return messages.find(m => Array.isArray(m.content)
    && m.content.some(b => b.type === 'tool_use' && b.id === id));
}

describe('trimV2', () => {
  it('1. 全消息在 24h 内 → 不裁', () => {
    const messages: Message[] = [
      makeTextMsg('a'.repeat(200)),
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }], addedAt: new Date(NOW).toISOString() },
    ];
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(10_000) }));
    expect(result.outcome.newMessages).toHaveLength(2);
    expect(result.metrics.droppedSystemMessages).toBe(0);
    expect(result.metrics.summaryMessageInjected).toBe(false);
    expect(result.outcome.after).toBe(estimateMessagesTokens(messages));
    expect(result.outcome.status).toBe('no_progress');
    expect(result.outcome.reason).toBe('already_within_target');
  });

  it('2. 全 system 消息 24h 外 → 折叠为预览 + P4 摘要', () => {
    const messages: Message[] = withAnchor([
      makeSystemMsg('[system message] 未读 1 ' + '测'.repeat(500), 'claw_outbox_summary', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1),
      makeSystemMsg('[system message] 未读 2 ' + '测'.repeat(500), 'claw_outbox_summary', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 2),
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(1_000) }));
    // newMessages: [collapsed system 1, collapsed system 2, summary, anchor]
    expect(result.outcome.newMessages).toHaveLength(4);
    expect(result.metrics.droppedSystemMessages).toBe(2);
    expect(result.metrics.summaryMessageInjected).toBe(true);
    const summary = result.outcome.newMessages[2];
    expect(summary.systemSubtype).toBe('context_trim_summary');
    expect(summary.content).toContain('claw_outbox_summary × 2');
    expect(result.outcome.newMessages[0].content).toContain('<...>');
    expect(result.outcome.newMessages[1].content).toContain('<...>');
  });

  it('3. tool_result 折叠基础 → content 替换且 id 配对在', () => {
    const longResult = '测'.repeat(500);
    const toolUseId = 'call_1_abc';
    const messages: Message[] = withAnchor([
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: toolUseId, name: 'read', input: { path: '/x' } }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseId, content: longResult }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    expect(result.metrics.collapsedToolResults).toBe(1);
    // newMessages: [assistant tool_use (unchanged), user tool_result (collapsed), summary, anchor]
    const tr = (result.outcome.newMessages[1].content as [{ type: 'tool_result'; content: string }])[0];
    expect(tr.content).toContain('<...>');
    expect(tr.content).toContain('1500 bytes');
  });

  it('4. tool_use 入参长 string 字段折叠', () => {
    const messages: Message[] = withAnchor([
      {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'call_2_abc',
          name: 'write',
          input: { path: '/short', content: '测'.repeat(500) },
        }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    expect(result.metrics.collapsedToolUseFields).toBe(1);
    // newMessages: [summary, assistant tool_use (collapsed), anchor]
    // 未配对 tool_use 的开放 span 让摘要钳制到 assistant 之前。
    const assistant = findMessageWithToolUse(result.outcome.newMessages, 'call_2_abc')!;
    const tu = (assistant.content as [{ type: 'tool_use'; input: Record<string, unknown> }])[0];
    expect(tu.input.path).toBe('/short');
    expect(tu.input.content).toContain('<...>');
    expect(tu.input.content).toContain('1500 bytes');
  });

  it('5. 相同 tool + 相同入参的结果各自保留并独立裁剪', () => {
    const id1 = 'call_3_old';
    const id2 = 'call_3_new';
    const messages: Message[] = withAnchor([
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: id1, name: 'read', input: { path: '/same' } }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 100).toISOString(),
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id1, content: 'old result ' + '测'.repeat(500), blockId: 'old-result-block' }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 99).toISOString(),
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: id2, name: 'read', input: { path: '/same' } }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 50).toISOString(),
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id2, content: 'new result ' + '测'.repeat(500), blockId: 'new-result-block' }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 49).toISOString(),
      },
    ]);
    const audit = { write: vi.fn() } satisfies AuditWriter;
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(1_500), audit }));
    expect(result.metrics.supersededRedundantResults).toBe(0);
    // 两个结果都来自自身正文，各自折叠，不产生 superseded 引用。
    const old = (result.outcome.newMessages[1].content as [{ type: 'tool_result'; content: string; tool_use_id: string; blockId: string }])[0];
    const newest = (result.outcome.newMessages[3].content as [{ type: 'tool_result'; content: string; tool_use_id: string; blockId: string }])[0];
    expect(old.content).toContain('old result');
    expect(old.content).toContain('<...>');
    expect(old.content).not.toContain('superseded');
    expect(newest.content).toContain('new result');
    expect(newest.content).toContain('<...>');
    expect(old.tool_use_id).toBe(id1);
    expect(newest.tool_use_id).toBe(id2);
    expect(old.blockId).toBe('old-result-block');
    expect(newest.blockId).toBe('new-result-block');
    const completed = audit.write.mock.calls.find(([event]) => event === CONTEXT_TRIM_COMPLETED);
    expect(completed).toContain('result_identity=tool_use_id');
    expect(completed).toContain('replacement=false');
  });

  it('6. 折叠后变大跳过（content 短）', () => {
    const short = 's'.repeat(50);
    const messages: Message[] = [
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_4', content: short }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ];
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    expect(result.metrics.collapsedToolResults).toBe(0);
    const tr = (result.outcome.newMessages[0].content as [{ type: 'tool_result'; content: string }])[0];
    expect(tr.content).toBe(short);
  });

  it('7. trimmed 元数据累计', () => {
    const preTrimmed: Message = {
      ...makeSystemMsg('[system message] ' + '测'.repeat(500), 'task_result', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1),
      trimmed: {
        trimmedAt: new Date(NOW - 10).toISOString(),
        originalContentBytes: 100,
        timesTrimmed: 1,
      },
    };
    const result = trimV2(withAnchor([preTrimmed]), baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    // newMessages: [preTrimmed (collapsed + trimmed metadata accumulated), summary, anchor]
    const trimmed = result.outcome.newMessages[0].trimmed!;
    expect(trimmed.trimmedAt).toBe(preTrimmed.trimmed!.trimmedAt);
    expect(trimmed.timesTrimmed).toBe(2);
    expect(trimmed.originalContentBytes).toBeGreaterThan(preTrimmed.trimmed!.originalContentBytes);
  });

  it('8. 24h 边界精确 (anchor = max(addedAt) = NOW; threshold = NOW - RW)', () => {
    const threshold = NOW - CONTEXT_TRIM_RECENT_WINDOW_MS;
    const justOlder = makeSystemMsg('[system message] ' + '测'.repeat(500), 'task_result', threshold - 1);
    const justNewer = makeTextMsg('newer', { addedAt: new Date(threshold + 1).toISOString() });
    // 加 NOW anchor 让 latest_addedAt = NOW、threshold = NOW - RW 同测试预期
    const result = trimV2(withAnchor([justOlder, justNewer]), baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    // newMessages: [collapsed older, summary, newer, anchor]
    expect(result.outcome.newMessages).toHaveLength(4);
    expect(result.outcome.newMessages[1].systemSubtype).toBe('context_trim_summary');
    expect(result.outcome.newMessages[2].content).toBe('newer');
  });

  it('9. 老 dialog 无 addedAt → 视为 24h 外可折叠 (phase 757、不向后兼容、archive 兜底)', () => {
    // phase 757：无 addedAt 走 olderIdx 路径、验证「24h 外」分类
    const oldDialog: Message[] = [
      { ...makeSystemMsg('[system message] no addedAt ' + '测'.repeat(200), 'claw_outbox_summary', NOW), addedAt: undefined },
    ];
    const result = trimV2(oldDialog, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    expect(result.metrics.summaryMessageInjected).toBe(true);
    expect(result.metrics.droppedSystemMessages).toBe(1);
    expect(result.outcome.newMessages).toHaveLength(2);
    expect(result.outcome.newMessages[0].content).toContain('<...>');
    expect(result.outcome.newMessages[1].systemSubtype).toBe('context_trim_summary');
  });

  it('10. system 消息折叠后仍超 target → 选择性 turn 丢弃全部移除', () => {
    // 16 条已足以让折叠结果稳定超过 50 tokens；无需让唯一文本数跨过
    // token estimator 的 128 项全局缓存边界，把行为测试变成缓存压力测试。
    const messageCount = 16;
    const messages: Message[] = [];
    for (let i = 0; i < messageCount; i++) {
      messages.push(makeSystemMsg(`summary ${i} ${'x'.repeat(600)}`, 'claw_outbox_summary', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - i));
    }
    const result = trimV2(withAnchor(messages), baseOpts({ policy: buildProactiveTrimPolicy(50) }));
    expect(result.metrics.droppedSystemMessages).toBe(messageCount);
    expect(result.metrics.summaryMessageInjected).toBe(true);
    // 旧 system turn 被整体丢弃；anchor 保留；摘要注入在 boundaryIndex=0
    expect(result.outcome.newMessages).toHaveLength(2);
    expect(result.outcome.newMessages[0].systemSubtype).toBe('context_trim_summary');
    expect(result.outcome.newMessages[1].content).toBe('anchor');
  });

  it('11. systemSubtype 任意类型均折叠为预览（不再按 filterSubtypes 删除）', () => {
    const messages: Message[] = withAnchor([
      makeSystemMsg('[system message] ' + '测'.repeat(500), 'task_result', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1),
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    expect(result.metrics.droppedSystemMessages).toBe(1);
    // newMessages: [collapsed system message, summary, anchor]
    expect(result.outcome.newMessages).toHaveLength(3);
    expect(result.outcome.newMessages[0].content).toContain('[system message]');
    expect(result.outcome.newMessages[0].content).toContain('<...>');
    expect((result.outcome.newMessages[0].content as string).length).toBeLessThan(('测'.repeat(500)).length);
  });

  it('12. proactive 压缩不足 → 选择性丢弃旧 turn 后达标', () => {
    const audit = { write: vi.fn() } satisfies AuditWriter;
    const messages: Message[] = withAnchor([
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '测'.repeat(200) }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(10), audit }));
    // 摘要本身也计入上下文；旧 turn 移除后仍可能因摘要+anchor 超过极低目标，
    // 此时报告 progress 并保留已完成的移除事实。
    expect(result.outcome.status).toBe('progress');
    // 旧 turn 无 user 无 send，整段丢弃；摘要注入在 boundaryIndex=0；anchor 保留
    expect(result.outcome.newMessages).toHaveLength(2);
    expect(result.outcome.newMessages[0].systemSubtype).toBe('context_trim_summary');
    expect(result.outcome.newMessages[1].content).toBe('anchor');
    expect(result.metrics.collapsedToolResults).toBeGreaterThan(0);
  });

  it('13. 空 messages 数组 → metrics 全 0', () => {
    const result = trimV2([], baseOpts());
    expect(result.outcome.newMessages).toEqual([]);
    expect(result.metrics.droppedSystemMessages).toBe(0);
    expect(result.metrics.collapsedToolResults).toBe(0);
    expect(result.metrics.collapsedToolUseFields).toBe(0);
    expect(result.metrics.supersededRedundantResults).toBe(0);
    expect(result.metrics.summaryMessageInjected).toBe(false);
    expect(result.outcome.after).toBe(0);
  });

  // ─── phase 757 新增：anchor = latest_addedAt + 无 addedAt 归 24h 外 ───

  it('14. phase 757: 几天没用回来 → anchor = latest_addedAt、上次会话尾部 24h 完整保', () => {
    // 模拟用户上次会话在 6/19 14-15 段、之后 3 天没用、6/22 12:00 回来
    const lastSessionStart = new Date('2026-06-19T14:00:00Z').getTime();
    const lastSessionLatest = new Date('2026-06-19T15:00:00Z').getTime();
    const now = new Date('2026-06-22T12:00:00Z').getTime();

    const messages: Message[] = [
      makeTextMsg('session start', { addedAt: new Date(lastSessionStart).toISOString() }),
      makeTextMsg('session middle', { addedAt: new Date(lastSessionStart + 30 * 60_000).toISOString() }),
      makeTextMsg('session latest', { addedAt: new Date(lastSessionLatest).toISOString() }),
    ];
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(1_000_000), now }));
    // anchor = lastSessionLatest, threshold = lastSessionLatest - 24h = 6/18 15:00
    // 所有 3 条 > threshold → newerIdx 全保、不裁、无 summary
    expect(result.outcome.newMessages).toHaveLength(messages.length);
    expect(result.metrics.summaryMessageInjected).toBe(false);
    expect(result.metrics.droppedSystemMessages).toBe(0);
  });

  it('15. phase 757: 全无 addedAt → 全 olderIdx（不向后兼容、archive 兜底）', () => {
    // phase 757：无 addedAt 全归 olderIdx、验证折叠
    const messages: Message[] = [
      { ...makeSystemMsg('[system message] msg 1 ' + '测'.repeat(200), 'claw_outbox_summary', NOW), addedAt: undefined },
      { ...makeSystemMsg('[system message] msg 2 ' + '测'.repeat(200), 'claw_outbox_summary', NOW), addedAt: undefined },
      { ...makeSystemMsg('[system message] msg 3 ' + '测'.repeat(200), 'claw_outbox_summary', NOW), addedAt: undefined },
    ];
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(300) }));
    expect(result.metrics.summaryMessageInjected).toBe(true);
    expect(result.metrics.droppedSystemMessages).toBe(3);
    // 压缩后仍超 target，整 turn 无 user 无 send 被整体丢弃；只剩摘要
    expect(result.outcome.newMessages).toHaveLength(1);
    expect(result.outcome.newMessages[0].systemSubtype).toBe('context_trim_summary');
  });

  it('16. phase 757: 混合（部分有 addedAt + 部分无）→ anchor 自有 addedAt 算', () => {
    const messages: Message[] = [
      { ...makeSystemMsg('[system message] no addedat ' + '测'.repeat(200), 'claw_outbox_summary', NOW), addedAt: undefined }, // olderIdx
      { ...makeSystemMsg('[system message] no addedat 2 ' + '测'.repeat(200), 'claw_outbox_summary', NOW), addedAt: undefined },// olderIdx
      makeTextMsg('latest ' + '测'.repeat(100), { addedAt: new Date(NOW).toISOString() }),                                     // newerIdx (anchor)
    ];
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(1_000) }));
    // anchor = NOW、threshold = NOW - RW、addedAt = NOW 进 newerIdx、无 addedAt 进 olderIdx
    expect(result.metrics.summaryMessageInjected).toBe(true);
    expect(result.metrics.droppedSystemMessages).toBe(2);   // 2 条无 addedAt system 消息被折叠
    // 旧 system turn 被整体丢弃；摘要注入在 boundaryIndex=0；latest 保留
    expect(result.outcome.newMessages).toHaveLength(2);
    expect(result.outcome.newMessages[0].systemSubtype).toBe('context_trim_summary');
    expect(result.outcome.newMessages[1].content).toContain('latest');
  });

  it('17. phase 757: 单条最新 addedAt 决定 anchor、其他更老都被裁', () => {
    const old1 = new Date('2026-06-17T10:00:00Z').getTime();
    const old2 = new Date('2026-06-17T11:00:00Z').getTime();
    const latest = new Date('2026-06-19T15:00:00Z').getTime();   // anchor、threshold = 6/18 15:00
    const messages: Message[] = [
      makeSystemMsg('[system message] older 1 ' + '测'.repeat(200), 'claw_outbox_summary', old1),
      makeSystemMsg('[system message] older 2 ' + '测'.repeat(200), 'claw_outbox_summary', old2),
      makeTextMsg('latest ' + '测'.repeat(100), { addedAt: new Date(latest).toISOString() }),
    ];
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500), now: latest }));
    // 2 老 (6/17) < threshold (6/18 15:00) → olderIdx 折叠；latest > threshold → newerIdx
    expect(result.metrics.summaryMessageInjected).toBe(true);
    expect(result.metrics.droppedSystemMessages).toBe(2);
    // 2 条老 system 压缩后仍超 target，整 turn 丢弃；摘要注入在 boundaryIndex=0；latest 保留
    expect(result.outcome.newMessages).toHaveLength(2);
    expect(result.outcome.newMessages[0].systemSubtype).toBe('context_trim_summary');
    expect(result.outcome.newMessages[1].content).toContain('latest');
  });

  it('18. phase 757: 频繁用户 (latest = now) 行为同现行', () => {
    // latest_addedAt = opts.now → threshold = opts.now - RW、跟 phase 757 之前行为一致
    const old1 = NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 100;
    const messages: Message[] = [
      makeSystemMsg('[system message] old ' + '测'.repeat(200), 'claw_outbox_summary', old1),       // olderIdx
      makeTextMsg('latest ' + '测'.repeat(100), { addedAt: new Date(NOW).toISOString() }),          // newerIdx (anchor)
    ];
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(1_000) }));
    expect(result.metrics.droppedSystemMessages).toBe(1);   // system 消息被折叠
    expect(result.metrics.summaryMessageInjected).toBe(true);
    // newMessages: [collapsed old, summary, latest]
    expect(result.outcome.newMessages).toHaveLength(3);
  });

  // ─── phase 1153 新增：reactive policy + P5 完整 turn 裁剪 ───

  it('19. reactive: P1-P4 后已落在 ceiling 以内 → target_reached', () => {
    const messages: Message[] = [
      makeSystemMsg('测'.repeat(200), 'claw_outbox_summary', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1),
      makeTextMsg('a'.repeat(250), { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS + 1).toISOString() }),
      makeTextMsg('anchor'),
    ];
    const fixedTokens = 0;
    const policy = buildReactiveTrimPolicy({ contextWindow: 400, explicitMaxTokens: 50 });
    const result = trimV2(messages, baseOpts({ fixedTokens, policy }));
    expect(result.outcome.status).toBe('target_reached');
    expect(result.outcome.after).toBeLessThanOrEqual(policy.targetCompleteTokens);
  });

  it('20. reactive: P1-P4 后仍超 ceiling → P5 选择性丢弃最旧 turn', () => {
    const userTurn1 = makeTextMsg('old'.repeat(50), { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS * 2 - 2).toISOString() });
    const assistantTurn1: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: '测'.repeat(500) }],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS * 2 - 1).toISOString(),
    };
    const userTurn2 = makeTextMsg('recent', { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS + 1).toISOString() });
    const assistantTurn2: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: '测'.repeat(500) }],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS + 2).toISOString(),
    };
    const messages: Message[] = [userTurn1, assistantTurn1, userTurn2, assistantTurn2];
    const fixedTokens = 0;
    const policy = buildReactiveTrimPolicy({ contextWindow: 120, explicitMaxTokens: 10 });
    const result = trimV2(messages, baseOpts({ fixedTokens, policy }));
    expect(result.outcome.status).toBe('progress');
    // 保护用户消息后仍未达目标，但合法 assistant 内容已有净减少。
    expect(result.outcome.newMessages.some(message => message.content === 'old'.repeat(50))).toBe(true);
    expect(result.outcome.newMessages.some(message => message.content === 'recent')).toBe(true);
  });

  it('21. reactive: maxTokens 不改变 75% 裁剪目标', () => {
    const policyWithReserve = buildReactiveTrimPolicy({ contextWindow: 4_000, explicitMaxTokens: 500 });
    expect(policyWithReserve.targetCompleteTokens).toBe(3_000);
    const policyNoReserve = buildReactiveTrimPolicy({ contextWindow: 4_000, explicitMaxTokens: undefined });
    expect(policyNoReserve.targetCompleteTokens).toBe(3_000);
  });

  it('22. reactive: 目标上下界统一为 75%', () => {
    const policy = buildReactiveTrimPolicy({ contextWindow: 100, explicitMaxTokens: 50 });
    const messages: Message[] = [makeTextMsg('x')];
    const result = trimV2(messages, baseOpts({ fixedTokens: 0, policy }));
    expect(result.outcome.status).toBe('no_progress');
    expect(result.outcome.reason).toBe('already_within_target');
  });

  it('22b. reactive 旧区缩短达标后立即停止，24h 内消息逐字节不变', () => {
    const oldSystem = makeSystemMsg(
      '[system message] ' + '测'.repeat(600),
      'task_result',
      NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1,
    );
    const recent = makeTextMsg('recent ' + '保留'.repeat(80), {
      addedAt: new Date(NOW - 10).toISOString(),
    });
    const anchor = makeTextMsg('anchor', { addedAt: new Date(NOW).toISOString() });
    const recentBefore = JSON.stringify([recent, anchor]);
    const policy = buildReactiveTrimPolicy({ contextWindow: 600, explicitMaxTokens: undefined });
    const result = trimV2([oldSystem, recent, anchor], baseOpts({ policy }));

    expect(result.outcome.status).toBe('target_reached');
    const recentAfter = result.outcome.newMessages.filter(m => m.content === recent.content || m.content === anchor.content);
    expect(JSON.stringify(recentAfter)).toBe(recentBefore);
    expect(result.outcome.newMessages.some(m => typeof m.content === 'string' && m.content.includes('<...>'))).toBe(true);
  });

  it('23. reactive: 单条巨大 user 消息无法被选择性 drop，返回 atomic_turn_boundary', () => {
    const huge = makeTextMsg('测'.repeat(500));
    const policy = buildReactiveTrimPolicy({ contextWindow: 1_200, explicitMaxTokens: 200 });
    const result = trimV2([huge], baseOpts({ fixedTokens: 0, policy }));
    expect(result.outcome.status).toBe('policy_conflict');
    expect(result.outcome.reason).toBe('atomic_turn_boundary');
  });

  it('24. reactive: fixed context 超过 ceiling → fixed_context_exceeds_ceiling', () => {
    const messages: Message[] = [makeTextMsg('old')];
    const policy = buildReactiveTrimPolicy({ contextWindow: 1_200, explicitMaxTokens: 200 });
    const result = trimV2(messages, baseOpts({ fixedTokens: 1_100, policy }));
    expect(result.outcome.status).toBe('policy_conflict');
    expect(result.outcome.reason).toBe('fixed_context_exceeds_ceiling');
  });

  // ─── phase 1190 新增：三层策略 + 选择性 turn 丢弃 ───

  it('25. text block 在 assistant 消息中被压缩为预览', () => {
    const messages: Message[] = withAnchor([
      {
        role: 'assistant',
        content: [{ type: 'text', text: '测'.repeat(500), blockId: 'block-text-1' }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    expect(result.metrics.summaryMessageInjected).toBe(true);
    const text = (result.outcome.newMessages[0].content as [{ type: 'text'; text: string }])[0].text;
    expect(text).toContain('<...>');
    expect(text).toContain('block-id=block-te');
    expect(() => assertWellFormedUnicode(text)).not.toThrow();
  });

  it('26. thinking block 在 assistant 消息中被压缩为预览', () => {
    const messages: Message[] = withAnchor([
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: '测'.repeat(500), blockId: 'block-think-1' }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    expect(result.metrics.summaryMessageInjected).toBe(true);
    const thinking = (result.outcome.newMessages[0].content as [{ type: 'thinking'; thinking: string }])[0].thinking;
    expect(thinking).toContain('<...>');
    expect(thinking).toContain('block-id=block-th');
    expect(() => assertWellFormedUnicode(thinking)).not.toThrow();
  });

  it('27. send.content 作为 Tier 1 不被截断', () => {
    const longContent = '测'.repeat(500);
    const messages: Message[] = withAnchor([
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_send', name: 'send', input: { content: longContent } }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    expect(result.metrics.collapsedToolUseFields).toBe(0);
    const assistant = findMessageWithToolUse(result.outcome.newMessages, 'call_send')!;
    const tu = (assistant.content as [{ type: 'tool_use'; input: Record<string, unknown> }])[0];
    expect(tu.input.content).toBe(longContent);
  });

  it('27a. 用户消息即使在旧区也逐字节保留', () => {
    const userContent = '用户原文：' + '测'.repeat(500);
    const messages: Message[] = withAnchor([
      makeTextMsg(userContent, { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 2).toISOString() }),
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'assistant noise ' + '测'.repeat(500) }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(50) }));
    const preserved = result.outcome.newMessages.find(message => message.origin === 'user');
    expect(preserved?.content).toBe(userContent);
  });

  it('28. proactive 压缩不足 → 选择性丢弃旧 turn 但保留 user 消息与 send', () => {
    const messages: Message[] = withAnchor([
      makeTextMsg('old user', { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 2).toISOString() }),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '测'.repeat(500) },
          { type: 'tool_use', id: 'call_send', name: 'send', input: { content: 'hello' } },
        ],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(50) }));
    expect(result.outcome.status).toBe('progress');
    // newMessages: [old user, summary, send tool_use, anchor]
    expect(result.outcome.newMessages).toHaveLength(4);
    expect(result.outcome.newMessages[0].content).toBe('old user');
    const assistant = result.outcome.newMessages[2];
    expect(assistant.role).toBe('assistant');
    const sendBlock = (assistant.content as [{ type: 'tool_use'; name: string; input: Record<string, unknown> }])[0];
    expect(sendBlock.name).toBe('send');
    expect(sendBlock.input.content).toBe('hello');
  });

  it('29. reactive 压缩不足 → 选择性丢弃旧 turn', () => {
    const userTurn1 = makeTextMsg('old'.repeat(50), { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS * 2).toISOString() });
    const assistantTurn1: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: '测'.repeat(500) }],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS * 2 + 1).toISOString(),
    };
    const userTurn2 = makeTextMsg('recent', { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS + 1).toISOString() });
    const assistantTurn2: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: '测'.repeat(500) }],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS + 2).toISOString(),
    };
    const messages: Message[] = [userTurn1, assistantTurn1, userTurn2, assistantTurn2];
    const policy = buildReactiveTrimPolicy({ contextWindow: 120, explicitMaxTokens: 10 });
    const result = trimV2(messages, baseOpts({ policy }));
    expect(result.outcome.status).toBe('progress');
    expect(result.outcome.newMessages.some(message => message.content === 'recent')).toBe(true);
    expect(result.outcome.newMessages.some(message => message.content === 'old'.repeat(50))).toBe(true);
  });

  it('30. 选择性 turn 丢弃保留 user + send，丢弃 text/thinking/其他 tool_use + tool_result', () => {
    const messages: Message[] = withAnchor([
      makeTextMsg('old user', { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 3).toISOString() }),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '测'.repeat(200) },
          { type: 'thinking', thinking: '测'.repeat(200) },
          { type: 'tool_use', id: 'call_other', name: 'read', input: { path: '/x' } },
          { type: 'tool_use', id: 'call_send', name: 'send', input: { content: 'keep me' } },
        ],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 2).toISOString(),
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_other', content: '测'.repeat(200) }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(50) }));
    expect(result.outcome.status).toBe('progress');
    // newMessages: [old user, summary, send tool_use, anchor]
    expect(result.outcome.newMessages[0].content).toBe('old user');
    expect(result.outcome.newMessages[1].systemSubtype).toBe('context_trim_summary');
    const keptAssistant = result.outcome.newMessages[2];
    expect(keptAssistant.role).toBe('assistant');
    const keptBlocks = keptAssistant.content as [{ type: string; name?: string; input?: Record<string, unknown> }];
    expect(keptBlocks).toHaveLength(1);
    expect(keptBlocks[0].type).toBe('tool_use');
    expect(keptBlocks[0].name).toBe('send');
    expect(keptBlocks[0].input?.content).toBe('keep me');
    // 旧 turn 的 text/thinking/非 send tool_use/tool_result 均被丢弃
    expect(result.droppedMessages.length).toBeGreaterThanOrEqual(2);
  });

  it('31. tool_use 与 tool_result 绑定一起丢弃', () => {
    const messages: Message[] = withAnchor([
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_bind', name: 'read', input: { path: '/x' } }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 2).toISOString(),
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_bind', content: '测'.repeat(200) }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(10) }));
    expect(result.outcome.status).toBe('progress');
    // 旧 turn 无 user 无 send 被整体丢弃；摘要注入在 boundaryIndex=0；anchor 保留
    expect(result.outcome.newMessages).toHaveLength(2);
    expect(result.outcome.newMessages[0].systemSubtype).toBe('context_trim_summary');
    expect(result.outcome.newMessages[1].content).toBe('anchor');
    expect(result.droppedMessages.length).toBe(2);
  });

  it('32. 24h 新窗口 = 尾部连续 run；mid-array recent summary 不锚定边界', () => {
    const recentMid = makeSystemMsg(
      '[system message] recent mid ' + '测'.repeat(500),
      'task_result',
      NOW - 10,
    );
    const oldSystem = makeSystemMsg(
      '[system message] old ' + '测'.repeat(500),
      'task_result',
      NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1,
    );
    const messages = withAnchor([recentMid, oldSystem]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(1_000) }));

    // 新窗口只能从 anchor 开始；两条 system 都归 old 并压缩，摘要位于旧区之后。
    expect(result.outcome.newMessages.filter(m => typeof m.content === 'string' && m.content.includes('<...>')).length).toBe(2);
    expect(result.outcome.newMessages).toHaveLength(4);
    expect(result.outcome.newMessages[2].systemSubtype).toBe('context_trim_summary');
    expect(result.outcome.newMessages[3].content).toBe('anchor');
    expect(result.droppedMessages).toHaveLength(0);
  });

  it('33. 跨 24h 边界的 turn 不参与选择性丢弃', () => {
    const messages: Message[] = withAnchor([
      makeTextMsg('old turn', { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 100).toISOString() }),
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '测'.repeat(200) },
          { type: 'text', text: '测'.repeat(200) },
          { type: 'tool_use', id: 'call_straddle', name: 'read', input: { path: '/x' } },
        ],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 99).toISOString(),
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_straddle', content: '测'.repeat(500) }],
        addedAt: new Date(NOW - 10).toISOString(),
      },
    ]);
    // target 远小于压缩后体积：旧实现会进入 selective drop 并切掉跨边界 turn。
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(100) }));

    expect(result.droppedMessages).toHaveLength(0);
    expect(result.outcome.status).toBe('progress');
    expect(result.outcome.newMessages.some(m => Array.isArray(m.content)
      && m.content.some(b => b.type === 'tool_use' && b.id === 'call_straddle'))).toBe(true);
    expect(result.outcome.newMessages.some(m => Array.isArray(m.content)
      && m.content.some(b => b.type === 'tool_result' && b.tool_use_id === 'call_straddle'))).toBe(true);
  });

  it('34. 摘要注入点不拆分跨 24h 边界的 tool pair', () => {
    const messages: Message[] = withAnchor([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '测'.repeat(200) },
          { type: 'text', text: '测'.repeat(200) },
          { type: 'tool_use', id: 'call_boundary', name: 'read', input: { path: '/x' } },
        ],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_boundary', content: 'ok' }],
        addedAt: new Date(NOW - 10).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    const out = result.outcome.newMessages;
    const summaryIdx = out.findIndex(m => m.systemSubtype === 'context_trim_summary');
    const useIdx = out.findIndex(m => Array.isArray(m.content)
      && m.content.some(b => b.type === 'tool_use' && b.id === 'call_boundary'));
    const resultIdx = out.findIndex(m => Array.isArray(m.content)
      && m.content.some(b => b.type === 'tool_result' && b.tool_use_id === 'call_boundary'));

    expect(result.metrics.summaryMessageInjected).toBe(true);
    expect(summaryIdx).toBeGreaterThanOrEqual(0);
    expect(resultIdx).toBe(useIdx + 1);
    expect(summaryIdx < useIdx || summaryIdx > resultIdx).toBe(true);
  });
});


// ─── phase 1154 新增：UTF-8 安全预览边界 ───

function makeToolResultDialog(content: string): Message[] {
  return withAnchor([
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'call_utf8', name: 'read', input: { path: '/x' } }],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 2).toISOString(),
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_utf8', content }],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
    },
  ]);
}

function getToolResultContent(messages: Message[]): string {
  const msg = messages.find(m => Array.isArray(m.content) && m.content[0]?.type === 'tool_result');
  return ((msg?.content as [{ type: 'tool_result'; content: string }])?.[0]?.content) ?? '';
}

describe('trimV2 UTF-8 preview safety', () => {
  it('tool_result 在 100-byte 边界遇 emoji 不切 surrogate pair', () => {
    const content = `${'a'.repeat(PREVIEW_BYTES)}😀${'tail'.repeat(200)}`;
    const result = trimV2(makeToolResultDialog(content), baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    const trimmed = getToolResultContent(result.outcome.newMessages);

    expect(() => assertWellFormedUnicode(trimmed)).not.toThrow();
    expect(Buffer.byteLength(trimmed, 'utf8')).toBeLessThanOrEqual(PREVIEW_BYTES + 120); // prefix + suffix overhead (includes block-id)
    expect(trimmed.startsWith('a'.repeat(PREVIEW_BYTES))).toBe(true);
    expect(trimmed).not.toContain('😀');
    expect(trimmed).toContain('<...>');
  });

  it('system message 带 ] 前缀时在 100-byte 边界遇 emoji 不切 surrogate pair', () => {
    // structural prefix "[system message]" consumes 16 bytes; restBody budget is 100 bytes.
    const restBodyBeforeEmoji = ' '.repeat(PREVIEW_BYTES - 1);
    const messages: Message[] = withAnchor([
      makeSystemMsg('[system message]' + restBodyBeforeEmoji + '😀' + 'tail'.repeat(200), 'task_result', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1),
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    const trimmed = result.outcome.newMessages[0].content as string;

    expect(() => assertWellFormedUnicode(trimmed)).not.toThrow();
    expect(trimmed).toContain('[system message]');
    expect(trimmed).not.toContain('😀');
  });

  it('system message 无 ] 前缀时在 100-byte 边界遇 emoji 不切 surrogate pair', () => {
    const messages: Message[] = withAnchor([
      makeSystemMsg('a'.repeat(PREVIEW_BYTES) + '😀' + 'tail'.repeat(200), 'task_result', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1),
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    const trimmed = result.outcome.newMessages[0].content as string;

    expect(() => assertWellFormedUnicode(trimmed)).not.toThrow();
    expect(trimmed.startsWith('a'.repeat(PREVIEW_BYTES))).toBe(true);
    expect(trimmed).not.toContain('😀');
  });

  it('tool_use 长 string 入参在 100-byte 边界遇 emoji 不切 surrogate pair', () => {
    const messages: Message[] = withAnchor([
      {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'call_utf8_input',
          name: 'write',
          input: { path: '/x', content: `${'a'.repeat(PREVIEW_BYTES)}😀${'tail'.repeat(200)}` },
        }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    const assistant = findMessageWithToolUse(result.outcome.newMessages, 'call_utf8_input')!;
    const tu = (assistant.content as [{ type: 'tool_use'; input: Record<string, unknown> }])[0];
    const trimmed = tu.input.content as string;

    expect(() => assertWellFormedUnicode(trimmed)).not.toThrow();
    expect(trimmed.startsWith('a'.repeat(PREVIEW_BYTES))).toBe(true);
    expect(trimmed).not.toContain('😀');
    expect(trimmed).toContain('<...>');
  });

  it('CJK system message preview 字符数变少但 byte budget 合规', () => {
    // '测' = 3 bytes；100 bytes 最多 33 个字符
    const content = '测'.repeat(300);
    const messages: Message[] = withAnchor([
      makeSystemMsg(content, 'task_result', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1),
    ]);
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(500) }));
    const trimmed = result.outcome.newMessages[0].content as string;

    expect(() => assertWellFormedUnicode(trimmed)).not.toThrow();
    expect(Buffer.byteLength(trimmed, 'utf8')).toBeLessThanOrEqual(PREVIEW_BYTES + 90); // prefix + suffix overhead
    expect(trimmed.startsWith('测'.repeat(33))).toBe(true);
    expect(trimmed).toContain('<...>');
  });
});

describe('trim policy builders — injected ratio boundary values (phase 1861, CM-D1)', () => {
  it('buildProactiveTrimPolicy defaults to 37% proactive target', () => {
    expect(buildProactiveTrimPolicy(2_000)).toEqual({
      kind: 'proactive',
      targetCompleteTokens: 740,
    });
  });

  it('buildProactiveTrimPolicy honours injected targetRatio', () => {
    expect(buildProactiveTrimPolicy(2_000, { targetRatio: 0.5 })).toEqual({
      kind: 'proactive',
      targetCompleteTokens: 1_000,
    });
  });

  it('buildReactiveTrimPolicy defaults to 75% reactive target', () => {
    expect(
      buildReactiveTrimPolicy({ contextWindow: 2_000, explicitMaxTokens: 100 }),
    ).toEqual({
      kind: 'reactive',
      targetCompleteTokens: 1_500,
    });
  });

  it('buildReactiveTrimPolicy honours injected targetRatio', () => {
    expect(
      buildReactiveTrimPolicy({ contextWindow: 2_000, explicitMaxTokens: 100 }, { targetRatio: 0.5 }),
    ).toEqual({
      kind: 'reactive',
      targetCompleteTokens: 1_000,
    });
  });
});


describe('trimV2 message token ledger (phase 2132)', () => {
  it('matches the full-measurement baseline across compression, multiple turn drops and summary insertion', () => {
    const policy = buildProactiveTrimPolicy(200);
    const incremental = trimV2(makeMultiTurnTrimFixture(), baseOpts({ policy }));
    const baseline = trimV2(makeMultiTurnTrimFixture(), baseOpts({
      policy,
      measureComplete: messages => ({
        kind: 'estimated',
        tokens: estimateMessagesTokens(messages),
        method: 'legacy-cl100k',
      }),
    }));

    expect(incremental.droppedMessages.length).toBeGreaterThan(0);
    expect(incremental.metrics.summaryMessageInjected).toBe(true);
    expect(incremental).toEqual(baseline);
    expect(incremental.outcome.after).toBe(estimateMessagesTokens(incremental.outcome.newMessages));
  });

  it('estimates only initial and affected messages, never a full candidate array', () => {
    const audit = { write: vi.fn() } satisfies AuditWriter;
    const estimator = vi.spyOn(llmProvider.llmProviderModelMeasurement, 'estimateMessagesTokens');
    let measuredArrayLengths: number[];
    let result: ReturnType<typeof trimV2>;
    try {
      result = trimV2(makeMultiTurnTrimFixture(), baseOpts({
        policy: buildProactiveTrimPolicy(200),
        audit,
      }));
      measuredArrayLengths = estimator.mock.calls.map(([messages]) => messages.length);
    } finally {
      estimator.mockRestore();
    }

    expect(measuredArrayLengths!.length).toBeGreaterThan(13);
    expect(measuredArrayLengths!.every(length => length === 1)).toBe(true);
    expect(result!.outcome.after).toBe(estimateMessagesTokens(result!.outcome.newMessages));
    const completed = audit.write.mock.calls.find(([event]) => event === CONTEXT_TRIM_COMPLETED);
    expect(completed).toContain('token_count_mode=message_ledger');
    expect(completed).toContain('token_count_full_candidate_scans=0');
    expect(completed?.some(detail => /^token_count_candidate_messages=[1-9]\d*$/.test(detail))).toBe(true);
  });

  it('rebuilds counts between calls after content, blockId and fixed context changes', () => {
    const assistant: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: `before ${'测'.repeat(400)}` }],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
    };
    const messages = withAnchor([assistant]);
    const first = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(1_000) }));
    const text = (assistant.content as [{ type: 'text'; text: string; blockId?: string }])[0];
    text.text = `after ${'改'.repeat(450)}`;
    text.blockId = 'phase2132-assigned-block';

    const second = trimV2(messages, baseOpts({
      fixedTokens: 17,
      policy: buildProactiveTrimPolicy(1_000),
    }));

    expect(second.outcome.before).not.toBe(first.outcome.before);
    expect(second.outcome.before).toBe(17 + estimateMessagesTokens(messages));
    expect(second.outcome.after).toBe(17 + estimateMessagesTokens(second.outcome.newMessages));
    expect(second.outcome.newMessages.some(message => Array.isArray(message.content)
      && message.content.some(block => block.type === 'text' && block.text.includes('phase21')))).toBe(true);
  });
});


describe('trimV2 input measurement capability routing (phase 2138)', () => {
  it('uses an injected additive counter without full candidate scans and matches the nonzero-fixed baseline', () => {
    const policy = buildProactiveTrimPolicy(200);
    const measureMessage = vi.fn((message: Message) => ({
      kind: 'estimated' as const, tokens: estimateMessagesTokens([message]),
      method: 'legacy-cl100k' as const, reason: 'test',
    }));
    const measureComplete = vi.fn((messages: readonly Message[]) => ({
      kind: 'estimated' as const,
      tokens: 17 + estimateMessagesTokens(messages),
      method: 'legacy-cl100k' as const,
      reason: 'baseline',
    }));
    const audit = { write: vi.fn() } satisfies AuditWriter;

    const incremental = trimV2(makeMultiTurnTrimFixture(), baseOpts({
      policy,
      fixedTokens: 17,
      measurementCapability: {
        kind: 'message_additive',
        measureFixed: () => ({ kind: 'estimated' as const, tokens: 17, method: 'legacy-cl100k' as const, reason: 'test' }),
        measureMessage,
      },
      measureComplete,
      audit,
    }));
    const baseline = trimV2(makeMultiTurnTrimFixture(), baseOpts({
      policy,
      measureComplete: messages => ({
        kind: 'estimated',
        tokens: 17 + estimateMessagesTokens(messages),
        method: 'legacy-cl100k',
        reason: 'baseline',
      }),
    }));

    expect(incremental).toEqual(baseline);
    expect(incremental.droppedMessages.length).toBeGreaterThan(0);
    expect(incremental.metrics.summaryMessageInjected).toBe(true);
    expect(measureComplete).not.toHaveBeenCalled();
    expect(measureMessage).toHaveBeenCalled();
    const completed = audit.write.mock.calls.find(([event]) => event === CONTEXT_TRIM_COMPLETED);
    expect(completed).toContain('token_count_mode=message_ledger');
    expect(completed).toContain('token_count_full_candidate_scans=0');
  });

  it.each(['complete_only', 'unknown'] as const)('keeps %s meters on complete measurement', kind => {
    const audit = { write: vi.fn() } satisfies AuditWriter;
    const measureComplete = vi.fn((messages: readonly Message[]) => ({
      kind: 'estimated' as const,
      tokens: estimateMessagesTokens(messages),
      method: 'legacy-cl100k' as const,
      reason: 'complete-only baseline',
    }));

    const result = trimV2(makeMultiTurnTrimFixture(), baseOpts({
      policy: buildProactiveTrimPolicy(200),
      measurementCapability: { kind },
      measureComplete,
      audit,
    }));

    expect(result.droppedMessages.length).toBeGreaterThan(0);
    expect(measureComplete.mock.calls.length).toBeGreaterThan(1);
    expect(measureComplete.mock.calls.every(([messages]) => messages.length > 1)).toBe(true);
    const completed = audit.write.mock.calls.find(([event]) => event === CONTEXT_TRIM_COMPLETED);
    expect(completed).toContain('token_count_mode=complete_measurement');
    expect(completed).toContain(`token_count_capability=${kind}`);
  });
});


describe('Phase 2149 result identity and protected message classification', () => {
  it('keeps same-parameter results in one turn distinct by tool_use_id and blockId', () => {
    const messages = withAnchor([{
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'same-turn-a', name: 'read', input: { path: '/same' } },
        { type: 'tool_use', id: 'same-turn-b', name: 'read', input: { path: '/same' } },
      ],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 2).toISOString(),
    }, {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'same-turn-a', content: `result-a ${'甲'.repeat(400)}`, blockId: 'result-block-a' },
        { type: 'tool_result', tool_use_id: 'same-turn-b', content: `result-b ${'乙'.repeat(400)}`, blockId: 'result-block-b' },
      ],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
    }]);

    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(1_500) }));
    const resultMessage = result.outcome.newMessages.find(message => Array.isArray(message.content)
      && message.content.some(block => block.type === 'tool_result'));
    const blocks = (resultMessage?.content as Array<{
      type: string; tool_use_id: string; content: string; blockId: string;
    }>).filter(block => block.type === 'tool_result');

    expect(blocks).toHaveLength(2);
    expect(blocks.map(block => block.tool_use_id)).toEqual(['same-turn-a', 'same-turn-b']);
    expect(blocks.map(block => block.blockId)).toEqual(['result-block-a', 'result-block-b']);
    expect(blocks[0].content).toContain('result-a');
    expect(blocks[1].content).toContain('result-b');
    expect(result.metrics.supersededRedundantResults).toBe(0);
  });

  it('does not shorten or mutate an origin=user array message even when it contains tool_result', () => {
    const original: Message = {
      role: 'user',
      origin: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'user-owned-result',
        content: `用户原文 ${'测'.repeat(500)}`,
        blockId: 'user-owned-block',
      }],
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
    };
    const messages = withAnchor([original]);
    const before = JSON.stringify(messages);

    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(50) }));

    expect(result.outcome.newMessages[0]).toBe(original);
    expect(result.outcome.newMessages[0]).toEqual(original);
    expect(JSON.stringify(messages)).toBe(before);
    expect(result.metrics.collapsedToolResults).toBe(0);
  });

  it('filters system-origin tool_result blocks by tool_use_id without orphaning a retained send pair', () => {
    const messages = withAnchor([
      makeTextMsg('old request', { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 3).toISOString() }),
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'remove-read', name: 'read', input: { path: '/x' } },
          { type: 'tool_use', id: 'keep-send', name: 'send', input: { content: 'keep input' } },
        ],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 2).toISOString(),
      },
      {
        role: 'user',
        origin: 'system',
        content: [
          { type: 'tool_result', tool_use_id: 'remove-read', content: 'remove result' },
          { type: 'tool_result', tool_use_id: 'keep-send', content: 'keep result' },
        ],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);

    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(50) }));
    const out = result.outcome.newMessages;

    expect(findMessageWithToolUse(out, 'keep-send')).toBeDefined();
    expect(out.some(message => Array.isArray(message.content)
      && message.content.some(block => block.type === 'tool_result'
        && block.tool_use_id === 'keep-send' && block.content === 'keep result'))).toBe(true);
    expect(findMessageWithToolUse(out, 'remove-read')).toBeUndefined();
    expect(out.some(message => Array.isArray(message.content)
      && message.content.some(block => block.type === 'tool_result'
        && block.tool_use_id === 'remove-read'))).toBe(false);
  });
});


describe('Phase 2149 bounded candidate stages and final summary measurement', () => {
  it('rejects a removal candidate that would create consecutive plain user messages', () => {
    const messages = withAnchor([
      makeTextMsg('first user', { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 3).toISOString() }),
      {
        role: 'assistant',
        content: [{ type: 'text', text: '测'.repeat(500) }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 2).toISOString(),
      },
      makeTextMsg('second user', { addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString() }),
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'second response ' + '测'.repeat(500) }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
    ]);

    const audit = { write: vi.fn() };
    const result = trimV2(messages, baseOpts({ policy: buildProactiveTrimPolicy(50), audit }));
    const out = result.outcome.newMessages;
    expect(out.some(message => message.role === 'assistant')).toBe(true);
    expect(audit.write.mock.calls.some(([event, ...details]) => event === 'context_trim_candidate'
      && details.includes('stage=old_remove')
      && details.includes('skip_reason=dialog_shape_violation'))).toBe(true);
  });

  it('continues at the shifted segment after a whole removal and stops before the next candidate once target is reached', () => {
    const old = (offset: number) => new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 100 + offset).toISOString();
    const system = makeSystemMsg(`[system message] ${'x'.repeat(500)}`, 'task_result', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 101);
    const turn = (name: string, offset: number): Message[] => [
      makeTextMsg(`u${name}`, { addedAt: old(offset) }),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: `${name} ${'测'.repeat(500)}` },
          { type: 'tool_use', id: `send-${name}`, name: 'send', input: { content: 'keep' } },
        ],
        addedAt: old(offset + 1),
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `send-${name}`, content: 'sent' }],
        addedAt: old(offset + 2),
      },
    ];
    const messages = [
      system,
      ...turn('a1', 0), ...turn('a2', 3), ...turn('a3', 6),
      makeTextMsg('anchor'),
    ];
    const weight = (message: Message): number => {
      if (message.systemSubtype === 'context_trim_summary') return 0;
      if (message === system || message.content === system.content) return 30;
      if (message.role === 'assistant' && typeof message.content !== 'string'
          && message.content.some(block => block.type === 'text')) return 50;
      return 10;
    };
    const measureComplete = vi.fn((candidate: readonly Message[]) => ({
      kind: 'estimated' as const,
      tokens: candidate.reduce((sum, message) => sum + weight(message), 0),
      method: 'deepseek-v41-text' as const, reason: 'test',
    }));
    const hasText = (name: string) => (message: Message) => message.role === 'assistant'
      && typeof message.content !== 'string'
      && message.content.some(block => block.type === 'text' && block.text.startsWith(name));

    const result = trimV2(messages, baseOpts({
      policy: buildProactiveTrimPolicy(200, { targetRatio: 1 }),
      measureComplete,
    }));
    const out = result.outcome.newMessages;

    expect(out.some(message => message.content === system.content)).toBe(false);
    expect(out.some(hasText('a1'))).toBe(false);
    expect(out.some(hasText('a2'))).toBe(true);
    expect(out.some(hasText('a3'))).toBe(true);
    expect(result.outcome.status).toBe('target_reached');
    expect(result.outcome.after).toBe(180);
  });

  it.each([
    { summaryTokens: 50, expectedStatus: 'target_reached' as const },
    { summaryTokens: 70, expectedStatus: 'progress' as const },
  ])('uses the final summary candidate for status when summary tokens=$summaryTokens', ({ summaryTokens, expectedStatus }) => {
    const messages = withAnchor([
      makeSystemMsg(`[system message] ${'测'.repeat(500)}`, 'task_result', NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1),
    ]);
    const measure = (candidate: readonly Message[]) => {
      const hasSummary = candidate.some(message => message.systemSubtype === 'context_trim_summary');
      const hasCollapsed = candidate.some(message => typeof message.content === 'string' && message.content.includes('<...>'));
      return {
        kind: 'estimated' as const,
        tokens: hasSummary ? summaryTokens : hasCollapsed ? 40 : 100,
        method: 'deepseek-v41-text' as const, reason: 'test',
      };
    };

    const result = trimV2(messages, baseOpts({
      policy: buildProactiveTrimPolicy(100, { targetRatio: 0.5 }),
      measureComplete: measure,
    }));

    expect(result.metrics.summaryMessageInjected).toBe(true);
    expect(result.outcome.status).toBe(expectedStatus);
    expect(result.outcome.after).toBe(summaryTokens);
    expect(measure(result.outcome.newMessages).tokens).toBe(result.outcome.after);
  });
});


describe('Phase 2149 reactive stage audit order', () => {
  it('enumerates old shorten/remove before new shorten/remove', () => {
    const audit = { write: vi.fn() } satisfies AuditWriter;
    const result = trimV2(makeMultiTurnTrimFixture(), baseOpts({
      policy: buildReactiveTrimPolicy({ contextWindow: 0, explicitMaxTokens: 9_999 }),
      audit,
    }));
    const stages = audit.write.mock.calls
      .filter(([event]) => event === 'context_trim_candidate')
      .map(([, stage]) => stage);
    const first = (stage: string) => stages.indexOf(`stage=${stage}`);

    expect(result.outcome.status).toBe('progress');
    expect(first('old_shorten')).toBeGreaterThanOrEqual(0);
    expect(first('old_remove')).toBeGreaterThan(first('old_shorten'));
    expect(first('new_shorten')).toBeGreaterThan(first('old_remove'));
    expect(first('new_remove')).toBeGreaterThan(first('new_shorten'));
  });
});
