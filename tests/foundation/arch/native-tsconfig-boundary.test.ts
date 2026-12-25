import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

type BoundaryConfig = {
  compilerOptions?: Record<string, unknown>;
  include?: string[];
  exclude?: string[];
  references?: Array<{ path: string }>;
  scripts?: Record<string, string>;
};

const l1Path = fileURLToPath(new URL('../../../.config/tsconfig.l1.json', import.meta.url));
const l2Path = fileURLToPath(new URL('../../../.config/tsconfig.l2-l5.json', import.meta.url));
const ambientPath = fileURLToPath(new URL('../../../.config/tsconfig.l2-l5-ambient.d.ts', import.meta.url));
const packagePath = fileURLToPath(new URL('../../../package.json', import.meta.url));
const oldGatePath = fileURLToPath(new URL('../../../scripts/check-external-boundary.mjs', import.meta.url));
const l1Dirs = ['fs', 'process-exec', 'file-watcher', 'node-utils', 'llm-provider', 'version-engine', 'transport', 'clock'];
const readConfig = (path: string): BoundaryConfig => JSON.parse(readFileSync(path, 'utf8')) as BoundaryConfig;

describe('native TypeScript project-reference external boundary (phase 2418)', () => {
  it('wires native checks into typecheck and removes the legacy gate', () => {
    const typecheck = readConfig(packagePath).scripts?.typecheck ?? '';
    expect(typecheck).toContain('tsc -b .config/tsconfig.l1.json');
    expect(typecheck).toContain('tsc --noEmit -p .config/tsconfig.l2-l5.json');
    expect(typecheck).not.toContain('check-external-boundary.mjs');
    expect(existsSync(oldGatePath)).toBe(false);
  });

  it('locks L1 declaration emission and all eight owner directories', () => {
    const config = readConfig(l1Path);
    expect(config.compilerOptions).toMatchObject({ composite: true, emitDeclarationOnly: true });
    expect(config.include).toEqual(expect.arrayContaining(
      l1Dirs.map(dir => `../src/foundation/${dir}/**/*.ts`),
    ));
  });

  it('locks L2-L5 to neutral types and the L1 project reference', () => {
    const config = readConfig(l2Path);
    expect(config.compilerOptions).toMatchObject({
      lib: ['ES2022'], types: [], typeRoots: [], disableSourceOfProjectReferenceRedirect: true,
    });
    expect(config.references).toEqual([{ path: './tsconfig.l1.json' }]);
    expect(config.exclude).toEqual(expect.arrayContaining(
      l1Dirs.map(dir => `../src/foundation/${dir}/**/*`),
    ));
    expect(config.exclude).toHaveLength(l1Dirs.length);
  });

  it('declares only the three neutral ambient symbols', () => {
    const source = ts.createSourceFile(
      ambientPath, readFileSync(ambientPath, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS,
    );
    const names = new Set<string>();
    for (const statement of source.statements) {
      if (ts.isInterfaceDeclaration(statement) || ts.isFunctionDeclaration(statement)) {
        if (statement.name) names.add(statement.name.text);
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
        }
      }
    }
    expect([...names].sort()).toEqual(['AbortController', 'AbortSignal', 'structuredClone']);
  });

  it('loads no Node or provider implementation types into the L2-L5 program', () => {
    const buildExit = ts.createSolutionBuilder(
      ts.createSolutionBuilderHost(), [l1Path], {},
    ).build();
    expect(buildExit).toBe(ts.ExitStatus.Success);

    const configDiagnostics: ts.Diagnostic[] = [];
    const parsed = ts.getParsedCommandLineOfConfigFile(l2Path, { noEmit: true }, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: diagnostic => configDiagnostics.push(diagnostic),
    });
    expect(configDiagnostics).toEqual([]);
    if (!parsed) throw new Error('L2-L5 tsconfig could not be parsed');
    expect(parsed.errors).toEqual([]);
    const program = ts.createProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
      projectReferences: parsed.projectReferences,
    });
    const forbidden = program.getSourceFiles()
      .map(source => source.fileName)
      .filter(name => /@types\/node|undici-types|@earendil-works\/pi-ai|@huggingface\/tokenizers|js-tiktoken/.test(name));
    expect(forbidden).toEqual([]);
  });
});
