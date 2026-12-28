/**
 * TJS Linter Tests
 */

import { describe, it, expect } from 'bun:test'
import { lint, type LintDiagnostic } from './linter'

describe('TJS Linter', () => {
  /**
   * `no-explicit-new` is RETIRED (#4233, #4562). `new X` on a class declared in the file is a
   * compile error, the one place dropping `new` is right. Everywhere else the rule fired it was
   * wrong: on a built-in the remedy throws (`Map()`, `Set()`, `Promise()`, typed arrays,
   * `TextEncoder()`) or changes meaning (`Date()` returns a string), on an imported class it
   * is a guess, and on a `Type` block it was the compiler's own `new RangeError`. tosijs-native
   * got 119 of these on upgrading, every one on a built-in.
   */
  describe('no-explicit-new is retired', () => {
    const newWarnings = (src: string, opts = {}) =>
      lint(src, opts).diagnostics.filter((d) => d.rule === 'no-explicit-new')

    it('never flags a built-in constructor', () => {
      expect(
        newWarnings(`export function make() {
  const m = new Map()
  const s = new Set([1])
  const p = new Promise((resolve) => resolve(1))
  const b = new Uint8Array(4)
  const t = new TextEncoder()
  const e = new Error('x')
  const r = new RangeError('y')
  const x = new RegExp('a')
  return [m, s, p, b, t, e, r, x]
}`)
      ).toEqual([])
    })

    it('the remedy it gave throws for the built-ins that need `new`', () => {
      // Why the rule could not stay: following it broke the code.
      for (const call of [
        'Map()',
        'Set([1])',
        'Promise((r) => r(1))',
        'Uint8Array(4)',
        'TextEncoder()',
      ])
        expect(() => new Function(`return ${call}`)()).toThrow(TypeError)
    })

    it('does not flag an unresolved or imported class, or a member constructor', () => {
      expect(
        newWarnings(`import { Point } from './point.tjs'
export const p = new Point(1, 2)
export const q = new Elsewhere()
export const r = new some.namespace.MyClass()`)
      ).toEqual([])
    })

    it('does not flag code generated from a Type block', () => {
      // `Type` desugars to a predicate wrapper that throws `new RangeError(…)`.
      expect(
        newWarnings(`export const NAMES = ['a', 'b']
export Type Name {
  description: 'n'
  predicate(x) { return NAMES.includes(x) }
}`)
      ).toEqual([])
    })

    it('does not flag the `new Proxy(…)` a class declaration generates', () => {
      // Every TJS class is wrapped so it can be called; the wrapper is the compiler's code.
      expect(
        lint(`export class Box {
  constructor(v: 0) { this.v = v }
}
class Hidden {}
export const h = Hidden()`).diagnostics
      ).toEqual([])
    })

    it('`new` on a class declared in the file is the COMPILER’s error', () => {
      const diags = lint('class Foo {}\nexport const d = new Foo()').diagnostics
      expect(diags[0].rule).toBe('parse-error')
      expect(diags[0].message).toContain('a class is CALLED')
    })

    it('the `noExplicitNew` option is still accepted', () => {
      expect(
        newWarnings('export const m = new Map()', { noExplicitNew: true })
      ).toEqual([])
    })
  })

  describe('no-unused-vars rule', () => {
    it('warns about unused variables', () => {
      const result = lint(`
        function test() {
          const unused = 5
          return 42
        }
      `)

      const unusedWarnings = result.diagnostics.filter(
        (d) => d.rule === 'no-unused-vars'
      )
      expect(unusedWarnings.length).toBe(1)
      expect(unusedWarnings[0].message).toContain('unused')
    })

    it('ignores variables starting with underscore', () => {
      const result = lint(`
        function test(_ignored) {
          return 42
        }
      `)

      const unusedWarnings = result.diagnostics.filter(
        (d) => d.rule === 'no-unused-vars'
      )
      expect(unusedWarnings.length).toBe(0)
    })
  })

  describe('no-unreachable rule', () => {
    it('warns about unreachable code after return', () => {
      const result = lint(`
        function test() {
          return 42
          const x = 5
        }
      `)

      const unreachableWarnings = result.diagnostics.filter(
        (d) => d.rule === 'no-unreachable'
      )
      expect(unreachableWarnings.length).toBe(1)
    })
  })

  describe('valid property', () => {
    it('returns valid: true when no errors', () => {
      const result = lint(`
        function test(x = 0) {
          return x * 2
        }
      `)

      // Warnings don't affect validity
      expect(result.valid).toBe(true)
    })

    it('returns valid: false on parse errors', () => {
      const result = lint('function {{{')
      expect(result.valid).toBe(false)
      expect(result.diagnostics[0].rule).toBe('parse-error')
    })
  })

  describe('safe-assign rule (TjsSafeAssign)', () => {
    const onlySafeAssign = (result: { diagnostics: LintDiagnostic[] }) =>
      result.diagnostics.filter((d) => d.rule.startsWith('safe-assign'))

    it('flags `let x` with no initializer or annotation', () => {
      const result = lint(`function f() { let x; return x }`)
      const diags = onlySafeAssign(result)
      expect(diags.length).toBe(1)
      expect(diags[0].rule).toBe('safe-assign-let-needs-type')
      expect(diags[0].severity).toBe('warning')
      expect(diags[0].message).toContain("'let x'")
    })

    it('flags `let x = undefined` with no annotation', () => {
      const result = lint(`function f() { let x = undefined; return x }`)
      const diags = onlySafeAssign(result)
      expect(diags.length).toBe(1)
      expect(diags[0].rule).toBe('safe-assign-let-needs-type')
      expect(diags[0].message).toContain('undefined')
    })

    it('flags `let x = null` with no annotation', () => {
      const result = lint(`function f() { let x = null; return x }`)
      const diags = onlySafeAssign(result)
      expect(diags.length).toBe(1)
      expect(diags[0].rule).toBe('safe-assign-let-needs-type')
    })

    it('flags `let x = void 0` with no annotation', () => {
      const result = lint(`function f() { let x = void 0; return x }`)
      const diags = onlySafeAssign(result)
      expect(diags.length).toBe(1)
      expect(diags[0].rule).toBe('safe-assign-let-needs-type')
    })

    it('accepts `let x = 0` (inferable initializer)', () => {
      const result = lint(`function f() { let x = 0; return x }`)
      expect(onlySafeAssign(result).length).toBe(0)
    })

    it("accepts `let x: ''` (annotation, no init)", () => {
      const result = lint(`function f() { let x: ''; return x }`)
      expect(onlySafeAssign(result).length).toBe(0)
    })

    it("accepts `let x: '' = 'hi'` (annotation + init)", () => {
      const result = lint(`function f() { let x: '' = 'hi'; return x }`)
      expect(onlySafeAssign(result).length).toBe(0)
    })

    it('flags `x = undefined` reassignment to a typed let', () => {
      const result = lint(
        `function f() { let x = 'hi'; x = undefined; return x }`
      )
      const diags = onlySafeAssign(result)
      expect(diags.length).toBe(1)
      expect(diags[0].rule).toBe('safe-assign-no-nullish')
      expect(diags[0].message).toContain("'x'")
    })

    it('flags `x = null` reassignment to an annotated let', () => {
      const result = lint(`function f() { let x: 0; x = null; return x }`)
      const diags = onlySafeAssign(result)
      expect(diags.length).toBe(1)
      expect(diags[0].rule).toBe('safe-assign-no-nullish')
    })

    it('does not flag `x = "hi"` reassignment', () => {
      const result = lint(`function f() { let x = 'a'; x = 'b'; return x }`)
      expect(onlySafeAssign(result).length).toBe(0)
    })

    it('does not run rule under TjsCompat directive', () => {
      const result = lint(`
        TjsCompat
        function f() { let x; return x }
      `)
      expect(onlySafeAssign(result).length).toBe(0)
    })

    it('emits errors (not warnings) under strict option', () => {
      const result = lint(`function f() { let x; return x }`, {
        strict: true,
      })
      const diags = onlySafeAssign(result)
      expect(diags.length).toBe(1)
      expect(diags[0].severity).toBe('error')
      expect(result.valid).toBe(false)
    })

    it('safeAssign: false option disables the rule even in native TJS', () => {
      const result = lint(`function f() { let x; return x }`, {
        safeAssign: false,
      })
      expect(onlySafeAssign(result).length).toBe(0)
    })

    it('does not flag const declarations', () => {
      const result = lint(`function f() { const x = 0; return x }`)
      expect(onlySafeAssign(result).length).toBe(0)
    })
  })

  describe('dict-default-excess-key rule', () => {
    const excess = (r: { diagnostics: LintDiagnostic[] }) =>
      r.diagnostics.filter((d) => d.rule === 'dict-default-excess-key')

    it('flags an excess key at a literal call site (native tjs)', () => {
      const result = lint(
        `function place(args = {x: 0, y: 0}) { return args }
place({ x: 1, y: 2, treshold: 0.5 })`
      )
      const diags = excess(result)
      expect(diags.length).toBe(1)
      expect(diags[0].severity).toBe('warning')
      expect(diags[0].message).toContain('treshold')
      expect(diags[0].message).toContain('place')
    })

    it('does not flag a call whose keys are all declared members', () => {
      const result = lint(
        `function place(args = {x: 0, y: 0}) { return args }
place({ x: 1, y: 2 })`
      )
      expect(excess(result).length).toBe(0)
    })

    it('flags a nested excess key with the nested path', () => {
      const result = lint(
        `function move(args = {pos: {x: 0, y: 0}, label: ''}) { return args }
move({ pos: { x: 5, z: 9 }, label: 'a' })`
      )
      const diags = excess(result)
      expect(diags.length).toBe(1)
      expect(diags[0].message).toContain('z')
      expect(diags[0].message).toContain('move.pos')
    })

    it('does not flag when a spread may contribute the keys', () => {
      const result = lint(
        `function place(args = {x: 0, y: 0}) { return args }
const extra = { treshold: 1 }
place({ ...extra, x: 1 })`
      )
      expect(excess(result).length).toBe(0)
    })

    it('ignores prototype-pollution keys (a separate runtime concern)', () => {
      const result = lint(
        `function place(args = {x: 0, y: 0}) { return args }
place({ x: 1, __proto__: {} })`
      )
      expect(excess(result).length).toBe(0)
    })

    it('flags `constructor` like any other key: it is passed through as data (#5291)', () => {
      const result = lint(
        `function place(args = {x: 0, y: 0}) { return args }
place({ x: 1, constructor: 2 })`
      )
      expect(excess(result).length).toBe(1)
    })

    it('is mode-gated: dialect js has no member contract, so no excess', () => {
      const result = lint(
        `function place(args = {x: 0, y: 0}) { return args }
place({ x: 1, treshold: 2 })`,
        { dictDefaultExcessKeys: false }
      )
      expect(excess(result).length).toBe(0)
    })

    it('works for arrow functions assigned to a const', () => {
      const result = lint(
        `const place = (args = {x: 0, y: 0}) => args
place({ x: 1, treshold: 2 })`
      )
      expect(excess(result).length).toBe(1)
    })

    it('an empty default takes any keys, at the top or nested (#4919)', () => {
      // tosijs-native: `attrs(map = {})` drew a warning for every attribute it was passed.
      const result = lint(
        `export function attrs(map = {}) { return Object.keys(map).length }
export const n = attrs({ 'aria-label': 'Search', title: 'Search' })
function el(opts = { tag: 'div', attrs: {} }) { return opts }
el({ tag: 'a', attrs: { href: '#' } })
el({ tga: 'a' })`
      )
      const diags = excess(result)
      expect(diags.map((d) => d.line)).toEqual([5])
      expect(diags[0].message).toContain("'tga'")
    })

    it('says what happens to the key, not that it has no effect (#4919)', () => {
      const [d] = excess(
        lint(`function place(args = {x: 0, y: 0}) { return args }
place({ x: 1, treshold: 2 })`)
      )
      expect(d.message).toContain('passed through unchecked')
      expect(d.message).not.toContain('no effect')
    })

    it('does not flag non-literal arguments', () => {
      const result = lint(
        `function place(args = {x: 0, y: 0}) { return args }
const payload = { treshold: 1 }
place(payload)`
      )
      expect(excess(result).length).toBe(0)
    })
  })
})

/**
 * #4233 / #4563: `tjs check --max-warnings 0` went from 0 to 38 warnings on tosijs-native
 * (205 on the whole project) with no source change, because 0.14.0 wired the linter into
 * `check` and the linter was not fit to count. Every row below is a reduced shape from that
 * project's warnings.
 */
describe('no-unused-vars resolves names against the scope chain (#4563)', () => {
  // A regex holding a quote inside `${ … }` used to desync `scanLiterals`, and this file is
  // converted by the dogfood lane — so this line is also that fix's regression guard.
  const unused = (src: string) =>
    lint(src)
      .diagnostics.filter((d) => d.rule === 'no-unused-vars')
      .map((d) => `${d.line}:${d.message.match(/'([^']+)'/)![1]}`)

  it('a name declared in two sibling functions is used in both', () => {
    // The old resolver searched every scope in the file, latest first, so the use in `a`
    // marked `b`'s `i` and `list`, and `a`'s were reported unused.
    expect(
      unused(`export function a(list) {
  for (let i = 0; i < list.length; i++) list[i] = i
  return list
}
export function b(list) {
  for (let i = 0; i < list.length; i++) list[i] = 0
  return list
}`)
    ).toEqual([])
  })

  it('the `defineConfig` shape: a parameter and a local shared by two functions', () => {
    expect(
      unused(`export function configProblems(config: { appId: '' }):! [''] {
  const problems = []
  if (!config.appId) problems.push('appId')
  return problems
}
export function defineConfig(config: { appId: '' }):! { appId: '' } {
  const problems = configProblems(config)
  if (problems.length > 0) throw Error(problems.join('; '))
  return config
}`)
    ).toEqual([])
  })

  it('sibling blocks, and a nested shadow', () => {
    expect(
      unused(`export function f(flag) {
  if (flag) { const n = 1; console.log(n) } else { const n = 2; console.log(n) }
  const v = 1
  {
    const v = 2
    console.log(v)
  }
  return 0
}`)
    ).toEqual(['3:v']) // the OUTER v is the unused one
  })

  it('a switch in one function and a lowered `given` in the next (coordinator repro)', () => {
    expect(
      unused(`function k(x: '') {
  switch (x) { case 'a': return 1
  default: return 2 }
}
function g(x: '') {
  given x { 'a', 'b' { return 1 } } else { return 2 }
}
console.log(g('b'), g('z'), k('a'))`)
    ).toEqual([])
  })

  it('still reports what is really unused, at the line the user wrote', () => {
    expect(
      unused(`export function a(n) { return n }
export function b(n) {
  const leftover = 1
  return 2
}`)
    ).toEqual(['2:n', '3:leftover'])
  })

  it('a parameter before the last one used is not reported (after-used)', () => {
    // `every: (ms, tick) => …` must take `ms` to receive `tick`.
    expect(
      unused(`export const clock = { every: (ms, tick) => tick() }
export const f = (a, b) => a`)
    ).toEqual(['2:b'])
  })

  it('a write is not a read', () => {
    const d = lint(`export function f() {
  let seen = 0
  seen = 1
  return 2
}`).diagnostics.filter((x) => x.rule === 'no-unused-vars')
    expect(d.map((x) => x.message)).toEqual([
      "'seen' is assigned but its value is never read",
    ])
  })
})

describe('no-unused-vars: exported names are used (#4233)', () => {
  const unused = (src: string) =>
    lint(src)
      .diagnostics.filter((d) => d.rule === 'no-unused-vars')
      .map((d) => d.message)

  it('export const / function / class / Type, and export lists', () => {
    expect(
      unused(`export const NAMES = ['a', 'b']
export function first(names: ['']):! '' { const head = names[0]; return \`\${head}!\` }
export class Box { constructor(v: 0) { this.v = v } }
export Type Name {
  description: 'n'
  predicate(x) { return NAMES.includes(x) }
}
const listed = 1
const also = 2
export { listed, also as renamed }
const fallback = 3
export default fallback`)
    ).toEqual([])
  })

  it('an unexported, unused declaration is still reported', () => {
    expect(unused(`const NAMES = ['a']\nType Name { example: 'x' }`)).toEqual([
      "'NAMES' is declared but never used",
      "'Name' is declared but never used",
    ])
  })
})

describe('no-unused-vars: a function inside an EXAMPLE documents a shape, it is not code', () => {
  const unused = (src: string) =>
    lint(src)
      .diagnostics.filter((d) => d.rule === 'no-unused-vars')
      .map((d) => d.message)

  // tosijs-native's Bridge (src/bridge.tjs, 2026-12-02): nothing calls these arrows, so their
  // parameter names are documentation. Reporting them failed a --max-warnings 0 gate.
  it('Type, Generic and inline Type examples', () => {
    expect(
      unused(`export Type Bridge {
  description: 'a shell: call(method, args) and on(event, listener)'
  example: { call: (method, args) => null, on: (event, listener) => () => null }
}
export Type Typed {
  description: 'typed arrows (#4586)'
  example: { call: (method: '', args: {}) => Promise.resolve(null) }
}
export Generic Box<T> {
  description: 'a box'
  example: { value: 0, map: (f) => null }
  predicate(x, T) { return T(x.value) }
}
export Type P = { call: (m) => null }`)
    ).toEqual([])
  })

  it("a parameter's colon example", () => {
    expect(
      unused(
        `export function make(cfg: { call: (m) => null }, cb: (x) => null) { return [cfg, cb] }`
      )
    ).toEqual([])
  })

  it('a = default is code: its functions are still checked', () => {
    expect(
      unused(`export function make(d = { call: (n) => null }) { return d }`)
    ).toEqual(["'n' is declared but never used"])
  })

  it("a predicate's own code is still checked", () => {
    expect(
      unused(`export Type Even {
  description: 'even'
  predicate(x) { const unusedLocal = 1; return x % 2 === 0 }
}`)
    ).toEqual(["'unusedLocal' is declared but never used"])
  })
})

describe('no-unused-vars: reads that preprocessing consumes still count', () => {
  const unused = (src: string) =>
    lint(src)
      .diagnostics.filter((d) => d.rule === 'no-unused-vars')
      .map((d) => d.message)

  it('a module-level name read only by a `test` block', () => {
    expect(
      unused(`const greeting = 'Hello'
test 'greets' {
  expect(greeting).toContain('Hell')
}`)
    ).toEqual([])
  })

  it('a Type read only by a parameter or return annotation', () => {
    expect(
      unused(`Type Point { example: { x: 0, y: 0 } }
Type Failure { example: { error: '' } }
export function at(p: Point = { x: 1, y: 2 }):! Point | Failure { return p }`)
    ).toEqual([])
  })

  it('a property name a rewrite consumed does not make a same-named variable used', () => {
    // `cache.miss!.name` becomes a bang call, so the user's `.name` has no counterpart.
    expect(
      unused(`const cache = { miss: null }
const name = cache.miss!.name`)
    ).toEqual(["'name' is declared but never used"])
  })
})

describe('diagnostics are about the source the user wrote (#4233)', () => {
  it('nothing is reported on code generated from a Type block', () => {
    // A Type with an example generates `let __sc` (no initializer) and `new RangeError(…)`.
    expect(
      lint(`export const NAMES = ['a', 'b']
export Type Name {
  description: 'n'
  predicate(x) { return NAMES.includes(x) }
}
export Type Port {
  description: 'a port'
  example: 8080
  predicate(x) { return x > 0 && x < 65536 }
}`).diagnostics
    ).toEqual([])
  })

  it('nothing is reported on the `break`s a lowered `given` adds', () => {
    expect(
      lint(`export function g(x: '') {
  given x { 'a', 'b' { return 1 } } else { return 2 }
}`).diagnostics
    ).toEqual([])
  })

  it('a generated `break` is not blamed on a `break` the user wrote in the next arm', () => {
    // The alignment pairs the two `break`s (the same text, in order, after a `return`), so
    // the diagnostic's own claim is re-checked in the user's source: not the same block.
    expect(
      lint(`export function first(xs) {
  for (const x of xs) {
    given x { 'a' { return 1 } } else { break }
  }
  return 0
}`).diagnostics
    ).toEqual([])
  })

  it('a real unreachable statement is still reported where it was written', () => {
    const d = lint(`export function f(x: 0) {
  given x { 1 { return 'one' } } else { return 'other' }
  return 'never'
  const after = 1
}`).diagnostics.filter((x) => x.rule === 'no-unreachable')
    expect(d.map((x) => [x.line, x.column])).toEqual([[4, 2]])
  })

  it('positions are the user’s, after a transform that adds lines', () => {
    // `given` lowers to more lines than it was written in, which shifted every later line.
    const d = lint(`export function g(x: '') {
  given x {
    'a', 'b' { return 1 }
  } else { return 2 }
}
export function h() {
  const leftover = 1
  return 2
}`).diagnostics
    expect(d.map((x) => [x.rule, x.line, x.column])).toEqual([
      ['no-unused-vars', 7, 8],
    ])
  })

  it('a column after a removed return annotation is the user’s column', () => {
    const d = lint(
      `export function f(a: 0):! 0 { const unusedHere = 1; return a }`
    ).diagnostics
    expect(d.map((x) => [x.line, x.column])).toEqual([[1, 36]])
  })
})

describe('safe-assign: nullable lets have a spelling (#4565)', () => {
  const rules = (src: string) =>
    lint(src)
      .diagnostics.filter((d) => d.rule.startsWith('safe-assign'))
      .map((d) => `${d.line}:${d.severity}:${d.rule}`)

  it('`| null` admits null', () => {
    expect(
      rules(`let timer: 0 | null = null
export function start() { timer = 1 }
export function stop() { timer = null; return timer }`)
    ).toEqual([])
  })

  it('`| undefined` admits undefined and void 0', () => {
    expect(
      rules(`let pending: {} | undefined = undefined
export function clear() { pending = undefined; pending = void 0; return pending }`)
    ).toEqual([])
  })

  it('the union admits only the nullish it names (as the runtime does)', () => {
    // A `0 | null` parameter refuses undefined at runtime; the lint rule agrees.
    expect(
      rules(`let timer: 0 | null = null
export function stop() { timer = undefined; return timer }
let pending: 0 | undefined = undefined
export function clear() { pending = null; return pending }`)
    ).toEqual([
      '2:warning:safe-assign-no-nullish',
      '4:warning:safe-assign-no-nullish',
    ])
  })

  it('an unannotated `let x = null` is an INFO note, in every mode', () => {
    // Nothing rejects a later assignment to it, so it is advice; it must not fail a gate.
    const src = `export function f() { let lock = null; lock = 1; lock = null; return lock }`
    for (const strict of [false, true]) {
      const r = lint(src, { strict })
      expect(r.diagnostics.map((d) => `${d.severity}:${d.rule}`)).toEqual([
        'info:safe-assign-let-needs-type',
      ])
      expect(r.valid).toBe(true)
    }
  })

  it('"typed" belongs to the declaration, not the name', () => {
    // `let t: 0` in `a` used to make `b`'s unannotated `let t = null` count as typed.
    expect(
      rules(`function a() { let t: 0 = 0; return t }
function b() { let t = null; t = 5; t = null; return t }
export const both = [a(), b()]`)
    ).toEqual(['2:info:safe-assign-let-needs-type'])
  })

  it('a parameter is not a typed let because some function has a typed let of that name', () => {
    expect(
      rules(`function a() { let x = 'hi'; return x }
function b(x) { x = null; return x }
export const both = [a(), b(1)]`)
    ).toEqual([])
  })
})

/**
 * #4588: `let count: 0 | null = null` followed by `count = 'x'` passed everything: no runtime
 * check and no static one. The owner's decision: a let's annotation is LINT input, checked
 * statically wherever the assigned value's type is known, never at run time. Unannotated lets
 * are not newly checked, so code that lints clean today gains no warnings.
 */
describe('safe-assign-type-mismatch: an annotated let is checked statically (#4588)', () => {
  const mismatches = (src: string, opts = {}) =>
    lint(src, opts).diagnostics.filter(
      (d) => d.rule === 'safe-assign-type-mismatch'
    )
  const lines = (src: string) => mismatches(src).map((d) => d.line)

  it('the reported shape: a string into `0 | null`', () => {
    const d = mismatches(`let count: 0 | null = null
export function set() { count = 'x'; return count }`)
    expect(d).toHaveLength(1)
    expect(d[0].severity).toBe('warning')
    expect(d[0].line).toBe(2)
    expect(d[0].message).toContain("'count'")
    expect(d[0].message).toContain('0 | null')
    expect(d[0].message).toContain('string')
    // The fix, as code.
    expect(d[0].message).toContain("let count: 0 | null | ''")
  })

  it('integers follow the example rules (the value decides, as at run time)', () => {
    expect(
      lines(`let n: 0 = 0
export function f() {
  n = 3
  n = 2.0
  n = 1.5
  n = -4
  return n
}`)
    ).toEqual([5])
    expect(
      lines(`let x: 0.0 = 0.0\nexport function f() { x = 1; return x }`)
    ).toEqual([])
    expect(
      lines(`let c: +0 = 0\nexport function f() { c = 2; c = -1; return c }`)
    ).toEqual([2])
  })

  it('strings, booleans, arrays and objects', () => {
    expect(
      lines(`let s: '' = ''
let b: false = false
let a: [0] = []
let o: { k: '' } = { k: '' }
export function f() {
  s = \`t\`
  s = true
  b = !s
  b = 1
  a = [1, 2]
  a = {}
  o = { k: 'v' }
  o = 'o'
  return [s, b, a, o]
}`)
    ).toEqual([7, 9, 11, 13])
  })

  it('type names, unions, literal unions and `| undefined` mean what they mean in a parameter', () => {
    expect(
      lines(`let s: string = ''
let u: 0 | '' = 0
let m: 'on' | 'off' = 'on'
let p: 0 | undefined = undefined
export function f() {
  s = 5
  u = 'a'
  u = 1
  u = true
  m = 'off'
  m = 'dim'
  p = undefined
  p = 'x'
  return [s, u, m, p]
}`)
    ).toEqual([6, 9, 11, 13])
  })

  it('the type of an identifier: a parameter with an example, an annotated let, a literal const', () => {
    expect(
      lines(`const LIMIT = 'max'
let label: '' = ''
let size: 0 = 0
export function f(n: 0, v) {
  label = n
  label = v
  size = label
  size = LIMIT
  return [label, size]
}`)
    ).toEqual([5, 7, 8])
  })

  it('the type of a call to a function in the file with a return example', () => {
    expect(
      lines(`import { external } from './elsewhere.tjs'
function name():! '' { return 'a' }
let n: 0 = 0
export function f() {
  n = name()
  n = external()
  return n
}`)
    ).toEqual([5])
  })

  it('the initializer is an assignment too', () => {
    expect(lines(`export function f() { let n: 0 = 'x'; return n }`)).toEqual([
      1,
    ])
  })

  it('an unknown type is not reported', () => {
    expect(
      lines(`Type Item { example: { id: 0 } }
let it: Item = Item({ id: 1 })
let n: 0 = 0
export function f(v, o: {}) {
  it = 5
  n = v
  n = o.count
  n = Math.round(1.5)
  n += 'x'
  return [it, n]
}`)
    ).toEqual([])
  })

  it('an UNANNOTATED let is not newly checked', () => {
    expect(
      lines(`export function f() { let n = 0; n = 'x'; return n }`)
    ).toEqual([])
  })

  it('is an error under TjsStrict, and can be suppressed with a reason', () => {
    const src = `let n: 0 = 0\nexport function f() { n = 'x'; return n }`
    expect(mismatches(src, { strict: true })[0].severity).toBe('error')
    const r = lint(
      `let n: 0 = 0\nexport function f() {\n  n = 'x' // tjs-ignore safe-assign-type-mismatch: migrating\n  return n\n}`
    )
    expect(r.diagnostics).toEqual([])
    expect(r.suppressed?.map((d) => d.rule)).toEqual([
      'safe-assign-type-mismatch',
    ])
  })
})
