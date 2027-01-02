/**
 * Whether a comparison that a file's own first line says can never be true is refused, and nothing else is.
 *
 * What a name can be is what the check lets in, so for each pair of an example and a value, the check is asked.
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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
    'what is taken apart': "function f({ a }: { a: 3 }) { return a == 'low' }",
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
        "If it may be that too, write `size: 3 | 'Ada' | null`, and `size ?? 3` in the body for whoever leaves it out."
    )
    expect(
      message(
        "function whole?(n: 3) { return n % 1 == 0 }\nfunction f(a = 3 whole?) { return a == 'b' }"
      )
    ).toContain("`a: 3 whole? | 'b' | null`, and `a ?? 3` in the body")
    expect(
      message("function f(a = { ['Ada']: [], }) { return a == 3 }")
    ).toContain(
      "`a: { ['Ada']: []!! } | 3 | null`, and `a ?? { ['Ada']: [], }`"
    )
    expect(message('function f(a = 3) { return a !== undefined }')).toBe(
      '`a` is a number here, as its default says, and never `undefined`. ' +
        'Whoever leaves it out gives it its default, and `null` is refused, so nobody needs to ask.'
    )
    for (const [other, one] of [
      ['[]', '3'],
      ['{}', '3'],
      ['[b]', '3'],
      ['{ b }', "'x'"],
    ])
      for (const sign of [':', ' ='])
        expect(
          message(`function f(a${sign} ${one}) { return a == ${other} }`)
        ).toEndWith(
          `never \`${other}\`. Nothing is ever the same as one that is written there, since \`==\` never looks inside. \`SameContents(a, b)\` does.`
        )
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
    ['a: { b: 3 /* , */, c: [3] }', 'a == false'],
    ["a: 3 | 'b'", 'a == undefined'],
  ])('says something that is taken: %s, %s', (first, asked) => {
    const source = (parameter: string) =>
      `function whole?(n: 3) { return n % 1 == 0 }\nfunction f(${parameter}) { return ${asked} }`
    const advice = / say so: `(.*)`\.$/.exec(message(source(first)))![1]
    expect(refusal(source(advice))).toBeUndefined()
  })

  /** A default is given up for an example there, and whoever leaves it out still gets it. */
  const DEFAULTS = {
    '3': 3,
    '-3': -3,
    '0': 0,
    '-0': -0,
    '(3)': 3,
    "'b'": 'b',
    "''": '',
    '""': '',
    true: true,
    '[]': [],
    "['b', 3]": ['b', 3],
    '{}': {},
    "{ b: [], 'c d': { e: '' }, g: (0) }": { b: [], 'c d': { e: '' }, g: 0 },
    "{ ['Ada']: 0 }": { Ada: 0 },
    '3 /* or 4 */ whole?': 3,
    '0 whole?': 0,
  }
  const OTHERS = {
    "'low'": 'low',
    "''": '',
    '4': 4,
    '0': 0,
    '-4': -4,
    false: false,
  }

  it('of a default keeps what it did', async () => {
    const WHOLE = 'function whole?(n: 3) { return n % 1 == 0 }\n'
    let [source, tried] = [WHOLE, 0]
    const asks: ((all: any) => void)[] = []
    for (const [its, is] of Object.entries(DEFAULTS)) {
      const f = `f${tried++}`
      // What it is told where it asks for nothing: that it can go.
      source += `export function ${f}(a = ${its}) { return a }\n`
      for (const nothing of ['null', 'undefined'])
        expect(
          message(`${WHOLE}function f(a = ${its}) { return a == ${nothing} }`)
        ).toEndWith('so nobody needs to ask.')
      asks.push((all) => {
        expect(all[f]()).toEqual(is)
        expect(() => all[f](null)).toThrow(/^a is null/)
      })
      for (const [other, value] of Object.entries(OTHERS)) {
        const asked = `${WHOLE}function f(a = ${its}) { return a == ${other} }`
        if (typeof is === typeof value) {
          expect(refusal(asked)).toBeUndefined()
          continue
        }
        const [, example, body] =
          / write `(.*)`, and `(a \?\? .*)` in the body/.exec(message(asked))!
        const g = `f${tried++}`
        source += `export function ${g}(${example}) { const its = ${body}\n return [its, its == ${other}] }\n`
        asks.push((all) => {
          expect(all[g]()).toEqual([is, false])
          expect(all[g](is)).toEqual([is, false])
          expect(all[g](value)).toEqual([value, true])
        })
      }
    }
    const file = join(mkdtempSync(join(tmpdir(), 'tjs-never-')), 'it.mjs')
    try {
      writeFileSync(
        file,
        write(source, { run: join(import.meta.dir, 'run.ts') })
      )
      const all = await import(file)
      for (const ask of asks) ask(all)
    } finally {
      rmSync(dirname(file), { recursive: true })
    }
    expect(tried).toBeGreaterThan(70)
  })

  it('is short where the example is long', () => {
    const long = `{ ${[...'abcdefghijkl'].map((a) => `${a}: 'b'`).join(', ')} }`
    expect(message(`function f(a: ${long}) { return a == 3 }`)).toEndWith(
      'say so: `a: … | 3`.'
    )
    const other = long.replaceAll(':', ': ')
    expect(message(`function f(a = ${other}) { return a == 3 }`)).toEndWith(
      'write `a: … | 3 | null`, and `a ?? …` in the body for whoever leaves it out.'
    )
  })
})
