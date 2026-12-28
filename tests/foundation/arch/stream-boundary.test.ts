import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const sourceDir = path.resolve(process.cwd(), 'src/foundation/stream');
const ALLOWED_CROSS_MODULE_IMPORTS = new Set([
  '../audit/index.js',
  '../file-watcher/index.js',
  '../fs/index.js',
  '../llm-provider/index.js',
  '../node-utils/index.js',
  'zod',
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

function memberName(member: ts.Node, source: ts.SourceFile): string {
  if ('name' in member && member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) {
    return member.name.text;
  }
  throw new Error(`Unexpected non-named member: ${member.getText(source)}`);
}

describe('Stream public boundary and dependency direction', () => {
  // @verifies Stream-PORT-BOUNDARY
  it('barrel exposes protocol surface and hides truncation, deletion, and internal helpers', async () => {
    const barrelSource = parseFile(path.join(sourceDir, 'index.ts'));
    const astExports = new Set<string>();
    for (const stmt of barrelSource.statements) {
      if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) astExports.add(el.name.text);
      }
    }
    const mod = await import('../../../src/foundation/stream/index.js');
    const runtimeExports = new Set(Object.keys(mod));
    const required = [
      'STREAM_FILE', 'STREAM_EVENT_NAMES', 'STREAM_SNAPSHOT_IGNORE', 'STREAM_FILE_ROUTING',
      'streamConfigSchema', 'StreamWriter', 'createStreamWriter', 'createPerResourceStreamWriter',
      'createStreamReader', 'readAll', 'findRecentTurnStartOffset', 'readCurrentTurnSnapshot',
      'LLM_OUTPUT_EVENTS', 'parseStreamLines', 'LLM_CONTEXT_EXCEEDED_STREAM_PREFIX',
      'isContextExceededStreamError',
    ];
    expect(required.filter(name => !astExports.has(name) || !runtimeExports.has(name))).toEqual([]);

    const forbiddenRe = /truncate|delete|remove|prune|clear|reset/i;
    expect([...astExports].filter(name => forbiddenRe.test(name))).toEqual([]);
    expect([...runtimeExports].filter(name => forbiddenRe.test(name))).toEqual([]);
    for (const internal of ['STREAM_AUDIT_EVENTS', 'PerResourceStreamWriter']) {
      expect(astExports.has(internal) || runtimeExports.has(internal)).toBe(false);
    }

    const typesSource = parseFile(path.join(sourceDir, 'types.ts'));
    const iface = typesSource.statements.find(
      (s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === 'StreamLog',
    );
    expect(iface).toBeDefined();
    expect((iface?.members ?? []).map(m => memberName(m, typesSource))).toEqual(['write']);
    const writeMember = iface?.members[0];
    expect(writeMember && ts.isMethodSignature(writeMember) && writeMember.type?.kind === ts.SyntaxKind.VoidKeyword).toBe(true);

    const writerSource = parseFile(path.join(sourceDir, 'writer.ts'));
    const cls = writerSource.statements.find(
      (s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === 'StreamWriter',
    );
    expect(cls).toBeDefined();
    const publicMethods = (cls?.members ?? []).filter(m =>
      ts.isMethodDeclaration(m)
      && !(m.modifiers ?? []).some(mod => mod.kind === ts.SyntaxKind.PrivateKeyword),
    ) as ts.MethodDeclaration[];
    expect(publicMethods.map(m => memberName(m, writerSource)).sort()).toEqual(['close', 'open', 'write']);
    const writeMethod = publicMethods.find(m => memberName(m, writerSource) === 'write');
    expect(writeMethod?.type?.kind === ts.SyntaxKind.VoidKeyword).toBe(true);
  });

  // @verifies Stream-DEPENDENCIES
  it('stream production files only import fixed lower-layer dependencies', () => {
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
