import { describe, it, expect } from 'bun:test'
import {
  compilePredicateSchema,
  validatePredicateSchema,
  type PredicateSchema,
} from './predicate-schema'
import { trustPredicate } from './predicate'

// A composable color predicate cluster (entry = last function, takes the value).
// The HOST's sources (this test wrote them), registered as trusted.
const COLOR = trustPredicate(`
  function isHex(v){ return typeof v == 'string' && /^#[0-9a-f]{3,8}$/i.test(v) }
  function isVar(v){ return typeof v == 'string' && v.startsWith('var(--') && v.endsWith(')') }
  function isCalc(v){ return typeof v == 'string' && v.startsWith('calc(') && v.endsWith(')') }
  function isColor(v){ return isHex(v) || isVar(v) || isCalc(v) }
`)

// A recursive predicate cluster — validates a tree of string/number leaves.
// Note the `!Array.isArray(o)` guard: arrays are objects in JS, so a node check
// must exclude them explicitly (a real predicate-authoring nuance).
const TREE = trustPredicate(`
  function isLeaf(v){ return typeof v == 'string' || typeof v == 'number' }
  function isEntry(pair){ var val = pair[1]; return isLeaf(val) || isNode(val) }
  function isNode(o){ return typeof o == 'object' && o != null && !Array.isArray(o) && Object.entries(o).every(isEntry) }
`)

const colorSchema: PredicateSchema = {
  type: 'object',
  required: ['color'],
  properties: {
    color: { type: 'string', description: 'a CSS color', $predicate: COLOR },
  },
}

describe('predicate-schema — the computational half of JSON-Schema', () => {
  it('a predicate-aware validator validates the value grammar', () => {
    const validate = compilePredicateSchema(colorSchema)
    expect(validate({ color: '#3a3' }).valid).toBe(true)
    expect(validate({ color: 'var(--brand)' }).valid).toBe(true) // TS/JSON-Schema can't
    expect(validate({ color: 'calc(1px + 1em)' }).valid).toBe(true)

    const bad = validate({ color: 'notacolor' })
    expect(bad.valid).toBe(false)
    expect(bad.errors[0].path).toBe('/color')
  })

  it('still does structural validation (type / required)', () => {
    const validate = compilePredicateSchema(colorSchema)
    expect(validate({ color: 123 }).errors[0].message).toMatch(
      /expected string/
    )
    expect(validate({}).errors[0].message).toMatch(/missing required 'color'/)
  })

  it('progressive enhancement: a naive validator ignores `$predicate`', () => {
    // ignorePredicates models any standard JSON-Schema validator that doesn't
    // know the keyword — it sees only `type: string`.
    const naive = compilePredicateSchema(colorSchema, {
      ignorePredicates: true,
    })
    expect(naive({ color: 'notacolor' }).valid).toBe(true) // string → passes
    // …while the aware validator catches it:
    expect(
      compilePredicateSchema(colorSchema)({ color: 'notacolor' }).valid
    ).toBe(false)
  })

  it('the schema is plain serializable JSON — code travels as data', () => {
    const roundTripped: PredicateSchema = JSON.parse(
      JSON.stringify(colorSchema)
    )
    expect(roundTripped).toEqual(colorSchema)
    // and it still validates after a serialize/deserialize round-trip
    const validate = compilePredicateSchema(roundTripped)
    expect(validate({ color: '#abc' }).valid).toBe(true)
    expect(validate({ color: 'nope' }).valid).toBe(false)
  })

  it('a `$predicate` can recurse into open nested structure', () => {
    const schema: PredicateSchema = { type: 'object', $predicate: TREE }
    const validate = compilePredicateSchema(schema)
    expect(validate({ a: 1, b: { c: 'x', d: { e: 2 } } }).valid).toBe(true)
    expect(validate({ a: 1, bad: { nope: [] } }).valid).toBe(false) // array leaf
  })

  it('rejects an unsafe predicate at compile time (IO never embeds)', () => {
    const evil: PredicateSchema = {
      type: 'string',
      $predicate: trustPredicate(`function check(v){ return fetch(v) }`),
    }
    expect(() => compilePredicateSchema(evil)).toThrow(/Not predicate-safe/)
  })

  it('an untrusted $predicate source is refused (rc.2 twelfth re-review)', () => {
    const schema: PredicateSchema = {
      type: 'string',
      $predicate:
        "function p(s) { return ['(a+)+$', ''].reduce(RegExp).test(s) }",
    }
    expect(() => compilePredicateSchema(schema)).toThrow(
      /untrusted \$predicate/
    )
  })

  // The schema path must agree with the evaluator (createPredicateEvaluator), which passes a value
  // only on `=== true` and turns a throw or fuel exhaustion into `false`. It accepted any TRUTHY
  // result, so `(s) => s.length` passed every non-empty string and `(v) => ({})` passed everything,
  // and a predicate that threw or ran out of fuel threw out of the validator (board #4579).
  describe('fails closed at validation, as the evaluator does', () => {
    const NON_BOOLEAN: Array<[string, string, unknown]> = [
      ['a number', '(s) => s.length', 'abc'],
      ['an object', '(v) => ({})', 1],
      ['an array', '(v) => [v]', 1],
      ['a string', '(v) => "no"', 1],
    ]
    for (const [label, src, value] of NON_BOOLEAN)
      it(`a predicate returning ${label} fails the value`, () => {
        const check = compilePredicateSchema({
          $predicate: trustPredicate(src),
        })
        expect(check(value)).toEqual({
          valid: false,
          errors: [{ path: '/', message: 'failed predicate at /' }],
        })
      })

    it('only `true` passes', () => {
      const check = compilePredicateSchema({
        $predicate: trustPredicate('(v) => v === 1'),
      })
      expect(check(1).valid).toBe(true)
      expect(check(2).valid).toBe(false)
    })

    it('fuel exhaustion is a validation error, not a throw', () => {
      const check = compilePredicateSchema(
        { $predicate: trustPredicate('(xs) => xs.every((x) => x >= 0)') },
        { fuel: 100 }
      )
      const big = Array.from({ length: 1000 }, (_, i) => i)
      let result: unknown
      expect(() => (result = check(big))).not.toThrow()
      expect(result).toEqual({
        valid: false,
        errors: [
          { path: '/', message: 'failed predicate at / (it ran out of fuel)' },
        ],
      })
    })

    it('a predicate that throws is a validation error, not a throw', () => {
      const check = compilePredicateSchema({
        type: 'object',
        properties: {
          n: { $predicate: trustPredicate('(v) => v.deep.er > 0') },
        },
      })
      let result: any
      expect(() => (result = check({ n: {} }))).not.toThrow()
      expect(result.valid).toBe(false)
      expect(result.errors[0].path).toBe('/n')
      expect(result.errors[0].message).toMatch(
        /^failed predicate at \/n \(it threw: .+\)$/
      )
    })
  })

  it('one-shot helper works too', () => {
    expect(validatePredicateSchema(colorSchema, { color: '#fff' }).valid).toBe(
      true
    )
  })
})
