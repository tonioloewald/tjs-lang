/**
 * `moduleJsonConstants`: which module constants a TJS `Type`/`Generic` predicate may read once the
 * verifier refuses every undeclared name that is not a pure built-in (#4621). Both directions: a
 * plain `export const NAMES = [...]` keeps its predicate verified, and anything that could hold a
 * function, or that the module visibly changes, is not vouched for.
 */
import { describe, it, expect } from 'bun:test'
import { moduleJsonConstants } from './module-constants'
import { tjs } from './index'

const names = (src: string) => [...moduleJsonConstants(src)].sort()

describe('moduleJsonConstants', () => {
  it('vouches for top-level JSON-data constants, exported or not', () => {
    const src = `
export const NAMES = ['a', 'b']
const LIMITS = { min: -1, max: 3.5, label: \`plain\`, ok: true, none: null, nested: [{ k: 'v' }] }
const ONE = 1
`
    expect(names(src)).toEqual(['LIMITS', 'NAMES', 'ONE'])
  })

  const NOT_VOUCHED: Array<[string, string]> = [
    ['a let', "let NAMES = ['a']"],
    ['a local', "function f() { const NAMES = ['a']; return NAMES }"],
    ['a call', 'const NAMES = make()'],
    ['a name inside the data', "const NAMES = ['a', other]"],
    ['a spread', "const NAMES = [...base, 'a']"],
    ['a getter', 'const NAMES = { get a() { return 1 } }'],
    ['a method', 'const NAMES = { a() { return 1 } }'],
    ['a computed key', "const NAMES = { [k]: 'a' }"],
    [
      'a __proto__ key (it sets the prototype)',
      'const NAMES = { __proto__: base }',
    ],
    ['a regex', 'const NAMES = /a/'],
    ['a template with a substitution', 'const NAMES = `a${b}`'],
    ['a hole', "const NAMES = ['a', , 'b']"],
    ['pushed', "const NAMES = ['a']\nNAMES.push('b')"],
    [
      'a property assigned',
      'const NAMES = { a: 1 }\nfunction f() { NAMES.a = 2 }',
    ],
    ['a property updated', 'const NAMES = { a: 1 }\nNAMES.a++'],
    ['an index assigned', "const NAMES = ['a']\nNAMES[0] = 'b'"],
    [
      'Object.assign onto it',
      'const NAMES = { a: 1 }\nObject.assign(NAMES, { b: 2 })',
    ],
    ['deleted from', 'const NAMES = { a: 1 }\ndelete NAMES.a'],
    ['sorted in place', "const NAMES = ['b', 'a']\nNAMES.sort()"],
    [
      'mentioned in a template (the scan cannot read inside one)',
      "const NAMES = ['a']\nconst s = `${NAMES.push('x')}`",
    ],
    [
      'declared twice',
      "const NAMES = ['a']\nfunction f() { const NAMES = ['b'] }",
    ],
  ]
  for (const [label, src] of NOT_VOUCHED)
    it(`does not vouch for: ${label}`, () => {
      expect({ [label]: names(src) }).toEqual({ [label]: [] })
    })

  it('a mention inside a string or comment is not a write', () => {
    const src =
      "const NAMES = ['a']\n// NAMES.push('b')\nconst s = 'NAMES.x = 1'"
    expect(names(src)).toEqual(['NAMES', 's'])
  })

  it('reads and comparisons are not writes', () => {
    const src =
      "const NAMES = ['a']\nconst n = NAMES.length\nfunction f(x) { return NAMES[0] === x && NAMES.includes(x) }"
    expect(names(src)).toContain('NAMES')
  })
})

describe('a Type predicate reading a module constant (#4621)', () => {
  const predicateOf = (src: string) => tjs(src).predicates ?? []

  it("stays verified when the constant is JSON data the module doesn't change", () => {
    const src = `
export const NAMES = ['a', 'b']
export Type Name {
  description: 'a known name'
  predicate(x) { return NAMES.includes(x) }
}
`
    expect(predicateOf(src)).toEqual([
      { name: 'Name', kind: 'Type', verified: true },
    ])
  })

  it('is unverified, naming the constant, when the module changes it', () => {
    const src = `
export const NAMES = ['a', 'b']
NAMES.push('c')
export Type Name {
  description: 'a known name'
  predicate(x) { return NAMES.includes(x) }
}
`
    const [p] = predicateOf(src)
    expect(p.verified).toBe(false)
    expect(p.reason).toMatch(/'NAMES' is not declared in this predicate/)
  })

  it('is unverified when the constant could hold a function', () => {
    const src = `
const CHECKER = makeChecker()
export Type Name {
  description: 'checked'
  predicate(x) { return CHECKER.includes(x) }
}
`
    const [p] = predicateOf(src)
    expect(p.verified).toBe(false)
    expect(p.reason).toMatch(/'CHECKER' is not declared/)
  })
})
