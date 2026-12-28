/**
 * Phase 2473: Messaging L2 dependency direction gate (AST-based, covers import type / export from / dynamic import).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const SRC_ROOT = path.resolve(process.cwd(), 'src');
const MESSAGING_ROOT = path.join(SRC_ROOT, 'foundation', 'messaging');
const ALLOWED_EXTERNAL = new Set([
  'foundation/fs/index.ts',
  'foundation/node-utils/index.ts',
  'foundation/process-exec/index.ts',
  'foundation/claw-identity/index.ts',
  'foundation/dialog-store/index.ts',
  'foundation/tool-protocol/index.ts',
  'foundation/tools/index.ts',
  'templates/messages/index.ts',
]);
const CODEC_FILES = new Set(['codec-inbox.ts', 'codec-outbox.ts', 'codec-validation.ts', 'frontmatter-frame.ts']);
const AUDIT_FILES = new Set(['audit-events.ts', 'audit-sink.ts', 'audit-emit.ts']);
const READER_WRITER_FILES = new Set(['inbox-writer.ts', 'inbox-reader.ts', 'outbox-writer.ts', 'outbox-reader.ts']);
const NOTIFY_FILES = new Set(['notify.ts', 'claw-notify.ts', 'tools/send.ts']);

function listSourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listSourceFiles(full) : entry.name.endsWith('.ts') ? [full] : [];
  });
}

function extractSpecs(text: string): string[] {
  const source = ts.createSourceFile('mod.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** relSelf and resolved targets are POSIX paths relative to src/foundation/messaging. */
function externalViolations(relSelf: string, specs: string[]): string[] {
  const dir = path.dirname(path.join(MESSAGING_ROOT, relSelf));
  return specs.flatMap(spec => {
    if (!spec.startsWith('.')) return spec === 'zod' ? [] : [`${relSelf} -> ${spec}`];
    const target = path.resolve(dir, spec.replace(/\.js$/, '.ts'));
    const relTarget = toPosix(path.relative(MESSAGING_ROOT, target));
    if (!relTarget.startsWith('..')) return [];
    const srcRel = toPosix(path.relative(SRC_ROOT, target));
    return ALLOWED_EXTERNAL.has(srcRel) ? [] : [`${relSelf} -> ${srcRel}`];
  });
}

function internalViolations(relSelf: string, specs: string[]): string[] {
  const dir = path.dirname(path.join(MESSAGING_ROOT, relSelf));
  return specs.flatMap(spec => {
    if (!spec.startsWith('.')) return [];
    const relTarget = toPosix(path.relative(MESSAGING_ROOT, path.resolve(dir, spec.replace(/\.js$/, '.ts'))));
    if (relTarget.startsWith('..')) return [];
    const codecBad = CODEC_FILES.has(relSelf) && (READER_WRITER_FILES.has(relTarget) || NOTIFY_FILES.has(relTarget));
    const auditBad = AUDIT_FILES.has(relSelf) && (
      relTarget.startsWith('inbox-') || relTarget.startsWith('outbox-') || relTarget.startsWith('codec-')
      || relTarget === 'frontmatter-frame.ts' || NOTIFY_FILES.has(relTarget)
    );
    return codecBad || auditBad ? [`${relSelf} -> ${relTarget}`] : [];
  });
}

describe('Messaging dependency boundary (phase 2473)', () => {
  // @verifies Messaging-DIR
  it('all 33 messaging files only depend on zod and the 8 whitelisted public module entries externally', () => {
    const files = listSourceFiles(MESSAGING_ROOT).sort();
    expect(files).toHaveLength(33);
    const bad = files.flatMap(f => {
      const rel = toPosix(path.relative(MESSAGING_ROOT, f));
      return externalViolations(rel, extractSpecs(fs.readFileSync(f, 'utf8')));
    });
    expect(bad).toEqual([]);
  });

  // @verifies Messaging-DIR
  it('codec and audit layers keep one-way internal direction across all 33 files', () => {
    const files = listSourceFiles(MESSAGING_ROOT);
    const bad = files.flatMap(f => {
      const rel = toPosix(path.relative(MESSAGING_ROOT, f));
      return internalViolations(rel, extractSpecs(fs.readFileSync(f, 'utf8')));
    });
    expect(bad).toEqual([]);
  });

  // @verifies Messaging-DIR
  it('synthetic illegal import type, export from, dynamic import and reverse internal edges are rejected', () => {
    const text = [
      "import type { InboxWriter } from './inbox-writer.js';",
      "import type { Foo } from '../../core/foo.js';",
      "export * from '../../daemon/bar.js';",
      "const m = import('node:fs');",
    ].join('\n');
    const specs = extractSpecs(text);
    expect(specs).toEqual(['./inbox-writer.js', '../../core/foo.js', '../../daemon/bar.js', 'node:fs']);
    expect(externalViolations('codec-inbox.ts', specs)).toEqual([
      'codec-inbox.ts -> core/foo.ts',
      'codec-inbox.ts -> daemon/bar.ts',
      'codec-inbox.ts -> node:fs',
    ]);
    expect(internalViolations('codec-inbox.ts', specs)).toEqual(['codec-inbox.ts -> inbox-writer.ts']);
    expect(internalViolations('audit-emit.ts', extractSpecs("import type { X } from './outbox-reader.js'"))).toEqual(['audit-emit.ts -> outbox-reader.ts']);
    expect(internalViolations('audit-emit.ts', ['./errors.js', './types.js'])).toEqual([]);
  });
});
