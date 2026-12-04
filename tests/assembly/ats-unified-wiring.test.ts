/**
 * Phase 2296 Step R1: production wiring surface.
 *
 * The factory must build a working completion owner/driver from the ATS fs and
 * the production Assembly must no longer construct a business DeliverySink.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { NodeFileSystem, type AtomicWriteResult, type FileEntry, type ListOptions } from '../../src/foundation/fs/index.js';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import { InMemoryShortIdIndex } from '../../src/core/async-task-system/short-id-index.js';
import { createAsyncTaskSystem } from '../../src/core/async-task-system/system.js';
import { makeTaskExecutionStub, makeTaskSystemDeps } from '../helpers/task-system.js';
import { QUEUE_PROTOCOL_SUPPORTED_VERSION, TASKS_QUEUES_PROTOCOL_FILE, readQueueProtocol } from '../../src/core/async-task-system/queue-protocol.js';
import type { WatcherFactory } from '../../src/foundation/file-watcher/index.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return { promise, resolve };
}

class LateInitializationFaultFs extends NodeFileSystem {
  failActivationWrite = true;

  override async writeAtomic(recordPath: string, content: string): Promise<AtomicWriteResult> {
    if (this.failActivationWrite && recordPath === TASKS_QUEUES_PROTOCOL_FILE) {
      const error = new Error('injected fatal activation EIO') as NodeJS.ErrnoException;
      error.code = 'EIO';
      throw error;
    }
    return super.writeAtomic(recordPath, content);
  }
}

class RecoverableCancellationScanFs extends NodeFileSystem {
  private failOnce = true;
  private deliveryScanned = false;
  private runningReadsAfterDelivery = 0;

  override async list(recordPath: string, options?: ListOptions): Promise<FileEntry[]> {
    if (recordPath === 'tasks/queues/results/delivery-packets') this.deliveryScanned = true;
    if (this.deliveryScanned && recordPath === 'tasks/queues/running') {
      this.runningReadsAfterDelivery += 1;
      if (this.failOnce && this.runningReadsAfterDelivery === 2) {
        this.failOnce = false;
        const error = new Error('injected recoverable cancellation scan EIO') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
    }
    return super.list(recordPath, options);
  }
}

class ActivationRetryFs extends NodeFileSystem {
  failActivationWrite = false;
  activationBarrier?: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> };

  override async writeAtomic(recordPath: string, content: string): Promise<AtomicWriteResult> {
    if (recordPath === TASKS_QUEUES_PROTOCOL_FILE) {
      if (this.activationBarrier) {
        this.activationBarrier.entered.resolve();
        await this.activationBarrier.release.promise;
      }
      if (this.failActivationWrite) {
        const error = new Error('injected activation write failure') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
    }
    return super.writeAtomic(recordPath, content);
  }
}

function makeAudit(): AuditLog {
  return {
    write: () => { /* no-op */ },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
}

describe('Phase 2296 Step R1: ATS production wiring', () => {
  let tmpDir: string;
  let clawDir: string;
  let nodeFs: NodeFileSystem;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-wiring-');
    clawDir = path.join(tmpDir, 'claw');
    nodeFs = new NodeFileSystem({ baseDir: clawDir });
    fs.mkdirSync(clawDir, { recursive: true });
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  it('factory needs no injected DeliverySink/driver/terminal port and activates v3 on initialize', async () => {
    const { deliverySink: _legacySink, ...deps } = makeTaskSystemDeps(undefined, nodeFs, clawDir);
    const system = createAsyncTaskSystem(clawDir, nodeFs, {
      auditWriter: makeAudit(),
      shortIdIndex: new InMemoryShortIdIndex(),
      ...deps,
      execution: makeTaskExecutionStub(),
    });
    await system.initialize();
    // v3 is the current supported activation version; update with the contract,
    // never loosen this to "any version".
    expect(QUEUE_PROTOCOL_SUPPORTED_VERSION).toBe(3);
    expect(await readQueueProtocol(nodeFs)).toEqual({ version: 3, source: 'file' });
    const snapshot = (system as unknown as { deliveryDriver: { observe(): { stopped: boolean } } }).deliveryDriver.observe();
    expect(snapshot.stopped).toBe(false);
    await system.shutdown(5_000).catch(() => undefined);
  });

  it('B05: a failed activation can be retried on the same system with exactly one handle set', async () => {
    const faulty = new ActivationRetryFs({ baseDir: clawDir });
    faulty.failActivationWrite = true;
    let created = 0;
    let active = 0;
    let closed = 0;
    const createWatcher: WatcherFactory = watchPath => {
      created += 1;
      active += 1;
      return {
        close: async () => { closed += 1; active -= 1; },
        isActive: () => active > 0,
        getPath: () => watchPath,
      };
    };
    const { deliverySink: _legacySink, ...deps } = makeTaskSystemDeps(undefined, faulty, clawDir);
    const system = createAsyncTaskSystem(clawDir, faulty, {
      auditWriter: makeAudit(), shortIdIndex: new InMemoryShortIdIndex(), ...deps,
      execution: makeTaskExecutionStub(), createWatcher,
    });
    await expect(system.initialize()).rejects.toMatchObject({ code: 'EIO' });
    faulty.failActivationWrite = false;
    await system.initialize();
    await system.startDispatch();
    await system.startDispatch();
    expect(created).toBe(1);
    expect(active).toBe(1);
    const drivers = system as unknown as {
      deliveryDriver: { observe(): { stopped: boolean } };
      cancellationDriver: { observe(): { stopped: boolean } };
    };
    expect(drivers.deliveryDriver.observe().stopped).toBe(false);
    expect(drivers.cancellationDriver.observe().stopped).toBe(false);
    await system.requestShutdown().completion;
    expect(closed).toBe(1);
    expect(active).toBe(0);
    expect(drivers.deliveryDriver.observe().stopped).toBe(true);
    expect(drivers.cancellationDriver.observe().stopped).toBe(true);
  });

  it('B05: a late scan failure cleans both drivers and the same system retries with one handle set', async () => {
    const faulty = new LateInitializationFaultFs({ baseDir: clawDir });
    let created = 0;
    let active = 0;
    let closed = 0;
    const createWatcher: WatcherFactory = watchPath => {
      created += 1;
      active += 1;
      return {
        close: async () => { closed += 1; active -= 1; },
        isActive: () => active > 0,
        getPath: () => watchPath,
      };
    };
    const { deliverySink: _legacySink, ...deps } = makeTaskSystemDeps(undefined, faulty, clawDir);
    const system = createAsyncTaskSystem(clawDir, faulty, {
      auditWriter: makeAudit(), shortIdIndex: new InMemoryShortIdIndex(), ...deps,
      execution: makeTaskExecutionStub(), createWatcher,
    });
    await expect(system.initialize()).rejects.toMatchObject({ code: 'EIO' });
    const drivers = system as unknown as {
      deliveryDriver: { observe(): { stopped: boolean } };
      cancellationDriver: { observe(): { stopped: boolean } };
    };
    expect(drivers.deliveryDriver.observe().stopped).toBe(false);
    expect(drivers.cancellationDriver.observe().stopped).toBe(false);
    faulty.failActivationWrite = false;
    await system.initialize();
    await system.startDispatch();
    await system.startDispatch();
    expect(created).toBe(1);
    expect(active).toBe(1);
    await system.requestShutdown().completion;
    expect(closed).toBe(1);
    expect(active).toBe(0);
    expect(drivers.deliveryDriver.observe().stopped).toBe(true);
    expect(drivers.cancellationDriver.observe().stopped).toBe(true);
  });

  it('R4-03: a cancellation initial-scan EIO resolves, retains the driver failure and keeps one handle set', async () => {
    const faulty = new RecoverableCancellationScanFs({ baseDir: clawDir });
    let created = 0;
    let active = 0;
    let closed = 0;
    const createWatcher: WatcherFactory = watchPath => {
      created += 1;
      active += 1;
      return {
        close: async () => { closed += 1; active -= 1; },
        isActive: () => active > 0,
        getPath: () => watchPath,
      };
    };
    const { deliverySink: _legacySink, ...deps } = makeTaskSystemDeps(undefined, faulty, clawDir);
    const system = createAsyncTaskSystem(clawDir, faulty, {
      auditWriter: makeAudit(), shortIdIndex: new InMemoryShortIdIndex(), ...deps,
      execution: makeTaskExecutionStub(), createWatcher,
    });

    await expect(system.initialize()).resolves.toBeUndefined();
    const drivers = system as unknown as {
      cancellationDriver: { observe(): { stopped: boolean; failures: ReadonlyArray<{ context: string }> } };
    };
    expect(drivers.cancellationDriver.observe().failures.some(failure =>
      failure.context === 'cancellation_scan_directory')).toBe(true);
    await system.startDispatch();
    await system.startDispatch();
    expect(created).toBe(1);
    expect(active).toBe(1);
    await system.requestShutdown().completion;
    expect(closed).toBe(1);
    expect(active).toBe(0);
  });

  it('B05: shutdown interleaved with blocked activation cannot create late watcher or driver handles', async () => {
    const faulty = new ActivationRetryFs({ baseDir: clawDir });
    const entered = deferred();
    const release = deferred();
    faulty.activationBarrier = { entered, release };
    const createWatcher = vi.fn();
    const { deliverySink: _legacySink, ...deps } = makeTaskSystemDeps(undefined, faulty, clawDir);
    const system = createAsyncTaskSystem(clawDir, faulty, {
      auditWriter: makeAudit(), shortIdIndex: new InMemoryShortIdIndex(), ...deps,
      execution: makeTaskExecutionStub(), createWatcher: createWatcher as unknown as WatcherFactory,
    });
    const initialization = system.initialize();
    await entered.promise;
    const shutdown = system.requestShutdown();
    const rejected = expect(initialization).rejects.toThrow('stopping');
    release.resolve();
    await rejected;
    await shutdown.completion;
    expect(createWatcher).not.toHaveBeenCalled();
    const drivers = system as unknown as {
      deliveryDriver: { observe(): { stopped: boolean } };
      cancellationDriver: { observe(): { stopped: boolean } };
    };
    expect(drivers.deliveryDriver.observe().stopped).toBe(true);
    expect(drivers.cancellationDriver.observe().stopped).toBe(true);
    await expect(system.startDispatch()).rejects.toThrow('initialization is not complete');
    await expect(system.initialize()).rejects.toThrow('stopping');
    expect(createWatcher).not.toHaveBeenCalled();
  });

  it('Assembly no longer constructs or injects the business DeliverySink', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/assembly/business-systems.ts'), 'utf8');
    expect(source).not.toContain('createStandardDeliverySink');
    expect(source).not.toMatch(/deliverySink\s*,/);
  });
});
