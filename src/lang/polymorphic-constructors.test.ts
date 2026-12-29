/**
 * Every constructor of a polymorphic class checks its own parameters in full.
 *
 * The dispatcher picks a constructor by a quick check (argument count, `typeof`, an object
 * example's member types); the chosen constructor then validates its parameters as a function
 * does: literal unions, nested members, dictionary-default keys. The #4564 line-number fix
 * rewrote constructors 2..N in place as function expressions inside a `static {}` block, which
 * the emitter does not validate, so every variant's contract was dropped while the suite stayed
 * green: `Temperature({ value: 300, unit: 'K' })` built a Temperature of 300 degrees. The doc
 * site's live example caught it; nothing here did, because no test called a variant with input
 * only its own check refuses. Every row below does.
 *
 * The rows also pin what a factory (constructor 2..N) is, now that it is a private static
 * method running its body through `Reflect.construct`: `new.target` is the class, `arguments`
 * are the call's, an object the body returns is the result (as for the first constructor),
 * `super` and `this.#private` do not compile, and the class gains no visible member.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'
import { createRuntime, isMonadicError } from './runtime'

function run(source: string, expr: string) {
  const { code } = tjs(source, { filename: 'p.tjs' })
  const saved = globalThis.__tjs
  globalThis.__tjs = createRuntime()
  try {
    return new Function(`${code}\nreturn (${expr})`)()
  } finally {
    globalThis.__tjs = saved
  }
}

/** The compile error's first line, or null when it compiles. */
function compileError(source: string): string | null {
  try {
    tjs(source, { filename: 'p.tjs' })
    return null
  } catch (e: any) {
    return String(e.message).split('\n')[0]
  }
}

// guides/language/classes-and-dispatch.md, "Units at the boundary".
const TEMPERATURE = `class Temperature {
  constructor(celsius: 0.0) {
    this.celsius = celsius
  }

  constructor(reading: { value: 0.0, unit: 'C' | 'F' }) {
    this.celsius =
      reading.unit === 'F' ? ((reading.value - 32) * 5) / 9 : reading.value
  }
}`

describe('a polymorphic constructor validates its own parameters', () => {
  it("refuses a value only the variant's check catches, naming variant and parameter", () => {
    const kelvin = run(TEMPERATURE, "Temperature({ value: 300, unit: 'K' })")
    expect(isMonadicError(kelvin)).toBe(true)
    // The constructor's own line (6), the variant, the parameter path, and the contract.
    expect(kelvin.message).toBe(
      `Expected "C" | "F" for 'p.tjs:6:Temperature$ctor$2.reading.unit', got string`
    )
    expect(
      run(
        TEMPERATURE,
        "Temperature({ value: 300, unit: 'K' }) instanceof Temperature"
      )
    ).toBe(false)
    // `new` goes through the same dispatcher.
    expect(
      isMonadicError(
        run(TEMPERATURE, "new Temperature({ value: 300, unit: 'K' })")
      )
    ).toBe(true)
  })

  it('still builds from every valid shape, and the dispatcher still refuses the rest', () => {
    expect(run(TEMPERATURE, 'Temperature(21.5).celsius')).toBe(21.5)
    expect(
      run(TEMPERATURE, "Temperature({ value: 212, unit: 'F' }).celsius")
    ).toBe(100)
    expect(
      run(TEMPERATURE, "Temperature({ value: 32, unit: 'F' }).celsius")
    ).toBe(0)
    expect(
      run(
        TEMPERATURE,
        "Temperature({ value: 5, unit: 'C' }) instanceof Temperature"
      )
    ).toBe(true)
    const warm = run(TEMPERATURE, "Temperature('warm')")
    expect(isMonadicError(warm)).toBe(true)
    expect(warm.message).toContain("no matching constructor for 'Temperature'")
  })

  it('a derived class: the variant is checked, the first constructor still runs super()', () => {
    const src = `class Shape {
  constructor(name: 'shape') {
    this.name = name
  }
  describe() {
    return this.name + ' ' + this.area()
  }
}
class Square extends Shape {
  constructor(side: 1.0) {
    super('square')
    this.side = side
  }
  constructor(spec: { side: 1.0, unit: 'cm' | 'in' }) {
    this.name = 'square'
    this.side = spec.side
  }
  area() {
    return this.side * this.side
  }
}`
    const mm = run(src, "Square({ side: 3, unit: 'mm' })")
    expect(isMonadicError(mm)).toBe(true)
    expect(mm.message).toContain("'p.tjs:14:Square$ctor$2.spec.unit'")
    expect(run(src, "Square({ side: 3, unit: 'cm' }).describe()")).toBe(
      'square 9'
    )
    expect(run(src, "Square({ side: 3, unit: 'in' }) instanceof Shape")).toBe(
      true
    )
    expect(run(src, 'Square(2).describe()')).toBe('square 4')
  })

  it('three constructors: each checks its own parameters', () => {
    const src = `class Money {
  constructor(cents: 0) {
    this.cents = cents
  }
  constructor(amount: 0.0, currency: 'USD' | 'EUR') {
    this.cents = Math.round(amount * 100)
    this.currency = currency
  }
  constructor(spec: { amount: 0.0, currency: 'USD' | 'EUR' }) {
    this.cents = Math.round(spec.amount * 100)
    this.currency = spec.currency
  }
}`
    expect(run(src, "Money(1.5, 'GBP')").message).toContain(
      "'p.tjs:5:Money$ctor$2.currency'"
    )
    expect(run(src, "Money({ amount: 2, currency: 'GBP' })").message).toContain(
      "'p.tjs:9:Money$ctor$3.spec.currency'"
    )
    expect(run(src, "Money(1.5, 'EUR').cents")).toBe(150)
    expect(run(src, "Money({ amount: 2, currency: 'USD' }).cents")).toBe(200)
    expect(run(src, 'Money(150).cents')).toBe(150)
  })

  it('nested members and optional members are checked', () => {
    const src = `class Reading {
  constructor(n: 0) {
    this.n = n
  }
  constructor(cfg: { inner: { mode: 'a' | 'b' }, note: '' | undefined }) {
    this.cfg = cfg
  }
}`
    expect(
      run(src, "Reading({ inner: { mode: 'c' }, note: 'x' })").message
    ).toContain("'p.tjs:5:Reading$ctor$2.cfg.inner.mode'")
    expect(
      run(src, "Reading({ inner: { mode: 'b' }, note: 'x' }).cfg.inner.mode")
    ).toBe('b')
  })

  it('a dictionary default is merged and its keys are checked', () => {
    const src = `class Dict {
  constructor(n: 0) {
    this.n = n
  }
  constructor(tag: '', opts = { size: 1, label: 'x' }) {
    this.opts = opts
  }
}`
    // Extra keys pass through, as for a function's dictionary default.
    expect(
      run(
        src,
        "JSON.stringify(Dict('t', { size: 2, label: 'y', more: true }).opts)"
      )
    ).toBe('{"size":2,"label":"y","more":true}')
    // A prototype key is refused by the variant's dictionary check, not the dispatcher.
    const bad = run(
      src,
      `Dict('t', JSON.parse('{"size":2,"label":"y","__proto__":1}'))`
    )
    expect(isMonadicError(bad)).toBe(true)
    expect(bad.message).toContain("'p.tjs:5:Dict$ctor$2.opts.__proto__'")
  })

  it('a named Type parameter is checked by its predicate', () => {
    const src = `Type Hex {
  example: '#ff8800'
  predicate(x) {
    return x.length === 7 && x.startsWith('#')
  }
}
class Color {
  constructor(r: 0, g: 0, b: 0) {
    this.r = r
  }
  constructor(hex: Hex) {
    this.r = parseInt(hex.slice(1, 3), 16)
  }
}`
    expect(run(src, "Color('#ff8800').r")).toBe(255)
    expect(isMonadicError(run(src, "Color('red')"))).toBe(true)
  })
})

describe('a constructor that no call can reach is refused (#3825)', () => {
  const twice = (first: string, second: string) => `class C {
  constructor(${first}) { this.which = 'first' }

  constructor(${second}) { this.which = 'second' }
}`
  const SAME: Array<[string, string]> = [
    ['n: 1', 'm: 2'],
    ["a: 'x', b: 1", "c: 'y', d: 2"],
    ['n = 1', 'm: 2'],
    ['n = 1', 'm = 2'],
    ['a', 'b'],
    ['', ''],
    ['p: { x: 1 }', 'q: { x: 2 }'],
  ]
  for (const [first, second] of SAME)
    it(`(${first}) and (${second}), at the later one's line`, () => {
      let error: any
      try {
        tjs(twice(first, second))
      } catch (e) {
        error = e
      }
      expect(error?.message).toMatch(
        /Constructors 1 and 2 of 'C' take the same parameter types/
      )
      expect(error.line ?? error.loc?.line).toBe(4)
    })

  /** And a call that only the later one takes. */
  const APART: Array<[string, string, string]> = [
    ['n: 1', "m: 'x'", "C('y')"],
    ['n: 1', 'm: 1.5', 'C(2.5)'],
    ['a: 1', 'a: 1, b: 1', 'C(1, 2)'],
    ['n: 1', 'm = 2', 'C()'],
    ['a', 'b = null ?? 3', 'C()'],
    ['a: 1, b: 1', 'a = 1, b: 1', 'C(undefined, 1)'],
    ['p: { x: 1 }', 'q: { r: 1 }', 'C({ r: 3 })'],
  ]
  for (const [first, second, call] of APART)
    it(`(${first}) and (${second}) are two: ${call} is the second`, () => {
      expect(run(twice(first, second), `${call}.which`)).toBe('second')
    })

  it('and the pair is named when there are more', () => {
    expect(() =>
      tjs(`class C {
  constructor(n: 1) { this.n = n }
  constructor(s: 'x') { this.s = s }
  constructor(t: 'y') { this.t = t }
}`)
    ).toThrow(/Constructors 2 and 3 of 'C'/)
  })
})

describe('what a factory (constructor 2..N) is', () => {
  it('an object the body returns is the result, as for the first constructor', () => {
    const src = `class Ret {
  constructor(n: 0) {
    this.n = n
  }
  constructor(key: '') {
    return { key, plain: true }
  }
  constructor(a: true, b: true) {
    this.a = a
    return 42
  }
}`
    expect(run(src, "JSON.stringify(Ret('k'))")).toBe(
      '{"key":"k","plain":true}'
    )
    // A primitive return is ignored, as `new` ignores it.
    expect(run(src, 'Ret(true, false) instanceof Ret')).toBe(true)
    expect(run(src, 'Ret(true, false).a')).toBe(true)
  })

  it('so a factory can delegate to the first constructor', () => {
    const src = `class Del {
  constructor(n: 0) {
    this.n = n
  }
  constructor(s: '') {
    return Del(s.length)
  }
}`
    expect(run(src, "Del('abc').n")).toBe(3)
    expect(run(src, "Del('abc') instanceof Del")).toBe(true)
  })

  it('new.target is the class and arguments are the call', () => {
    const src = `class NT {
  constructor(n: 0) {
    this.nt = new.target === NT
  }
  constructor(s: '', k: 0) {
    this.nt = new.target === NT
    this.args = arguments.length
  }
}`
    expect(run(src, "JSON.stringify(NT('a', 2))")).toBe('{"nt":true,"args":2}')
    expect(run(src, 'NT(1).nt')).toBe(true)
  })

  it('super does not compile in a factory, on its own line', () => {
    const base = `class A0 {
  constructor(x: 0) {
    this.x = x
  }
  hi() {
    return 'hi'
  }
}
`
    expect(
      compileError(
        base +
          `class A1 extends A0 {
  constructor(x: 0) {
    super(x)
  }
  constructor(s: '') {
    super(1)
  }
}`
      )
    ).toMatch(/'super' keyword outside a method at p\.tjs:14:/)
    // `super.hi()` would resolve against the class's STATIC side inside a static method;
    // the body is a plain function, so it is refused as it always was.
    expect(
      compileError(
        base +
          `class A2 extends A0 {
  constructor(x: 0) {
    super(x)
  }
  constructor(s: '') {
    this.h = super.hi()
  }
}`
      )
    ).toMatch(/'super' keyword outside a method at p\.tjs:14:/)
  })

  it("this.#private does not compile in a factory; another instance's does", () => {
    const err = compileError(`class Pv {
  #secret = 1
  constructor(n: 0) {
    this.n = n
  }
  constructor(s: '') {
    this.#secret = 2
  }
}`)
    expect(err).toContain("Constructor 2 of 'Pv' cannot use `this.#secret`")
    expect(err).toMatch(/:7:/)
    // In a string or a comment it is not a use.
    expect(
      compileError(`class Pq {
  constructor(n: 0) {
    this.n = n
  }
  constructor(s: '') {
    this.s = 'this.#secret' // this.#secret
  }
}`)
    ).toBeNull()
    const src = `class Cp {
  #v = 0
  constructor(n: 0) {
    this.#v = n
  }
  constructor(wrap: [], f: true) {
    this.copied = wrap[0].#v
  }
}`
    expect(run(src, 'Cp([Cp(7)], true).copied')).toBe(7)
  })

  it('a safety marker is refused on a constructor variant, as on any constructor', () => {
    // Constructors and methods take no `!`/`?` marker (only functions do); a variant is no
    // exception, so there is no unvalidated variant.
    expect(
      compileError(`class U {
  constructor(n: 0) {
    this.n = n
  }
  constructor(! s: '', k: 0) {
    this.s = s
  }
}`)
    ).not.toBeNull()
    expect(
      compileError(`class U {
  constructor(! n: 0) {
    this.n = n
  }
}`)
    ).not.toBeNull()
  })

  it('the class gains no visible member, and statics are untouched', () => {
    const src = `class St {
  static count = 0
  constructor(n: 0) {
    St.count++
    this.n = n
  }
  constructor(s: '') {
    St.count++
    this.s = s
  }
  static make(v) {
    return St(v)
  }
}`
    expect(run(src, 'Object.getOwnPropertyNames(St).sort().join()')).toBe(
      '__tjs_callable,count,length,make,name,prototype'
    )
    expect(run(src, "Object.keys(St('a')).join()")).toBe('s')
    expect(
      run(src, "[St(1), St('a'), St.make(2), St.make('b')].length + St.count")
    ).toBe(8)
  })
})
