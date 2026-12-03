/**
 * `tjs check` runs each test block ONCE, and each imported module once per file (0.14.1 review
 * follow-up).
 *
 * `tjs test` ran a block once and `tjs check` three times: the build-time run inside `tjs()`,
 * then `lint()`, whose `parse()` ran every block again through `extractAndRunTests` (in an
 * empty scope, where it could only fail, its result unread), then the `preprocess()` that read
 * `TjsStrict` for the linter, a third time. A block with a side effect (a write, a request, a
 * counter) did it three times. And a file whose tests await, so that they run asynchronously
 * after the build-time run cannot, evaluated its imports twice: once for the build-time run that
 * never started, once for the asynchronous one.
 *
 * Counted in-process through `checkFile`, which is exactly what `tjs check` does per file.
 */
import { describe, it, expect, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkFile, type FileReport } from './check-report'
import { lint } from '../lang/linter'

const RUNS = '__TJS_CHECK_RUNS_ONCE__'
const LOADS = '__TJS_CHECK_LOADS_ONCE__'
const g = globalThis as any

let dir = ''
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
  delete g[RUNS]
  delete g[LOADS]
})
const write = (files: Record<string, string>) => {
  dir = mkdtempSync(join(tmpdir(), 'tjs-check-once-'))
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, name), body)
}
const findings = (r: FileReport) =>
  r.diagnostics
    .filter((d) => d.severity !== 'note')
    .map((d) => `${d.code}: ${d.message}`)

const DEP = `globalThis.${LOADS} = (globalThis.${LOADS} ?? 0) + 1
export function double(n: 2): 4 { return n * 2 }
`
const count = `globalThis.${RUNS} = (globalThis.${RUNS} ?? 0) + 1`

describe('tjs check runs each test block once', () => {
  it('a synchronous test block', async () => {
    write({
      'dep.tjs': DEP,
      'app.tjs': `import { double } from './dep.tjs'
test 'counts its runs' {
  ${count}
  expect(double(2)).toBe(4)
}
`,
    })
    expect(findings(await checkFile(join(dir, 'app.tjs')))).toEqual([])
    expect([g[RUNS], g[LOADS]]).toEqual([1, 1])
  })

  it('a test block that awaits, and the imports it runs with', async () => {
    write({
      'dep.tjs': DEP,
      'app.tjs': `import { double } from './dep.tjs'
test 'counts its runs' {
  ${count}
  await Promise.resolve()
  expect(double(2)).toBe(4)
}
`,
    })
    expect(findings(await checkFile(join(dir, 'app.tjs')))).toEqual([])
    expect([g[RUNS], g[LOADS]]).toEqual([1, 1])
  })

  it('linting a file never runs its test blocks', () => {
    lint(`test 'side effect' {\n  ${count}\n}\n`)
    expect(g[RUNS]).toBeUndefined()
  })
})
