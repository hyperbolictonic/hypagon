/**
 * Resolve the unpublished SDK package names to their source entry points.
 *
 * The packages are private, and the repository has no workspace links, so a
 * plain `node --test` cannot resolve `@hyperbolictonic/hypagon-*`. The published
 * build uses the real packages; this hook only keeps the source tests and the
 * app's Vite aliases on the same source.
 */
const PACKAGES = new Set(['browser', 'electron', 'chrome', 'stealth', 'research', 'agent', 'memory']);

/** When to use: Node's module loader — map an unpublished SDK package to its source entry point. */
export async function resolve(specifier, context, nextResolve) {
  const match = /^@hyperbolictonic\/hypagon-([a-z-]+)$/.exec(specifier);
  if (match && PACKAGES.has(match[1])) {
    return {
      url: new URL(`../packages/${match[1]}/src/index.ts`, import.meta.url).href,
      shortCircuit: true,
    };
  }
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    // App modules import `./x.js` (the built spelling). A direct source test has
    // only `x.ts`, so retry the TypeScript sibling before failing.
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    }
    throw error;
  }
}
