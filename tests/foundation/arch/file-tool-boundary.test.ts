import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const sourceDir = path.resolve(process.cwd(), 'src/foundation/file-tool');
const ALLOWED_CROSS_MODULE_IMPORTS = new Set([
  '../audit/index.js',
  '../fs/index.js',
  '../llm-provider/index.js',
  '../node-utils/index.js',
  '../tool-protocol/index.js',
  '../tools/index.js',
  'zod',
  'zod-to-json-schema',
]);

function walkTsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walkTsFiles(full);
    return entry.isFile() && entry.name.endsWith('.ts') ? [full] : [];
  });
}

function parseFile(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

function moduleSpecifiers(source: ts.SourceFile): string[] {
  const specs: string[] = [];
  for (const stmt of source.statements) {
    if ((ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt))
      && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      specs.push(stmt.moduleSpecifier.text);
    }
  }
  return specs;
}

function namedImportBindings(source: ts.SourceFile, modulePath: string): string[] {
  return source.statements.flatMap((stmt) => {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) return [];
    if (stmt.moduleSpecifier.text !== modulePath || !stmt.importClause?.namedBindings) return [];
    const bindings = stmt.importClause.namedBindings;
    return ts.isNamedImports(bindings) ? bindings.elements.map(el => el.name.text) : [];
  });
}

describe('FileTool public barrel, dependency direction, and shared edit engine', () => {
  it('barrel exposes write/search sync paths and hides read sync path and state file constants', async () => {
    // @verifies FileTool-PUBLIC-PATHS
    const source = parseFile(path.join(sourceDir, 'index.ts'));
    const astExports = new Set<string>();
    for (const stmt of source.statements) {
      if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const element of stmt.exportClause.elements) astExports.add(element.name.text);
      }
    }
    const mod = await import('../../../src/foundation/file-tool/index.js');
    const runtimeExports = new Set(Object.keys(mod));
    const required = [
      'TASKS_SYNC_WRITE_DIR', 'TASKS_SYNC_SEARCH_DIR', 'createFileTools',
      'resolveWorkspacePath', 'loadReadFileState', 'clearReadFileState',
      'persistReadFileState', 'truncateHeadTail', 'readTool', 'searchTool', 'lsTool',
    ];
    const forbidden = [
      'TASKS_SYNC_READ_DIR', 'READ_STATE_FILE', 'READ_STATE_HISTORY_DIR',
    ];
    expect(required.filter(name => !astExports.has(name) || !runtimeExports.has(name))).toEqual([]);
    expect(forbidden.filter(name => astExports.has(name) || runtimeExports.has(name))).toEqual([]);
  });

  it('file-tool production files only import fixed lower-layer dependencies', () => {
    // @verifies FileTool-LAYER-BOUNDARY
    const files = walkTsFiles(sourceDir);
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files) {
      for (const spec of moduleSpecifiers(parseFile(file))) {
        if (spec.startsWith('./') || ALLOWED_CROSS_MODULE_IMPORTS.has(spec)) continue;
        violations.push(`${path.relative(sourceDir, file)} -> ${spec}`);
      }
    }
    expect(violations.sort()).toEqual([]);
  });

  it('edit and multi_edit share literal-replace primitive and edit-commit protocol without direct target writes', () => {
    // @verifies FileTool-SHARED-EDIT-ENGINE
    for (const name of ['edit.ts', 'multi_edit.ts']) {
      const source = parseFile(path.join(sourceDir, name));
      expect(namedImportBindings(source, './literal-replace.js')).toContain('literalReplace');
      expect(namedImportBindings(source, './edit-commit.js')).toContain('editCommit');
      const directWrites: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node)
          && (node.name.text === 'writeAtomic' || node.name.text === 'writeAtomicSync')) {
          directWrites.push(node.getText(source));
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      expect(directWrites).toEqual([]);
    }
  });
});
