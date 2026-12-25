// Minimal ambient types for L2-L5 when compiled with lib: ["ES2022"], types: [].
// Only language/WHATWG-neutral cancellation & cloning primitives are exposed;
// all host OS, I/O, timer, process, console, Buffer and network APIs remain absent.

interface AbortSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  onabort: ((this: AbortSignal, ev: unknown) => unknown) | null;
  throwIfAborted(): void;
  addEventListener(
    type: 'abort',
    listener: (this: AbortSignal, ev: unknown) => unknown,
    options?: boolean | { once?: boolean },
  ): void;
  removeEventListener(
    type: 'abort',
    listener: (this: AbortSignal, ev: unknown) => unknown,
    options?: boolean | { capture?: boolean },
  ): void;
}

declare var AbortSignal: {
  prototype: AbortSignal;
  abort(reason?: unknown): AbortSignal;
  any(signals: Iterable<AbortSignal>): AbortSignal;
  timeout(milliseconds: number): AbortSignal;
};

interface AbortController {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}

declare var AbortController: {
  prototype: AbortController;
  new (): AbortController;
};

declare function structuredClone<T>(value: T): T;
