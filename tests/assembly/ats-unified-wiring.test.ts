/**
 * Phase 2296 Step R1: production wiring surface.
 *
 * The factory must build a working completion owner/driver from the ATS fs and
 * the production Assembly must no longer construct a business DeliverySink.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import { InMemoryShortIdIndex } from '../../src/core/async-task-system/short-id-index.js';
import { createAsyncTaskSystem } from '../../src/core/async-task-system/system.js';
import { makeTaskExecutionStub, makeTaskSystemDeps } from '../helpers/task-system.js';
import { QUEUE_PROTOCOL_SUPPORTED_VERSION, readQueueProtocol } from '../../src/core/async-task-system/queue-protocol.js';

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

  it('Assembly no longer constructs or injects the business DeliverySink', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'src/assembly/business-systems.ts'), 'utf8');
    expect(source).not.toContain('createStandardDeliverySink');
    expect(source).not.toMatch(/deliverySink\s*,/);
  });
});
