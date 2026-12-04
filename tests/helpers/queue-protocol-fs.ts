/**
 * Test double adapter for the queue-protocol admission and immutable publish.
 *
 * Partial FileSystem fakes predate the root marker and often omit `read`,
 * `syncSync`, `linkExclusiveSync` or return non-durable write receipts.
 * Production requires the marker, durable receipts and exclusive links, so
 * this adapter exposes an already-activated `{version:3}` protocol and a small
 * shadow of `writeAtomic` bytes for exclusive-link publishing. It never
 * bypasses a test's own task-write failure: only the protocol path is answered
 * unconditionally. `stubMissingWriteAtomic` is for cancel/move-race fakes that
 * do not implement writes at all; callers must opt in explicitly.
 */
export interface QueueProtocolFsOptions {
  readonly stubMissingWriteAtomic?: boolean;
}

export function withQueueProtocol<T extends object>(
  fs: T,
  options: QueueProtocolFsOptions = {},
): T {
  const target = fs as unknown as Record<string, unknown>;
  const shadow = new Map<string, string>();
  return new Proxy(fs, {
    get(obj, prop) {
      if (prop === 'read') {
        return async (path: string) => {
          if (path === 'tasks/queues/protocol.json') return JSON.stringify({ version: 3 });
          const read = (obj as unknown as { read?: (p: string) => Promise<string> }).read;
          if (read === undefined) {
            const content = shadow.get(path);
            if (content === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            return content;
          }
          try {
            return await read.call(obj, path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT' && shadow.has(path)) return shadow.get(path)!;
            throw error;
          }
        };
      }
      if (prop === 'exists' || prop === 'existsSync') {
        return (path: string) => {
          if (shadow.has(path)) return true;
          const exists = (obj as unknown as { exists?: (p: string) => unknown; existsSync?: (p: string) => unknown })[prop as 'exists' | 'existsSync'];
          return exists === undefined ? false : exists.call(obj, path);
        };
      }
      if (prop === 'delete') {
        return async (path: string) => {
          shadow.delete(path);
          const remove = (obj as unknown as { delete?: (p: string) => Promise<void> }).delete;
          if (remove === undefined) return undefined;
          return remove.call(obj, path);
        };
      }
      if (prop === 'writeAtomic') {
        return async (path: string, content: string) => {
          shadow.set(path, content);
          const write = (obj as unknown as { writeAtomic?: (p: string, c: string) => Promise<unknown> }).writeAtomic;
          if (write === undefined) {
            if (options.stubMissingWriteAtomic === true) return { kind: 'durable' };
            throw new Error('writeAtomic is not implemented');
          }
          const receipt = await write.call(obj, path, content);
          return receipt ?? (options.stubMissingWriteAtomic === true ? { kind: 'durable' } : receipt);
        };
      }
      if (prop === 'linkExclusiveSync') {
        return (from: string, to: string) => {
          const native = (obj as unknown as { linkExclusiveSync?: (a: string, b: string) => void }).linkExclusiveSync;
          if (native !== undefined) return native.call(obj, from, to);
          if (!shadow.has(from)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          if (shadow.has(to)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
          shadow.set(to, shadow.get(from)!);
        };
      }
      if (prop === 'syncSync') {
        return (path: string) => {
          const sync = (obj as unknown as { syncSync?: (p: string) => void }).syncSync;
          if (sync !== undefined) return sync.call(obj, path);
          return undefined;
        };
      }
      const value = Reflect.get(obj, prop) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(obj) : value;
    },
  }) as T;
}
