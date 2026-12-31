import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const srcRoot = fileURLToPath(new URL('../../../src/', import.meta.url));
const root = path.join(srcRoot, 'foundation/llm-orchestrator');
const read = (file: string): string => readFileSync(path.join(root, file), 'utf8');
const lowerLayers = [
  'invocation-executor.ts',
  'probe-controller.ts',
  'provider-runtime.ts',
  'recovery-ledger.ts',
] as const;
const externalAllowlist = new Set([
  'foundation/clock/index.ts',
  'foundation/fs/index.ts',
  'foundation/llm-provider/index.ts',
  'foundation/node-utils/index.ts',
  'foundation/process-exec/index.ts',
  'foundation/stream/index.ts',
]);

function sourceFiles(dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : entry.isFile() && entry.name.endsWith('.ts') ? [file] : [];
  });
}

function moduleSpecifiers(source: ts.SourceFile): string[] {
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!)) {
      specs.push(node.arguments[0]!.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
}

function exportedNames(source: ts.SourceFile): string[] {
  return source.statements.flatMap(statement => {
    if (ts.isExportDeclaration(statement)) {
      return statement.exportClause && ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map(element => element.name.text)
        : [];
    }
    if (!ts.canHaveModifiers(statement)
      || !ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) return [];
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap(declaration =>
        ts.isIdentifier(declaration.name) ? [declaration.name.text] : []);
    }
    return 'name' in statement && statement.name && ts.isIdentifier(statement.name)
      ? [statement.name.text]
      : [];
  });
}

describe('Phase2064 LLM orchestrator internal dependency boundaries', () => {
  it('lower layers never import the Facade or retain the Executor host callback', () => {
    for (const file of lowerLayers) {
      const source = read(file);
      expect(source, file).not.toMatch(/from ['"]\.\/orchestrator\.js['"]/);
      expect(source, file).not.toMatch(/\bInvocationExecutorHost\b|\bhost\s*:/);
    }
    expect(read('invocation-executor.ts')).not.toMatch(/export interface InvocationExecutorHost/);
  });

  // @verifies LLMOrchestrator-HIDE
  it('only InstanceStateStore persists instance state', () => {
    for (const file of lowerLayers) {
      const source = read(file);
      expect(source, file).not.toMatch(/\bsaveLLMInstanceState\b|\bwriteAtomicSync\b|\bwriteFileSync\b|from ['"]node:fs['"]/);
    }
    expect(read('instance-state-store.ts')).toMatch(/\bsaveLLMInstanceState\b/);
    expect(read('recovery-ledger.ts')).toMatch(/\bstore\.commit\(/);
  });

  it('routes every autonomous probe schedule through the narrow durable lifecycle gate', () => {
    const source = read('probe-controller.ts');
    expect(source).toContain("mode: LLMInstanceLifecycle['mode'];");
    expect(source).toMatch(
      /private scheduleAutonomousProbe\(atMs: number\): void \{\s*if \(this\.mode !== 'durable'\) return;\s*this\.scheduleProbe\(atMs\);/,
    );
    expect(source.match(/this\.scheduleProbe\(/g)).toHaveLength(1);
    expect(source).not.toMatch(/\bLLMOrchestratorConfig\b|\bFileSystem\b|\bCLI\b/);
  });

  // @verifies LLMOrchestrator-HIDE
  it('Facade assembles and delegates without provider/recovery projections or probe algorithm', () => {
    const facade = read('orchestrator.ts');
    expect(facade).toMatch(/new LLMProbeController\(/);
    expect(facade).toMatch(/await this\.probeController\.close\(\);\s*await this\.providerRuntime\.close\(\);/);
    for (const forbidden of [
      'providerStates', 'recoveryState', 'lastSuccessProvider', 'currentStreamingProvider',
      'inflightProbe', 'probeCursor', 'probeAbort', 'commitInstanceCandidate',
      'recordProviderSuccess', 'toRecoveryFailures', 'sdkClientCache',
    ]) {
      expect(facade).not.toMatch(new RegExp(`\\b${forbidden}\\b`));
    }
  });

  // @verifies LLMOrchestrator-IMPORT
  // @verifies LLMOrchestrator-HIDE
  it('allows only six public foundation imports and hides internal owners from the public surface', () => {
    const violations: string[] = [];
    for (const file of sourceFiles()) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      for (const spec of moduleSpecifiers(source)) {
        if (!spec.startsWith('.')) {
          violations.push(`${path.relative(root, file)}: non-relative ${spec}`);
          continue;
        }
        const resolved = path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts'));
        const internal = path.relative(root, resolved);
        if (!internal.startsWith('..') && !path.isAbsolute(internal)) continue;
        const external = path.relative(srcRoot, resolved).split(path.sep).join('/');
        if (!externalAllowlist.has(external)) violations.push(`${path.relative(root, file)}: ${external}`);
      }
    }
    expect(violations).toEqual([]);
    const index = ts.createSourceFile('index.ts', read('index.ts'), ts.ScriptTarget.Latest, true);
    const exported = new Set(exportedNames(index));
    const forbidden = [
      'LLMInstanceStateStore', 'LLMRecoveryControllerImpl', 'ProviderConnection',
      'loadRecoveryState', 'saveLLMInstanceState', 'CredentialStore',
    ];
    expect(forbidden.filter(name => exported.has(name))).toEqual([]);
  });
});
