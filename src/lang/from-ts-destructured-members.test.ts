/**
 * A destructured TypeScript parameter binds what TypeScript binds (0.14.7 review, M6).
 *
 * `fromTS` writes a typed destructured parameter natively where it can:
 * `({ w }: { w: number })` becomes `({ w: 0.0 })`, each member holding its example. A member
 * whose example is itself an object or an array cannot be written that way. Converted
 * TypeScript keeps JavaScript's reading of a nested pattern (#4741), and to JavaScript
 * `{ map: {} }` in a parameter IS a pattern, one that binds nothing; `{ map: { a: undefined } }`
 * binds `undefined`. So
 *
 *     function f({ map }: { map: Record<string, number> }) { return map }
 *
 * converted to `function f({ map: {} })`, and `map` in the body was whatever else that name
 * reached: a ReferenceError, or (silently) an outer `map`. `tjs convert` and `tjs check` both
 * reported success. It was not only `Record`: `object`, `{}`, an index signature, an empty
 * tuple, an interface with only methods, a generic `T extends {}`, and any of those nested
 * (`{ a: {} }`, `Empty[]`) all converted to a member that was not bound.
 *
 * The converter now keeps the TypeScript spelling, `({ map }: { map: {} })`, whenever a
 * member's example is an object or an array, or a union with one. The pattern is then the
 * author's own, and the shape is an annotation, which the compiler checks (#3434).
 *
 * Every row here EXECUTES converted code: convert, compile, call, and compare what comes back
 * with the argument's member by identity. Nothing less could see the defect: the output parsed.
 */
import { describe, it, expect } from 'bun:test'
import { fromTS } from './emitters/from-ts'
import { tjs, preprocess } from './index'

const convert = (ts: string, strict = false) =>
  fromTS(`${strict ? '/* @tjs TjsStrict */\n' : ''}${ts}`, { emitTJS: true })
    .code

/** Compile converted code standalone (no global runtime) and evaluate `expr` in its scope. */
const load = (code: string, expr: string) => {
  const g = globalThis as any
  const prev = g.__tjs
  g.__tjs = undefined
  try {
    return new Function(
      `${tjs(code, { runTests: false }).code}\nreturn ${expr}`
    )()
  } finally {
    g.__tjs = prev
  }
}

const signature = (code: string, name: string) =>
  code.split('\n').find((l) => l.includes(`function ${name}(`)) ?? ''

/** An outer binding with the member's name: what an unbound `map` silently reads. */
const OUTER = `const map = 'OUTER'\n`

/**
 * The member types the review measured. `good` fits the type; `bad` does not, and is what
 * TjsStrict must refuse (`undefined`: nothing is refused, and the row says why).
 */
const MEMBERS: Array<{
  type: string
  good: () => unknown
  bad?: unknown
}> = [
  { type: 'Record<string, number>', good: () => ({ a: 1 }), bad: 5 },
  // TypeScript's `object` is any non-primitive, arrays and functions included. TJS has no
  // spelling for that, so the annotation says `any`: it under-checks rather than refuse `[1]`.
  { type: 'object', good: () => [1] },
  { type: '{}', good: () => ({ a: 1 }), bad: null },
  { type: '{ [k: string]: number }', good: () => ({ a: 1 }), bad: 5 },
  { type: '[]', good: () => [], bad: 5 },
]

describe('an object-typed member of a destructured parameter is bound', () => {
  it('the review example keeps the TypeScript spelling', () => {
    const code = convert(
      `function f({ map }: { map: Record<string, number> }) { return map }`
    )
    expect(signature(code, 'f')).toContain('({ map }: { map: {} })')
  })

  for (const { type, good } of MEMBERS) {
    describe(type, () => {
      it('as the only member', () => {
        const f = load(
          convert(`function f({ map }: { map: ${type} }) { return map }`),
          'f'
        )
        const value = good()
        expect(f({ map: value })).toBe(value)
      })

      it('beside a primitive member', () => {
        const f = load(
          convert(
            `function f({ n, map }: { n: number; map: ${type} }) { return [n, map] }`
          ),
          'f'
        )
        const value = good()
        const [n, map] = f({ n: 2, map: value })
        expect(n).toBe(2)
        expect(map).toBe(value)
      })

      it('with an outer binding of the same name: its own member, not the outer value', () => {
        const f = load(
          convert(
            `${OUTER}function f({ map }: { map: ${type} }) { return map }`
          ),
          'f'
        )
        const value = good()
        expect(f({ map: value })).toBe(value)
      })

      it('in an arrow function, a function expression and an async function', async () => {
        const value = good()
        const arrow = load(
          convert(`${OUTER}const f = ({ map }: { map: ${type} }) => map`),
          'f'
        )
        expect(arrow({ map: value })).toBe(value)
        const expression = load(
          convert(
            `${OUTER}const f = function ({ map }: { map: ${type} }) { return map }`
          ),
          'f'
        )
        expect(expression({ map: value })).toBe(value)
        const asynchronous = load(
          convert(
            `${OUTER}async function f({ map }: { map: ${type} }) { return map }`
          ),
          'f'
        )
        expect(await asynchronous({ map: value })).toBe(value)
      })

      it('in a class: method, static method, constructor and setter', () => {
        const value = good()
        const C = load(
          convert(`${OUTER}class C {
  kept: unknown = undefined
  constructor({ map }: { map: ${type} }) { this.kept = map }
  m({ map }: { map: ${type} }) { return map }
  static s({ map }: { map: ${type} }) { return map }
  set via({ map }: { map: ${type} }) { this.kept = map }
}`),
          'C'
        )
        const other = good()
        const c = new C({ map: other })
        expect(c.kept).toBe(other)
        expect(c.m({ map: value })).toBe(value)
        expect(C.s({ map: value })).toBe(value)
        c.via = { map: value }
        expect(c.kept).toBe(value)
      })

      it('converted code validates nothing by default: a wrong member arrives as it is', () => {
        const f = load(
          convert(
            `${OUTER}function f({ map }: { map: ${type} }) { return map }`
          ),
          'f'
        )
        expect(f({ map: 5 })).toBe(5)
      })
    })
  }

  it('a member typed by an interface that has only methods, or none', () => {
    // The commonest real shape: a service passed in by name.
    const code =
      convert(`${OUTER}interface Logger { info(message: string): void }
interface Empty {}
function a({ map }: { map: Logger }) { return map }
function b({ map }: { map: Empty }) { return map }
function c<T extends {}>({ map }: { map: T }) { return map }`)
    const logger = { info() {} }
    for (const name of ['a', 'b', 'c'])
      expect(load(code, name)({ map: logger })).toBe(logger)
  })
})

describe('under TjsStrict the member is bound and checked', () => {
  for (const { type, good, bad } of MEMBERS)
    it(type, () => {
      const f = load(
        convert(
          `${OUTER}function f({ map }: { map: ${type} }) { return map }`,
          true
        ),
        'f'
      )
      const value = good()
      expect(f({ map: value })).toBe(value)
      if (bad !== undefined) expect(f({ map: bad })?.name).toBe('MonadicError')
      // the argument itself is checked as an object, as for any destructured parameter
      expect(f(null)?.name).toBe('MonadicError')
    })

  it('`object` accepts every non-primitive, as TypeScript does', () => {
    const f = load(
      convert(
        `${OUTER}function f({ map }: { map: object }) { return map }`,
        true
      ),
      'f'
    )
    const fn = () => 0
    expect(f({ map: fn })).toBe(fn)
    const list = [1]
    expect(f({ map: list })).toBe(list)
  })
})

/**
 * A NON-EMPTY object or array example was bound, but it was a VALUE where a type belonged, and
 * a value cannot say `any` (it said `null`, which means "must be null") or "may be absent". So
 * under TjsStrict these refused arguments TypeScript accepts. With the TypeScript spelling the
 * shape is an annotation and says both. This is why the rule is "any object or array example",
 * not only the ones JavaScript reads as patterns.
 */
describe('a structured member is checked as a type, not as a value (TjsStrict)', () => {
  const cases: Array<{ type: string; good: unknown; bad: unknown }> = [
    { type: '{ verbose?: boolean }', good: {}, bad: { verbose: 'yes' } },
    { type: 'any[]', good: [1, 'a'], bad: 5 },
    { type: 'unknown[]', good: [1, 'a'], bad: 5 },
    { type: '{ a: any }', good: { a: 1 }, bad: 5 },
    { type: '{ a: unknown }[]', good: [{ a: 1 }], bad: 5 },
    { type: '{ mode: Mode }', good: { mode: 0 }, bad: 5 },
    { type: '{ a: any } | null', good: { a: 1 }, bad: 5 },
    // a union whose array member is not its first
    { type: 'number | unknown[]', good: ['a'], bad: 'x' },
  ]
  for (const { type, good, bad } of cases)
    it(type, () => {
      const f = load(
        convert(
          `${OUTER}enum Mode { Off, On }
function f({ map }: { map: ${type} }) { return map }`,
          true
        ),
        'f'
      )
      expect(f({ map: good })).toBe(good)
      expect(f({ map: bad })?.name).toBe('MonadicError')
    })

  it('and is written in the TypeScript spelling', () => {
    const code = convert(
      `function f({ xs, m }: { xs: number[]; m: { k: boolean } }) { return xs }`
    )
    expect(signature(code, 'f')).toContain(
      '({ xs, m }: { xs: [number], m: { k: boolean } })'
    )
  })
})

describe('a member type the converter cannot express is unchecked, not "must be undefined" (TjsStrict)', () => {
  // `readonly T[]`, `A & B`, `keyof T` and a conditional type have no TJS spelling. Inside an
  // annotation they were written `undefined`, which refuses every value. That was already so
  // for a NAMED parameter (`(o: { xs: readonly string[] })`), and keeping the TypeScript
  // spelling for structured members (above) would have brought it to destructured ones.
  const UNSAYABLE = [
    'readonly string[]',
    'string & { brand: 1 }',
    'keyof Shape',
    'Shape extends object ? string : number',
  ]
  for (const type of UNSAYABLE) {
    it(`${type}: beside a structured member of a destructured parameter`, () => {
      const f = load(
        convert(
          `interface Shape { a: number }
function f({ xs, m }: { xs: number[]; m: ${type} }) { return m }`,
          true
        ),
        'f'
      )
      for (const value of ['text', 7, ['a'], { any: 'thing' }])
        expect(f({ xs: [1], m: value })).toBe(value)
      // and the member beside it is still checked
      expect(f({ xs: 'not an array', m: 'text' })?.name).toBe('MonadicError')
    })

    it(`${type}: inside a named parameter's object type`, () => {
      const f = load(
        convert(
          `interface Shape { a: number }
function f(o: { n: number; m: ${type} }) { return o.m }`,
          true
        ),
        'f'
      )
      for (const value of ['text', 7, ['a']])
        expect(f({ n: 1, m: value })).toBe(value)
      expect(f({ n: 'x', m: 'text' })?.name).toBe('MonadicError')
    })
  }

  it('a member that IS undefined still says so', () => {
    const f = load(
      convert(
        `function f(o: { n: number; u: undefined }) { return o.n }`,
        true
      ),
      'f'
    )
    expect(f({ n: 1, u: undefined })).toBe(1)
    expect(f({ n: 1, u: 5 })?.name).toBe('MonadicError')
  })
})

/**
 * A member with a default in the pattern already kept the TypeScript spelling (native syntax
 * has no room for a default beside an example), so these two rows HELD BEFORE the fix, unlike
 * every other row in this file. They are here because the review asked whether the default
 * survives. It has two guards now, the default and the object example, and the rows fail
 * only with both removed (checked: the parameter then converts to `{ map: {} | undefined }`,
 * which binds `map` and drops the default).
 */
describe('a member with a default in the pattern', () => {
  for (const strict of [false, true])
    it(`{ map = {} }: { map?: Record<string, number> }${
      strict ? ' (TjsStrict)' : ''
    }`, () => {
      const code = convert(
        `${OUTER}function f({ map = {} }: { map?: Record<string, number> }) { return map }`,
        strict
      )
      expect(signature(code, 'f')).toContain(
        '({ map = {} }: { map: {} | undefined })'
      )
      const f = load(code, 'f')
      const value = { a: 1 }
      expect(f({ map: value })).toBe(value)
      // omitted: the pattern's default, a fresh object each call
      const first = f({})
      expect(first).toEqual({})
      expect(f({})).not.toBe(first)
      if (strict) expect(f({ map: 5 })?.name).toBe('MonadicError')
    })
})

/**
 * The same question over GENERATED member types: every leaf below under every wrapper, and
 * under every pair of wrappers. Converted code validates nothing by default, so whatever the
 * type, `f({ map: sentinel })` must return the sentinel. The parser is asked too: it reports
 * each parameter member it read as a nested pattern (`nestedParamPatterns`), and none of these
 * sources has one, so the list must be empty.
 */
describe('generated member types: the member is always bound', () => {
  const LEAVES = [
    '{}',
    '[]',
    'Record<string, number>',
    'object',
    '{ [k: string]: number }',
    'undefined',
    'void',
    'never',
    'any',
    'unknown',
    'null',
    'number',
    'string',
    'Empty',
    'Methods',
    'Shape',
    'T',
    'readonly number[]',
    'typeof seed',
    '() => {}',
    'Map<string, {}>',
  ]
  const WRAPPERS: Array<(t: string) => string> = [
    (t) => t,
    (t) => `(${t})[]`,
    (t) => `Array<${t}>`,
    (t) => `[${t}]`,
    (t) => `[${t}, ${t}]`,
    (t) => `{ a: ${t} }`,
    (t) => `{ a?: ${t} }`,
    (t) => `{ a: ${t}; b: ${t} }`,
    (t) => `{ 'quoted-key': ${t} }`,
    (t) => `(${t}) | null`,
    (t) => `(${t}) | undefined`,
    (t) => `Record<string, ${t}>`,
  ]
  const PRELUDE = `${OUTER}interface Empty {}
interface Methods { run(): void }
interface Shape { x: number; inner: {} }
const seed = { q: 1 }
`
  const types: string[] = []
  for (const leaf of LEAVES)
    for (const outer of WRAPPERS) {
      types.push(outer(leaf))
      for (const inner of WRAPPERS.slice(1)) types.push(outer(inner(leaf)))
    }

  const CHUNK = 150
  for (let start = 0; start < types.length; start += CHUNK) {
    const chunk = types.slice(start, start + CHUNK)
    it(`types ${start} to ${start + chunk.length - 1}`, () => {
      const source =
        PRELUDE +
        chunk
          .map(
            (type, k) =>
              `function f${k}<T extends {}>({ map }: { map: ${type} }) { return map }`
          )
          .join('\n')
      const code = convert(source)
      expect(
        preprocess(code, { dangerouslySkipTests: true }).nestedParamPatterns
      ).toEqual([])
      const fns: Array<(arg: unknown) => unknown> = load(
        code,
        `[${chunk.map((_type, k) => `f${k}`).join(', ')}]`
      )
      const unbound: string[] = []
      chunk.forEach((type, k) => {
        const sentinel = { sentinel: k }
        let got: unknown
        try {
          got = fns[k]({ map: sentinel })
        } catch (e: any) {
          got = `threw ${e.message}`
        }
        if (got !== sentinel)
          unbound.push(`${type}  ->  ${signature(code, `f${k}`).trim()}`)
      })
      expect(unbound).toEqual([])
    })
  }

  it('the generator reaches both spellings', () => {
    // Apparatus: a sweep that only ever produced one spelling would prove half as much.
    const sample = types.filter((_type, k) => k % 7 === 0)
    const code = convert(
      PRELUDE +
        sample
          .map(
            (type, k) =>
              `function f${k}<T extends {}>({ map }: { map: ${type} }) { return map }`
          )
          .join('\n')
    )
    const heads = code.split('\n').filter((l) => /^function f\d+\(/.test(l))
    expect(heads.length).toBe(sample.length)
    const typescript = heads.filter((l) => /\(\{ map \}: /.test(l)).length
    const native = heads.filter((l) => /\(\{ map: /.test(l)).length
    const bare = heads.filter((l) => /\(\{ map \}\)/.test(l)).length
    expect(typescript + native + bare).toBe(sample.length)
    expect(typescript).toBeGreaterThan(200)
    expect(native).toBeGreaterThan(5)
    expect(types.length).toBeGreaterThan(2500)
  })
})
