/**
 * A directory check transpiles each imported module ONCE (the 0.14.1 review's M7).
 *
 * Every file under test transpiled its whole `.tjs` import closure itself, with nothing shared
 * between files or with the asynchronous re-run, so `tjs check <dir>` was quadratic in the
 * length of an import chain: a 40-module chain did 780 import transpiles (N(N-1)/2) and took
 * 6.6s where v0.14.0 took 0.5s; at 80 modules, 25s. The loaders `moduleLoaderFor` makes now
 * share one `TestImportCache` per process.
 *
 * The rows run `checkFile` over each file, which is exactly what `tjs check <dir>` does per file,
 * and count transpiles where they happen (`testImportStats`), so the count does not depend on
 * the cache it is checking: remove the cache and the chain row counts N(N-1)/2.
 */
import { describe, it, expect, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkFile, type FileReport } from './check-report'
import { TestImportCache, testImportStats } from '../lang/test-imports'
import { moduleLoaderFor } from '../lang/module-loader'

let dir = ''
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})
const write = (files: Record<string, string>) => {
  dir ||= mkdtempSync(join(tmpdir(), 'tjs-import-cache-'))
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, name), body)
}
/** Findings other than notes: what would make the check warn or fail. */
const findings = (r: FileReport) =>
  r.diagnostics
    .filter((d) => d.severity !== 'note')
    .map((d) => `${d.code}: ${d.message}`)

/** `m0` … `m<n-1>`, each importing the one before and calling it in its signature example. */
function chain(n: number): Record<string, string> {
  const files: Record<string, string> = {}
  for (let k = 0; k < n; k++)
    files[`m${k}.tjs`] =
      k === 0
        ? `export function f0(x: 1): 1 { return x }\n`
        : `import { f${k - 1} } from './m${
            k - 1
          }.tjs'\nexport function f${k}(x: 1): 1 { return f${k - 1}(x) }\n`
  return files
}

describe('a directory check transpiles each imported module once (M7)', () => {
  it('an N-module chain costs N-1 import transpiles, not N(N-1)/2', async () => {
    const n = 24
    const files = chain(n)
    // The last file awaits in a test block, so it also takes the asynchronous re-run, which
    // collects its imports again: that must cost nothing either.
    files[`m${n - 1}.tjs`] += `test 'after an await' {
  await Promise.resolve()
  expect(f${n - 1}(1)).toBe(1)
}
`
    write(files)
    const before = testImportStats.transpiles
    for (let k = 0; k < n; k++) {
      const report = await checkFile(join(dir, `m${k}.tjs`))
      expect(findings(report)).toEqual([])
    }
    // Every module but the last is imported, and each is transpiled exactly once.
    expect(testImportStats.transpiles - before).toBe(n - 1)
  })

  it('an edited module is transpiled again, and its new code is what the tests run', async () => {
    write(chain(3))
    for (const f of ['m1.tjs', 'm2.tjs'])
      expect(findings(await checkFile(join(dir, f)))).toEqual([])
    let before = testImportStats.transpiles
    expect(findings(await checkFile(join(dir, 'm2.tjs')))).toEqual([])
    expect(testImportStats.transpiles - before).toBe(0)

    // `f0` now adds one, so `f1(1)` is 2 and m1's example (`: 1`) is wrong.
    write({ 'm0.tjs': `export function f0(x: 1): 2 { return x + 1 }\n` })
    before = testImportStats.transpiles
    const report = await checkFile(join(dir, 'm1.tjs'))
    expect(testImportStats.transpiles - before).toBe(1)
    expect(findings(report).join('\n')).toContain('got 2')
  })

  it('module state never leaks between files: each file evaluates its imports afresh', async () => {
    const uses = `import { count, inc } from './counter.tjs'
test 'starts from zero' {
  inc()
  expect(count).toBe(1)
}
`
    write({
      'counter.tjs': `export let count = 0\nexport function inc() { count++ }\n`,
      'a.tjs': uses,
      'b.tjs': uses,
    })
    const before = testImportStats.transpiles
    expect(findings(await checkFile(join(dir, 'a.tjs')))).toEqual([])
    expect(findings(await checkFile(join(dir, 'b.tjs')))).toEqual([])
    // one transpile, two fresh instances
    expect(testImportStats.transpiles - before).toBe(1)
  })
})

describe('TestImportCache', () => {
  const prepared = (body: string) => ({ body, declarations: [] })

  it('serves an entry only for the source it was prepared from', () => {
    const cache = new TestImportCache()
    cache.set('tjs:/p/a.tjs', 'v1', prepared('one'))
    expect(cache.get('tjs:/p/a.tjs', 'v1')).toEqual(prepared('one'))
    expect(cache.get('tjs:/p/a.tjs', 'v2')).toBeUndefined()
    cache.set('tjs:/p/a.tjs', 'v2', prepared('two'))
    expect(cache.size).toBe(1)
    expect(cache.get('tjs:/p/a.tjs', 'v2')).toEqual(prepared('two'))
  })

  it('is bounded by entries and by characters, least recently used first', () => {
    const byCount = new TestImportCache(2)
    byCount.set('a', 's', prepared('x'))
    byCount.set('b', 's', prepared('x'))
    byCount.get('a', 's') // a is now the most recently used
    byCount.set('c', 's', prepared('x'))
    expect(byCount.get('b', 's')).toBeUndefined()
    expect(byCount.get('a', 's')).toBeDefined()
    expect(byCount.get('c', 's')).toBeDefined()

    const byChars = new TestImportCache(100, 10)
    byChars.set('a', '12345', prepared('')) // 5 characters
    byChars.set('b', '1234', prepared('12')) // 6 more: 11, over the cap
    expect(byChars.get('a', '12345')).toBeUndefined()
    expect(byChars.get('b', '1234')).toBeDefined()
  })

  it('every loader moduleLoaderFor makes shares one per process, unless given one', () => {
    const a = moduleLoaderFor('/p/a.tjs', '', 'a.tjs')
    const b = moduleLoaderFor('/q/b.tjs', '', 'b.tjs')
    expect(a.testImportCache).toBeInstanceOf(TestImportCache)
    expect(a.testImportCache).toBe(b.testImportCache)
    const own = new TestImportCache()
    expect(
      moduleLoaderFor('/p/a.tjs', '', 'a.tjs', { testImportCache: own })
        .testImportCache
    ).toBe(own)
  })
})
