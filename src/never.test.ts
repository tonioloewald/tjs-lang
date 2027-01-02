/**
 * Whether a comparison that a file's own first line says can never be true is refused, and nothing else is.
 *
 * What a name can be is what the check lets in, so for each pair of an example and a value, the check is asked.
 */
import { describe, expect, it } from 'bun:test'
import { Fits } from './fits'
import { write } from './write'

const refusal = (source: string) => {
  try {
    write(source)
  } catch (error: any) {
    return error as { message: string; line: number }
  }
}

const EXAMPLES: Record<string, unknown> = {
  "'Ada'": 'Ada',
  '3': 3,
  '-3': -3,
  true: true,
  '[3]': [3],
  "{ name: 'Ada' }": { name: 'Ada' },
  "{ ['Ada']: 36 }": { Ada: 36 },
  "''!!": '',
}
const VALUES: Record<string, unknown> = {
  "'low'": 'low',
  "''": '',
  '`low`': 'low',
  '4': 4,
  '0': 0,
  '-4': -4,
  false: false,
  null: null,
  undefined: undefined,
}

describe('What a name can never be', () => {
  for (const [example, shows] of Object.entries(EXAMPLES))
    for (const [text, value] of Object.entries(VALUES))
      it(`${example}, asked whether it is ${text}`, () => {
        const source = `export function f(a: ${example}) { return a == ${text} }`
        expect(!refusal(source)).toBe(Fits(shows, value))
      })

  it('is what none of its ways is', () => {
    const f = (ways: string, asked: string) =>
      !refusal(`export function f(a: ${ways}) { return ${asked} }`)
    expect(f("3 | 'low'", "a == 'low'")).toBe(true)
    expect(f("3 | 'low'", 'a == null')).toBe(false)
    expect(f('3 | null', 'a === undefined')).toBe(true)
    expect(f('3 | null', "a == 'low'")).toBe(false)
    expect(f("{ of: 3 } | 'all'", 'a == 3')).toBe(false)
  })
})

describe('It is found', () => {
  const PLACES: Record<string, string> = {
    'in a function': "function f(a: 3) { return a == 'low' }",
    'in a rule': "function f?(a: 3) { return a > 2 || a == 'low' }",
    'in an arrow': "const f = (a: 3) => a == 'low'",
    'in a method': "const b = { f(a: 3) { return a == 'low' } }",
    'in a function inside': "function f(a: 3) { return () => a == 'low' }",
    'in a default after it': "function f(a: 3, b = a == 'low') { }",
    'of a default': "function f(a = 3) { return a == 'low' }",
    'of a const': "const a: 3 = b(); const c = a == 'low'",
    'of one that goes out': "export const a: 3 = b(); const c = a == 'low'",
    'in a block': "{ const a: 3 = b(); c(a == 'low') }",
    'the other way round': "function f(a: 3) { return 'low' == a }",
    'with three signs': "function f(a: 3) { return a === 'low' }",
    'where it is not one': "function f(a: 3) { return a != 'low' }",
    'not one, with three': "function f(a: 3) { return a !== 'low' }",
    'in brackets': "function f(a: 3) { return (a) == ('low') }",
    'by typeof': "function f(a: 3) { return typeof a == 'string' }",
    'in given': "function f(a: 3) { return given a { 1, 'low': 2\n else: 3 } }",
    'in given, by typeof':
      "function f(a: 3) { return given typeof a { 'string': 2\n else: 3 } }",
    'in a condition of given':
      "function f(a: 3) { return given { a == 'low': 2\n else: 3 } }",
    'in switch': "function f(a: 3) { switch (a) { case 'low': return 2 } }",
  }
  for (const [place, source] of Object.entries(PLACES))
    it(place, () => {
      expect(refusal(source)?.message).toContain('`a` is a number here, as its')
      // The same, with a value that it can be.
      const right = source.replace("'low'", '4').replace("'string'", "'number'")
      expect(refusal(right)).toBeUndefined()
    })

  it('of all the rest, which is a list', () => {
    const of = (asked: string) =>
      refusal(`function f(...a: [3]) { return ${asked} }`)?.message
    expect(of('a == 3')).toContain('`a` is a list here')
    expect(of('a[0] == 3')).toBeUndefined()
  })
})

describe('It is left', () => {
  const LEFT: Record<string, string> = {
    'what is assigned to': "function f(a: 3) { a = b(); return a == 'low' }",
    'what is taken out of something':
      "function f(a: 3) { [(a)] = b(); return a == 'low' }",
    'what is counted up': "function f(a: 'b') { a++; return a == 3 }",
    'one that has the name again, after a block with another':
      "function f(a: 3) { { const a: 'b' = c() } return a == 4 }",
    'what is worked out': 'function f(a: true) { return a == !1 }',
    'what a loop goes through':
      "function f(a: 3) { for (a of b) if (a == 'low') return 1 }",
    'another of that name': "function f(a: 3) { return (a) => a == 'low' }",
    'another in a block':
      "function f(a: 3) { { let a = b(); return a == 'low' } }",
    'another that is caught':
      "function f(a: 3) { try { } catch (a) { return a == 'low' } }",
    'another in a pattern': "function f(a: 3) { return ({ a }) => a == 'low' }",
    'another in a switch':
      "function f(a: 3) { switch (b) { case 1: let a = b(); return a == 'low' } }",
    'what a rule alone lets in':
      "function r?(a) { return !!a }\nfunction f(a: r?) { return a == 'low' }",
    'what has no example': "function f(a) { return a == 'low' }",
    'what may be anything': "function f(a: null!!) { return a == 'low' }",
    'a default that is worked out': "function f(a = b()) { return a == 'low' }",
    'a name that is asked about': 'function f(a: 3, b) { return a == b }',
    'what JavaScript has no example for':
      'function f(a: 3) { return a == 3n || a == /b/ }',
    'more or less': "function f(a: 3) { return a > 'low' }",
    'typeof, of what it has no word for':
      "function f(a: 3) { return typeof a == 'object' || typeof a == 'toString' }",
  }
  for (const [what, source] of Object.entries(LEFT))
    it(what, () => expect(refusal(source)).toBeUndefined())
})

describe('The message', () => {
  const message = (source: string) => refusal(source)!.message

  it('says what the name is, and what to write', () => {
    expect(message("function level(value: 3) { return value == 'low' }")).toBe(
      "`value` is a number here, as its example says, and never `'low'`. " +
        "If it may be that too, say so: `value: 3 | 'low'`."
    )
    expect(
      message("function f(size = 3) { return typeof size == 'string' }")
    ).toBe(
      '`size` is a number here, as its default says, and never text. ' +
        "If it may be that too, say so: `size: 3 | 'Ada'`."
    )
    expect(
      message(
        "function whole?(n: 3) { return n % 1 == 0 }\nfunction f(a = 3 whole?) { return a == 'b' }"
      )
    ).toEndWith("`a: 3 whole? | 'b'`.")
    expect(message("function f(a: 'b' | null) { return a == 3 }")).toStartWith(
      '`a` is text or null here,'
    )
  })

  it('is at the comparison', () => {
    expect(
      refusal("function f(a: 3) {\n  b()\n  return a == 'low'\n}")!.line
    ).toBe(3)
    expect(
      refusal(
        "function f(a: 3) {\n  return given a {\n    1: 2\n    'low': 3\n    else: 4\n  }\n}"
      )!.line
    ).toBe(4)
  })

  it.each([
    ['a: 3', "a == 'low'"],
    ['a: 3', 'a == null'],
    ['a: 3', "a == ''"],
    ["a: 'b'", 'a == 0'],
    ["a: 'b'", 'typeof a == "number"'],
    ["a: 'b'", "typeof a == 'boolean'"],
    ['a: 3 whole?', "a == 'low'"],
    ['a = 3', "a == 'low'"],
    ['a = 3 whole?', "a == 'low'"],
    ['a: { b: 3 /* , */, c: [3] }', 'a == false'],
    ["a: 3 | 'b'", 'a == undefined'],
  ])('says something that is taken: %s, %s', (first, asked) => {
    const source = (parameter: string) =>
      `function whole?(n: 3) { return n % 1 == 0 }\nfunction f(${parameter}) { return ${asked} }`
    const advice = / say so: `(.*)`\.$/.exec(message(source(first)))![1]
    expect(refusal(source(advice))).toBeUndefined()
  })

  it('is short where the example is long', () => {
    const long = `{ ${[...'abcdefghijkl'].map((a) => `${a}: 'b'`).join(', ')} }`
    expect(message(`function f(a: ${long}) { return a == 3 }`)).toEndWith(
      'say so: `a: … | 3`.'
    )
  })
})
