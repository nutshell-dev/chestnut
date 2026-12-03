import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';

describe('phase 1351: EventLoop consumer-owned Runtime capability', () => {
  it('EventLoop source no longer imports the concrete Runtime type', () => {
    const files = [
      'src/core/event-loop/types.ts',
      'src/core/event-loop/event-loop.ts',
      'src/core/event-loop/stream-callbacks.ts',
    ];
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      expect(source).not.toMatch(/import type \{[^}]*\bRuntime\b[^}]*\} from ['"]\.\.\/runtime\/index\.js['"]/s);
    }
  });

  it('the public EventLoop barrel exposes capability types without runtime values', () => {
    const source = fs.readFileSync('src/core/event-loop/index.ts', 'utf8');
    expect(source).toMatch(/export type \{[^}]*\bEventLoopRuntime\b[^}]*\bEventLoopTraceSource\b[^}]*\} from ['"]\.\/types\.js['"]/s);
  });
});
