/**
 * Calls that ran and gave a wrong answer without a word (#3992): which variant a call goes to,
 * what a method's `this` is, and whose constructor a class calls. Every row runs emitted code,
 * with the inline runtime a file carries and with the shared one installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { tjs } from './index'
import { createRuntime, isMonadicError } from './runtime'

const g = globalThis as any

for (const runtime of ['inline', 'installed'] as const)
  describe(`${runtime} runtime`, () => {
    let before: unknown
    beforeAll(() => {
      before = g.__tjs
      if (runtime === 'installed') g.__tjs = createRuntime()
      else delete g.__tjs
    })
    afterAll(() => {
      g.__tjs = before
    })
    /** The value of an expression after the program. */
    const run = (source: string, value: string) =>
      new Function(`${tjs(source).code}\nreturn (${value})`)()
    const refused = (value: any, why: string) => {
      expect(isMonadicError(value)).toBe(true)
      expect(value.expected).toBe(why)
    }

    describe('x!.method()', () => {
      const counter = `const counter = { n: 7, get() { return this.n }, add(a, b) { return this.n + a + b }, up() { this.n++
 return this } }
const missing = null
`
      it('calls the method on its object', () => {
        expect(
          run(
            `${counter}const got = [counter!.get(), counter!.add(1, 2), counter!.up()!.up()!.n]`,
            'got'
          )
        ).toEqual([7, 10, 9])
      })
      it('with ?. too', () => {
        expect(
          run(
            `${counter}const got = [counter!.get?.(), counter!.nothing?.(), counter!.get ()]`,
            'got'
          )
        ).toEqual([7, undefined, 7])
      })
      it('after what another call or index gave', () => {
        // `f()()!.x` and `grid[0][1]!.x` did not compile: the scan back stopped at one pair
        expect(
          run(
            `const make = () => () => [{ n: 1, self() { return this } }]
const grid = [[{ n: 1 }, { n: 2 }]]
const got = [make()()[0]!.self()!.self()!.n, grid[0][1]!.n, make()()!.length, (make())()!.length]`,
            'got'
          )
        ).toEqual([1, 2, 1, 1])
      })
      it('of nothing is the error, and not a throw', () => {
        refused(run(`${counter}const got = missing!.get()`, 'got'), 'non-null')
        refused(
          run(`${counter}const got = missing!.get()!.more(1)`, 'got'),
          'non-null'
        )
      })
      it('a member that is only read is the member itself', () => {
        expect(
          run(`${counter}const got = counter!.get === counter.get`, 'got')
        ).toBe(true)
      })
      it('a member that is no function still throws where it is called', () => {
        expect(() => run(`${counter}const got = counter!.n()`, 'got')).toThrow(
          /not a function/
        )
      })
      it('a getter is read once', () => {
        expect(
          run(
            `let reads = 0
const o = { get f() { reads++
 return () => reads } }
const got = o!.f()`,
            '[got, reads]'
          )
        ).toEqual([1, 1])
      })
    })

    describe('which variant', () => {
      it('the most specific, whatever is declared between', () => {
        const variants = [
          `function g(n: 0.0) { return 'float' }`,
          `function g(a: 0, b: 0) { return 'two' }`,
          `function g(n: 0) { return 'int' }`,
        ]
        for (const order of [
          [0, 1, 2],
          [0, 2, 1],
          [1, 0, 2],
          [1, 2, 0],
          [2, 0, 1],
          [2, 1, 0],
        ])
          expect(
            run(
              order.map((i) => variants[i]).join('\n'),
              '[g(42), g(1.5), g(1, 2)]'
            ),
            order.join()
          ).toEqual(['int', 'float', 'two'])
      })
      const opt = `function opt(a: 0, b = 1) { return 'num' + b }
function opt(s: '') { return 'str' }
`
      it('a parameter with a default may be left out, or undefined', () => {
        expect(
          run(opt, "[opt(1), opt(1, undefined), opt(1, 5), opt('x')]")
        ).toEqual(['num1', 'num1', 'num5', 'str'])
        refused(run(opt, 'opt(1, 2, 3)'), 'no matching overload')
        refused(run(opt, "opt(1, 'x')"), 'no matching overload')
        refused(run(opt, 'opt()'), 'no matching overload')
      })
      it('and another function with a parameter of that name changes nothing', () => {
        expect(run(`function other(b: 5) { return b }\n${opt}`, 'opt(1)')).toBe(
          'num1'
        )
      })
      it('one that takes exactly these arguments comes before one that fills a default', () => {
        const two = [
          `function f(a: 0, b = 1) { return 'filled' }`,
          `function f(a: 0) { return 'exact' }`,
        ]
        for (const source of [two.join('\n'), two.reverse().join('\n')])
          expect(run(source, '[f(1), f(1, 2)]')).toEqual(['exact', 'filled'])
      })
      it('constructors, the same', () => {
        const ctors = [
          `constructor(a: 0, b = 1) { this.how = 'num' + b }`,
          `constructor(s: '') { this.how = 'str' }`,
          `constructor(p: { x: 0 }, q = 'q') { this.how = q }`,
        ]
        for (const order of [ctors, [...ctors].reverse()])
          expect(
            run(
              `function other(b: 5, q: '') { return b }
class C { ${order.join('\n')} }`,
              "[C(1), C(1, 2), C('x'), C({ x: 1 }), C({ x: 1 }, 'z')].map((c) => c.how)"
            )
          ).toEqual(['num1', 'num2', 'str', 'q', 'z'])
        const both = [
          `constructor(a: 0, b = 1) { this.how = 'filled' }`,
          `constructor(a: 0) { this.how = 'exact' }`,
        ]
        for (const order of [both, [...both].reverse()])
          expect(run(`class D { ${order.join('\n')} }`, 'D(1).how')).toBe(
            'exact'
          )
      })
    })

    it('`T | null` takes null, wherever T comes from', () => {
      // An imported type lost its `| null`, and refused the null the signature admits.
      const even = `Type Even { example: 2
  predicate(n) { return n % 2 === 0 } }`
      const uses = `function f(p: Even | null) { return 'ran' }
function g(p: null | Even) { return 'ran' }
function strict(p: Even) { return 'ran' }`
      const values =
        '[f(null), g(null), f(2)].concat([f(3), g(3), strict(null)].map((r) => r.expected))'
      const right = ['ran', 'ran', 'ran', 'Even', 'Even', 'Even']
      expect(run(`${even}\n${uses}`, values), 'declared').toEqual(right)
      expect(
        run(
          `${even}\nconst Kept = Even\n${uses.replaceAll('Even', 'Kept')}`,
          values
        ),
        'a const'
      ).toEqual(right.map((r) => r.replace('Even', 'Kept')))
      const { code } = tjs(`import { Even } from './even'\n${uses}`)
      const Even = run(even, 'Even')
      expect(
        new Function(
          'Even',
          `${code.replace(/^import .*$/m, '')}\nreturn ${values}`
        )(Even),
        'imported'
      ).toEqual(right)
    })

    it('a subclass that calls itself while it is defined builds itself', () => {
      const shapes = `class Shape { constructor(name: '') { this.name = name } }
class Circle extends Shape {
  constructor(r: 1) { super('circle')
    this.r = r }
  static unit = Circle(1)
  static { this.two = Circle(2) }
  static of(r: 1) { return Circle(r) }
}`
      expect(
        run(
          shapes,
          '[Circle.unit, Circle.two, Circle.of(3)].map((c) => [c.name, c.r, c instanceof Circle])'
        )
      ).toEqual([1, 2, 3].map((r) => ['circle', r, true]))
    })
  })
