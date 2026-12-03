/**
 * Guards the browser bundles' defining property: they must be **self-contained**
 * (no bare/node imports) so a single `import('https://cdn/.../tjs-browser.js')`
 * works on any CDN with zero import-map/config. Builds in-test with esbuild, so
 * it doesn't depend on `dist/` existing.
 *
 * CDN reality (verified in a real headless browser, 2026-06): the self-contained
 * TJS/AJS bundle loads from ANY CDN; for the TypeScript path, the compiler is
 * lazy-loaded and **esm.sh is the only CDN that reliably serves `typescript`**
 * (jsDelivr `+esm` / esm.run time out on its ~10MB CJS; skypack is dead).
 */
import { describe, it, expect } from 'bun:test'
import { buildSync } from 'esbuild'
import ts from 'typescript'
import { DEFAULT_TYPESCRIPT_URL, TYPESCRIPT_VERSION } from './browser-from-ts'

const HERE = import.meta.dir

function bundle(entry: string, alias?: Record<string, string>): string {
  const r = buildSync({
    entryPoints: [`${HERE}/${entry}`],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    external: [],
    alias,
  })
  return r.outputFiles[0].text
}

/** Bare (non-relative, non-URL) static + dynamic import specifiers. */
function bareImports(src: string): string[] {
  const found: string[] = []
  for (const m of src.matchAll(
    /(?:^|[;\n}])import\s*(?:[^"';]*?from)?\s*["']([^"']+)["']/g
  ))
    found.push(m[1])
  for (const m of src.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g))
    found.push(m[1])
  return [...new Set(found)].filter(
    (s) => !s.startsWith('.') && !s.startsWith('http')
  )
}

describe('the main entry still loads from a CDN (0.14.2)', () => {
  it('imports no Node built-in beyond the ones jsDelivr shims (node:fs, node:path)', () => {
    // 0.14.1 added `import { createRequire } from 'node:module'` (the test runner's host
    // loader), and jsDelivr's +esm then refused to bundle the WHOLE `tjs-lang` entry
    // ("unsupported Node.js built-in module node:module"): 21 live examples on the doc site
    // failed. node:fs and node:path were imported since 0.14.0 and are shimmed. A new Node
    // built-in belongs behind `process.getBuiltinModule` at its call site, not at module scope.
    const out = buildSync({
      entryPoints: [`${HERE}/../index.ts`],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      write: false,
      packages: 'external',
      logLevel: 'silent',
    }).outputFiles[0].text
    const builtins = [
      ...new Set(
        [...out.matchAll(/from\s*["'](node:[^"']+)["']/g)].map((m) => m[1])
      ),
    ].sort()
    expect(builtins).toEqual(['node:fs', 'node:path'])
  })
})

describe('browser bundles are self-contained (CDN drop-in)', () => {
  it('tjs-browser inlines all deps — no bare/node imports', () => {
    const out = bundle('browser.ts')
    // bareImports([]) already implies no `node:` imports (they'd be bare too);
    // a raw `out.includes('node:')` would false-positive on `{node: ...}` props.
    expect(bareImports(out)).toEqual([])
    // sanity: acorn really got inlined (parser internals present)
    expect(out.length).toBeGreaterThan(100_000)
  })

  it('tjs-browser-from-ts: no bare imports, TS lazy (not inlined)', () => {
    const out = bundle('browser-from-ts.ts', {
      typescript: `${HERE}/ts-cdn-shim.ts`,
    })
    expect(bareImports(out)).toEqual([])
    // typescript must NOT be bundled in (it's ~10MB) — the shim swaps it out
    expect(out.length).toBeLessThan(300_000)
    // the only runtime dependency is the configurable compiler URL
    expect(out).toContain('esm.sh/typescript')
  })

  // tosijs-ui's built-in `tjs` dialect FEATURE-DETECTS this pair on the bundle and shows a Docs
  // tab only when both exist (tosijs-ui 1.16.3, #184 part 3). Missing, it degrades silently to no
  // tab, so nothing else would notice the export going away.
  it('tjs-browser exports generateDocsMarkdown, callable the way tosijs-ui calls it', async () => {
    // Evaluated as an IIFE of the same entry, not import()ed from a temp file: in the full
    // suite another file's resolver plugin answered that import with "Cannot find module".
    const iife = buildSync({
      entryPoints: [`${HERE}/browser.ts`],
      bundle: true,
      format: 'iife',
      globalName: '__tjsBrowser',
      platform: 'neutral',
      write: false,
    }).outputFiles[0].text
    const m = new Function(`${iife}\nreturn __tjsBrowser`)()
    expect(typeof m.generateDocsMarkdown).toBe('function')
    const source = `/*# Greeting helpers */
function greet(name: 'World'): '' { return 'Hello, ' + name }`
    const md = m.generateDocsMarkdown(
      source,
      m.tjs(source, { dialect: 'tjs', runTests: false }).types
    )
    expect(md).toContain('Greeting helpers')
    expect(md).toContain('## greet')
  })

  // tosijs-ui feature-detects `stripExports` on this bundle to run examples written as modules
  // (`export const …` is a syntax error in the async function body it runs; #3109).
  it('tjs-browser exports stripExports, and it parses rather than pattern-matches', () => {
    const iife = buildSync({
      entryPoints: [`${HERE}/browser.ts`],
      bundle: true,
      format: 'iife',
      globalName: '__tjsBrowser',
      platform: 'neutral',
      write: false,
    }).outputFiles[0].text
    const m = new Function(`${iife}\nreturn __tjsBrowser`)()
    expect(typeof m.stripExports).toBe('function')
    expect(m.stripExports('export const a = 1')).toBe('const a = 1')
    // A template line that begins with "export " is data.
    expect(m.stripExports('const s = `\nexport x`')).toBe(
      'const s = `\nexport x`'
    )
  })

  it('default TypeScript CDN is esm.sh (the only one that serves it reliably)', () => {
    expect(
      DEFAULT_TYPESCRIPT_URL.startsWith('https://esm.sh/typescript@')
    ).toBe(true)
  })

  // #55: the default was the major RANGE `typescript@5`, so every consumer ran whatever 5.x
  // esm.sh served that day. It is fetched at runtime, so it appears in no lockfile and no audit.
  // The pin is the EXACT compiler this repo type-checks and tests with, read from the installed
  // package rather than package.json's caret range (which would call `^5.6.2` satisfied by any
  // pin). A TypeScript upgrade that forgets the URL fails here. (Whether esm.sh serves the new
  // version is checked by hand when bumping — `curl -sI` the URL — since this lane is offline.)
  it('the default pins the EXACT TypeScript this repo is tested with (#55)', () => {
    expect(TYPESCRIPT_VERSION).toMatch(/^\d+\.\d+\.\d+$/) // a version, never a range
    expect(TYPESCRIPT_VERSION).toBe(ts.version)
    expect(DEFAULT_TYPESCRIPT_URL).toBe(
      `https://esm.sh/typescript@${ts.version}`
    )
  })
})
