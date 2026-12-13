/**
 * A safety marker opens a parameter list wherever the list starts (#5283).
 *
 * `function f(! a = 1) {}` parsed. Wrapped, as a formatter writes a long signature, it was a
 * syntax error at the `!`, and every module importing the file failed to load:
 *
 *     export function knownItems(
 *       ! requests = [{ lines: [] }],
 *       priceList = [{ name: 'Lippu', cents: 500 }]
 *     ) {}
 *
 * Only the character right after the `(` was looked at in a `function` head (an arrow's list
 * already allowed whitespace).
 */
import { describe, it, expect } from 'bun:test'
import { tjs, transpile } from './index'
import { createRuntime, isMonadicError } from './runtime'

function call(source: string, expression: string): unknown {
  const g = globalThis as any
  const saved = g.__tjs
  g.__tjs = createRuntime()
  try {
    return new Function(`${tjs(source).code}\nreturn ${expression}`)()
  } finally {
    g.__tjs = saved
  }
}

/** The same function, its parameter list opened each way. `MARK` is `!`, `?` or nothing. */
const LAYOUTS: Record<string, (mark: string) => string> = {
  'on one line': (m) => `function f(${m} n: 0) { return n }`,
  'wrapped, the marker with the first parameter': (m) =>
    `function f(\n  ${m} n: 0\n) { return n }`,
  'wrapped, the marker on its own line': (m) =>
    `function f(\n  ${m}\n  n: 0\n) { return n }`,
  'after a tab': (m) => `function f(\t${m} n: 0) { return n }`,
  'in an arrow, wrapped': (m) => `const f = (\n  ${m} n: 0\n) => n`,
}

describe('a safety marker after the opening parenthesis, on any line', () => {
  for (const [layout, write] of Object.entries(LAYOUTS)) {
    it(`! ${layout}: nothing is checked`, () => {
      expect(call(write('!') + '\n', "f('x')")).toBe('x')
    })
    it(`? ${layout}: checked, as without it`, () => {
      const checked = call(write('?') + '\n', "f('x')")
      expect(isMonadicError(checked)).toBe(true)
      expect(isMonadicError(call(write('') + '\n', "f('x')"))).toBe(true)
    })
  }

  it('the report from the card compiles and runs', () => {
    const source = `function knownItems(
  ! requests = [{ lines: [] }],
  priceList = [{ name: 'Lippu', cents: 500 }]
) { return requests }
`
    expect(call(source, "knownItems('anything')")).toBe('anything')
  })

  it('a `!` later in the list is still a negation', () => {
    expect(call('function f(n = !true) { return n }\n', 'f()')).toBe(false)
    expect(
      call('function f(\n  a = 1,\n  b = !a\n) { return b }\n', 'f()')
    ).toBe(false)
  })

  it('the lines below a wrapped marker keep their numbers', () => {
    const source = `function f(\n  !\n  n: 0\n) { return n }\nfunction g(m: 0) { return m }\n`
    const error = call(source, "g('x')") as any
    expect(isMonadicError(error)).toBe(true)
    // g is declared on line 5 of the source
    expect(String(error.path ?? error.message)).toContain(':5:')
  })

  it('AJS refuses the marker there too', () => {
    for (const mark of ['!', '?'])
      expect(() =>
        transpile(`function f(\n  ${mark} a: '') { return { a } }`)
      ).toThrow(/AJS has no safety marker/)
  })
})
