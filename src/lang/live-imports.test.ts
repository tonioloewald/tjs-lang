/**
 * `rewriteImportReferences` (the 0.14.1 review's M2): every reference to an imported name, and
 * nothing else, reads the harness's live bindings.
 *
 * Exact output, because the two ways this goes wrong are both silent: a reference left alone
 * reads nothing (the name is no longer declared), and a local that shadows the import rewritten
 * reads the import instead of the local. Then a behavioural half: the rewritten code RUNS against
 * a live object and gives the answer an ES module gives.
 */
import { describe, it, expect } from 'bun:test'
import { rewriteImportReferences } from './live-imports'

const names = new Set(['x', 'f'])
const rw = (code: string, async = false) =>
  rewriteImportReferences(code, names, { async })
const L = (n: string) => `__tjs_ti.live["${n}"]`
const R = (n: string) => `__tjs_ti.read("${n}")`

describe('which identifiers are references to the import', () => {
  const rows: Array<[string, string, string]> = [
    ['a read', 'y = x + 1', `y = ${L('x')} + 1`],
    ['a call gets no receiver', 'f(x)', `${R('f')}(${L('x')})`],
    ['an optional call', 'f?.()', `${R('f')}?.()`],
    ['a tag', 'f`a${x}`', `${R('f')}\`a\${${L('x')}}\``],
    ['a `new` callee', 'new f(1)', `new ${L('f')}(1)`],
    ['a member object, not its property', 'x.x + o.x', `${L('x')}.x + o.x`],
    ['a computed property', 'o[x]', `o[${L('x')}]`],
    ['a method call keeps its receiver', 'x.f()', `${L('x')}.f()`],
    [
      'typeof, the whole expression',
      'typeof x === "number" && typeof y',
      '__tjs_ti.typeOf("x") === "number" && typeof y',
    ],
    ['assignment', 'x = 1', `${L('x')} = 1`],
    ['compound assignment', 'x += 1', `${L('x')} += 1`],
    ['update', 'x++; --x', `${L('x')}++; --${L('x')}`],
    ['destructuring assignment', '[x] = [1]', `[${L('x')}] = [1]`],
    ['a for-of head', 'for (x of a) {}', `for (${L('x')} of a) {}`],
    ['a shorthand property', 'o = { x }', `o = { x: ${L('x')} }`],
    [
      'a shorthand assignment target with a default',
      '({ x = 1 } = o)',
      `({ x: ${L('x')} = 1 } = o)`,
    ],
    ['a property key is not a reference', 'o = { x: 1 }', 'o = { x: 1 }'],
    ['a method name', 'o = { x() {} }', 'o = { x() {} }'],
    ['a label', 'x: for (;;) break x', 'x: for (;;) break x'],
    [
      'a class field and method',
      'class C { x = 1; f() {} }',
      'class C { x = 1; f() {} }',
    ],
    [
      'a parameter shadows it',
      'function g(x) { return x }',
      'function g(x) { return x }',
    ],
    ['an arrow parameter', 'a.map((x) => x)', 'a.map((x) => x)'],
    [
      'a block-scoped local shadows it inside the block only',
      '{ const x = 2; y = x } z = x',
      `{ const x = 2; y = x } z = ${L('x')}`,
    ],
    [
      'a var anywhere in a function shadows it in the whole function',
      'function g() { y = x; if (c) { var x = 1 } }',
      'function g() { y = x; if (c) { var x = 1 } }',
    ],
    ['a catch parameter', 'try {} catch (x) { x }', 'try {} catch (x) { x }'],
    [
      'a destructured declaration',
      'const { x: q } = o; q + x',
      `const { x: q } = o; q + ${L('x')}`,
    ],
    [
      'a top-level declaration of the same name shadows it',
      'let x = 1; x',
      'let x = 1; x',
    ],
    [
      'a function expression name',
      'h = function x() { return x }',
      'h = function x() { return x }',
    ],
    [
      'a nested function reads it',
      'function g() { return () => x }',
      `function g() { return () => ${L('x')} }`,
    ],
  ]
  for (const [what, code, want] of rows)
    it(what, () => {
      expect(rw(code)).toBe(want)
    })

  it('a statement that begins with one still ends where it did (ASI)', () => {
    // `(0, live.f)('ping')` here continued the line before as a call.
    expect(rw("expect(x).toBe(1)\nf('ping')")).toBe(
      `expect(${L('x')}).toBe(1)\n${R('f')}('ping')`
    )
  })

  it('literals and comments are never read as references', () => {
    const code = "s = 'x' + `x` + /x/.source // x\n/* f(x) */"
    expect(rw(code)).toBe(code)
  })

  it('code that does not parse comes back null; `await` parses only when asked', () => {
    expect(rw('x +')).toBeNull()
    expect(rw('await f()')).toBeNull()
    expect(rw('await f()', true)).toBe(`await ${R('f')}()`)
    expect(rw('return x')).toBe(`return ${L('x')}`)
  })

  it('no names, no change', () => {
    expect(rewriteImportReferences('x', new Set())).toBe('x')
  })
})

describe('the rewritten code runs as a module would', () => {
  /** Run `code` against bindings whose values `exports` holds NOW. */
  const run = (code: string, exports: Record<string, unknown>) => {
    const live = Object.create(null)
    for (const k of Object.keys(exports))
      Object.defineProperty(live, k, {
        get: () => exports[k],
        set: () => {
          throw new TypeError('Assignment to constant variable.')
        },
      })
    const out = rewriteImportReferences(code, new Set(Object.keys(exports)))!
    return new Function('__tjs_ti', out)({
      live,
      read: (n: string) => live[n],
      typeOf: (n: string) => typeof live[n],
    })
  }

  it('reads the current value, calls with no receiver, and refuses assignment', () => {
    const state: Record<string, unknown> = { count: 0 }
    state.inc = () => {
      ;(state.count as number)++
    }
    state.self = function (this: unknown) {
      return this
    }
    expect(
      run(
        `inc()
inc()
const seen = count
let threw = ''
try { count = 9 } catch (e) { threw = e.constructor.name }
return [seen, self() === undefined || self() === globalThis, threw, count, typeof inc]`,
        state
      )
    ).toEqual([2, true, 'TypeError', 2, 'function'])
  })
})
