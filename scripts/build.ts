#!/usr/bin/env bun
/**
 * Build script for TJS bundles
 *
 * Uses esbuild for correct ESM re-export handling.
 *
 * Produces separate bundles for different use cases:
 * - index.js          - Everything (VM + lang + fromTS)
 * - tjs-vm.js         - VM runtime only (AgentVM, atoms)
 * - tjs-batteries.js  - LLM, vector, store ops
 * - tjs-lang.js       - TJS/AJS transpiler (no TS compiler)
 * - tjs-eval.js       - Safe eval (VM + transpiler)
 * - tjs-from-ts.js    - TS→TJS converter (needs typescript)
 */

import { buildSync } from 'esbuild'

import { gzipSync } from 'zlib'
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'fs'
import { join, basename } from 'path'
import { tjs } from '../src/lang/index'
import { generateDTS } from '../src/lang/emitters/dts'

const distDir = join(import.meta.dir, '../dist')
const ROOT = join(import.meta.dir, '..')

// Ensure dist exists
if (!existsSync(distDir)) {
  mkdirSync(distDir, { recursive: true })
}

interface BuildTarget {
  name: string
  entry: string
  external?: string[]
  /** Module specifier → replacement path (esbuild alias). */
  alias?: Record<string, string>
  description: string
}

const targets: BuildTarget[] = [
  {
    name: 'index',
    entry: './src/index.ts',
    external: [
      'acorn',
      'tosijs-schema',
      'tosijs-vm',
      'typescript',
      'node:readline',
      // module-loader.ts uses these for transpile-time .tjs/.ts/.js resolution
      // (node-only); externalize so the neutral bundle resolves rather than fails.
      // `node:module` is its host loader for the test run's imports (#4583).
      'node:fs',
      'node:path',
      'node:module',
    ],
    description: 'Main entry (VM + lang + fromTS)',
  },
  {
    name: 'tjs-vm',
    entry: './src/vm/index.ts',
    // tosijs-vm stays outside, in every bundle but the browser's: an app that imports it too has one VM
    external: ['tosijs-schema', 'tosijs-vm'],
    description: 'The VM (tosijs-vm) and the AJS compiler',
  },
  {
    name: 'tjs-vm-ast',
    entry: './src/vm/ast.ts',
    // the same without the compiler and acorn: `run()` takes an AST. See src/vm/ast.ts.
    external: ['tosijs-schema', 'tosijs-vm'],
    description: 'The VM (tosijs-vm), AST-only (no parser)',
  },
  {
    name: 'tjs-batteries',
    entry: './src/batteries/index.ts',
    // Node builtins the batteries reach for behind their `isBrowser` check. They must be
    // EXTERNAL, not bundled: esbuild cannot resolve `node:*` for this target and fails the
    // whole bundle.
    //
    // A WILDCARD, not an enumeration. Only `node:readline` was listed, and the two
    // pre-existing `node:path` / `node:fs/promises` imports happened to sit inside `try {}`
    // blocks, where esbuild downgrades the failure to a warning — so the omission was
    // invisible until a THIRD import (`cacheDir`, 713e27c) was written outside one and
    // turned it into `✖ Build failed: 1 bundle(s) did not build`. The list was wrong all
    // along; a bare import is just what finally said so.
    //
    // Enumerating them meant the build broke on the next `node:` import anyone added, at a
    // time and place unrelated to the change. `node:*` is the actual rule.
    external: ['tosijs-schema', 'tosijs-vm', 'node:*'],
    description: 'LLM, vector, store ops',
  },
  {
    name: 'tjs-lang',
    entry: './src/lang/transpiler.ts',
    external: ['acorn', 'tosijs-schema'],
    description: 'TJS/AJS transpiler (no TS)',
  },
  {
    name: 'tjs-eval',
    entry: './src/lang/eval.ts',
    external: ['acorn', 'tosijs-schema', 'tosijs-vm'],
    description: 'Safe eval (VM + transpiler)',
  },
  {
    name: 'tjs-from-ts',
    entry: './src/lang/emitters/from-ts.ts',
    external: ['acorn', 'tosijs-schema', 'typescript'],
    description: 'TS→TJS converter (needs typescript)',
  },
  {
    name: 'tjs-css',
    entry: './src/css/index.ts',
    // Pulls the predicate engine (verify/compile/suggest), which uses acorn.
    external: ['acorn', 'acorn-walk', 'tosijs-schema'],
    description: 'CSS validators (verified predicates)',
  },
  {
    name: 'tjs-runtime',
    entry: './src/lang/runtime.ts',
    // The TJS runtime (createRuntime/installRuntime/Eq/Is/checkType/…) for
    // emitted .tjs code + downstream integrations. Uses tosijs-schema.
    external: ['tosijs-schema'],
    description: 'TJS runtime (Eq/Is/checkType/createRuntime)',
  },
  {
    name: 'tjs-rbac',
    entry: './src/rbac/rules.tjs',
    // The RULE PRIMITIVES only — `interpretRuleResult`, the role/shortcut helpers, schema
    // validation. Deliberately NOT `src/rbac/index.ts`, which imports `tosijs/rbac` and
    // `tosijs/store`: `tosijs` is a devDependency here, so exporting that entry would ship a
    // subpath that cannot resolve in a consumer's install.
    //
    // `rules.tjs` is self-contained (no imports at all), which is what makes it publishable.
    // It had no built output whatsoever — `dist/src/rbac/` carried a lone `.d.ts` — so
    // `interpretRuleResult` was reachable only by reading the `.tjs` source out of the
    // tarball. That is how #54 was reported: as a defect in a *reference implementation*
    // nobody could import, which means nobody could receive the fix by upgrading either.
    external: [],
    description: 'RBAC rule primitives (fail-closed rule interpretation)',
  },
  {
    name: 'tjs-schema',
    entry: './src/schema/index.ts',
    // tosijs-schema MUST be external: it holds the single global $predicate
    // evaluator, so a bundled duplicate would register on the wrong instance.
    external: ['acorn', 'acorn-walk', 'tosijs-schema'],
    description: 'tosijs-schema + predicate support (pre-wired)',
  },
  {
    // Self-contained browser bundle: acorn + tosijs-schema INLINED (no
    // externals), so a single `import('https://cdn/.../tjs-browser.js')` works
    // on any CDN with zero import-map/config. TJS+AJS transpiler; no TypeScript.
    name: 'tjs-browser',
    entry: './src/lang/browser.ts',
    external: [],
    description: 'Self-contained browser transpiler (TJS/AJS, no deps)',
  },
  {
    // Browser TS→TJS: acorn + tosijs-schema inlined; `typescript` is lazy-loaded
    // from a CDN at call time (configurable, default jsDelivr) so the bundle
    // stays small and only pays the ~MB TS cost when you actually transpile TS.
    name: 'tjs-browser-from-ts',
    entry: './src/lang/browser-from-ts.ts',
    external: [],
    // Swap the static `typescript` import for the lazy CDN Proxy shim so the
    // compiler isn't inlined (~MB) — it's fetched on demand at call time.
    alias: { typescript: './src/lang/ts-cdn-shim.ts' },
    description: 'Browser TS→TJS (lazy-loads typescript from CDN)',
  },
  {
    name: 'tjs-import-resolver',
    entry: './src/import-resolver/index.ts',
    external: [],
    description: 'Bundler-free bare imports (SW client, #20)',
  },
]

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

/**
 * What each bundle weighed at the last release, so a build says what a change costs (#4616: a release
 * grew `tjs-lang/lang` by 22 KB and nobody was told). `main` records it again when package.json's version
 * has moved on, which is in the release commit: that commit's diff is the release's own size report.
 */
const SIZES = join(ROOT, 'dist-sizes.json')
interface Sizes {
  version: string
  /** bytes, gzipped */
  gzip: Record<string, number>
}
const recorded: Sizes | null = existsSync(SIZES)
  ? JSON.parse(readFileSync(SIZES, 'utf8'))
  : null
const measured: Record<string, number> = {}

/** `+1.2 KB`, `-40 B`, `=`, or `new` for a bundle the last release hadn't. */
function sizeDelta(now: number, was: number | undefined): string {
  if (was === undefined) return 'new'
  if (now === was) return '='
  return `${now > was ? '+' : '-'}${formatSize(Math.abs(now - was))}`
}

function reportSize(
  name: string,
  raw: number,
  gzip: number,
  description: string
): void {
  measured[name] = gzip
  const delta = recorded ? sizeDelta(gzip, recorded.gzip[name]) : ''
  console.log(
    `${name.padEnd(22)} ${formatSize(raw).padStart(10)} ${formatSize(
      gzip
    ).padStart(10)} ${delta.padStart(9)}   ${description}`
  )
}

function buildTarget(target: BuildTarget): { raw: number; gzip: number } {
  const outfile = join(distDir, `${target.name}.js`)

  // `.tjs` entries are transpiled IN-PROCESS to a scratch `.js` first.
  //
  // esbuild has no `.tjs` loader, and `buildSync` refuses plugins ("Cannot use plugins in
  // synchronous API calls"), so the file is compiled here and the bundler is pointed at the
  // result. Deliberately NOT the shell form `tjs emit "$f" > "${f%.tjs}.js"` that
  // `functions/` uses: `>` truncates the target BEFORE the command runs, so a failed
  // transpile there left an EMPTY module that bundled and shipped (CLAUDE.md records it).
  // Writing only after a successful transpile means this cannot half-succeed.
  //
  // Dogfooding, incidentally: the build of `tjs-lang` compiles `.tjs` with `tjs-lang`.
  let entry = target.entry
  let scratch: string | undefined
  if (entry.endsWith('.tjs')) {
    // `runTests: false` — a build must not execute the inline `test` blocks of the file it
    // is compiling. Those run in the test lane, where a failure reads as a test failure
    // rather than as a mysteriously broken bundle.
    const out = tjs(readFileSync(entry, 'utf8'), {
      filename: entry,
      runTests: false,
    })
    scratch = join(distDir, `.${basename(entry, '.tjs')}.tjs.js`)
    writeFileSync(scratch, out.code)
    entry = scratch
  }

  buildSync({
    entryPoints: [entry],
    outfile,
    bundle: true,
    minify: true,
    sourcemap: true,
    format: 'esm',
    platform: 'neutral',
    external: target.external,
    alias: target.alias,
  })

  if (scratch) rmSync(scratch, { force: true })

  const content = readFileSync(outfile)
  const gzipped = gzipSync(content)

  return { raw: content.length, gzip: gzipped.length }
}

/**
 * `--only a,b` builds just those targets and stops (no linalg, worker or declarations). The
 * doc-site build uses it to produce the browser bundles tosijs-ui copies into the site; without
 * them it falls back to a CDN at its own pinned tjs-lang version, silently.
 */
const onlyArg = process.argv.indexOf('--only')
const ONLY =
  onlyArg >= 0 ? new Set(process.argv[onlyArg + 1]?.split(',') ?? []) : null

/** The import-resolver service worker: built apart from `targets` (see inside). */
function buildResolverWorker(failures: string[]) {
  // The import-resolver SERVICE WORKER cannot join targets[]: those build
  // format:'esm'/platform:'neutral', and a classic worker (which is how
  // registerImportResolver registers it — no {type:'module'}) rejects any
  // residual import/export. IIFE guarantees none. Shipped as the raw asset
  // export `tjs-lang/import-resolver/worker`; consumers copy it to their
  // public root (a SW is origin-scoped — it can't load from a CDN).
  try {
    const workerOutfile = join(distDir, 'import-resolver-worker.js')
    buildSync({
      entryPoints: ['./src/import-resolver/worker.ts'],
      outfile: workerOutfile,
      bundle: true,
      minify: true,
      sourcemap: true,
      format: 'iife',
      platform: 'browser',
      target: ['chrome100', 'firefox100', 'safari15'],
    })
    const workerContent = readFileSync(workerOutfile)
    reportSize(
      'import-resolver-worker',
      workerContent.length,
      gzipSync(workerContent).length,
      'Import-resolver service worker (raw asset)'
    )
  } catch (e: any) {
    failures.push('import-resolver-worker')
    console.log(
      `${'import-resolver-worker'.padEnd(20)} ${'FAILED'.padStart(12)}   ${
        e.message
      }`
    )
  }
}

function main() {
  console.log('Building TJS bundles...\n')
  console.log('─'.repeat(65))
  console.log(
    `${'Bundle'.padEnd(22)} ${'Raw'.padStart(10)} ${'Gzipped'.padStart(
      10
    )} ${(recorded ? recorded.version : '').padStart(9)}   Description`
  )
  console.log('─'.repeat(65))

  let totalRaw = 0
  let totalGzip = 0
  const failures: string[] = []

  const WORKER = 'import-resolver-worker'
  const selected = ONLY ? targets.filter((t) => ONLY.has(t.name)) : targets
  if (ONLY && selected.length + (ONLY.has(WORKER) ? 1 : 0) !== ONLY.size) {
    const known = new Set([...targets.map((t) => t.name), WORKER])
    console.error(
      `✖ unknown --only target(s): ${[...ONLY]
        .filter((n) => !known.has(n))
        .join(', ')}`
    )
    process.exit(1)
  }
  for (const target of selected) {
    try {
      const { raw, gzip } = buildTarget(target)
      totalRaw += raw
      totalGzip += gzip

      reportSize(target.name, raw, gzip, target.description)
    } catch (e: any) {
      failures.push(target.name)
      console.log(
        `${target.name.padEnd(20)} ${'FAILED'.padStart(12)}   ${e.message}`
      )
    }
  }

  console.log('─'.repeat(65))
  console.log(
    `${'TOTAL'.padEnd(22)} ${formatSize(totalRaw).padStart(10)} ${formatSize(
      totalGzip
    ).padStart(10)}`
  )
  console.log('')
  if (ONLY) {
    if (ONLY.has(WORKER)) buildResolverWorker(failures)
    if (failures.length) process.exit(1)
    return
  }

  // `tjs-lang/linalg` cannot join targets[] either, for a different reason: its entry is
  // `src/linalg/index.tjs` — TJS SOURCE, with `wasm function` declarations compiled at
  // transpile time. esbuild has no idea what a `.tjs` file is, which is why this subpath was
  // never a build target at all.
  //
  // The consequence shipped: `package.json` exports `./linalg` as
  // `{ bun: './src/linalg/index.tjs', default: './dist/tjs-linalg.js' }`, and the `default`
  // file HAS NEVER EXISTED — not in this tree, not in the published 0.13.9 tarball. Bun
  // resolves the `bun` condition and works; Node resolves `default` and gets
  // ERR_MODULE_NOT_FOUND. Exactly the Bun-works/Node-breaks asymmetry that shipped the
  // 0.13.7 security fix into `src/` but not `dist/`, and invisible for the same reason:
  // everything here is developed and tested under Bun.
  //
  // Found by the `exports`-coverage check added to `scripts/prepublish-check.ts` (2026-09-04)
  // within seconds of that check existing.
  //
  // Emitted through our own transpiler rather than bundled. Output is self-contained (the
  // emitter inlines the runtime it needs and the wasm bootstrap), so there is nothing to
  // bundle — verified: zero import statements, and `dot`/`norm_sq` return correct values
  // under `node`.
  try {
    const linalgOut = join(distDir, 'tjs-linalg.js')
    const p = Bun.spawnSync(
      ['bun', 'src/cli/tjs.ts', 'emit', 'src/linalg/index.tjs'],
      { stdout: 'pipe', stderr: 'pipe' }
    )
    const code = new TextDecoder().decode(p.stdout)
    // A failed transpile must not leave a truncated or empty file behind: writing the
    // command's output unconditionally is how this repo shipped an EMPTY module once before
    // (the functions build used `>`, which truncates the target before the command runs).
    if (p.exitCode !== 0 || code.trim().length === 0) {
      failures.push('tjs-linalg')
      console.log(
        `${'tjs-linalg'.padEnd(20)} ${'FAILED'.padStart(12)}   ${
          new TextDecoder().decode(p.stderr).split('\n')[0] || 'empty output'
        }`
      )
    } else {
      writeFileSync(linalgOut, code)
      const gz = gzipSync(Buffer.from(code))
      reportSize(
        'tjs-linalg',
        code.length,
        gz.length,
        'SIMD linear-algebra kernels'
      )
    }
  } catch (e: any) {
    failures.push('tjs-linalg')
    console.log(
      `${'tjs-linalg'.padEnd(20)} ${'FAILED'.padStart(12)}   ${e.message}`
    )
  }

  buildResolverWorker(failures)
  console.log('')

  const { version } = JSON.parse(
    readFileSync(join(ROOT, 'package.json'), 'utf8')
  )
  if (!failures.length && recorded?.version !== version) {
    const gzip = Object.fromEntries(Object.entries(measured).sort())
    writeFileSync(SIZES, JSON.stringify({ version, gzip }, null, 2) + '\n')
    console.log(
      `Recorded dist-sizes.json for ${version} (it was for ${
        recorded?.version ?? 'no version'
      }): commit it with the release.\n`
    )
  }

  // Show what each subpath provides
  console.log('tjs-lang           → Everything (needs typescript)')
  console.log('tjs-lang/vm        → VM only (AgentVM, atoms)')
  console.log('tjs-lang/lang      → TJS/AJS transpiler (no TS compiler)')
  console.log('tjs-lang/eval      → Safe eval (VM + transpiler)')
  console.log('tjs-lang/lang/from-ts → TS→TJS (needs typescript)')
  console.log('tjs-lang/batteries → LLM, vector, store ops')
  console.log(
    'tjs-lang/import-resolver → Bundler-free bare imports (+ /worker asset)'
  )

  // Declarations for `.tjs` entry points.
  //
  // `tsc -p tsconfig.build.json` is what produces `dist/**/*.d.ts`, and it only sees `.ts` —
  // a `.tjs` source is not a TypeScript file, so nothing generated declarations for one. A
  // `types` condition pointing at `dist/src/**/*.tjs.d.ts` was therefore a promise with no
  // producer: `tjs-lang/rbac` shipped exactly that in 0.13.13, so a TypeScript consumer of a
  // brand-new export got no types at all. Caught by `scripts/prepublish-check.ts`, which
  // resolves every path `exports` names — the build itself reported success.
  //
  // Driven off the exports map rather than a hand-written list, for the reason that list
  // would exist: adding the next `.tjs` subpath must not require remembering this step.
  // `./linalg` has no `types` condition today and so is untouched; give it one and it is
  // generated from then on.
  const dtsFailures: string[] = []
  const typePaths = new Set<string>()
  const collectTypes = (node: unknown): void => {
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === 'types' && typeof v === 'string') typePaths.add(v)
        else collectTypes(v)
      }
    }
  }
  collectTypes(
    JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).exports
  )

  for (const rel of [...typePaths].sort()) {
    const m = rel.match(/^\.\/dist\/(src\/.*\.tjs)\.d\.ts$/)
    if (!m) continue
    const srcPath = join(ROOT, m[1]!)
    const outPath = join(ROOT, rel.slice(2))
    if (!existsSync(srcPath)) {
      dtsFailures.push(`${rel} — source ${m[1]} does not exist`)
      continue
    }
    try {
      const source = readFileSync(srcPath, 'utf8')
      const result = tjs(source, { filename: srcPath, runTests: false })
      const dts = generateDTS(result as any, source)
      if (!dts.trim()) {
        dtsFailures.push(`${rel} — generator produced nothing`)
        continue
      }
      mkdirSync(join(outPath, '..'), { recursive: true })
      writeFileSync(outPath, dts)
      console.log(`  .d.ts  ${m[1]} → ${rel.slice(2)}`)
    } catch (e: any) {
      dtsFailures.push(`${rel} — ${e?.message ?? e}`)
    }
  }
  if (dtsFailures.length > 0) {
    console.error(
      `\n✖ Build failed: could not generate declarations for ${dtsFailures.length} ` +
        `.tjs entry point(s):\n   ${dtsFailures.join('\n   ')}`
    )
    process.exit(1)
  }

  // Fail noisily: a failed bundle is a broken package entry point. Exiting
  // non-zero stops `bun run make`, CI, and release scripts so it can't ship
  // silently (as the index bundle did from v0.8.0 until v0.8.1).
  if (failures.length > 0) {
    console.error(
      `\n✖ Build failed: ${
        failures.length
      } bundle(s) did not build — ${failures.join(', ')}`
    )
    process.exit(1)
  }
}

main()
