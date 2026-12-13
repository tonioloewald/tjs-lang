/**
 * A destructured parameter is checked as the ARGUMENT it destructures (#3432).
 *
 * `function d({ w: 0, h: 0 })` expects one thing, an object with a `w` and an `h`. Anything
 * else is a type error carrying what arrived, and a monadic error passes through unchanged:
 * the same rule as every other parameter. The emitted code used to destructure in the
 * parameter list, so the argument had no name: an error passed in became a new "got
 * undefined" error, `null` THREW ("Cannot destructure"), and `received` could only be a
 * member. Now the argument is named, checked, then destructured in the body.
 *
 * The second half pins what must NOT change: defaults, `.length`, extra arguments (`map`
 * passes an index), `this`, async, methods and closures over the destructured names.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'

/** Standalone emitted code (no global runtime), and the same with the full runtime. */
const loaders = {
  standalone: (src: string, name: string) => {
    const g = globalThis as any
    const prev = g.__tjs
    g.__tjs = undefined
    try {
      return new Function(
        `${tjs(src, { runTests: false }).code}\nreturn ${name}`
      )()
    } finally {
      g.__tjs = prev
    }
  },
  runtime: (src: string, name: string) =>
    new Function(`${tjs(src, { runTests: false }).code}\nreturn ${name}`)(),
}

for (const [mode, load] of Object.entries(loaders)) {
  describe(`a destructured parameter is checked as its argument (${mode})`, () => {
    const fn = () => load(`function d({ w: 0, h: 0 }) { return w * h }`, 'd')
    const arrow = () => load(`const d = ({ w: 0, h: 0 }) => w * h`, 'd')

    for (const [form, make] of [
      ['function', fn],
      ['arrow', arrow],
    ] as const) {
      it(`${form}: accepts a matching object`, () => {
        expect(make()({ w: 2, h: 3 })).toBe(6)
      })

      it(`${form}: a missing member's error carries the whole argument`, () => {
        const notARect = { w: 3 }
        const err = make()(notARect)
        expect(err.name).toBe('MonadicError')
        expect(err.path).toContain('d.h')
        expect(err.received).toBe(notARect)
      })

      it(`${form}: null is a type error, not a throw`, () => {
        let threw = false
        let err: any
        try {
          err = make()(null)
        } catch {
          threw = true
        }
        expect(threw).toBe(false)
        expect(err.name).toBe('MonadicError')
        expect('received' in err && err.received === null).toBe(true)
      })

      it(`${form}: no argument at all is a type error, not a throw`, () => {
        const err = make()()
        expect(err.name).toBe('MonadicError')
      })

      it(`${form}: a monadic error passes through unchanged`, () => {
        const dbl = load(`function dbl(n: 0) { return n * 2 }`, 'dbl')
        const first = dbl('ten')
        expect(make()(first)).toBe(first)
      })

      it(`${form}: a user's Error is refused, and carried`, () => {
        const mine = new Error('mine')
        const err = make()(mine)
        expect(err.name).toBe('MonadicError')
        expect(err.received).toBe(mine)
      })
    }
  })
}

describe('what the rewrite must not change', () => {
  const load = loaders.standalone

  it('an optional member keeps its default', () => {
    const d = load(`function d({ w: 0, h = 2 }) { return w * h }`, 'd')
    expect(d({ w: 3 })).toBe(6)
    expect(d({ w: 3, h: 5 })).toBe(15)
  })

  it('a default for the whole argument still applies', () => {
    const e = load(`const e = ({ a = 1 } = {}) => a`, 'e')
    expect(e()).toBe(1)
    expect(e({ a: 4 })).toBe(4)
  })

  it('.length is unchanged', () => {
    expect(load(`function d({ w: 0 }) { return w }`, 'd').length).toBe(1)
    expect(load(`const e = ({ a = 1 } = {}) => a`, 'e').length).toBe(0)
  })

  it('extra arguments are ignored (map passes an index)', () => {
    const xs = load(
      `function xs(items: [{ x: 0 }]) { return items.map(({ x: 0 }) => x * 2) }`,
      'xs'
    )
    expect(xs([{ x: 1 }, { x: 2 }])).toEqual([2, 4])
  })

  it('the body can reassign and close over the names', () => {
    const d = load(
      `function d({ w: 0 }) { const get = () => w\n w = w + 1\n return get() }`,
      'd'
    )
    expect(d({ w: 1 })).toBe(2)
  })

  it('async functions and methods', async () => {
    const a = load(`async function a({ w: 0 }) { return w + 1 }`, 'a')
    expect(await a({ w: 1 })).toBe(2)
    expect((await a({ w: 'x' })).name).toBe('MonadicError')
    const C = load(
      `class C { m({ w: 0 }) { return this.k + w } }\nC.prototype.k = 10`,
      'C'
    )
    expect(new C().m({ w: 1 })).toBe(11)
  })

  it('arguments[0] is still the argument', () => {
    const d = load(`function d({ w: 0 }) { return arguments[0] }`, 'd')
    const o = { w: 1 }
    expect(d(o)).toBe(o)
  })
})

/**
 * `({ w, h }: Shape)`, the TypeScript spelling, is honoured (#3434): the argument is checked
 * against `Shape`, then destructured. The annotation used to be erased, with a comment
 * claiming it was "captured for metadata"; nothing captured it, so `d({ w: 'x' })` returned
 * NaN. It is the shape `fromTS` emits for every typed destructured TypeScript parameter, and
 * it is the only spelling that can name a type (`{ w: R }` in a pattern is a RENAME).
 */
describe('a TS-style destructured annotation is checked', () => {
  const load = loaders.standalone

  it('an inline shape', () => {
    const d = load(`function d({ w, h }: { w: 0, h: 0 }) { return w * h }`, 'd')
    expect(d({ w: 2, h: 3 })).toBe(6)
    const notARect = { w: 'x', h: 3 }
    const err = d(notARect)
    expect(err.path).toContain('d.w')
    expect(err.received).toBe(notARect)
  })

  it('a named Type, which a pattern cannot express', () => {
    const d = load(
      `Type R { example: { x: 0 } }\nfunction d({ x }: R) { return x }`,
      'd'
    )
    expect(d({ x: 4 })).toBe(4)
    const bad = { x: 'a' }
    expect(d(bad).received).toBe(bad)
    expect(d(bad).message).toContain('Expected R')
  })

  it('a rename, which native TJS leaves unchecked, is checked through the shape', () => {
    const d = load(`function d({ w: width }: { w: 0 }) { return width }`, 'd')
    expect(d({ w: 5 })).toBe(5)
    expect(d({ w: '5' }).name).toBe('MonadicError')
  })

  it('a default after the type is kept (it used to be erased with the type)', () => {
    const d = load(`const d = ({ a }: { a: 0 } = { a: 1 }) => a`, 'd')
    expect(d()).toBe(1)
    expect(d({ a: 2 })).toBe(2)
    expect(d({ a: 'z' }).name).toBe('MonadicError')
  })

  it('null, and a monadic error, as for any parameter', () => {
    const d = load(`function d({ w }: { w: 0 }) { return w }`, 'd')
    expect(d(null).name).toBe('MonadicError')
    const dbl = load(`function dbl(n: 0) { return n * 2 }`, 'dbl')
    const first = dbl('ten')
    expect(d(first)).toBe(first)
  })

  it('the metadata gives each member its declared type', () => {
    const r = tjs(`function d({ w, h }: { w: 0, h: '' }) { return w }`, {
      runTests: false,
    })
    expect(r.types.d.params.w.type.kind).toBe('integer')
    expect(r.types.d.params.h.type.kind).toBe('string')
  })

  it('the marker never reaches the output, checked or not', () => {
    for (const src of [
      // Array and object patterns, alone or beside others, are all checked now (#3443,
      // #3497); none ships the marker.
      `function f([a, b]: [0, 0]) { return a + b }`,
      `function g(x: 0, { b }: { b: 0 }) { return b }`,
      `const h = ({ a }: { a: 0 }, k = 1) => a + k`,
      `function d({ w }: { w: 0 }) { return w }`,
      `function d(! { w }: { w: 0 }) { return w }`, // unsafe: no checks
      `const d = ({ a }: { a: 0 } = { a: 1 }) => a`,
    ]) {
      const code = tjs(src, { runTests: false }).code
      expect(code).not.toContain('__tjs_shape')
    }
  })

  it('converted TypeScript is checked end to end (TjsStrict)', async () => {
    const { fromTS } = await import('./emitters/from-ts')
    const ts = `/* @tjs TjsStrict */
function area({ w, h }: { w: number; h: number }): number { return w * h }`
    const area = load(fromTS(ts, { emitTJS: true }).code, 'area')
    expect(area({ w: 2, h: 3 })).toBe(6)
    expect(area({ w: 'x', h: 3 }).name).toBe('MonadicError')
  })
})

/**
 * The converter writes GOOD TJS where native syntax can say it (#3434):
 * `({ w, h }: { w: number; h?: string })` -> `({ w: 0.0, h: '' | undefined })`. Where it
 * cannot (a rename, a named type, a default in the pattern, a member that is an object or
 * an array), it keeps the TypeScript spelling, which the compiler checks. Either way,
 * converted code under TjsStrict refuses a bad argument; before, every one of these was
 * unchecked.
 */
/**
 * An annotation is NEVER dropped (#5184). It rides from the parser to the emitter in a marker
 * comment, and a comment ends at the first `*\/`. An annotation that held one was erased, with
 * no diagnostic, and the parameter was unchecked. The common case was not exotic: a member
 * that is a function with a typed parameter, `say: (message: '') => {}`, is rewritten before
 * the parameter holding it is read, and the rewrite leaves a comment in it.
 *
 * The rows compare the destructured spelling with the NAMED one, `(app: Shape)`, which never
 * had the problem: the same shape has to mean the same thing in both.
 */
describe('an annotation is never dropped, whatever it holds (#5184)', () => {
  const load = loaders.standalone
  const meta = (src: string, name: string) =>
    (tjs(src, { runTests: false }).types as any)[name].params

  /** shape, a value that fits it, a value that does not, the member that is wrong */
  const SHAPES: [string, string, string, string][] = [
    // the card: a function member with a typed parameter
    [
      `{ shelf: {}, say: (message: '') => {} }`,
      `{ shelf: {}, say: () => {} }`,
      `{ shelf: {}, say: 3 }`,
      'say',
    ],
    [`{ say: (m: '') => 0 }`, `{ say: () => 0 }`, `{ say: 'no' }`, 'say'],
    [
      `{ n: 0, say: (a: 0, b: '') => 0 }`,
      `{ n: 1, say: () => 0 }`,
      `{ n: 'x', say: () => 0 }`,
      'n',
    ],
    // a comment terminator in an example STRING, and a percent sign (the escape character)
    [
      `{ glob: '*/', n: 0 }`,
      `{ glob: 'a', n: 1 }`,
      `{ glob: 'a', n: 'x' }`,
      'n',
    ],
    [`{ pct: '100%', n: 0 }`, `{ pct: 'a', n: 1 }`, `{ pct: 2, n: 1 }`, 'pct'],
    [
      `{ both: '%2F */ %25', n: 0 }`,
      `{ both: 'a', n: 1 }`,
      `{ both: 'a', n: null }`,
      'n',
    ],
    // a comment written inside the annotation
    [
      `{ n: 0 /* a count */, s: '' }`,
      `{ n: 1, s: 'a' }`,
      `{ n: 1, s: 2 }`,
      's',
    ],
  ]

  for (const [shape, good, bad, member] of SHAPES)
    it(`${shape}`, () => {
      const names = (
        new Function(`return Object.keys(${good})`)() as string[]
      ).join(', ')
      const destructured = `function d({ ${names} }: ${shape}) { return 'ran' }`
      const named = `function d(app: ${shape}) { return 'ran' }`
      const value = (text: string) => new Function(`return ${text}`)()

      // it is checked: a fitting value runs, a wrong one is refused at the wrong member
      const d = load(destructured, 'd')
      expect(d(value(good))).toBe('ran')
      const err = d(value(bad))
      expect(err?.name).toBe('MonadicError')
      expect(err.path).toContain(`d.${member}`)

      // and it is the same contract as the named spelling: each member's declared type
      const viaPattern = meta(destructured, 'd')
      const viaName = meta(named, 'd').app.type.shape
      for (const key of Object.keys(viaName))
        expect([key, viaPattern[key].type]).toEqual([key, viaName[key]])

      // the marker is gone from the output, and the output is a module that parses
      const code = tjs(destructured, { runTests: false }).code
      expect(code).not.toContain('__tjs_shape')
      expect(code).not.toContain('%2F')
    })

  it('the card, verbatim', () => {
    const shaped = load(
      `function shaped({ shelf, say }: { shelf: {}, say: (message: '') => {} }) { return [typeof shelf, typeof say] }`,
      'shaped'
    )
    expect(shaped({ shelf: {}, say: () => ({}) })).toEqual([
      'object',
      'function',
    ])
    expect(shaped({ shelf: {} })?.name).toBe('MonadicError')
    expect(shaped({ shelf: {}, say: 3 })?.name).toBe('MonadicError')
  })

  it('an array pattern, and a parameter beside others', () => {
    const f = load(`function f([cb, n]: [(m: '') => 0, 0]) { return n }`, 'f')
    expect(f([() => 0, 2])).toBe(2)
    expect(f([() => 0, 'x'])?.name).toBe('MonadicError')
    const g = load(
      `function g(k: 0, { cb }: { cb: (m: '') => 0 }) { return k }`,
      'g'
    )
    expect(g(1, { cb: () => 0 })).toBe(1)
    expect(g(1, { cb: 'no' })?.name).toBe('MonadicError')
  })

  it('a typed default whose type holds one too: name: Type = default', () => {
    const f = load(
      `function f(cb: (m: '') => 0 = (m) => 0) { return typeof cb }`,
      'f'
    )
    expect(f()).toBe('function')
    expect(f(() => 1)).toBe('function')
    expect(f('no')?.name).toBe('MonadicError')
    const g = load(`function g(glob: '*/' = 'x') { return glob }`, 'g')
    expect(g()).toBe('x')
    expect(g(3)?.name).toBe('MonadicError')
    // a literal union: the type is its members, so it has to arrive exactly as written
    const h = load(
      `function h(mode: '*/' | '100%' = '100%') { return mode }`,
      'h'
    )
    expect(h()).toBe('100%')
    expect(h('*/')).toBe('*/')
    expect(h('*%2F')?.name).toBe('MonadicError')
    expect(h('100%25')?.name).toBe('MonadicError')
    expect(h('other')?.name).toBe('MonadicError')
  })

  it('markerText is reversible and never holds a comment terminator', async () => {
    const { markerText, fromMarkerText } = await import('./parser-params')
    let x = 11
    const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const parts = ['*/', '*', '/', '%', '%2F', '%25', '*%2F', '%*/', 'a', ' ']
    let escaped = 0
    for (let k = 0; k < 20_000; k++) {
      let text = ''
      const len = Math.floor(rnd() * 8)
      for (let m = 0; m < len; m++)
        text += parts[Math.floor(rnd() * parts.length)]
      const carried = markerText(text)
      expect(carried.includes('*/')).toBe(false)
      expect(fromMarkerText(carried)).toBe(text)
      if (carried !== text) escaped++
    }
    expect(escaped).toBeGreaterThan(5_000)
    // and it leaves ordinary annotations exactly as written
    for (const plain of ['{ w: 0, h: 0 }', 'Shape', '[0, ""]', '(a) => 0'])
      expect(markerText(plain)).toBe(plain)
  })
})

describe('fromTS: destructured parameters', () => {
  const convert = async (ts: string) => {
    const { fromTS } = await import('./emitters/from-ts')
    return fromTS(`/* @tjs TjsStrict */\n${ts}`, { emitTJS: true }).code
  }
  const signature = (code: string, name: string) =>
    code.split('\n').find((l) => l.includes(`function ${name}(`))

  const cases: Array<{
    name: string
    ts: string
    emits: string
    good: unknown[]
    bad: unknown[]
  }> = [
    {
      name: 'a',
      ts: 'function a({ w, h }: { w: number; h: string }): number { return w }',
      emits: `({ w: 0.0, h: '' })`,
      good: [{ w: 1.5, h: 'x' }],
      bad: [{ w: 'x', h: 'x' }],
    },
    {
      name: 'b',
      ts: 'function b({ w, h }: { w: number; h?: string }): number { return w }',
      emits: `({ w: 0.0, h: '' | undefined })`,
      good: [{ w: 1 }],
      bad: [{ w: 1, h: 5 }],
    },
    {
      name: 'f',
      ts: 'function f({ xs, m }: { xs: number[]; m: { k: boolean } }): number { return xs.length }',
      // An object or array member: kept as TypeScript (0.14.7). It was written natively,
      // `({ xs: [0.0], m: { k: false } })`, which a converted file reads as JavaScript reads
      // it whenever it can: `{ m: {} }` is a pattern that binds nothing. See
      // from-ts-destructured-members.test.ts.
      emits: `({ xs, m }: { xs: [number], m: { k: boolean } })`,
      good: [{ xs: [1.5], m: { k: true } }],
      bad: [{ xs: ['a'], m: { k: true } }],
    },
    {
      name: 'c',
      ts: 'function c({ w: width }: { w: number }): number { return width }',
      emits: `({ w: width }: { w: number })`, // a rename: kept as TypeScript
      good: [{ w: 2 }],
      bad: [{ w: '2' }],
    },
    {
      name: 'd',
      ts: 'interface R { x: number }\nfunction d({ x }: R): number { return x }',
      emits: `({ x }: R)`, // a named type: kept as TypeScript
      good: [{ x: 3 }],
      bad: [{ x: 'a' }],
    },
    {
      name: 'e',
      ts: 'function e({ h = 2 }: { h?: number }): number { return h }',
      emits: `({ h = 2 }: { h: number | undefined })`, // a pattern default: kept
      good: [{}],
      bad: [{ h: 'z' }],
    },
    {
      name: 'g',
      ts: 'function g({ w }: { w: number } = { w: 1 }): number { return w }',
      emits: `({ w }: { w: number } = { w: 1 })`, // the type is no longer dropped
      good: [],
      bad: [{ w: 'q' }],
    },
  ]

  for (const c of cases) {
    it(`${c.name}: emits ${c.emits}, and refuses a bad argument`, async () => {
      const code = await convert(c.ts)
      expect(signature(code, c.name)).toContain(c.emits)
      const f = loaders.standalone(code, c.name)
      expect(f(...c.good) instanceof Error).toBe(false)
      expect(f(...c.bad)?.name).toBe('MonadicError')
    })
  }
})

/**
 * AJS shares the parameter parser. At rc.7 it accepted `({ a }: T = d)` and silently
 * DROPPED the default (the whole tail after `:` was erased). The default is kept now, and
 * AJS refuses a defaulted destructured argument, as it already did for `({ a } = d)`: a
 * refusal, not a silent change of meaning. The typed form without a default still works.
 */
describe('AJS: a typed destructured parameter', () => {
  // It was ACCEPTED, with every member `any`: the shape rides in a marker only the JS emitter
  // reads. An agent's declared input contract that checks nothing is worse than a refusal.
  it('is refused, naming the native form, which is checked', async () => {
    const { transpile } = await import('./index')
    let said = ''
    try {
      transpile('function agent({ a }: { a: 0 }) { return { a } }')
    } catch (e: any) {
      said = String(e.message)
    }
    expect(said).toContain(
      'AJS does not support a type annotation on a destructured parameter'
    )
    expect(said).toContain(
      'Write the examples in the pattern itself:  { a: 0 }'
    )
    // and the form it names carries the type into the contract
    const native: any = transpile('function agent({ a: 0 }) { return { a } }')
    expect(native.signature.parameters.a.type.kind).toBe('integer')
  })

  it('with a default is refused too, as the untyped form is: never silently dropped', async () => {
    const { transpile } = await import('./index')
    const refusal = (src: string) => {
      try {
        transpile(src)
        return 'accepted'
      } catch (e: any) {
        return String(e.message).split(' at ')[0]
      }
    }
    // the annotation is refused first, by its own name
    expect(
      refusal('function agent({ a }: { a: 0 } = { a: 1 }) { return { a } }')
    ).toContain('AJS does not support a type annotation')
    // and a default for the whole pattern is refused with or without one
    expect(
      refusal('function agent({ a } = { a: 1 }) { return { a } }')
    ).not.toBe('accepted')
  })
})

/**
 * A destructured parameter BESIDE others is one parameter too (#3443). Its members were
 * flattened in among the positional parameters (`area3({ w, h }, k)` listed `w, h, k`), so
 * it was never checked as an object: `null` THREW, an error passed in was not passed through,
 * and the TypeScript spelling's annotation was erased unchecked.
 */
describe('a destructured parameter beside others', () => {
  const load = loaders.standalone
  const SRC = `function area3({ w: 0, h = 2 }, k: 0) { return w * h + k }`

  it('is one entry in the metadata, named by its binding pattern', () => {
    const r = tjs(SRC, { runTests: false })
    expect(Object.keys(r.types.area3.params)).toEqual(['{ w, h }', 'k'])
  })

  it('is checked as its argument, then destructured', () => {
    const area3 = load(SRC, 'area3')
    expect(area3({ w: 2, h: 3 }, 1)).toBe(7)
    expect(area3({ w: 2 }, 1)).toBe(5)
    const bad = { w: 'x' }
    expect(area3(bad, 1).received).toBe(bad)
    expect(area3(null, 1).name).toBe('MonadicError')
    expect(area3({ w: 2 }, 'k').name).toBe('MonadicError')
  })

  it('passes a monadic error through', () => {
    const area3 = load(SRC, 'area3')
    const dbl = load(`function dbl(n: 0) { return n * 2 }`, 'dbl')
    const first = dbl('ten')
    expect(area3(first, 1)).toBe(first)
  })

  it('the TypeScript spelling is checked in any position', () => {
    const g = load(`function g(x: 0, { b }: { b: 0 }) { return x + b }`, 'g')
    expect(g(1, { b: 2 })).toBe(3)
    expect(g(1, { b: 'z' }).name).toBe('MonadicError')
  })

  it('two destructured parameters, and a default for one', () => {
    const f = load(`function f({ a: 0 }, { b = 1 } = {}) { return a + b }`, 'f')
    expect(f({ a: 2 })).toBe(3)
    expect(f({ a: 2 }, { b: 5 })).toBe(7)
    expect(f({ a: 2 }, null).name).toBe('MonadicError')
  })
})

/**
 * An ARRAY pattern is one parameter too (#3497). It had no metadata entry at all
 * (`g([a, b], k)` listed only `k`), a bad element passed, and `null` threw.
 */
describe('an array-pattern parameter', () => {
  const load = loaders.standalone

  it('is one entry in the metadata', () => {
    const r = tjs('function g([a, b]: [0, 0], k: 0) { return a + b + k }', {
      runTests: false,
    })
    expect(Object.keys(r.types.g.params)).toEqual(['[ a, b ]', 'k'])
  })

  it('the TS annotation is checked, alone and beside others', () => {
    const f = load('function f([a, b]: [0, 0]) { return a + b }', 'f')
    expect(f([1, 2])).toBe(3)
    const bad = ['x', 2]
    expect(f(bad).received).toBe(bad)
    const g = load('function g(k: 0, [a, b]: [0, 0]) { return a + b + k }', 'g')
    expect(g(1, [1, 2])).toBe(4)
    expect(g(1, ['x', 2]).name).toBe('MonadicError')
  })

  it('null and a non-array are returned errors, not throws; a monadic error passes', () => {
    const h = load('function h([a = 1, b = 2]) { return a + b }', 'h')
    expect(h([5])).toBe(7)
    expect(h(null).name).toBe('MonadicError')
    expect(h('ab').name).toBe('MonadicError')
    const dbl = load('function dbl(n: 0) { return n * 2 }', 'dbl')
    const first = dbl('ten')
    expect(h(first)).toBe(first)
  })
})

describe('a failing destructured list names its element (rc.9 review)', () => {
  it('[a, b]: [0] given [1, "x"]', () => {
    const f = loaders.standalone('function f([a, b]: [0]) { return a }', 'f')
    const list = [1, 'x']
    const err = f(list)
    expect(err.message).toMatch(/^Expected integer for '.*f\[1\]', got string/)
    expect(err.received).toBe(list)
  })
})
