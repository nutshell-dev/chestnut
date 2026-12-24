import * as path from 'node:path';
import { createAuditReader, createAuditWriter } from '../../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../../src/foundation/fs/node-fs.js';
import {
  createVersionStore,
  deleteVersionStoreLibrary,
  inspectVersionRepository,
  type VersionId,
  type VersionStore,
} from '../../../../src/foundation/version-store/index.js';
import type { VersionStoreAccess } from '../../../../src/core/evolution-system/version-store-access.js';
import {
  createMemoryVersionEngineWorld,
  type MemoryVersionEngineWorld,
} from '../../../utils/memory-version-engine.js';
import { createNoFsyncFileSystem } from '../../../utils/no-fsync-fs.js';

export function createRealAudit(
  root: string,
  durability: 'no-fsync' | 'real' = 'no-fsync',
  fileName = 'audit.tsv',
) {
  const auditDir = path.join(root, 'audit');
  const auditFs = durability === 'real'
    ? new NodeFileSystem({ baseDir: auditDir })
    : createNoFsyncFileSystem(auditDir);
  const audit = createAuditWriter(auditFs, fileName);
  const reader = createAuditReader(auditFs, fileName);
  return {
    audit,
    auditPath: path.join(auditDir, fileName),
    readEvents: async (): Promise<Array<[string, ...string[]]>> => {
      const out: Array<[string, ...string[]]> = [];
      for await (const rec of reader.read()) {
        out.push([rec.type, ...rec.cols]);
      }
      return out;
    },
    dispose: (): void => {
      reader.close();
      audit.dispose?.();
    },
  };
}

export function createLightweightVersionStoreAccess(
  world: MemoryVersionEngineWorld = createMemoryVersionEngineWorld(),
): VersionStoreAccess {
  return {
    inspectRepository: opts => inspectVersionRepository({ ...opts, engineProvider: world }),
    openStore: opts => createVersionStore({ ...opts, engineProvider: world }),
    deleteLibrary: deleteVersionStoreLibrary,
  };
}

export type ObservedBeforeMethod =
  | 'begin' | 'save' | 'publish' | 'exportVersion'
  | 'openStore' | 'inspectRepository' | 'deleteLibrary';

type AfterPublishFault = unknown | ((applied: { version: VersionId }) => unknown);

export function createObservedVersionStoreAccess(base: VersionStoreAccess = createLightweightVersionStoreAccess()) {
  const calls: Array<{ method: string; operationId?: string }> = [];
  const before = new Map<ObservedBeforeMethod, unknown>();
  let afterPublish: AfterPublishFault;
  let hasAfterPublish = false;

  function takeBefore(method: ObservedBeforeMethod, operationId?: string): void {
    calls.push({ method, ...(operationId === undefined ? {} : { operationId }) });
    if (before.has(method)) {
      const error = before.get(method);
      before.delete(method);
      throw error;
    }
  }

  function wrapStore(store: VersionStore): VersionStore {
    return {
      begin: async input => {
        takeBefore('begin', input.operationId);
        return store.begin(input);
      },
      save: async input => {
        takeBefore('save', input.operationId);
        return store.save(input);
      },
      publish: async input => {
        takeBefore('publish', input.operationId);
        const result = await store.publish(input);
        if (result.kind === 'published' && hasAfterPublish) {
          const injected = afterPublish;
          afterPublish = undefined;
          hasAfterPublish = false;
          throw typeof injected === 'function' ? injected({ version: result.version }) : injected;
        }
        return result;
      },
      readPublished: () => store.readPublished(),
      listPrefixes: version => store.listPrefixes(version),
      readFiles: (version, paths) => store.readFiles(version, paths),
      history: input => store.history(input),
      exportVersion: async (version, prefix, destination) => {
        takeBefore('exportVersion');
        return store.exportVersion(version, prefix, destination);
      },
      inspectOperation: operationId => store.inspectOperation(operationId),
    };
  }

  const access: VersionStoreAccess = {
    inspectRepository: async options => {
      takeBefore('inspectRepository');
      return base.inspectRepository(options);
    },
    openStore: async options => {
      takeBefore('openStore');
      return wrapStore(await base.openStore(options));
    },
    deleteLibrary: async options => {
      takeBefore('deleteLibrary');
      return base.deleteLibrary(options);
    },
  };

  return {
    access: (): VersionStoreAccess => access,
    calls: calls as ReadonlyArray<{ method: string; operationId?: string }>,
    faults: {
      failBefore: (method: ObservedBeforeMethod, error: unknown): void => { before.set(method, error); },
      failAfterApply: (method: 'publish', errorOrFactory: AfterPublishFault): void => {
        if (method !== 'publish') throw new Error('only publish supports failAfterApply');
        afterPublish = errorOrFactory;
        hasAfterPublish = true;
      },
    },
    assertNoPendingFaults: (): void => {
      if (before.size > 0 || hasAfterPublish) {
        throw new Error(`observed VersionStore has pending faults: ${[...before.keys()].join(',')}${hasAfterPublish ? ' publish(afterApply)' : ''}`);
      }
    },
  };
}
