/**
 * Test-only TypeScript transpiler helper shared by `ats-source-loader.mjs` and
 * its unit tests. Uses Node's built-in `mode: 'strip'` for erasable TypeScript
 * (supported across Node 22/24/26+) and falls back to esbuild only when Node
 * rejects non-erasable TypeScript syntax such as parameter properties.
 */
import { createRequire, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const ESBUILD_HOST_PACKAGES = ['vite/package.json', 'tsup/package.json'];

let cachedEsbuild;

function loadEsbuild() {
  if (cachedEsbuild !== undefined) return cachedEsbuild;
  const rootRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
  const errors = [];
  for (const hostPkg of ESBUILD_HOST_PACKAGES) {
    try {
      const hostRequire = createRequire(rootRequire.resolve(hostPkg));
      cachedEsbuild = hostRequire('esbuild');
      return cachedEsbuild;
    } catch (error) {
      errors.push(`${hostPkg}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`Unable to resolve esbuild for ats-source-loader fallback (${errors.join('; ')})`);
}

function isUnsupportedTypeScriptSyntax(error) {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX';
}

export function transpileLocalTypeScript(rawSource, fileName) {
  try {
    return stripTypeScriptTypes(rawSource, {
      mode: 'strip',
      sourceUrl: fileName,
    });
  } catch (error) {
    if (!isUnsupportedTypeScriptSyntax(error)) {
      throw error;
    }
    const esbuild = loadEsbuild();
    return esbuild.transformSync(rawSource, {
      loader: 'ts',
      format: 'esm',
      target: 'esnext',
      tsconfigRaw: {
        compilerOptions: {
          verbatimModuleSyntax: true,
        },
      },
      sourcefile: fileName,
      sourcemap: 'inline',
    }).code;
  }
}
