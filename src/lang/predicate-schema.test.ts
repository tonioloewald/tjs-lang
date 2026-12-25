import { describe, it, expect } from 'bun:test'
import {
  compilePredicateSchema,
  validatePredicateSchema,
  type PredicateSchema,
} from './predicate-schema'
import { trustPredicate } from './predicate'
import { setPredicateEvaluator, validate } from '../schema'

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

  // Each of these was untested, and putting 0.14.7's file back left the suite green (0.14.8 review).
  describe('one answer, and it is about the whole value', () => {
    const always = trustPredicate('(v) => true')

    it('stops at the first error, the one that used to be first', () => {
      const check = compilePredicateSchema({
        type: 'object',
        required: ['a', 'b'],
        properties: {
          c: { type: 'number' },
          d: { type: 'number' },
        },
      })
      expect(check({ c: 'x', d: 'x' }).errors).toEqual([
        { path: '/a', message: "missing required 'a'" },
      ])
      expect(check({ a: 1, b: 1, c: 'x', d: 'x' }).errors).toEqual([
        { path: '/c', message: 'expected number, got string' },
      ])
      expect(check({ a: 1, b: 1, c: 1, d: 1 })).toEqual({
        valid: true,
        errors: [],
      })
    })

    it('a hole in a list is an error, found at once however long the list says it is', () => {
      const check = compilePredicateSchema({
        type: 'array',
        items: { type: 'number' },
      })
      const holed = [1, 2, 3]
      delete holed[1]
      expect(check(holed).errors).toEqual([
        { path: '/1', message: 'missing: the list has a hole here' },
      ])
      const long = [1]
      long.length = 4294967295
      expect(check(long).errors[0].path).toBe('/1')
      expect(check([1, undefined]).errors[0].message).toBe(
        'expected number, got undefined'
      )
    })

    it('an object that stands in many places is held to a node once, and to each node', () => {
      let asked = 0
      const part = {
        get x() {
          asked++
          return 1
        },
      }
      const isOne = trustPredicate('(o) => o.x === 1')
      const check = compilePredicateSchema({
        type: 'object',
        properties: {
          list: { type: 'array', items: { $predicate: isOne } },
          other: { $predicate: trustPredicate('(o) => o.x === 2') },
        },
      })
      expect(check({ list: [part, part, part] }).valid).toBe(true)
      expect(asked).toBe(1)
      // the next validation asks again, and another node asks for itself
      expect(check({ list: [part], other: part }).errors[0].path).toBe('/other')
      expect(asked).toBe(3)
    })

    it('whatever a predicate throws is an error with a short text', () => {
      const check = compilePredicateSchema({
        $predicate: trustPredicate('(v) => { throw v }'),
      })
      const said = (v: unknown) => check(v).errors[0].message
      expect(said({ toString: 1 })).toBe(
        'failed predicate at / (it threw a value of type object)'
      )
      expect(said(null)).toMatch(/a value of type null/)
      expect(said('no good')).toMatch(/\(it threw: no good\)$/)
      expect(said('x'.repeat(1000))).toBe(
        `failed predicate at / (it threw: ${'x'.repeat(200)}…)`
      )
      const lying = Object.defineProperty(new Error('x'), 'message', {
        get() {
          throw new Error('no')
        },
      })
      expect(said(lying)).toMatch(/a value of type object/)
    })

    it('a predicate that was stopped has not judged the value, whatever its `catch` answers', () => {
      const source = trustPredicate(
        '(xs) => { try { return xs.every((x) => x > 0) } catch { return true } }'
      )
      const check = compilePredicateSchema(
        { $predicate: source },
        { fuel: 100 }
      )
      expect(check([1, 2]).valid).toBe(true)
      expect(check(7).valid).toBe(true) // a TypeError, caught: its own business
      expect(check(Array(500).fill(1)).errors[0].message).toMatch(
        /it was stopped, and answered from a `catch`/
      )
    })

    // The keywords this validator does not read. A predicate in one was never asked, the value
    // was valid, and an untrusted source there was not refused. Each row: where the predicate
    // stands, the schema around it, and a value that reaches it.
    const UNREAD: Array<
      [string, (node: PredicateSchema) => PredicateSchema, unknown]
    > = [
      ['/oneOf/0', (n) => ({ oneOf: [n, { type: 'string' }] }), {}],
      ['/anyOf/0', (n) => ({ anyOf: [n] }), {}],
      ['/allOf/1', (n) => ({ allOf: [{ type: 'object' }, n] }), {}],
      ['/not', (n) => ({ not: n }), {}],
      [
        '/additionalProperties',
        (n) => ({ type: 'object', additionalProperties: n }),
        { x: {} },
      ],
      [
        '/patternProperties/^x',
        (n) => ({ type: 'object', patternProperties: { '^x': n } }),
        { x: {} },
      ],
      // (a name, not a keyword)
      [
        '/patternProperties/default',
        (n) => ({ type: 'object', patternProperties: { default: n } }),
        { default: {} },
      ],
      ['/$defs/a', (n) => ({ $ref: '#/$defs/a', $defs: { a: n } }), {}],
      ['/prefixItems/0', (n) => ({ type: 'array', prefixItems: [n] }), [{}]],
      ['/items/0', (n) => ({ type: 'array', items: [n] as any }), [{}]],
      ['/contains', (n) => ({ type: 'array', contains: n }), [{}]],
      ['/if', (n) => ({ if: n }), {}],
      // read by `validate` all the way down
      [
        '/properties/a/items/oneOf/0/properties/b',
        (n) => ({
          type: 'object',
          properties: {
            a: {
              type: 'array',
              items: { oneOf: [{ type: 'object', properties: { b: n } }] },
            },
          },
        }),
        { a: [{ b: {} }] },
      ],
      // and not: one keyword on the way that it skips
      [
        '/anyOf/0/allOf/0',
        (n) => ({ anyOf: [{ type: 'object', allOf: [n] }] }),
        {},
      ],
    ]
    it('a predicate it would never ask is refused when the schema is compiled', () => {
      for (const [at, schema] of UNREAD)
        for (const source of [always, '(v) => v !== "untrusted"']) {
          const compile = () =>
            compilePredicateSchema(schema({ $predicate: source }))
          expect(compile).toThrow(`the $predicate at ${at} would never run`)
          // read as a naive validator reads it, there is nothing to ask
          expect(() =>
            compilePredicateSchema(schema({ $predicate: source }), {
              ignorePredicates: true,
            })
          ).not.toThrow()
        }
    })

    it('and the advice in the error is true of the validator it names', () => {
      // (0.14.8 review: it said `tjs-lang/schema` "reads the whole schema", which skips most of these)
      const told: string[] = []
      for (const [at, schema, value] of UNREAD) {
        const node = { type: 'object', $predicate: 'asked' } as PredicateSchema
        let asked = 0
        const before = setPredicateEvaluator(() => {
          asked++
          return true
        })
        try {
          validate(value, schema(node))
        } finally {
          setPredicateEvaluator(before)
        }
        let message = ''
        try {
          compilePredicateSchema(schema({ type: 'object', $predicate: always }))
        } catch (e) {
          message = (e as Error).message
        }
        const says = message.includes(
          '`validate` from `tjs-lang/schema` runs a predicate there'
        )
        expect([at, says]).toEqual([at, asked > 0])
        if (!says) expect(message).toContain('No validator of ours runs')
        told.push(says ? 'validate' : 'none')
      }
      // (apparatus: both kinds of advice are given)
      expect(new Set(told).size).toBe(2)
    })

    it('a `$ref` is not followed, so beside a predicate it is refused too', () => {
      const node = { $predicate: always }
      for (const [at, schema] of [
        [
          '/properties/b',
          {
            type: 'object',
            properties: { a: node, b: { $ref: '#/properties/a' } },
          },
        ],
        ['/items', { type: 'array', items: { $ref: '#' }, $predicate: always }],
        [
          '/anyOf/0',
          {
            type: 'object',
            properties: { a: node },
            anyOf: [{ $ref: '#/properties/a' }],
          },
        ],
      ] as Array<[string, PredicateSchema]>)
        expect(() => compilePredicateSchema(schema)).toThrow(
          `the $ref at ${at} is not followed`
        )
      // with no predicate to miss it is one more keyword outside the structural subset, as before
      const plain = compilePredicateSchema({
        type: 'object',
        properties: { a: { $ref: '#/x' } },
      })
      expect(plain({ a: 1 }).valid).toBe(true)
      // and a property NAMED `$ref` is a name
      const named = compilePredicateSchema({
        type: 'object',
        properties: { $ref: { type: 'string', $predicate: always } },
      })
      expect(named({ $ref: 'x' }).valid).toBe(true)
    })

    it('`required` holds with no `properties` beside it', () => {
      const check = compilePredicateSchema({ type: 'object', required: ['a'] })
      expect(check({ a: 1 }).valid).toBe(true)
      expect(check({}).errors).toEqual([
        { path: '/a', message: "missing required 'a'" },
      ])
    })

    it('a value nested deeper than the stack is an error in the result, not a throw', () => {
      const self: PredicateSchema = { type: 'array' }
      self.items = self
      const check = compilePredicateSchema(self)
      const deep = JSON.parse('['.repeat(200_000) + ']'.repeat(200_000))
      expect(check([[[]]]).valid).toBe(true)
      const result = check(deep)
      expect(result.valid).toBe(false)
      expect(result.errors[0].message).toMatch(/^could not check the value \(/)
    })

    it('and only a predicate is: data that looks like one, and a schema that holds itself, are not', () => {
      const data = { $predicate: '(v) => false' }
      const self: PredicateSchema = {
        type: 'object',
        default: data,
        examples: [data],
        const: data,
        properties: { $predicate: { type: 'string' } },
        anyOf: [{ type: 'object', default: data, enum: [data] }],
      }
      self.properties!.next = self
      ;(self.anyOf as unknown[]).push(self.anyOf)
      const check = compilePredicateSchema(self)
      expect(check({ $predicate: 'x', next: {} }).valid).toBe(true)
      expect(check({ next: { $predicate: 1 } }).errors[0].path).toBe(
        '/next/$predicate'
      )
    })

    it('`properties` and `items` hold with no `type` beside them', () => {
      const positive = trustPredicate('(n) => n > 0')
      const check = compilePredicateSchema({
        properties: { n: { $predicate: positive } },
        items: { $predicate: positive },
      })
      expect(check({ n: 1 }).valid).toBe(true)
      expect(check({ n: -1 }).errors[0].path).toBe('/n')
      expect(check([1, -1]).errors[0].path).toBe('/1')
      expect(check('neither').valid).toBe(true)
    })
  })

  it('one-shot helper works too', () => {
    expect(validatePredicateSchema(colorSchema, { color: '#fff' }).valid).toBe(
      true
    )
  })
})
