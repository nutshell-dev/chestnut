import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createAuditReader, createAuditWriter } from '../../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../../src/foundation/fs/node-fs.js';
import type {
  VersionId,
  VersionStore,
} from '../../../../src/foundation/version-store/index.js';
import { createSkillPool } from '../../../../src/core/evolution-system/skill-pool.js';
import type { VersionStoreAccess } from '../../../../src/core/evolution-system/version-store-access.js';
import { createNoFsyncVersionStoreAccess } from '../../../helpers/version-store-exec.js';
import { createNoFsyncFileSystem } from '../../../utils/no-fsync-fs.js';
import { getHostTmpDir, getRunRoot } from '../../../utils/run-root.js';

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
      audit.dispose();
    },
  };
}

export type ObservedBeforeMethod =
  | 'begin' | 'save' | 'publishRoot' | 'exportVersion'
  | 'openStore' | 'openArchive' | 'inspectRepository' | 'deleteLibrary';

type AfterPublishFault = unknown | ((applied: { version: VersionId }) => unknown);

export function createObservedVersionStoreAccess(base: VersionStoreAccess = createNoFsyncVersionStoreAccess()) {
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
      publish: input => store.publish(input),
      publishRoot: async input => {
        takeBefore('publishRoot', input.operationId);
        const result = await store.publishRoot(input);
        if (result.kind === 'published' && hasAfterPublish) {
          const injected = afterPublish;
          afterPublish = undefined;
          hasAfterPublish = false;
          throw typeof injected === 'function' ? injected({ version: result.version }) : injected;
        }
        return result;
      },
      readPublished: () => store.readPublished(),
      pathRevision: (version, prefix) => store.pathRevision(version, prefix),
      history: prefix => store.history(prefix),
      exportVersion: async (version, prefix, destination) => {
        takeBefore('exportVersion');
        return store.exportVersion(version, prefix, destination);
      },
      listPrefixes: version => store.listPrefixes(version),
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
    openArchive: async options => {
      takeBefore('openArchive');
      return base.openArchive(options);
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
      failAfterApply: (method: 'publishRoot', errorOrFactory: AfterPublishFault): void => {
        if (method !== 'publishRoot') throw new Error('only publishRoot supports failAfterApply');
        afterPublish = errorOrFactory;
        hasAfterPublish = true;
      },
    },
    assertNoPendingFaults: (): void => {
      if (before.size > 0 || hasAfterPublish) {
        throw new Error(`observed VersionStore has pending faults: ${[...before.keys()].join(',')}${hasAfterPublish ? ' publishRoot(afterApply)' : ''}`);
      }
    },
  };
}

let alphaTemplatePromise: Promise<string> | undefined;

async function getSeededAlphaTemplate(): Promise<string> {
  if (alphaTemplatePromise === undefined) {
    alphaTemplatePromise = (async () => {
      const parent = getRunRoot() ?? getHostTmpDir();
      fsSync.mkdirSync(parent, { recursive: true });
      const templateRoot = fsSync.mkdtempSync(path.join(parent, 'skill-pool-alpha-seed-'));
      process.once('exit', () => {
        try { fsSync.rmSync(templateRoot, { recursive: true, force: true }); } catch { /* best-effort exit cleanup */ }
      });
      const auditHarness = createRealAudit(templateRoot, 'no-fsync');
      try {
        const pool = createSkillPool({
          poolDir: path.join(templateRoot, 'pool'),
          versionStoreRoot: templateRoot,
          rosterPath: path.join(templateRoot, 'clawspace', 'evolution', 'dispatch-skills.json'),
          fsFactory: createNoFsyncFileSystem,
          audit: auditHarness.audit,
          versionStore: createNoFsyncVersionStoreAccess(),
        });
        const sourceDir = path.join(templateRoot, 'source-alpha');
        fsSync.mkdirSync(sourceDir, { recursive: true });
        fsSync.writeFileSync(
          path.join(sourceDir, 'SKILL.md'),
          '---\nname: alpha\ndescription: alpha description\n---\n# alpha initial\n',
        );
        await pool.createSkill({ name: 'alpha', sourceDir, note: null });
      } finally {
        auditHarness.dispose();
      }
      for (const rel of [
        'audit',
        'source-alpha',
        path.join('version-store', 'alpha', 'workspaces'),
        path.join('version-store', 'alpha', 'repository', '.git', 'worktrees'),
      ]) {
        fsSync.rmSync(path.join(templateRoot, rel), { recursive: true, force: true });
      }
      return templateRoot;
    })().catch(error => {
      alphaTemplatePromise = undefined;
      throw error;
    });
  }
  return alphaTemplatePromise;
}

export async function cloneSeededAlphaSkillPool(root: string): Promise<void> {
  const templateRoot = await getSeededAlphaTemplate();
  fsSync.mkdirSync(root, { recursive: true });
  for (const entry of ['pool', 'version-store', 'clawspace']) {
    const source = path.join(templateRoot, entry);
    if (fsSync.existsSync(source)) {
      fsSync.cpSync(source, path.join(root, entry), { recursive: true, force: true });
    }
  }
  const descriptorPath = path.join(
    root, 'version-store', 'alpha', 'repository', '.version-store-repository.json',
  );
  const descriptor = JSON.parse(fsSync.readFileSync(descriptorPath, 'utf8')) as Record<string, unknown>;
  descriptor.repositoryId = randomUUID();
  fsSync.writeFileSync(descriptorPath, JSON.stringify(descriptor, null, 2));
}
