/** Messages that told their reader something else than the language does (#3995). */
import { describe, expect, it } from 'bun:test'
import { tjs } from './index'
import { isMonadicError } from './runtime'

const load = (source: string) =>
  new Function(`${tjs(source, { filename: 'm.tjs' }).code}\nreturn f`)()
const refusal = (source: string): string => {
  try {
    tjs(source, { filename: 'm.tjs' })
  } catch (e: any) {
    return e.message
  }
  return 'compiled'
}

describe('what a value was expected to be names every kind that is taken', () => {
  const ROWS: [string, any, string][] = [
    ["'x' | null | undefined", 3, 'string | null | undefined'],
    ["'x' | 3 | null", true, 'string | integer | null'],
    ["'x' | undefined", 3, 'string | undefined'],
  ]
  for (const [type, wrong, expected] of ROWS)
    it(type, () => {
      const f = load(`function f(o: { v: ${type} }) { return o }`)
      const error = f({ v: wrong })
      expect(isMonadicError(error)).toBe(true)
      expect(error.expected).toBe(expected)
      if (type.includes('null'))
        expect(isMonadicError(f({ v: null }))).toBe(false)
    })
})

it('TjsClass: what its message recommends compiles', () => {
  expect(refusal('TjsClass\nclass P {}')).toContain('write `Point(1, 2)`')
  const P = 'class Point { constructor(x: 1, y: 2) { this.x = x; this.y = y } }'
  expect(refusal(`${P}\nconst p = Point(1, 2)`)).toBe('compiled')
  expect(refusal(`${P}\nconst p = new Point(1, 2)`)).not.toBe('compiled')
})

it('const!: it refuses a write to a member, and none deeper, as it says', () => {
  expect(refusal('const! n = 3')).toContain(
    "nested deeper, such as `c.a.b`, it doesn't watch"
  )
  expect(refusal('const! c = { a: 1 }\nc.a = 2')).not.toBe('compiled')
  expect(refusal('const! c = { a: { b: 1 } }\nc.a.b = 2')).toBe('compiled')
})

describe('the description of a function', () => {
  const described = (comment: string) =>
    load(`${comment}\nfunction f(n: 1) { return n }`).__tjs.description
  it('from a comment on one line, without its end', () => {
    expect(described('/** Describe a number */')).toBe('Describe a number')
    expect(described('/** Twice n: n * 2. */')).toBe('Twice n: n * 2.')
  })
  it('from a longer one, as before', () => {
    expect(described('/**\n * Describe a number\n * @param n - it\n */')).toBe(
      'Describe a number'
    )
  })
  it('from an empty one, none', () => {
    expect(described('/** */')).toBeUndefined()
  })
})
