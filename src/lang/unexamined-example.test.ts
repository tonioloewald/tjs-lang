/**
 * A call or a member path as a parameter example is reported, not silently unchecked (#4114).
 *
 * `function k(n: Math.round(1.0))` and `function f(n: k.n)` reported `n: any`, `f('x')` returned
 * `'x'`, and nothing said so: examples are not evaluated at transpile time, so the expression said
 * nothing about the type. The parameter stays unchecked (it cannot be evaluated in general), and
 * the transpiler now warns, naming the path, as it does for a type name it cannot resolve.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'
import { fromTS } from './emitters/from-ts'

const warnings = (src: string) => (tjs(src).warnings ?? []).join('\n')

describe('an expression as a parameter example', () => {
  it('a call is reported', () => {
    expect(warnings('function k(n: Math.round(1.0)) { return n }')).toMatch(
      /'Math\.round\(…\)' is an expression.*'n' is unchecked/
    )
  })
  it('a member path is reported', () => {
    expect(
      warnings('const k = { n: 1 }\nfunction f(n: k.n) { return n }')
    ).toMatch(/'k\.n' is an expression/)
  })
  it('inside an object example, naming the member', () => {
    expect(
      warnings('function p(o: { n: Math.round(1.0) }) { return o }')
    ).toMatch(/'o\.n' is unchecked/)
  })
})

describe('what is not reported (the other direction)', () => {
  it('a default is ordinary JavaScript, computed at call time', () => {
    expect(warnings('function d(t = Math.max(1, 2)) { return t }')).not.toMatch(
      /is an expression/
    )
  })
  it('a literal example', () => {
    expect(warnings('function ok(n: 1.0, o: { a: "" }) { return n }')).toBe('')
  })
})

// The sibling (#5933): a RETURN example goes through the same reader and carried the same mark,
// and nothing read it. `function f(n: 3): twice(7)` ran no signature test, was declared `any`,
// and `tjs check` printed a tick whether or not the example was right.
describe('an expression as a return example', () => {
  const TWICE = 'function twice(n: 2): 4 { return n * 2 }\n'
  const found = (src: string) =>
    (tjs(TWICE + src).diagnostics ?? []).filter(
      (d) => d.code === 'example-not-evaluated'
    )

  it('is reported once, at the example, with the spellings that work', () => {
    const [d, ...more] = found('function f(n: 3): twice(7) { return n }')
    expect(more).toEqual([])
    expect(d).toMatchObject({ severity: 'warning', line: 2, column: 19 })
    expect(d.message).toMatch(
      /^'f': its return example 'twice\(…\)' is an expression.*so the result is unchecked/
    )
    expect(d.message).toContain('`:!`')
  })

  for (const [name, src, member] of [
    [
      'with a run-time check asked for',
      'function f(n: 3):? twice(7) { return n }',
    ],
    ['on an arrow', 'const f = (n: 3): twice(7) => n'],
    ['on an async function', 'async function f(n: 3): twice(7) { return n }'],
    [
      'in an object',
      'function f(n: 3): { v: twice(7) } { return { v: n } }',
      'v',
    ],
    ['in a list', 'function f(n: 3): [twice(7)] { return [n] }', '[]'],
    ['in a union', "function f(n: 3): twice(7) | '' { return n }"],
    [
      'a member path in an object',
      'const k = { n: 1 }\nfunction f(n: 3): { a: { b: k.n } } { return { a: { b: n } } }',
      'a.b',
    ],
  ] as Array<[string, string, string?]>)
    it(`is reported ${name}`, () => {
      const ds = found(src)
      expect(ds.length).toBe(1)
      expect(ds[0].message).toContain(
        (member ? `so '${member}' is` : 'so the result is') +
          ' unchecked and no signature test runs'
      )
    })

  it('on each variant of a polymorphic function, and only the one that has it', () => {
    const ds = found(
      "function f(n: 3): twice(7) { return n }\nfunction f(s: ''): '' { return s }"
    )
    expect(ds.map((d) => d.line)).toEqual([2])
  })

  it('names an anonymous default export as the author knows it', () => {
    const [d] = found('export default function (n: 3): twice(7) { return n }')
    expect(d.message).toMatch(/^The default export: its return example/)
  })

  it('is not reported where the author asked for no check, or wrote a value', () => {
    for (const src of [
      'function f(n: 3):! twice(7) { return n }',
      'function f(n: 3): 3 { return n }',
      "function f(n: 3):! { get: (key: '') => null } { return { get: (k) => null } }",
      'function f(n: 3) { return twice(n) }',
      'function f(n: 3): string { return n }',
    ])
      expect([src, found(src)]).toEqual([src, []])
  })

  it('is not reported on converted TypeScript', () => {
    const { code } = fromTS(
      'export function f(n: number): Promise<Map<string, Date>> { return g(n) }',
      { emitTJS: true }
    )
    const ds = (tjs(code).diagnostics ?? []).filter(
      (d) => d.code === 'example-not-evaluated'
    )
    expect(ds).toEqual([])
  })
})
