/**
 * `toBool` is elided only where it is PROVABLY a no-op (GitHub #3).
 *
 * Native TJS tests every truthiness context with `__tjs.toBool`, because a boxed `false`, a
 * tosijs proxy over `0` and a type whose `asCompared` says `false` are all objects —
 * truthy to JavaScript, falsy to TJS. That wrap is ~15 bytes per conditional and a measured
 * multiple on a branch-dense loop, and on most conditionals it does nothing: `i < n` is a
 * boolean before anything wraps it.
 *
 * `toBool(v)` is `Boolean(v)` for every PRIMITIVE `v`, so the wrap is skipped exactly where
 * the operand is certainly a primitive (`isPrimitiveExpr` in bool-coercion.ts). This file
 * holds that claim to account DIFFERENTIALLY: a corpus of expressions, each evaluated in
 * every truthiness context, over a pool of values that includes everything `toBool` exists
 * for, must give identical results
 *
 *   1. under a reference interpreter that applies TJS's rules directly (no rewriting at all),
 *   2. rewritten WITH elision,
 *   3. rewritten WITHOUT elision (`elide: false` — `toBool` at every leaf),
 *   4. through the real `tjs()` emitter, inline runtime and shared runtime.
 *
 * Identifiers are never elided — not even a parameter validated as an integer — because the
 * check reads through `__tv`, so a tosijs proxy passes it and is still an object in the
 * body. The last block pins that, with the proxy the ecosystem actually produces.
 */
import { describe, it, expect } from 'bun:test'
import { parseExpressionAt } from 'acorn'
import {
  rewriteBoolCoercionInSource,
  LOGICAL_HELPER_SOURCE,
  isPrimitiveExpr,
} from './bool-coercion'
import {
  transformIsOperators,
  transformTypeofKeyword,
} from './parser-transforms'
import { createRuntime } from './runtime'
import { tjs } from './index'

const rt = createRuntime() as any
const T = (v: unknown): boolean => rt.toBool(v)
const XV = Symbol.for('xin-value')

/** A tosijs box: a Proxy over a primitive wrapper that answers `xin-value`, and its path. */
function tosi(v: unknown): any {
  return new Proxy(Object(v), {
    get(target, key) {
      if (key === XV) return v
      if (key === Symbol.for('xin-path')) return 'app.value'
      const x = Reflect.get(target, key)
      return typeof x === 'function' ? x.bind(target) : x
    },
  })
}

const POOL: Array<[string, unknown]> = [
  ['0', 0],
  ['1', 1],
  ["''", ''],
  ["'s'", 's'],
  ['true', true],
  ['false', false],
  ['null', null],
  ['undefined', undefined],
  ['NaN', NaN],
  ['Object(false)', Object(false)],
  ['Object(0)', Object(0)],
  ["Object('')", Object('')],
  ['Object(true)', Object(true)],
  ['tosi(0)', tosi(0)],
  ['tosi(1)', tosi(1)],
  ["tosi('')", tosi('')],
  ['tosi(false)', tosi(false)],
  ['tosi(null)', tosi(null)],
  ['tosi(undefined)', tosi(undefined)],
  ['asCompared→false', { asCompared: () => false }],
  ['asCompared→1', { asCompared: () => 1 }],
  ['{}', {}],
  ['[]', []],
]
const VALUES = POOL.map(([, v]) => v)

/** A result as a comparable label: pool values by IDENTITY, everything else by value. */
function label(x: unknown): string {
  const i = VALUES.findIndex((v) => v === x)
  if (i >= 0) return `#${POOL[i][0]}`
  if (typeof x === 'number' && Number.isNaN(x)) return 'NaN'
  if (x !== null && typeof x === 'object') return `object:${String(x)}`
  return `${typeof x}:${String(x)}`
}

const CURATED = [
  'a',
  '0',
  "''",
  "'s'",
  'null',
  'true',
  'a < b',
  'a <= 1',
  'a === b',
  'a !== null',
  'a == b',
  'a != b',
  'a == 0',
  "a != ''",
  '!a',
  '!!a',
  '!(a < b)',
  "typeof a === 'object'",
  'typeof a',
  'a instanceof Object',
  "'valueOf' in Object(a)",
  'a + 1',
  '-a',
  '`${a}`',
  'void a',
  'a && b',
  'a || b',
  'a ?? b',
  'a ? b : 1',
  '(a, b)',
  'a < 1 && b',
  'a < 1 || b',
  'b && a < 1',
  'a && b < 1',
  '!a && b',
  '!a || !b',
  'a === b && a',
  '(a == b) || b',
  "typeof a === 'string' && a",
  'a < 1 ? b : a',
  'a ? b < 1 : a > 1',
  '(a && b) ?? 1',
  'a ?? (b || 0)',
  'Boolean(a)',
  'Boolean(a) && b',
  '`${a}` && b',
  '(a, 1) && b',
  '(a < b, a)',
  'a && b && 1',
  'a || b || 0',
  'a && (b || 1)',
  '(a || b) && (b || a)',
  '!(a && b)',
  '!(a || b) || a',
  '1 && a',
  "'' || a",
  '(a < b) && (b < a) || a',
]

/** Seeded generator for more shapes than anyone would think to write down. */
function generated(n: number, seed = 0x5eed): string[] {
  let s = seed
  const rnd = (k: number) => {
    s = (s * 1103515245 + 12345) & 0x7fffffff
    return s % k
  }
  const leaf = () =>
    ['a', 'b', '0', '1', "''", 'null', 'true', 'typeof a', 'typeof b'][rnd(9)]
  const gen = (d: number): string => {
    if (d === 0) return leaf()
    switch (rnd(11)) {
      case 0:
        return `!${gen(d - 1)}`
      case 1:
        return `(${gen(d - 1)} && ${gen(d - 1)})`
      case 2:
        return `(${gen(d - 1)} || ${gen(d - 1)})`
      case 3:
        return `(${gen(d - 1)} ?? ${gen(d - 1)})`
      case 4:
        return `(${gen(d - 1)} ? ${gen(d - 1)} : ${gen(d - 1)})`
      case 5:
        return `(${gen(d - 1)} < ${gen(d - 1)})`
      case 6:
        return `(${gen(d - 1)} == ${gen(d - 1)})`
      case 7:
        return `(${gen(d - 1)} === ${gen(d - 1)})`
      case 8:
        return `(${gen(d - 1)}, ${gen(d - 1)})`
      case 9:
        return `Boolean(${gen(d - 1)})`
      default:
        return leaf()
    }
  }
  const out = new Set<string>()
  while (out.size < n) out.add(gen(1 + rnd(3)))
  return [...out]
}

const CORPUS = [...CURATED, ...generated(150)]

/** Every truthiness context, plus the value contexts `&&`/`||` produce. */
function body(e: string): string {
  const ctx = [
    `r.push(${e})`,
    `if (${e}) r.push('if-T'); else r.push('if-F')`,
    `r.push(!(${e}))`,
    `r.push((${e}) ? 'T' : 'F')`,
    `{ let n = 0; while ((${e}) && n < 1) n++; r.push(n) }`,
    `{ let n = 0; do { n++ } while ((${e}) && n < 2); r.push(n) }`,
    `{ let n = 0; for (; (${e}) && n < 1; ) n++; r.push(n) }`,
    `r.push(Boolean(${e}))`,
    `r.push((${e}) || 'or')`,
    `r.push((${e}) && 'and')`,
  ]
  return ctx
    .map((c) => `  try { ${c} } catch (err) { r.push('threw') }`)
    .join('\n')
}
const fnSource = (e: string, i: number) =>
  `function f${i}(a, b) {\n  const r = []\n${body(e)}\n  return r\n}`
const MODULE = CORPUS.map(fnSource).join('\n')
const NAMES = CORPUS.map((_, i) => `f${i}`)

/** The reference: TJS's rules applied directly to the expression, nothing rewritten. */
function evalTjs(node: any, a: unknown, b: unknown): unknown {
  const ev = (n: any): unknown => evalTjs(n, a, b)
  switch (node.type) {
    case 'Literal':
      return node.value
    case 'Identifier':
      if (node.name === 'Object') return Object
      return node.name === 'a' ? a : node.name === 'b' ? b : undefined
    case 'TemplateLiteral':
      return node.quasis
        .map(
          (q: any, i: number) =>
            q.value.cooked +
            (i < node.expressions.length ? `${ev(node.expressions[i])}` : '')
        )
        .join('')
    case 'UnaryExpression': {
      const v = ev(node.argument)
      switch (node.operator) {
        case '!':
          return !T(v)
        case 'typeof':
          return rt.TypeOf(v)
        case '-':
          return -(v as number)
        case 'void':
          return undefined
      }
      break
    }
    case 'BinaryExpression': {
      const l: any = ev(node.left)
      const r: any = ev(node.right)
      switch (node.operator) {
        case '==':
          return rt.Eq(l, r)
        case '!=':
          return rt.NotEq(l, r)
        case '===':
          return l === r
        case '!==':
          return l !== r
        case '<':
          return l < r
        case '<=':
          return l <= r
        case '>':
          return l > r
        case '+':
          return l + r
        case 'instanceof':
          return l instanceof r
        case 'in':
          return l in r
      }
      break
    }
    case 'LogicalExpression': {
      const l = ev(node.left)
      if (node.operator === '&&') return T(l) ? ev(node.right) : l
      if (node.operator === '||') return T(l) ? l : ev(node.right)
      return l ?? ev(node.right)
    }
    case 'ConditionalExpression':
      return T(ev(node.test)) ? ev(node.consequent) : ev(node.alternate)
    case 'SequenceExpression': {
      let last: unknown
      for (const x of node.expressions) last = ev(x)
      return last
    }
    case 'CallExpression':
      if (node.callee.name === 'Boolean') return T(ev(node.arguments[0]))
      if (node.callee.name === 'Object') return Object(ev(node.arguments[0]))
      break
  }
  throw new Error(`reference interpreter: unsupported ${node.type}`)
}

function reference(e: string, a: unknown, b: unknown): string[] {
  const node = parseExpressionAt(e, 0, { ecmaVersion: 'latest' })
  const v = () => {
    const x = evalTjs(node, a, b)
    return x
  }
  const out: unknown[] = []
  const tryPush = (f: () => unknown) => {
    try {
      out.push(f())
    } catch {
      out.push('threw')
    }
  }
  tryPush(v)
  tryPush(() => (T(v()) ? 'if-T' : 'if-F'))
  tryPush(() => !T(v()))
  tryPush(() => (T(v()) ? 'T' : 'F'))
  tryPush(() => (T(v()) ? 1 : 0))
  tryPush(() => (T(v()) ? 2 : 1))
  tryPush(() => (T(v()) ? 1 : 0))
  tryPush(() => T(v()))
  tryPush(() => {
    const x = v()
    return T(x) ? x : 'or'
  })
  tryPush(() => {
    const x = v()
    return T(x) ? 'and' : x
  })
  return out.map(label)
}

/** Rewrite the corpus the way test bodies are rewritten, and load it with a given runtime. */
function harness(
  elide: boolean
): Record<string, (a: unknown, b: unknown) => unknown[]> {
  const pre = transformTypeofKeyword(transformIsOperators(MODULE))
  const rewritten = rewriteBoolCoercionInSource(pre, {
    bool: true,
    equality: { eq: '__tjs_rt.Eq', notEq: '__tjs_rt.NotEq' },
    elide,
  })
  return new Function(
    '__tjs',
    '__tjs_rt',
    `${LOGICAL_HELPER_SOURCE}\n${rewritten}\nreturn {${NAMES.join(',')}}`
  )({ toBool: rt.toBool }, { Eq: rt.Eq, NotEq: rt.NotEq, TypeOf: rt.TypeOf })
}

function emitted(shared: boolean) {
  const { code } = tjs(MODULE, { runTests: false })
  const prev = (globalThis as any).__tjs
  if (shared) (globalThis as any).__tjs = createRuntime()
  else delete (globalThis as any).__tjs
  try {
    return new Function(`${code}\nreturn {${NAMES.join(',')}}`)()
  } finally {
    ;(globalThis as any).__tjs = prev
  }
}

describe('differential: elided === not elided === TJS reference', () => {
  const variants = {
    'rewritten, elided': harness(true),
    'rewritten, toBool everywhere': harness(false),
    'tjs(), inline runtime': emitted(false),
    'tjs(), shared runtime': emitted(true),
  }

  it('the reference interpreter is not vacuous (apparatus)', () => {
    // A boxed false is falsy, a tosijs proxy over 0 is falsy, an asCompared false is falsy:
    // if the reference applied JavaScript's truthiness instead, every row would agree with a
    // build that never wraps anything.
    expect(reference('a ? 1 : 2', Object(false), 0)[0]).toBe('number:2')
    expect(reference('a ? 1 : 2', tosi(0), 0)[0]).toBe('number:2')
    expect(reference('a || b', { asCompared: () => false }, 's')[0]).toBe(
      "#'s'"
    )
    expect(reference('a == b', Object(0), 0)[0]).toBe('#true')
  })

  it('elision is real: the elided build calls toBool far less often', () => {
    const pre = transformTypeofKeyword(transformIsOperators(MODULE))
    const count = (elide: boolean) =>
      rewriteBoolCoercionInSource(pre, {
        bool: true,
        equality: { eq: '__tjs_rt.Eq', notEq: '__tjs_rt.NotEq' },
        elide,
      }).split('__tjs.toBool(').length
    expect(count(true)).toBeLessThan(count(false) * 0.8)
  })

  for (const [i, e] of CORPUS.entries())
    it(`${e}`, () => {
      const mismatches: string[] = []
      for (const [na, a] of POOL)
        for (const [nb, b] of POOL) {
          const want = reference(e, a, b)
          for (const [name, mod] of Object.entries(variants)) {
            const got = (mod as any)[`f${i}`](a, b).map(label)
            if (JSON.stringify(got) !== JSON.stringify(want))
              mismatches.push(
                `a=${na} b=${nb} ${name}: got ${got.join(' ')} want ${want.join(
                  ' '
                )}`
              )
          }
        }
      expect(mismatches.slice(0, 5)).toEqual([])
    })
})

describe('what is elided, and what is not', () => {
  const out = (src: string) => tjs(src, { runTests: false }).code

  it('comparisons, `!`, typeof, instanceof, in and literals are not wrapped', () => {
    const code = out(`export function f(a, b, o) {
  if (a < b) return 1
  if (a === b || a !== null) return 2
  if (!(a > b)) return 3
  if (typeof a === 'string') return 4
  if (o instanceof Array) return 5
  if ('k' in o) return 6
  if (a == b) return 7
  while (a < 0 && b > 0) a++
  for (let i = 0; i < 3; i++) {}
  return a < 1 ? 8 : 9
}`)
    expect(code).not.toContain('__tjs.toBool(')
    expect(code).not.toContain('__tjs_lt(')
  })

  it('a value `&&`/`||` with a primitive left operand keeps the native operator', () => {
    const code = out(`export function f(i, s) {
  const ok = i > 0 && i < 5
  const either = i < 0 || s
  return [ok, either]
}`)
    expect(code).toContain('const ok = i > 0 && i < 5')
    expect(code).toContain('const either = i < 0 || s')
  })

  it('identifiers, member reads, calls and `await` stay wrapped', () => {
    const code = out(`export async function f(x, o, g) {
  if (x) return 1
  if (o.k) return 2
  if (g()) return 3
  if (await g()) return 4
  return 5
}`)
    expect(code.split('__tjs.toBool(').length - 1).toBe(4)
  })

  it('isPrimitiveExpr answers no for everything that could be an object', () => {
    const no = [
      'x',
      'o.k',
      'g()',
      'new Number(0)',
      '/re/',
      '{}',
      '[]',
      'x ?? 0',
      '0 ?? x',
      'c ? 1 : x',
      '(1, x)',
      'y = x',
      'y ||= 1',
      'tag`t`',
      'this',
      'async () => 1',
    ]
    for (const e of no)
      expect([
        e,
        isPrimitiveExpr(parseExpressionAt(e, 0, { ecmaVersion: 'latest' })),
      ]).toEqual([e, false])
    expect(
      isPrimitiveExpr(
        parseExpressionAt('x < 1', 0, { ecmaVersion: 'latest' }),
        { elide: false }
      )
    ).toBe(false)
  })
})

describe('a validated primitive PARAMETER is not elided — a tosijs proxy passes the check', () => {
  // The coordinator's construction: a Proxy over `new Number(0)` answering
  // `Symbol.for('xin-value')`. Parameter checks read through `__tv` (#3409), so this passes
  // `n: 0` — and `n` is still the proxy, an object, in the body.
  const numberProxy = () =>
    new Proxy(new Number(0), {
      get(target, key) {
        if (key === XV) return 0
        const x = Reflect.get(target, key)
        return typeof x === 'function' ? x.bind(target) : x
      },
    })
  const load = (src: string) => {
    const { code } = tjs(src, { runTests: false })
    return { code, f: new Function(`${code}\nreturn f`)() }
  }

  it('integer: the check ACCEPTS the boxed proxy, so `if (n)` must stay wrapped', () => {
    const { code, f } = load(
      `function f(n: 0) { if (n) return 'T'; return 'F' }`
    )
    expect(code).toContain('__tjs.toBool(n)')
    const r = f(numberProxy())
    expect(r?.name).not.toBe('MonadicError') // accepted
    expect(r).toBe('F') // and still falsy
  })

  it('string and boolean: same', () => {
    const s = load(`function f(s: 'x') { return s ? 'T' : 'F' }`)
    expect(s.f(tosi(''))).toBe('F')
    const b = load(`function f(b: true) { return b && 'T' }`)
    expect(b.f(tosi(false))?.valueOf?.()).toBe(false)
  })

  it('a plain boxed Number is REJECTED by an integer check (the boxed case the check owns)', () => {
    const { f } = load(`function f(n: 0) { if (n) return 'T'; return 'F' }`)
    expect(f(new Number(5))?.name).toBe('MonadicError')
  })
})

describe('`||=` and `&&=` test as `||` and `&&` do (#4598)', () => {
  const load = (src: string, name: string) =>
    new Function(`${tjs(src, { runTests: false }).code}\nreturn ${name}`)()

  // every target there is, each reading and writing what it names, and counting its work
  const targets: Array<[string, string]> = [
    ['a name', 'let x = v; const r = x OP w(); return [r, x, n]'],
    [
      'a member',
      'const o = { x: v }; const r = o.x OP w(); return [r, o.x, n]',
    ],
    [
      'a computed one',
      "const o = { x: v }, k = 'x'; const r = o[k] OP w(); return [r, o.x, n]",
    ],
    [
      'one whose object and key do something',
      "const o = { x: v }; const r = at(o)[at('x')] OP w(); return [r, o.x, n]",
    ],
    [
      'a member of this',
      'const o = { x: v, m() { return this.x OP w() } }; const r = o.m(); return [r, o.x, n]',
    ],
    [
      'a private field',
      'class C { #x = v; m() { return [this.#x OP w(), this.#x] } } const [r, x] = C().m(); return [r, x, n]',
    ],
    ['as a statement', 'let x = v\n  x OP w()\n  return [x, x, n]'],
    [
      'as a condition',
      'let x = v; let r = false; if (x OP w()) { r = true } return [r, x, n]',
    ],
    [
      'inside another',
      'let x = v; const o = { y: v }; const r = x OP (o.y OP w()); return [r, x, n]',
    ],
  ]
  for (const op of ['||=', '&&='])
    for (const [what, body] of targets)
      it(`${what}: ${op}`, () => {
        const source = (text: string, by: string) => `function f(v, by) {
  let n = 0
  const at = (x) => { n += 1; return x }
  const w = () => { n += 100; return by }
  ${text.replace(/OP/g, by)}
}`
        const f = load(source(body, op), 'f')
        // JavaScript's own, given what is true and false to TJS: a value that is false stands for 0
        const js = new Function(
          `${source(body, op).replace('C()', 'new C()')}; return f`
        )()
        for (const v of VALUES)
          for (const by of ['w', Object(false), 0]) {
            const plain = js(T(v) ? 1 : 0, T(by) ? 2 : '')
            const [r, x, n] = f(v, by)
            const back = (z: unknown) =>
              z === 1 || z === 0 ? v : z === 2 || z === '' ? by : z
            expect([r, x].map(String)).toEqual(
              [plain[0], plain[1]].map(back).map(String)
            )
            expect(n).toBe(plain[2])
          }
      })

  it('with an await, and a getter that does the same', async () => {
    const f = load(
      `async function f(v) {
  const inner = { get x() { let q = null; q ||= 'inner'; const z = { p: 0 }; at(z).p ||= q; return v } }
  function at(o) { return o }
  const o = { get x() { return inner.x }, set x(y) { o.saw = y } }
  const r = at(o).x ||= await Promise.resolve(at(o).saw ||= 'late')
  return [r, o.saw]
}`,
      'f'
    )
    expect(await f(Object(false))).toEqual(['late', 'late'])
    expect(await f('here')).toEqual(['here', undefined])
  })

  it('and what can be neither written twice nor handed over keeps JavaScript’s', () => {
    const { code } = tjs(
      'class C { #x = 0; m(f) { f().#x ||= 1 } }\nfunction g(o) { return o.a ??= 1 }',
      { runTests: false }
    )
    expect(code).toContain('f().#x ||= 1')
    expect(code).toContain('o.a ??= 1')
  })
})
