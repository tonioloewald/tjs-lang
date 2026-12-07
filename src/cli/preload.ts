/**
 * `--preload <module>` for `tjs check` and `tjs test` (#4920, from tosijs-native).
 *
 * To run a file's signature examples and tests, these commands load the modules it imports, in
 * this process (`moduleLoaderFor`, `host: true`). A module that needs a DOM when it loads (any
 * web-component library defines its elements at import) threw `HTMLElement is not defined`,
 * so every example in a file importing one was inconclusive, and `--max-warnings 0` failed it.
 *
 * A preload runs first, as `bun test --preload` does, so it can install what those modules
 * expect: a DOM (happy-dom's `GlobalRegistrator.register()`), globals, polyfills. It is the
 * project's own code, run with the trust `tjs run` has. `tjs test` also passes it to the
 * `bun test` it starts for files that use `bun:test`. A bare name resolves as Bun resolves an
 * import, auto-install included: in a tree with no node_modules, Bun may fetch a misspelt name
 * from npm and run it, as `bun test --preload` would. Prefer a path (`./dom.ts`).
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The file `spec` names, resolved from `cwd` as an `import` there would be. */
export function resolvePreload(spec: string, cwd = process.cwd()): string {
  try {
    // Bun's resolver, with the `import` conditions an `import` uses: `require.resolve` applies
    // CommonJS conditions, so an ESM-only package did not resolve, and a dual one could load a
    // second instance (0.14.4 review). The CLI runs on Bun; the fallback is for Node.
    const bun = (globalThis as any).Bun
    if (bun?.resolveSync) return bun.resolveSync(spec, cwd)
    return createRequire(join(cwd, 'noop.js')).resolve(spec)
  } catch (error: any) {
    throw new Error(
      `--preload ${spec}: no such module from ${cwd} (${
        error?.message ?? error
      })`,
      { cause: error }
    )
  }
}

/** Import the preload. Returns the resolved path, for a `bun test` run to preload too. */
export async function runPreload(
  spec: string,
  cwd = process.cwd()
): Promise<string> {
  const path = resolvePreload(spec, cwd)
  try {
    await import(pathToFileURL(path).href)
  } catch (error: any) {
    throw new Error(
      `--preload ${spec}: it threw while loading: ${error?.message ?? error}`,
      { cause: error }
    )
  }
  return path
}
