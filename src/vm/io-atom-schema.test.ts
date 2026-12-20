/**
 * An IO atom's input schema is checked when the atom is DEFINED (Tonio, 2026-10-04): it must
 * exist, and it may not contain a regex. The outbound membrane validates every call against it,
 * so a missing schema meant "copied, never checked", and a `pattern` ran on the host's regex engine
 * over guest-chosen strings, outside fuel (a schema library validated then). Since 0.15 the VM
 * checks schemas itself and runs no regular expressions, so a pattern could not be satisfied;
 * the refusal says that. Refused at registration so the host hears about it before any guest
 * runs.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
import { defineAtom, coreAtoms, type AtomDef } from './runtime'
import { batteryAtoms } from '../batteries/atoms'
import { AgentVM } from './vm'
import { transpile } from '../lang/core'

const body = async () => 1

describe('IO atom input schemas, refused at defineAtom', () => {
  it('no input schema', () => {
    expect(() => defineAtom('noSchema', undefined, s.any, body)).toThrow(
      /declares no input schema/
    )
  })

  it('a pure atom may still omit it (its input never leaves the VM)', () => {
    expect(() =>
      defineAtom('pureNoSchema', undefined, s.any, body, { effects: 'pure' })
    ).not.toThrow()
  })

  it('s.object({}) declares "takes nothing"', () => {
    expect(() => defineAtom('none', s.object({}), s.any, body)).not.toThrow()
  })

  const withRegex: Array<[string, unknown]> = [
    ['a builder pattern', s.object({ id: s.string.pattern('^(a+)+$') })],
    [
      'a JSON Schema pattern, nested',
      {
        type: 'object',
        properties: {
          list: { type: 'array', items: { type: 'string', pattern: 'x+' } },
        },
      },
    ],
    [
      'patternProperties',
      { type: 'object', patternProperties: { '^a': { type: 'string' } } },
    ],
    [
      'inside anyOf',
      { anyOf: [{ type: 'number' }, { type: 'string', pattern: 'y' }] },
    ],
  ]
  for (const [label, schema] of withRegex) {
    it(`a regex: ${label}`, () => {
      expect(() => defineAtom('withRegex', schema, s.any, body)).toThrow(
        /uses a regex/
      )
    })
  }
  it('the refusal says what is true of this VM, and what to do', () => {
    let message = ''
    try {
      defineAtom('withRegex', withRegex[0][1], s.any, body)
    } catch (e: any) {
      message = String(e.message)
    }
    // the VM has no regex engine and asks no host engine: it does not say one would run
    expect(message).toMatch(/the VM runs no regular expressions/)
    expect(message).not.toMatch(/host's regex engine/)
    expect(message).toMatch(/check the pattern in the atom's body/)
  })

  // Cumulative review 7: round 32 refused `pattern` only as a STRING, so a RegExp passed and ran
  // on the host engine. Presence is refused, whatever the value, at every schema position.
  const re = /^(a+)+$/
  const presence: Array<[string, unknown]> = [
    ['pattern: RegExp', { type: 'string', pattern: re }],
    [
      'pattern: an object with toString',
      { type: 'string', pattern: { toString: () => 'x+' } },
    ],
    ['under items', { type: 'array', items: { type: 'string', pattern: re } }],
    ['under anyOf', { anyOf: [{ type: 'string', pattern: re }] }],
    // (`$defs` was a row here; a schema that carries it is now refused for that alone, below)
    [
      'under additionalProperties',
      { type: 'object', additionalProperties: { type: 'string', pattern: re } },
    ],
    [
      'a nested builder',
      { type: 'object', properties: { id: s.string.pattern('^(a+)+$') } },
    ],
  ]
  for (const [label, schema] of presence) {
    it(`a regex keyword ${label}`, () => {
      expect(() => defineAtom('withRegex', schema, s.any, body)).toThrow(
        /uses a regex/
      )
    })
  }

  const notJson: Array<[string, unknown, RegExp]> = [
    [
      'a RegExp in a data-free spot',
      { type: 'string', minLength: /x/ },
      /RegExp/,
    ],
    [
      'a class instance',
      { type: 'string', 'x-note': new (class Thing {})() },
      /Thing/,
    ],
    [
      'an accessor',
      Object.defineProperty({ type: 'string' }, 'maxLength', {
        get: () => 3,
        enumerable: true,
      }),
      /accessor/,
    ],
    ['a function', { type: 'string', 'x-note': () => 1 }, /function/],
  ]
  for (const [label, schema, why] of notJson) {
    it(`a non-JSON value is refused, not converted: ${label}`, () => {
      expect(() => defineAtom('notJson', schema, s.any, body)).toThrow(why)
    })
  }

  it('a cyclic schema is refused', () => {
    const cyclic: any = { type: 'object', properties: {} }
    cyclic.properties.self = cyclic
    expect(() => defineAtom('loopy', cyclic, s.any, body)).toThrow(/is cyclic/)
  })

  // 0.15: a keyword the VM's check does not ENFORCE is refused. Before, such a schema was
  // admitted and the constraint was simply never checked (by the schema library or by the
  // VM's own check): `allOf: [{ required: ['id'] }]` declared a requirement nothing held.
  describe('a keyword the VM does not check', () => {
    const UNCHECKED: Array<[string, unknown]> = [
      ['allOf', { allOf: [{ type: 'object', required: ['id'] }] }],
      ['not', { type: 'string', not: { enum: ['admin'] } }],
      ['if/then', { if: { type: 'string' }, then: { minLength: 1 } }],
      ['$ref', { $ref: '#/$defs/id' }],
      ['$defs', { $defs: { id: { type: 'string' } }, type: 'object' }],
      ['uniqueItems', { type: 'array', uniqueItems: true }],
      ['contains', { type: 'array', contains: { type: 'number' } }],
      ['propertyNames', { type: 'object', propertyNames: { maxLength: 3 } }],
      ['prefixItems', { type: 'array', prefixItems: [{ type: 'number' }] }],
      [
        'dependentRequired',
        { type: 'object', dependentRequired: { a: ['b'] } },
      ],
      [
        'dependencies',
        { type: 'object', dependencies: { a: { required: ['b'] } } },
      ],
      [
        'nested, under properties',
        {
          type: 'object',
          properties: { a: { type: 'array', uniqueItems: true } },
        },
      ],
      [
        'nested, under anyOf',
        { anyOf: [{ type: 'string' }, { not: { type: 'null' } }] },
      ],
      ['a misspelling', { type: 'string', maxlength: 5 }],
    ]
    for (const [label, schema] of UNCHECKED) {
      it(`is refused as an input schema: ${label}`, () => {
        expect(() => defineAtom('unchecked', schema, s.any, body)).toThrow(
          /declares an input schema that uses '[^']+', a keyword the VM does not check/
        )
      })
      it(`is refused as an output schema: ${label}`, () => {
        expect(() =>
          defineAtom('unchecked', s.object({}), schema, body, {
            effects: 'pure',
          })
        ).toThrow(
          /declares an output schema that uses '[^']+', a keyword the VM does not check/
        )
      })
    }

    it("'$predicate' is refused, and told why", () => {
      expect(() =>
        defineAtom(
          'withPredicate',
          { type: 'string', $predicate: '(v) => v.length > 2' },
          s.any,
          body
        )
      ).toThrow(/uses '\$predicate': the VM's check does not run predicates/)
    })

    it('annotations, extensions and every checked keyword are admitted', () => {
      const schema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: 'thing',
        $comment: 'a note',
        title: 'Thing',
        description: 'a thing',
        default: { n: 1 },
        examples: [{ n: 2 }],
        deprecated: false,
        readOnly: false,
        writeOnly: false,
        'x-owner': 'someone',
        type: 'object',
        properties: {
          n: {
            type: 'integer',
            minimum: 0,
            maximum: 9,
            exclusiveMinimum: -1,
            exclusiveMaximum: 10,
            multipleOf: 1,
          },
          s: { type: 'string', minLength: 0, maxLength: 9, format: 'email' },
          xs: {
            type: 'array',
            items: { type: 'number' },
            minItems: 0,
            maxItems: 9,
          },
          e: { enum: ['a', 'b'] },
          c: { const: 1 },
          u: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          o: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        },
        required: ['n'],
        additionalProperties: false,
        minProperties: 1,
        maxProperties: 9,
      }
      expect(() => defineAtom('everything', schema, schema, body)).not.toThrow()
    })

    it('a NAME under properties is not a keyword, whatever it is called', () => {
      const schema = {
        type: 'object',
        properties: {
          allOf: { type: 'string' },
          not: { type: 'string' },
          $ref: { type: 'string' },
        },
      }
      expect(() =>
        defineAtom('namedLikeKeywords', schema, s.any, body)
      ).not.toThrow()
    })
  })

  it('a PROPERTY named pattern is not the keyword', () => {
    const schema = {
      type: 'object',
      properties: { pattern: { type: 'string' }, patternProperties: {} },
      default: { pattern: 'not a schema' },
    }
    expect(() =>
      defineAtom('fieldNamedPattern', schema, s.any, body)
    ).not.toThrow()
  })

  it('every core and battery IO atom passes (apparatus: the rule is not vacuous)', () => {
    const all: Record<string, AtomDef> = {
      ...(coreAtoms as Record<string, AtomDef>),
      ...(batteryAtoms as Record<string, AtomDef>),
    }
    const io = Object.values(all).filter((a) => a.effects === 'io')
    expect(io.length).toBeGreaterThan(20)
    for (const a of io) expect(a.inputSchema).toBeDefined()
  })
})

describe('the admitted copy is the only schema a call is validated against (review 7)', () => {
  it('changing atom.inputSchema after definition changes nothing', async () => {
    let received: any
    const probe = defineAtom(
      'probe',
      s.object({ x: s.string }),
      s.any,
      async (input: any) => {
        received = input.x
        return { ok: true }
      }
    )
    // the host (or anything holding the atom) swaps in a schema with a catastrophic pattern
    ;(probe as any).inputSchema = {
      type: 'object',
      properties: { x: { type: 'string', pattern: '^(a+)+$' } },
    }
    const r = await new AgentVM({ probe }).run(
      transpile(`function f() { return probe({ x: 'aaaab' }) }`, {
        atoms: { probe },
      } as any).ast,
      {},
      { fuel: 1000 }
    )
    expect(r.error).toBeUndefined()
    expect(received).toBe('aaaab')
  })

  it('an atom tagged io AFTER definition is admitted at its first call, and refused if it cannot be', async () => {
    let calls = 0
    const late = defineAtom(
      'late',
      undefined,
      s.any,
      async () => {
        calls++
        return { ok: true }
      },
      { effects: 'pure' }
    )
    ;(late as any).effects = 'io'
    const r = await new AgentVM({ late }).run(
      transpile(`function f() { return late({}) }`, {
        atoms: { late },
      } as any).ast,
      {},
      { fuel: 1000 }
    )
    expect(r.error?.message).toMatch(/declares no input schema/)
    expect(calls).toBe(0)
  })
})

describe('output schemas, and format uri, are admitted like input schemas (0.14.4 security review)', () => {
  // M2: a capability's return can carry guest-chosen strings (a store returns what was stored),
  // and a pure atom's return is computed from guest input, so the output check ran `pattern` on
  // the host's engine over guest strings. H9: `format: 'uri'` is the host's URL parser,
  // superlinear in the string on Node, which the boundary cannot charge.
  it('an output schema with a pattern is refused, on an io atom and on a pure one', () => {
    for (const effects of ['io', 'pure'] as const)
      expect(() =>
        defineAtom(
          `outPattern_${effects}`,
          s.object({}),
          s.object({ id: s.string.pattern('^(a+)+$') }),
          body,
          { effects }
        )
      ).toThrow(/declares an output schema that uses a regex/)
  })

  it("format 'uri' (s.url) is refused in an input or an output schema", () => {
    expect(() =>
      defineAtom('inUri', s.object({ url: s.url }), s.any, body)
    ).toThrow(/declares an input schema that uses format 'uri'/)
    expect(() =>
      defineAtom('outUri', s.object({}), s.object({ url: s.url }), body)
    ).toThrow(/declares an output schema that uses format 'uri'/)
  })

  it('a return is validated against the admitted output copy, not atom.outputSchema', async () => {
    for (const effects of ['io', 'pure'] as const) {
      const give = defineAtom(
        `give_${effects}`,
        s.object({}),
        s.object({ n: s.number }),
        async () => ({ n: 'not a number' }),
        { effects }
      )
      ;(give as any).outputSchema = s.any // a later swap changes nothing
      const r = await new AgentVM({ give }).run(
        transpile(`function f() { return give({}) }`, {
          atoms: { give },
        } as any).ast,
        {},
        { fuel: 1000 }
      )
      expect(String(r.error?.message)).toMatch(/Output validation failed/)
    }
  })

  it('an atom tagged io after definition is held to it too: a pure atom with no regex passes', async () => {
    const late = defineAtom(
      'lateOut',
      s.object({}),
      s.object({ n: s.number }),
      async () => ({ n: 1 }),
      { effects: 'pure' }
    )
    ;(late as any).effects = 'io'
    const r = await new AgentVM({ lateOut: late }).run(
      transpile(
        `function f() { const r = lateOut({})
 return { r } }`,
        {
          atoms: { lateOut: late },
        } as any
      ).ast,
      {},
      { fuel: 1000 }
    )
    expect(r.result).toEqual({ r: { n: 1 } })
  })
})

describe("a pure custom atom's input schema (0.14.5 pre-release review)", () => {
  // Every custom atom's input crosses as a checked copy whatever its tag, so a pure one's schema
  // is screened too, and the refusal said it "is an IO atom", which it is not.
  it('is screened, and the refusal does not call it an IO atom', () => {
    let message = ''
    try {
      defineAtom(
        'purePattern',
        s.object({ code: s.string.pattern('^[a-z]+$') }),
        s.any,
        async () => 1,
        { effects: 'pure' }
      )
    } catch (e: any) {
      message = e.message
    }
    expect(message).toMatch(/Atom 'purePattern' declares an input schema that/)
    expect(message).not.toMatch(/IO atom/)
  })
})
