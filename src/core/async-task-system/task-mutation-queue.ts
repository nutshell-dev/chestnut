/**
 * Phase 2296 Step C: ATS-private per-task short critical section.
 *
 * `_runHeldWork` tracks shutdown, not mutual exclusion. This queue serializes
 * only short, synchronous-ish state transitions for one full task id while
 * leaving different tasks independent. It is a handle, not a durable fact:
 * the task/completion/cancel-intent files remain the authority across restarts.
 *
 * Rules enforced here:
 * - same-id external calls are queued in registration order and never run
 *   concurrently, including a call that arrives after the first action began;
 * - different ids proceed independently;
 * - the lock is released in `finally`, including after a rejected action, and
 *   one action's rejection never poisons the calls queued behind it.
 *
 * Call-structure constraint (not a runtime detector): code inside an action,
 * and anything it awaits, must not call `run` again for the same id. The
 * `held` set is observation only and must never turn "busy" into a rejection.
 *
 * It deliberately has no knowledge of executors, LLM, Messaging, or shutdown.
 */

export class TaskMutationQueue {
  /** Tail of the per-id chain; resolves when the queued predecessor finishes. */
  private readonly tails = new Map<string, Promise<void>>();
  /** Ids whose action is currently executing in this queue. */
  private readonly held = new Set<string>();

  /** True while an action for this id is executing (not merely queued). */
  isHeld(taskId: string): boolean {
    return this.held.has(taskId);
  }

  async run<T>(taskId: string, action: () => Promise<T> | T): Promise<T> {
    const previous = this.tails.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // The stored tail resolves only when this action releases; rejection of the
    // action is observed by its caller and does not poison the chain.
    const tail = previous.then(() => gate, () => gate);
    this.tails.set(taskId, tail);

    await previous;
    this.held.add(taskId);
    try {
      return await action();
    } finally {
      this.held.delete(taskId);
      release();
      if (this.tails.get(taskId) === tail) this.tails.delete(taskId);
    }
  }

  /** Process-local observation only; not a durable task fact. */
  get heldTaskIds(): readonly string[] {
    return [...this.held];
  }
}
