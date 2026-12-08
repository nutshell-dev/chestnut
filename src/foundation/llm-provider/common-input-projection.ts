/** @module L1.LLMProvider.CommonInputProjection */
import type { CompleteInput, CompleteInputMessage, CompleteInputTool } from './input-meter-types.js';
import { unsupported } from './input-projection-error.js';
import { structuredTextSource } from './structured-text-source.js';

export { CommonInputProjectionUnsupported } from './input-projection-error.js';

/** Versioned projection key; this is not a provider wire-template revision. */
export const COMMON_INPUT_PROJECTION_REVISION = 'common-input-stream-v2' as const;

export type CommonInputTextSource = Iterable<string>;

type ContentFrame =
  | { kind: 'value'; value: unknown }
  | { kind: 'array'; value: unknown[]; index: number }
  | { kind: 'part'; value: unknown }
  | { kind: 'leave'; value: object };

/** Iterate content arrays with cursors so nested tool results cannot overflow the call stack. */
function* contentTextSources(content: unknown): Generator<CommonInputTextSource> {
  const stack: ContentFrame[] = [{ kind: 'value', value: content }];
  const ancestors = new Set<object>();

  while (stack.length > 0) {
    const frame = stack.pop() as ContentFrame;
    if (frame.kind === 'leave') {
      ancestors.delete(frame.value);
      continue;
    }
    if (frame.kind === 'array') {
      if (frame.index === frame.value.length) continue;
      const part = frame.value[frame.index];
      frame.index += 1;
      stack.push(frame, { kind: 'part', value: part });
      continue;
    }
    if (frame.kind === 'value') {
      if (typeof frame.value === 'string') {
        yield [frame.value];
        continue;
      }
      if (!Array.isArray(frame.value)) unsupported('non_text_content');
      if (ancestors.has(frame.value)) unsupported('cyclic_content');
      ancestors.add(frame.value);
      stack.push(
        { kind: 'leave', value: frame.value },
        { kind: 'array', value: frame.value, index: 0 },
      );
      continue;
    }

    const part = frame.value;
    if (part === null || typeof part !== 'object' || Array.isArray(part)) {
      unsupported('non_text_content');
    }
    const block = part as Record<string, unknown>;
    switch (block.type) {
      case 'text':
        if (typeof block.text !== 'string') unsupported('non_text_content');
        yield [block.text];
        break;
      case 'thinking':
        if (typeof block.thinking !== 'string') unsupported('non_text_content');
        yield [block.thinking];
        break;
      case 'tool_use':
        if (typeof block.name !== 'string') unsupported('non_text_content');
        yield [block.name];
        yield structuredTextSource(block.input ?? {}, 'sorted');
        break;
      case 'tool_result':
        if (typeof block.content !== 'string' && !Array.isArray(block.content)) {
          unsupported('non_text_content');
        }
        stack.push({ kind: 'value', value: block.content });
        break;
      default:
        unsupported('non_text_content');
    }
  }
}

function messageRole(message: CompleteInputMessage | null): unknown {
  return message?.role;
}

function assertMessageRole(message: CompleteInputMessage): void {
  const role = messageRole(message);
  if (role !== 'system' && role !== 'user' && role !== 'assistant') {
    unsupported(`role:${String(role)}`);
  }
}

function* toolTextSources(tool: CompleteInputTool): Generator<CommonInputTextSource> {
  if (tool === null || typeof tool !== 'object' || Array.isArray(tool)
    || typeof tool.name !== 'string' || typeof tool.description !== 'string') {
    unsupported('invalid_tool_definition');
  }
  yield [tool.name];
  yield [tool.description];
  yield structuredTextSource(tool.input_schema, 'sorted');
}

/** Lazy logical text sources for one message; every source must be consumed. */
export function* commonMessageTextSources(
  message: CompleteInputMessage,
): Generator<CommonInputTextSource> {
  assertMessageRole(message);
  yield* contentTextSources(message.content);
}

/** Lazy logical text sources for the fixed system/tool portion of an input. */
export function* commonFixedTextSources(
  input: Pick<CompleteInput, 'system' | 'tools'>,
): Generator<CommonInputTextSource> {
  if (input.system !== undefined && typeof input.system !== 'string') unsupported('non_text_system');
  if (input.tools !== undefined && !Array.isArray(input.tools)) unsupported('tools_not_array');
  if (input.system !== undefined) yield [input.system];
  for (const tool of input.tools ?? []) yield* toolTextSources(tool);
}

/**
 * Extract explicit text, thinking, tool declarations and tool calls/results without
 * aggregate size, collection, depth or node quotas. Validation completes only when
 * all returned sources have been consumed.
 */
export function* commonInputTextSources(input: CompleteInput): Generator<CommonInputTextSource> {
  if (!Array.isArray(input.messages)) unsupported('messages_not_array');
  if (input.system !== undefined && typeof input.system !== 'string') unsupported('non_text_system');
  if (input.system !== undefined && input.messages.some(message => messageRole(message) === 'system')) {
    unsupported('duplicate_system');
  }
  if (input.tools !== undefined && !Array.isArray(input.tools)) unsupported('tools_not_array');
  if (input.system !== undefined) yield [input.system];
  for (const message of input.messages) yield* commonMessageTextSources(message);
  for (const tool of input.tools ?? []) yield* toolTextSources(tool);
}
