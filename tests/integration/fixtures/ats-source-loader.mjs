/**
 * Test-only loader for running production TypeScript sources in a real Node
 * child process. It resolves the project's `.js` specifiers to sibling `.ts`
 * files and transforms them with Node's built-in `stripTypeScriptTypes`.
 * This file is a fixture, never part of the product build.
 */
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
function local(url) {
  if (!url?.startsWith('file:')) return false;
  const parts = path.relative(root, fileURLToPath(url)).split(path.sep);
  return (parts[0] === 'src' || parts[0] === 'tests') && !parts.includes('node_modules');
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (local(context.parentURL) && /^(?:\.\.?\/|\/)/.test(specifier) && specifier.endsWith('.js')) {
      const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      const file = fileURLToPath(candidate);
      if (local(candidate.href) && existsSync(file)) {
        return { url: pathToFileURL(file).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!local(url) || !url.endsWith('.ts') || url.endsWith('.d.ts')) {
      return nextLoad(url, context);
    }
    const fileName = fileURLToPath(url);
    try {
      const source = stripTypeScriptTypes(readFileSync(fileName, 'utf8'), {
        mode: 'transform',
        sourceUrl: fileName,
      });
      return { format: 'module', source, shortCircuit: true };
    } catch (error) {
      throw new SyntaxError(`Failed to transform ${fileName}: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  },
});
