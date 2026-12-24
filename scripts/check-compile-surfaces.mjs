#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = 'tests/foundation/arch/fixtures';

const GROUPS = [
  {
    name: 'process-manager:barrel',
    files: [
      `${FIXTURES}/process-manager-failure-protocol-surface.ts`,
      `${FIXTURES}/process-spawn-conflict-reason-surface.ts`,
      `${FIXTURES}/spawn-options-surface.ts`,
    ],
  },
  {
    name: 'process-manager:ownerDeep',
    files: [
      `${FIXTURES}/ensure-running-outcome-owner-only.ts`,
      `${FIXTURES}/process-winner-convergence-reason-owner-only.ts`,
    ],
  },
  {
    name: 'llm-complete-candidate',
    files: [`${FIXTURES}/llm-complete-candidate-surface.ts`],
  },
  {
    name: 'termination-step-boundary',
    files: [`${FIXTURES}/termination-step-boundary-surface.ts`],
  },
  {
    name: 'version-store-archive-surface',
    files: [`${FIXTURES}/version-store-archive-surface.ts`],
  },
  {
    name: 'version-engine-readonly-surface',
    files: [`${FIXTURES}/version-engine-readonly-surface.ts`],
  },
];

const configPath = path.join(repoRoot, 'tsconfig.json');
const config = ts.readConfigFile(configPath, ts.sys.readFile);
if (config.error) {
  console.error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  process.exit(1);
}
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, repoRoot);
if (parsed.errors.length > 0) {
  for (const err of parsed.errors) {
    console.error(ts.flattenDiagnosticMessageText(err.messageText, '\n'));
  }
  process.exit(1);
}

const compilerOptions = { ...parsed.options, noEmit: true, rootDir: undefined };
const baseHost = ts.createCompilerHost(compilerOptions);
const sourceFileCache = new Map();
const sharedHost = {
  ...baseHost,
  getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
    const key = `${fileName}\0${languageVersion}`;
    if (!shouldCreateNewSourceFile && sourceFileCache.has(key)) {
      return sourceFileCache.get(key);
    }
    const sf = baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    if (sf) sourceFileCache.set(key, sf);
    return sf;
  },
};

function assertIsolatedModule(program, root) {
  const source = program.getSourceFile(root);
  if (!source || !ts.isExternalModule(source)) {
    throw new Error(`Shared compilation requires an independent fixture module: ${root}`);
  }
  const visit = (node) => {
    if (ts.isModuleDeclaration(node)
      && ((node.flags & ts.NodeFlags.GlobalAugmentation) !== 0 || ts.isStringLiteral(node.name))) {
      throw new Error(`Shared compilation forbids fixture global/module augmentation: ${root}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

const failures = [];
let checkedFiles = 0;

for (const group of GROUPS) {
  const rootNames = group.files.map(rel => path.join(repoRoot, rel));
  const program = ts.createProgram({ rootNames, options: compilerOptions, host: sharedHost });
  for (const root of rootNames) {
    assertIsolatedModule(program, root);
    checkedFiles += 1;
  }
  const diagnostics = ts.getPreEmitDiagnostics(program);
  for (const diagnostic of diagnostics) {
    const file = diagnostic.file ? path.relative(repoRoot, diagnostic.file.fileName) : '<global>';
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
    failures.push(`[${group.name}] ${file} TS${diagnostic.code}: ${message}`);
  }
}

if (failures.length > 0) {
  console.error(`compile-surfaces check failed (${failures.length} diagnostics):\n` + failures.join('\n'));
  process.exit(1);
}

console.log(`compile-surfaces ok: ${GROUPS.length} groups, ${checkedFiles} surface fixtures verified`);
