import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const SOURCES = [
  '.config/vitest-global-setup.ts',
  'tests/utils/resource-retention.ts',
  'tests/utils/process-action-evidence.ts',
  'src/foundation/process-exec/process-evidence.ts',
] as const;

/** Create a self-contained, same-version ESM snapshot for an independent Node consumer. */
export function externalGlobalSetupModuleUrl(runRoot: string): string {
  const repoRoot = path.resolve(__dirname, '../..');
  const snapshotRoot = path.join(runRoot, '.config', 'external-global-setup');
  fs.mkdirSync(snapshotRoot, { recursive: true });
  fs.writeFileSync(path.join(snapshotRoot, 'package.json'), '{"type":"module"}\n');

  const generated = new Set<string>();
  const emitted: Array<{ relative: string; target: string; output: string }> = [];
  for (const relative of SOURCES) {
    const result = ts.transpileModule(fs.readFileSync(path.join(repoRoot, relative), 'utf8'), {
      fileName: relative,
      reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    const errors = result.diagnostics?.filter(diagnostic =>
      diagnostic.category === ts.DiagnosticCategory.Error) ?? [];
    if (errors.length > 0) {
      throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, {
        getCurrentDirectory: () => repoRoot,
        getCanonicalFileName: file => file,
        getNewLine: () => '\n',
      }));
    }

    const target = path.join(snapshotRoot, relative.replace(/\.ts$/, '.js'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, result.outputText);
    generated.add(path.resolve(target));
    emitted.push({ relative, target, output: result.outputText });
  }

  for (const { relative, target, output } of emitted) {
    for (const imported of ts.preProcessFile(output, true, true).importedFiles) {
      const specifier = imported.fileName;
      if (specifier.startsWith('node:')) continue;
      if (!specifier.startsWith('.')) {
        throw new Error(`External global setup snapshot has a non-builtin dependency: ${relative} -> ${specifier}`);
      }
      const dependency = path.resolve(path.dirname(target), specifier);
      const relation = path.relative(snapshotRoot, dependency);
      if (relation === '..' || relation.startsWith(`..${path.sep}`) || path.isAbsolute(relation)) {
        throw new Error(`External global setup snapshot dependency escapes its root: ${relative} -> ${specifier}`);
      }
      if (!generated.has(dependency) || !fs.statSync(dependency).isFile()) {
        throw new Error(`External global setup snapshot dependency was not generated: ${relative} -> ${specifier}`);
      }
    }
  }

  return pathToFileURL(path.join(snapshotRoot, '.config', 'vitest-global-setup.js')).href;
}
