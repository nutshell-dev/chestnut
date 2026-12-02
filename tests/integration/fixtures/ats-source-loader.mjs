/**
 * Test-only resolver for running production TypeScript sources in a real Node
 * child process. It rewrites the project's `.js` specifiers to the sibling
 * `.ts` file; Node's `--experimental-transform-types` performs the transform.
 * This file is a fixture, never part of the product build.
 */
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/'))
      && specifier.endsWith('.js')) {
      const parent = context.parentURL ? fileURLToPath(context.parentURL) : process.cwd();
      const candidateUrl = new URL(specifier, `file://${parent}`);
      const candidatePath = fileURLToPath(candidateUrl).replace(/\.js$/, '.ts');
      if (existsSync(candidatePath)) {
        return { url: `file://${candidatePath}`, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});
