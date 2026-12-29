/** Small mistakes, each found by a review and each with the card it was on. */
import { describe, expect, it } from 'bun:test'
import { lint, tjs } from './index'
import { exampleToJSONSchema } from './json-schema'
import { compilePredicate, effectfulFromAtoms } from './predicate'
import { validate } from '../schema'

const load = (source: string, name: string) =>
  new Function(`${tjs(source, { filename: 's.tjs' }).code}\nreturn ${name}`)()

describe('an Enum member whose text has a comma (#4163)', () => {
  it('is one member', () => {
    const e = load(
      `Enum Name 'a name' { Full = 'Last, First', Short = 'First' }`,
      'Name'
    )
    expect(e.members).toEqual({ Full: 'Last, First', Short: 'First' })
  })
  it('on lines of their own, with a comment that has one', () => {
    const e = load(
      `Enum Name 'a name' {\n  Full = "Last, First" // surname, then name\n  Short = 'First'\n  Other\n}`,
      'Name'
    )
    expect(Object.keys(e.members)).toEqual(['Full', 'Short', 'Other'])
    expect(e.members.Full).toBe('Last, First')
  })
})

it("lint: a syntax error's line and column (#4624)", () => {
  const { diagnostics } = lint('const a = 1\nconst b = 2\nconst c = = 3\n')
  expect(diagnostics.length).toBe(1)
  expect(diagnostics[0]).toMatchObject({ rule: 'parse-error', line: 3 })
  expect(diagnostics[0].column).toBeGreaterThan(5)
})

describe('safe-assign-type-mismatch: its remedy clears the warning (#4691)', () => {
  const ROWS = [
    ["'C' | 'F'", "'K'"],
    ["'C' | 'F' | null", "'K'"],
    ["'C' | 'F'", '3'],
    ["'C'", '3'],
    ['3', "'it\\'s'"],
    ['1 | 2', '7'],
  ]
  const mismatches = (type: string, value: string) =>
    lint(
      `let u: ${type} = null\nu = ${value}\nconsole.log(u)\n`
    ).diagnostics.filter((d) => d.rule === 'safe-assign-type-mismatch')
  for (const [type, value] of ROWS)
    it(`${type}, given ${value}`, () => {
      const [found] = mismatches(type, value)
      const remedy = /widen the annotation: let u: (.*)$/.exec(
        found.message
      )![1]
      expect(mismatches(remedy, value)).toEqual([])
    })
})

describe('v instanceof X in a predicate, for every X with an effect (#4704)', () => {
  it('is refused, or answers', () => {
    const throwing = [...effectfulFromAtoms({})].filter((name) => {
      let p: any
      try {
        p = compilePredicate(`function p(v) { return v instanceof ${name} }`, [
          'p',
        ]).p
      } catch {
        return false
      }
      return p({}) !== false
    })
    expect(throwing).toEqual([])
    const { p } = compilePredicate(
      'function p(v) { return v instanceof Date }',
      ['p']
    ) as any
    expect([p(new Date()), p({})]).toEqual([true, false])
  })
})

it('an example of an empty object says "an object", in each renderer (#4705)', () => {
  const T = load(
    'Type T { example: { k: {} } }\nconst uses = () => T.toJSONSchema()',
    'T'
  )
  for (const schema of [T.toJSONSchema(), exampleToJSONSchema({ k: {} })]) {
    expect(schema.properties.k).toEqual({ type: 'object' })
    expect(validate({ k: { a: 1 } }, schema)).toBe(true)
    expect(validate({ k: 3 }, schema)).toBe(false)
  }
  expect(T.check({ k: { a: 1 } })).toBe(true)
})
