/**
 * `tjs()` never returns JavaScript that does not parse (#4238, second half).
 *
 * The consumer's file passed `tjs check` with a ✓ and then failed to import with
 * `Expected ":" but found ")"`. Two things had to be true for that: a rewriting pass emitted
 * output that was not valid JavaScript, and nothing between the emitter and the user looked.
 * The transpile-time test run cannot be the thing that looks — a module it cannot execute
 * is INCONCLUSIVE by design (PRINCIPLES.md: an un-runnable test is not an error) — so the
 * emitter now parses its own output as an ES module and throws an internal error naming
 * itself. That turns every future defect of the class into a loud failure at the compiler.
 *
 * Measured cost: one acorn parse of the output, 1–4% of the transpile on the repo's largest
 * inputs (tjs-src/runtime.tjs, and src/lang/emitters/js.ts / src/vm/runtime.ts converted).
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'acorn'
import ts from 'typescript'
import { tjs } from './index'
import { emittedModuleError } from './emitters/js'

const B_TJS = `export async function both(a, b) {
  return (await a()) && (await b())
}
`

describe('emittedModuleError (apparatus)', () => {
  it('accepts a valid module, including top-level await', () => {
    expect(emittedModuleError('export const x = await 1')).toBeNull()
  })

  it("rejects the exact shape #4238's old lowering emitted, naming the compiler", () => {
    const old =
      'export async function both(a, b) {\n' +
      '  return ((__tjs__t)=>__tjs.toBool(__tjs__t)?(await b()):__tjs__t)(await a())\n' +
      '}'
    const msg = emittedModuleError(old)
    expect(msg).toContain('tjs internal error')
    expect(msg).toContain('await')
    expect(msg).toContain('emitted line 2')
    expect(msg).toContain('__tjs__t') // the offending emitted line is quoted
  })

  it('rejects what only MODULE scope rejects (a duplicate top-level declaration)', () => {
    expect(emittedModuleError('function z(){}\nfunction z(){}')).toContain(
      'already been declared'
    )
  })
})

describe('tjs() returns parseable output or throws — never neither', () => {
  // Inputs that stress emission: the #4238 shapes, and filenames that end up inside emitted
  // string literals (`pushStack('<file>:1:f')`). A filename with a quote or a newline does
  // not survive that today — the guard is what turns it into an error rather than a module
  // that fails wherever it is loaded.
  const SOURCES = [
    B_TJS,
    `export async function w(ready) { let n = 0; while (n < 3 && (await ready())) n++; return n }`,
    `export function* g(a) { return a || (yield 1) }`,
    `export function f(n: 0) { return n }`,
  ]
  const FILENAMES = ['b.tjs', "o'brien.tjs", 'two\nlines.tjs', 'C:\\x\\y.tjs']
  for (const src of SOURCES)
    for (const filename of FILENAMES)
      it(`${JSON.stringify(src.slice(0, 40))} as ${JSON.stringify(
        filename
      )}`, () => {
        let code: string
        try {
          code = tjs(src, { filename, runTests: false }).code
        } catch (e: any) {
          expect(String(e.message)).toStartWith('tjs internal error')
          return
        }
        expect(() =>
          parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
        ).not.toThrow()
      })
})

describe('what the guard found on its first run', () => {
  // A validated function with an EMPTY body `{}`: the preamble (`pushStack…; try {`) and the
  // suffix (`} finally { popStack() }`) were two insertions at the same offset, and same-offset
  // insertions apply last-pushed-first, so the `finally` landed BEFORE the `try`. Six
  // DOCS-TJS.md snippets (`function greet(name: 'Alice') {}`) had compiled "fine" for months:
  // the doc-snippet test checks that `tjs()` does not throw, and it returned a broken module.
  for (const src of [
    `export function greet(name: 'Alice') {}`,
    `export const greet = function (name: 'Alice') {}`,
    `export const o = { greet(name = 'Alice') {} }`,
    `export class C { greet(name: 'Alice') {} }`,
  ])
    it(`${src} emits a parseable module that validates`, async () => {
      const { code } = tjs(src, { runTests: false })
      expect(emittedModuleError(code)).toBeNull()
    })

  it('and the empty-bodied function still validates and returns undefined', () => {
    const { code } = tjs(`function greet(name: 'Alice') {}`, {
      runTests: false,
    })
    const greet = new Function(code + '\nreturn greet')()
    expect(greet('x')).toBeUndefined()
    expect(greet(42)?.name).toBe('MonadicError')
  })
})

describe('the guard runs inside transpileToJS, before the transpile-time tests', () => {
  // Pinned structurally as well as behaviourally: once every emission defect the corpus
  // above can reach is fixed, removing the guard would leave that corpus green. Parsed with
  // TypeScript's parser, not matched as text.
  it('emittedModuleError(code) is called and thrown on, ahead of runAllTests', () => {
    const file = join(import.meta.dir, 'emitters', 'js.ts')
    const sf = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    let fn: ts.FunctionDeclaration | undefined
    sf.forEachChild((n) => {
      if (ts.isFunctionDeclaration(n) && n.name?.text === 'transpileToJS')
        fn = n
    })
    expect(fn).toBeDefined()
    let guardAt = -1
    let thrownAt = -1
    let testsAt = -1
    const walk = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        const name = n.expression.text
        if (
          name === 'emittedModuleError' &&
          n.arguments.length === 1 &&
          n.arguments[0].getText(sf) === 'code' &&
          guardAt < 0
        )
          guardAt = n.getStart(sf)
        if (name === 'runAllTests' && testsAt < 0) testsAt = n.getStart(sf)
      }
      if (
        ts.isThrowStatement(n) &&
        guardAt >= 0 &&
        thrownAt < 0 &&
        /emitError/.test(n.expression?.getText(sf) ?? '')
      )
        thrownAt = n.getStart(sf)
      n.forEachChild(walk)
    }
    walk(fn!)
    expect(guardAt).toBeGreaterThan(-1)
    expect(thrownAt).toBeGreaterThan(guardAt)
    expect(testsAt).toBeGreaterThan(thrownAt)
  })
})

describe("the consumer's scenario: `tjs check` then import through the bun plugin", () => {
  const dir = mkdtempSync(join(tmpdir(), 'tjs-4238-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const CLI = join(import.meta.dir, '..', 'cli', 'tjs.ts')
  const PLUGIN = join(import.meta.dir, '..', 'bun-plugin', 'tjs-plugin.ts')

  async function run(cmd: string[]) {
    const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe', cwd: dir })
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { code: await proc.exited, text: out + err }
  }

  it('b.tjs checks AND loads AND runs', async () => {
    writeFileSync(join(dir, 'b.tjs'), B_TJS)
    writeFileSync(
      join(dir, 'main.ts'),
      `import { both } from './b.tjs'\n` +
        `console.log(String(await both(async () => true, async () => 'B')))\n`
    )
    const checked = await run(['bun', CLI, 'check', join(dir, 'b.tjs')])
    expect(checked.text).toContain('✓')
    expect(checked.code).toBe(0)
    const loaded = await run(['bun', '--preload', PLUGIN, join(dir, 'main.ts')])
    expect(loaded.text.trim()).toBe('B')
    expect(loaded.code).toBe(0)
  })
})
