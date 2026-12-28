import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const sourceDir = path.resolve(process.cwd(), 'src/foundation/dialog-store');
const ALLOWED_CROSS_MODULE_IMPORTS = new Set([
  '../audit/index.js',
  '../clock/index.js',
  '../fs/index.js',
  '../llm-provider/index.js',
  '../node-utils/index.js',
  '../process-exec/index.js',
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

describe('DialogStore public boundary and dependency direction', () => {
  it('DialogSessionLifecycle exposes only minimal lifecycle members without lookup or stable-read escapes', () => {
    // @verifies DialogStore-ACCESS
    const source = parseFile(path.join(sourceDir, 'types.ts'));
    const iface = source.statements.find(
      (stmt): stmt is ts.InterfaceDeclaration =>
        ts.isInterfaceDeclaration(stmt) && stmt.name.text === 'DialogSessionLifecycle',
    );
    expect(iface).toBeDefined();
    const names = (iface?.members ?? []).map((member) => {
      if (!member.name || !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) {
        throw new Error(`Unexpected non-named member: ${member.getText(source)}`);
      }
      return member.name.text;
    });
    expect(names.sort()).toEqual([
      'archive', 'beginTurn', 'commitTurn', 'dialogDir',
      'load', 'rollbackTurn', 'save', 'turnRecovery',
    ]);
  });

  it('barrel hides internal parser and private implementation helpers', async () => {
    // @verifies DialogStore-ACCESS
    const source = parseFile(path.join(sourceDir, 'index.ts'));
    const astExports = new Set<string>();
    for (const stmt of source.statements) {
      if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const element of stmt.exportClause.elements) astExports.add(element.name.text);
      }
    }
    const mod = await import('../../../src/foundation/dialog-store/index.js');
    const runtimeExports = new Set(Object.keys(mod));
    const required = [
      'createDialogStore', 'DialogStore', 'parseSessionData',
      'loadSessionFile', 'repairDialogMessages', 'performRegimeSwitch',
    ];
    const forbidden = [
      'validateSession', 'migrateV1ToV2', 'quarantineCorruptFile',
      'readArchiveFile', 'writeTurnTransaction',
    ];
    expect(required.filter(name => !astExports.has(name) || !runtimeExports.has(name))).toEqual([]);
    expect(forbidden.filter(name => astExports.has(name) || runtimeExports.has(name))).toEqual([]);
  });

  it('DialogStore only imports fixed lower-layer dependencies and never depends on upper business modules', () => {
    // @verifies DialogStore-DEPENDENCIES
    const violations: string[] = [];
    for (const file of walkTsFiles(sourceDir)) {
      for (const spec of moduleSpecifiers(parseFile(file))) {
        if (spec.startsWith('./') || ALLOWED_CROSS_MODULE_IMPORTS.has(spec)) continue;
        violations.push(`${path.relative(sourceDir, file)} -> ${spec}`);
      }
    }
    expect(violations.sort()).toEqual([]);
  });
});
