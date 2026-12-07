/** Phase2321 追加计划的合成响应夹具；仅包含假数据，复制到 tests/helpers/ 后使用。 */
export type EvidenceProtocol = 'openai' | 'openai-responses' | 'anthropic';
export type EvidenceContent = 'text' | 'thinking' | 'tool';
export const EVIDENCE_SENTINEL = 'P2321-CONTENT-中文';
export function evidenceWire(protocol: EvidenceProtocol, kind: EvidenceContent, text = EVIDENCE_SENTINEL): string {
  const args = JSON.stringify({ q: text });
  const frames: unknown[] = [];
  if (protocol === 'openai') {
    const delta = kind === 'text' ? { content: text } : kind === 'thinking' ? { reasoning_content: text } : { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: args } }] };
    frames.push({ id: 'chat_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] });
    frames.push({ id: 'chat_1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: kind === 'tool' ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  }
  if (protocol === 'anthropic') {
    frames.push({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'probe-model', content: [], usage: { input_tokens: 1, output_tokens: 0 } } });
    const block = kind === 'text' ? { type: 'text', text: '' } : kind === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : { type: 'tool_use', id: 'call_1', name: 'lookup', input: {} };
    const delta = kind === 'text' ? { type: 'text_delta', text } : kind === 'thinking' ? { type: 'thinking_delta', thinking: text } : { type: 'input_json_delta', partial_json: args };
    frames.push({ type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta });
    if (kind === 'thinking') frames.push({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'FAKE-SIGNATURE' } });
    frames.push({ type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: kind === 'tool' ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' });
  } else {
    const item = kind === 'text' ? { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] } : kind === 'thinking' ? { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text }] } : { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: args, status: 'completed' };
    const initial = kind === 'text' ? { ...item, content: [], status: 'in_progress' } : kind === 'thinking' ? { ...item, summary: [] } : { ...item, arguments: '', status: 'in_progress' };
    frames.push({ type: 'response.created', response: { id: 'r_1' } }, { type: 'response.output_item.added', output_index: 0, item: initial });
    if (kind === 'text') frames.push({ type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg_1', part: { type: 'output_text', text: '', annotations: [] } }, { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: text });
    else if (kind === 'thinking') frames.push({ type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, item_id: 'rs_1', delta: text });
    else frames.push({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: args });
    frames.push({ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: 'r_1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
  }
  return frames.map(frame => `event: ${(frame as { type: string }).type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
}
export function evidenceResponse(protocol: EvidenceProtocol, kind: EvidenceContent, text = EVIDENCE_SENTINEL): Response {
  return new Response(evidenceWire(protocol, kind, text), { headers: { 'content-type': 'text/event-stream' } });
}
