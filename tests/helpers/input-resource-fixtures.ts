/** Synthetic only. No runtime instance reads and no real credentials. */
export function manyMessages(count = 4_103) {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
    content: `history-${index}`,
    addedAt: '2026-01-01T00:00:00.000Z',
  }));
}

export function deepJson(depth: number): unknown {
  let value: unknown = 'leaf';
  for (let index = 0; index < depth; index += 1) value = { child: value };
  return value;
}

export function offlineAnthropicResponse(text = 'ok') {
  const frames = [
    { type: 'message_start', message: { id: 'fixture-message', role: 'assistant', content: [], usage: { input_tokens: 15, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return new Response(frames.map(event =>
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
