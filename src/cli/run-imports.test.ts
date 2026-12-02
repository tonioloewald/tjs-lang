/**
 * `tjs run` loads the `.tjs` files its entry imports, exactly as the Bun plugin does (#4567).
 *
 * `tjs run` transpiled its ENTRY and wrote it beside the source, but registered no loader for
 * what that entry imports. Whether `import { Point } from './point.tjs'` worked therefore
 * depended on the working directory: inside a project whose `bunfig.toml` preloads
 * `tjs-lang/bun-plugin` it did, and anywhere else Bun's default file loader handed back a
 * module whose only export is the file's PATH, so every named import failed at link time with
 * "Export named 'Point' not found", reported as a syntax error in the IMPORTING file. tosijs-native
 * hit it with a Type, so it looked Type-specific; a plain `export const` failed the same way.
 *
 * Every row runs with the working directory set to the OS temp dir, where no `bunfig.toml`
 * preloads anything; this repo's own `bunfig.toml` preloads the plugin, so a test run from here
 * could not see the bug. The parity row runs the same fixture through `tjs run` and through the
 * plugin (`bun --preload`) and requires identical output, because `tjs run` delivers its entry
 * itself (a temp module, so it can print the entry's warnings) and its imports through the
 * plugin: the transpile is one function (`transpileTjsFile`), the delivery is two routes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'

const CLI = join(import.meta.dir, 'tjs.ts')
const PRELOAD = join(import.meta.dir, '..', 'bun-plugin', 'tjs-plugin.ts')
let dir: string

// Every exported declaration form, plus a plain value and a default export.
const DEFS = `export Type Point {
  description: 'a point'
  example: { x: 0, y: 0 }
}
export Type Handle {
  description: 'anything with a close method'
  predicate(x) { return x != null && typeof x.close == 'function' }
}
export Type Api {
  description: 'an object with a function member'
  example: { name: '', run: () => 0 }
}
export Generic Boxed<T> {
  predicate(x, T) { return typeof x === 'object' && T(x.value) }
}
export Enum Status 'request status' {
  Pending = 'pending'
  Done = 'done'
}
export Union Direction 'a direction' 'north' | 'south'
export FunctionPredicate Formatter {
  params: { input: '' }
  returns: ''
}
Type Later = 'x'
export { Later }
export const LIMIT = 5
`

const DEFAULT = `Type Even {
  example: 2
  predicate(x) { return x % 2 === 0 }
}
export default Even
`

const MAIN = `import { Point, Handle, Api, Boxed, Status, Direction, Formatter, Later, LIMIT } from './lib/defs.tjs'
import Even from './lib/even.tjs'

export function len(p: Point) { return Math.hypot(p.x, p.y) }

console.log(len({ x: 3, y: 4 }))
console.log(Point({ x: 1, y: 2 }), Point({ x: 'a' }))
console.log(Handle({ close() {} }), Handle(null))
console.log(Api({ name: 'a', run: () => 1 }), Api({ name: 'a' }))
console.log(Boxed(0)({ value: 1 }), Boxed(0)({ value: 'a' }))
console.log(Status('done'), Status.Done)
console.log(Direction('north'), Direction('east'))
console.log(Formatter((s) => s), Formatter(42))
console.log(Later('y'), LIMIT, Even(4), Even(3))
console.log(isMonadicError(len({ x: 'a', y: 0 })))
`

const EXPECTED = [
  '5',
  'true false',
  'true false',
  'true false',
  'true false',
  'true done',
  'true false',
  'true false',
  'true 5 true false',
  'true',
].join('\n')

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tjs-run-imports-'))
  mkdirSync(join(dir, 'lib'))
  writeFileSync(join(dir, 'lib', 'defs.tjs'), DEFS)
  writeFileSync(join(dir, 'lib', 'even.tjs'), DEFAULT)
  writeFileSync(join(dir, 'main.tjs'), MAIN)
  // The card's exact repro.
  writeFileSync(
    join(dir, 'point.tjs'),
    `export Type Point {
  description: 'a point'
  example: { x: 0, y: 0 }
}
`
  )
  writeFileSync(
    join(dir, 'card.tjs'),
    `import { Point } from './point.tjs'
export function len(p: Point) { return Math.hypot(p.x, p.y) }
console.log(len({ x: 3, y: 4 }))
`
  )
  // A genuinely missing export, and a syntax error in an IMPORTED file.
  writeFileSync(
    join(dir, 'missing.tjs'),
    `import { Nope } from './point.tjs'
console.log(Nope)
`
  )
  writeFileSync(
    join(dir, 'missing-default.tjs'),
    `import Nope from './point.tjs'
console.log(Nope)
`
  )
  writeFileSync(
    join(dir, 'broken.tjs'),
    `export function f(x: 0) {\n  return x +\n}\n`
  )
  writeFileSync(
    join(dir, 'imports-broken.tjs'),
    `import { f } from './broken.tjs'
console.log(f(1))
`
  )
})
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

// cwd: the temp dir, where no bunfig.toml preloads the plugin.
const tjsRun = (file: string) =>
  spawnSync('bun', [CLI, 'run', join(dir, file)], {
    encoding: 'utf8',
    cwd: tmpdir(),
  })
const viaPlugin = (file: string) =>
  spawnSync('bun', ['--preload', PRELOAD, join(dir, file)], {
    encoding: 'utf8',
    cwd: tmpdir(),
  })

describe('tjs run imports .tjs modules (#4567)', () => {
  it("runs the card's repro: an exported Type imported from another file", () => {
    const r = tjsRun('card.tjs')
    expect(r.stderr).toBe('')
    expect(r.stdout.trim()).toBe('5')
    expect(r.status).toBe(0)
  })

  it('imports every exported declaration form, a value and a default export', () => {
    const r = tjsRun('main.tjs')
    expect(r.stderr).toBe('')
    expect(r.stdout.trim()).toBe(EXPECTED)
    expect(r.status).toBe(0)
  })

  it('prints exactly what the Bun plugin prints for the same files', () => {
    const plugin = viaPlugin('main.tjs')
    // Apparatus: the plugin route itself works, so agreement is not two failures agreeing.
    expect(plugin.stdout.trim()).toBe(EXPECTED)
    const run = tjsRun('main.tjs')
    expect(run.stdout).toBe(plugin.stdout)
    expect(run.status).toBe(plugin.status)
  })

  it('a missing export is an import error, not a syntax error in the importing file', () => {
    const r = tjsRun('missing.tjs')
    expect(r.status).toBe(1)
    expect(r.stderr).not.toContain('Syntax error')
    expect(r.stderr).toContain('Import error')
    expect(r.stderr).toContain("has no export named 'Nope'")
    expect(r.stderr).toContain('point.tjs')
  })

  it('a missing default export says so', () => {
    const r = tjsRun('missing-default.tjs')
    expect(r.status).toBe(1)
    expect(r.stderr).not.toContain('Syntax error')
    expect(r.stderr).toContain('has no default export')
    expect(r.stderr).toContain('point.tjs')
  })

  it('a syntax error in an imported file names that file', () => {
    const r = tjsRun('imports-broken.tjs')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('Syntax error in broken.tjs')
    expect(r.stderr).not.toContain('imports-broken.tjs')
  })

  it('leaves no temp module behind, on success or failure', () => {
    const strays = readdirSync(dir).filter((f) => f.includes('.tjsrun.'))
    expect(strays).toEqual([])
  })
})
