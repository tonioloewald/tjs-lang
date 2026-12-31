/**
 * EVERY JSON-Schema renderer of a type accepts exactly what the matching RUNTIME CHECK accepts.
 *
 * A type is rendered as JSON Schema in several places: `typeDescriptorToJSONSchema` (behind
 * `functionMetaToJSONSchema`), the AJS emitter's input and result contracts (`emitters/ast.ts`,
 * which the VM validates arguments and results against), `getToolDefinitions` (an agent's
 * parameters for an LLM, judged against the VM with JSON probes), a `Type`'s `.toJSONSchema()` in
 * emitted code, and `Union`/`Enum`'s `.toJSONSchema()` (the runtime in `src/types/Type.ts` and the
 * inline stubs in emitted code). They drifted (0.14.2 review, blast-radius minor): #4639 dropped an
 * `undefined` union member in `json-schema.ts` but kept the BARE `{ enum }` there, which
 * tosijs-schema skips for an undefined value, so `functionMetaToJSONSchema` for
 * `opts: { unit: 'C' | 'F' }` accepted `{ unit: undefined }`, which the function refuses. The AJS
 * emitter had typed its enum for exactly that reason two releases earlier (#4100), and `Union`
 * and `Enum` had the bare form too.
 *
 * So the corpus below runs through every renderer, and through the runtime check that renderer
 * describes, and the two must agree on every probe: each member, values outside the set, `null`,
 * `undefined` (a key that is present and holds `undefined`), and a MISSING key. The judge is
 * tosijs-schema's `validate` (what `tjs-lang/schema` and the VM run).
 *
 * The oracle for the TJS renderers is the emitted function or type. The AJS contracts are held to
 * the SAME oracle as TJS: one source means one set on both paths (`inference.ts` is shared), and
 * the VM is checked on both entries, `tjs-lang/vm` and `tjs-lang/vm-ast`, with ASTs built by
 * `transpile()` (CLAUDE.md, "VM test rows are built from transpile() output").
 *
 * The `null` EXAMPLE is deliberately absent: an AJS `x = null` means "anything, defaulting to
 * null", a documented dialect difference (`nullMeansAny` in `json-schema.ts`). Excess object keys
 * are not probed either: a TJS object example tolerates them at run time and every renderer closes
 * the object (`additionalProperties: false`), a separate, older divergence.
 */
import { describe, it, expect } from 'bun:test'
import { tjs, getToolDefinitions as mainToolDefinitions } from './index'
import { transpile, getToolDefinitions as langToolDefinitions } from './core'
import {
  functionMetaToJSONSchema,
  typeDescriptorToJSONSchema,
  literalSetBranches,
  literalSetSchema,
  LITERAL_SET_SCHEMA_SOURCE,
} from './json-schema'
import { isMonadicError } from './runtime'
import { validate } from '../schema'
import { AgentVM as AstVM } from '../vm/ast'
import { AgentVM as SourceVM } from '../vm/index'
import { Union, Enum } from '../types/Type'

/** Emitted code alone: the inline runtime is what ships (docs/type-identity.md). */
function load(source: string, name: string) {
  const { code } = tjs(source, { filename: 'd.tjs' })
  const saved = (globalThis as any).__tjs
  delete (globalThis as any).__tjs
  try {
    return new Function(`${code}\nreturn ${name}`)()
  } finally {
    ;(globalThis as any).__tjs = saved
  }
}

const MISSING = Symbol('missing')
type Probe = unknown

const label = (v: Probe) =>
  v === MISSING
    ? 'missing'
    : v === undefined
    ? 'undefined'
    : typeof v === 'string'
    ? `'${v}'`
    : String(v)

/** [spelling, members, values outside it] — `null` and `undefined` are probed for every row. */
const CORPUS: [string, unknown[], unknown[]][] = [
  // plain closed sets
  ["'C' | 'F'", ['C', 'F'], ['K', '', 1]],
  ['1 | 2 | 3', [1, 2, 3], [4, 1.5, '1']],
  ['1.5 | 2.5', [1.5, 2.5], [2, 3.5, '1.5']],
  ['true | false', [true, false], [0, 'true']],
  ['+0 | +1', [0, 1], [2, -1, '0']],
  // a nullable set, in every position
  ["'C' | 'F' | undefined", ['C', 'F'], ['K', 1]],
  ["undefined | 'C' | 'F'", ['C', 'F'], ['K', 1]],
  ["'C' | 'F' | null", ['C', 'F'], ['K', 1]],
  ["null | 'C' | 'F'", ['C', 'F'], ['K', 1]],
  ["'C' | 'F' | null | undefined", ['C', 'F'], ['K', 1]],
  ['1 | 2 | undefined', [1, 2], [3, '1']],
  ['1 | 2 | null', [1, 2], [3, '1']],
  ['true | false | undefined', [true, false], [0, 'true']],
  ['+0 | +1 | undefined', [0, 1], [2, '0']],
  // one literal is its type (`'C' | undefined` is a string or undefined)
  ["'C' | undefined", ['C', 'K'], [1]],
  ["'C' | null", ['C', 'K'], [1]],
  // unions of types, for contrast
  ["'' | undefined", ['', 'K'], [1]],
  ['0 | null', [0, 7], [1.5, '0']],
  ["'' | 0", ['', 'K', 0, 7], [true, 1.5]],
  ["'' | 0 | undefined", ['', 7], [true]],
  ["'' | null | undefined", ['', 'K'], [1]],
]

/** Probes for one row: members, outsiders, null, undefined, and (where a key exists) missing. */
const probes = (members: unknown[], outside: unknown[], keyed: boolean) => [
  ...members,
  ...outside,
  null,
  undefined,
  ...(keyed ? [MISSING] : []),
]

/** One verdict line per probe, so a failure names every disagreeing value at once. */
function verdicts(
  ps: Probe[],
  oracle: (v: Probe) => boolean,
  judged: (v: Probe) => boolean
) {
  const got: string[] = []
  const want: string[] = []
  for (const v of ps) {
    want.push(`${label(v)}: ${oracle(v) ? 'accepted' : 'refused'}`)
    got.push(`${label(v)}: ${judged(v) ? 'accepted' : 'refused'}`)
  }
  return { got, want }
}

/** The TJS oracles: a parameter, and an object member of one. */
function tjsParam(sp: string) {
  const f = load(`function f(x: ${sp}) { return x }`, 'f')
  return {
    f,
    accepts: (v: Probe) => !isMonadicError(v === MISSING ? f() : f(v)),
  }
}
function tjsMember(sp: string) {
  const f = load(`function f(r: { k: ${sp} }) { return r }`, 'f')
  return {
    f,
    accepts: (v: Probe) => !isMonadicError(f(v === MISSING ? {} : { k: v })),
  }
}
const keyed = (v: Probe, k: string) => (v === MISSING ? {} : { [k]: v })

describe('functionMetaToJSONSchema accepts what the function accepts', () => {
  for (const [sp, members, outside] of CORPUS) {
    it(`a parameter: ${sp}`, () => {
      const { f, accepts } = tjsParam(sp)
      const input = functionMetaToJSONSchema(f.__tjs).input
      const { got, want } = verdicts(
        probes(members, outside, true),
        accepts,
        (v) => validate(keyed(v, 'x'), input)
      )
      expect(got).toEqual(want)
    })
    it(`an object member: ${sp}`, () => {
      const { f, accepts } = tjsMember(sp)
      const input = functionMetaToJSONSchema(f.__tjs).input
      const { got, want } = verdicts(
        probes(members, outside, true),
        accepts,
        (v) => validate({ r: keyed(v, 'k') }, input)
      )
      expect(got).toEqual(want)
    })
  }
})

describe("a Type's toJSONSchema accepts what the Type accepts (emitted code)", () => {
  for (const [sp, members, outside] of CORPUS) {
    it(`Type T = ${sp}`, () => {
      const T = load(`Type T = ${sp}\nconst __s = () => T.toJSONSchema()`, 'T')
      const schema = T.toJSONSchema()
      const { got, want } = verdicts(
        probes(members, outside, false),
        (v) => T.check(v) === true,
        (v) => validate(v, schema)
      )
      expect(got).toEqual(want)
    })
    it(`an example member: ${sp}`, () => {
      const T = load(
        `Type T { example: { k: ${sp} } }\nconst __s = () => T.toJSONSchema()`,
        'T'
      )
      const schema = T.toJSONSchema()
      const { got, want } = verdicts(
        probes(members, outside, true),
        (v) => T.check(keyed(v, 'k')) === true,
        (v) => validate(keyed(v, 'k'), schema)
      )
      expect(got).toEqual(want)
    })
  }
})

describe('an AJS contract accepts what the same TJS signature accepts', () => {
  const vms: [string, any][] = [
    ['tjs-lang/vm-ast', new AstVM()],
    ['tjs-lang/vm', new SourceVM()],
  ]
  const accepted = async (vm: any, ast: any, args: unknown) => {
    const r = await vm.run(ast, args, { fuel: 1000 })
    return r.error === undefined
  }
  for (const [sp, members, outside] of CORPUS) {
    const ps = probes(members, outside, true)
    it(`an input: ${sp}`, async () => {
      const { accepts } = tjsParam(sp)
      const { ast } = transpile(`function f({ x: ${sp} }) { return { x } }`)
      for (const [name, vm] of vms) {
        const got: string[] = []
        const want: string[] = []
        for (const v of ps) {
          const args = keyed(v, 'x')
          // apparatus: the VM's verdict IS the contract's (it validates against it)
          expect(await accepted(vm, ast, args)).toBe(
            validate(args, ast.inputSchema)
          )
          want.push(
            `${name} ${label(v)}: ${accepts(v) ? 'accepted' : 'refused'}`
          )
          got.push(
            `${name} ${label(v)}: ${
              (await accepted(vm, ast, args)) ? 'accepted' : 'refused'
            }`
          )
        }
        expect(got).toEqual(want)
      }
    })
    it(`an object member of an input: ${sp}`, async () => {
      const { accepts } = tjsMember(sp)
      const { ast } = transpile(
        `function f({ r: { k: ${sp} } }) { return { r } }`
      )
      for (const [name, vm] of vms) {
        const got: string[] = []
        const want: string[] = []
        for (const v of ps) {
          want.push(
            `${name} ${label(v)}: ${accepts(v) ? 'accepted' : 'refused'}`
          )
          got.push(
            `${name} ${label(v)}: ${
              (await accepted(vm, ast, { r: keyed(v, 'k') }))
                ? 'accepted'
                : 'refused'
            }`
          )
        }
        expect(got).toEqual(want)
      }
    })
    it(`a member of the declared result: ${sp}`, async () => {
      const { accepts } = tjsMember(sp)
      const returns = transpile(
        `function f({ v }): { k: ${sp} } { return { k: v } }`
      ).ast
      const empty = transpile(`function f(): { k: ${sp} } { return {} }`).ast
      for (const [name, vm] of vms) {
        const got: string[] = []
        const want: string[] = []
        for (const v of ps) {
          const ok =
            v === MISSING
              ? await accepted(vm, empty, {})
              : await accepted(vm, returns, { v })
          want.push(
            `${name} ${label(v)}: ${accepts(v) ? 'accepted' : 'refused'}`
          )
          got.push(`${name} ${label(v)}: ${ok ? 'accepted' : 'refused'}`)
        }
        expect(got).toEqual(want)
      }
    })
  }
})

/** Value sets, for the declarations whose members are values: Union and Enum. */
const SETS: [string, unknown[], unknown[]][] = [
  ["'C' | 'F'", ['C', 'F'], ['K', 1]],
  ["'C' | 'F' | undefined", ['C', 'F', undefined], ['K', 1]],
  ["'C' | 'F' | null", ['C', 'F', null], ['K', 1]],
  ['1 | 2 | 3', [1, 2, 3], [4, '1']],
  ['true | false', [true, false], [0, 'true']],
  ["'C' | 1", ['C', 1], ['K', 2, '1']],
]

describe('a Union accepts in its schema what it accepts when checked', () => {
  for (const [sp, members, outside] of SETS) {
    const ps = [
      ...members.filter((m) => m != null),
      ...outside,
      null,
      undefined,
    ]
    it(`Union U 'u' { ${sp} } (emitted)`, () => {
      const U = load(
        `Union U 'u' { ${sp} }\nconst __s = () => U.toJSONSchema()`,
        'U'
      )
      const schema = U.toJSONSchema()
      const { got, want } = verdicts(
        ps,
        (v) => U.check(v) === true,
        (v) => validate(v, schema)
      )
      expect(got).toEqual(want)
    })
    it(`Union('u', [${sp}]) (runtime)`, () => {
      const U = Union('u', members)
      const schema = U.toJSONSchema()
      const { got, want } = verdicts(
        ps,
        (v) => U.check(v) === true,
        (v) => validate(v, schema)
      )
      expect(got).toEqual(want)
    })
  }
  it('a Union with a Type member', () => {
    const U = Union('u', ['C', 'F', Union('n', [1, 2])])
    const schema = U.toJSONSchema()
    const { got, want } = verdicts(
      ['C', 'F', 1, 2, 'K', 3, null, undefined],
      (v) => U.check(v) === true,
      (v) => validate(v, schema)
    )
    expect(got).toEqual(want)
  })
})

describe('an Enum accepts in its schema what it accepts when checked', () => {
  const rows: [string, Record<string, string | number>][] = [
    ['strings', { A: 'C', B: 'F' }],
    ['numbers', { A: 1, B: 2 }],
    ['mixed', { A: 'C', B: 2 }],
  ]
  for (const [what, members] of rows) {
    const ps = [...Object.values(members), 'K', 7, '1', null, undefined]
    it(`${what} (emitted)`, () => {
      const body = Object.entries(members)
        .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
        .join('\n  ')
      const E = load(
        `Enum E 'e' {\n  ${body}\n}\nconst __s = () => E.toJSONSchema()`,
        'E'
      )
      const schema = E.toJSONSchema()
      const { got, want } = verdicts(
        ps,
        (v) => E.check(v) === true,
        (v) => validate(v, schema)
      )
      expect(got).toEqual(want)
    })
    it(`${what} (runtime)`, () => {
      const E = Enum('e', members)
      const schema = E.toJSONSchema()
      const { got, want } = verdicts(
        ps,
        (v) => E.check(v) === true,
        (v) => validate(v, schema)
      )
      expect(got).toEqual(want)
    })
  }
})

describe("an agent's tool definition accepts, as JSON, what its contract accepts", () => {
  // `getToolDefinitions` (both twins: `tjs-lang` and `tjs-lang/lang`) hands an LLM the schema of
  // an agent's parameters, and the VM then holds the call to the agent's contract. An LLM's call
  // is JSON, so the probes are JSON: no `undefined`, and a missing key. The `tjs-lang/lang` twin
  // had its own partial renderer, which said `{}` for an integer or a literal set, and both
  // listed an optional parameter as required.
  const vm = new AstVM()
  for (const [sp, members, outside] of CORPUS)
    it(sp, async () => {
      const agent = transpile(`function f({ x: ${sp} }) { return { x } }`)
      const twins: [string, any][] = [
        ['tjs-lang', mainToolDefinitions({ f: agent })[0].function.parameters],
        [
          'tjs-lang/lang',
          langToolDefinitions({ f: agent })[0].function.parameters,
        ],
      ]
      const got: string[] = []
      const want: string[] = []
      for (const v of [...members, ...outside, null, MISSING]) {
        const args = keyed(v, 'x')
        const ran =
          (await vm.run(agent.ast, args, { fuel: 1000 })).error === undefined
        for (const [twin, params] of twins) {
          want.push(`${twin} ${label(v)}: ${ran ? 'accepted' : 'refused'}`)
          got.push(
            `${twin} ${label(v)}: ${
              validate(args, params) ? 'accepted' : 'refused'
            }`
          )
        }
      }
      expect(got).toEqual(want)
    })
})

describe('the inline runtime renders a closed set as the shared function does', () => {
  // Emitted code cannot import, so it carries `__setjs` as text (LITERAL_SET_SCHEMA_SOURCE).
  // Two artefacts, kept honest by running both over one corpus (the unwrap-boxed.ts pattern).
  const inline = new Function(`${LITERAL_SET_SCHEMA_SOURCE}\nreturn __setjs`)()
  const sets: unknown[][] = [
    ['C'],
    ['C', 'F'],
    [1, 2, 3],
    [1.5, 2.5],
    [true, false],
    [0, 1],
    ['C', 1],
    ['C', null],
    ['C', undefined],
    [null],
    [1n, 2n],
    ['C', 1, true, null],
    [],
  ]
  for (const vs of sets)
    it(`[${vs.map((v) => label(v)).join(', ')}]`, () => {
      expect(inline(vs)).toEqual(literalSetSchema(vs))
      expect(inline(vs, true)).toEqual(literalSetBranches(vs))
    })
})

describe('the AJS emitter and typeDescriptorToJSONSchema are one renderer', () => {
  // The same descriptor renders to the same schema on both paths, except where AJS refuses
  // (which throws at transpile time, with the remedy) or reads `null` as "anything".
  it('for every corpus row, the AJS input contract is what JSON Schema says', () => {
    for (const [sp] of CORPUS) {
      const { f } = tjsParam(sp)
      const { ast } = transpile(`function f({ x: ${sp} }) { return { x } }`)
      expect({ sp, schema: ast.inputSchema.properties.x }).toEqual({
        sp,
        schema: typeDescriptorToJSONSchema(f.__tjs.params.x.type),
      })
    }
  })
})

describe('the published schemas add exactly one keyword to standard JSON Schema', () => {
  // A `T | undefined` member renders tosijs-schema's undefined branch, `x-tjs-undefined`. A
  // validator in a strict mode refuses an unknown keyword (Ajv 8's default: "strict mode:
  // unknown keyword"), so the docs tell its users to register THIS one keyword. If another
  // non-standard keyword appears, that advice is incomplete and this fails. (An Ajv 8 compile row
  // needs `ajv@8` as a devDependency; until then this pins what the docs promise.)
  const STANDARD = new Set([
    'type',
    'enum',
    'const',
    'anyOf',
    'oneOf',
    'allOf',
    'not',
    'properties',
    'required',
    'additionalProperties',
    'items',
    'minimum',
    'maximum',
    'pattern',
    'format',
    'minItems',
    'maxItems',
    'minLength',
    'maxLength',
    '$schema',
    '$id',
    '$ref',
    '$defs',
    'description',
    'title',
    'default',
    'examples',
    '$predicate',
  ])
  const keywords = (schema: unknown, out = new Set<string>()): Set<string> => {
    if (Array.isArray(schema)) for (const s of schema) keywords(s, out)
    else if (schema && typeof schema === 'object')
      for (const [k, v] of Object.entries(schema)) {
        out.add(k)
        if (k === 'properties' || k === '$defs')
          for (const sub of Object.values(v as object)) keywords(sub, out)
        else if (
          k !== 'enum' &&
          k !== 'const' &&
          k !== 'default' &&
          k !== 'examples'
        )
          keywords(v, out)
      }
    return out
  }
  it('across functionMetaToJSONSchema, a Type and the AJS contract, over the corpus', () => {
    const seen = new Set<string>()
    for (const [sp] of CORPUS) {
      for (const make of [tjsParam, tjsMember])
        keywords(functionMetaToJSONSchema(make(sp).f.__tjs).input, seen)
      keywords(
        load(
          `Type T = ${sp}\nconst __s = () => T.toJSONSchema()`,
          'T'
        ).toJSONSchema(),
        seen
      )
      keywords(
        transpile(`function f({ x: ${sp} }) { return { x } }`).ast.inputSchema,
        seen
      )
    }
    const extra = [...seen].filter((k) => !STANDARD.has(k)).sort()
    expect(extra).toEqual(['x-tjs-undefined'])
  })
})

// A member here, like a parameter with a default, may be LEFT OUT. The function also takes one that is there
// and holds `undefined`, and neither schema says that.
describe('a record that is a default fills in what is left out, and its schema says so (#3827)', () => {
  const ROWS: [string, Record<string, unknown>[]][] = [
    [
      '{ notify: false, times: 3 }',
      [
        {},
        { notify: true },
        { times: 1 },
        { notify: 'x' },
        { times: 1.5 },
        { notify: null },
      ],
    ],
    [
      "{ at: { hour: 9, zone: 'UTC' }, on: true }",
      [
        {},
        { at: {} },
        { at: { hour: 1 } },
        { at: { zone: 'EET' }, on: false },
        { at: { hour: 'x' } },
        { at: 3 },
        { at: null },
      ],
    ],
    ['{ tags: [{ id: 1 }] }', [{}, { tags: [] }, { tags: [{}] }]],
  ]
  for (const [example, calls] of ROWS)
    it(example, () => {
      const f = load(`function f(o = ${example}) { return o }`, 'f')
      const { input } = functionMetaToJSONSchema(f.__tjs)
      const said = calls.map((o) => [JSON.stringify(o), validate({ o }, input)])
      const done = calls.map((o) => [JSON.stringify(o), !isMonadicError(f(o))])
      expect(said).toEqual(done)
      expect(done.some(([, taken]) => !taken)).toBe(true)
    })

  it('one that must be given still needs its members', () => {
    const f = load('function f(o: { notify: false }) { return o }', 'f')
    const { input } = functionMetaToJSONSchema(f.__tjs)
    expect(validate({ o: {} }, input)).toBe(false)
    expect(isMonadicError(f({}))).toBe(true)
  })
})

describe('a Type with a predicate has a schema of its example (#3827)', () => {
  const T = load(
    `Type T {
  example: { n: 2, name: 'x' }
  predicate(v) { return v.n % 2 == 0 }
}
const uses = () => T.toJSONSchema()`,
    'T'
  )
  it('which refuses another shape, and leaves the rule to check()', () => {
    const probes = [
      { n: 2, name: 'x' },
      { n: 3, name: 'x' },
      { n: 'x', name: 'x' },
      { n: 2 },
      3,
    ]
    expect(probes.map((v) => validate(v, T.toJSONSchema()))).toEqual([
      true,
      true,
      false,
      false,
      false,
    ])
    expect(probes.map((v) => T.check(v))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ])
  })

  it('and strip() strips to it, as it does for one without', () => {
    expect(T.strip({ n: 2, name: 'x', extra: 1 })).toEqual({ n: 2, name: 'x' })
  })

  it('one with a predicate and no example says nothing about its shape', () => {
    const bare = load(
      `Type Bare { predicate(v) { return v != null } }
const uses = () => Bare.toJSONSchema()`,
      'Bare'
    )
    expect(bare.toJSONSchema()).toEqual({})
    expect(bare.strip({ a: 1 })).toEqual({ a: 1 })
  })
})

/**
 * `strip` leaves out the fields an example doesn't name, however the example is written, and nothing else. It
 * copied the keys of whatever the example had become: `{}` for a union or `any`, `{ 0: 'a' }` for a list. A type with
 * a predicate was safe from that until 0.14.16's own fix of its schema.
 */
describe("strip() takes what a type's example does not name, and nothing else", () => {
  const whole = { a: 1, x: 2 }
  const one = { a: 1 }
  /** the example, a value, and what it becomes */
  const ROWS: Array<[string, unknown, unknown]> = [
    ['{ a: 1 }', whole, one],
    [
      "{ a: 1, b: { c: '' } }",
      { ...whole, b: { c: 'c', deep: 1 } },
      { a: 1, b: { c: 'c', deep: 1 } },
    ],
    ['{ a: 1 } | null', whole, one],
    ['{ a: 1 } | null', null, null],
    ['{ a: 1 } | undefined', whole, one],
    ["{ a: 1 } | { b: '' }", whole, one],
    ["{ a: 1 } | { a: 1, x: 1 } | { b: '' }", { ...whole, y: 3 }, whole],
    ["{ a: 1 } | ''", whole, one],
    ["{ a: 1 } | ''", 'text', 'text'],
    [
      "{ kind: 'a', a: 1 } | { kind: 'b', b: 1 }",
      { kind: 'b', b: 1, x: 1 },
      { kind: 'b', b: 1 },
    ],
    ["['']", ['a', 'b'], ['a', 'b']],
    ['[{ a: 1 }]', [whole, one], [one, one]],
    ['[Item]', [whole], [one]],
    ['[]', [whole], [whole]],
    ['any', whole, whole],
    ['object', whole, whole],
    ['{ a: 1 } | any', whole, whole],
    ['{}', whole, whole],
    ['Item', whole, one],
    ['Item | null', whole, one],
    ['Named', { name: 'x', admin: true }, { name: 'x' }],
    ['Again', { name: 'x', admin: true }, { name: 'x' }],
    ['Checked', whole, one],
    ['Tree', { kids: [], x: 1 }, { kids: [] }],
    ["''", 'text', 'text'],
    ['3', 4, 4],
    ["'a' | 'b'", 'a', 'a'],
  ]
  for (const predicate of ['', '\n  predicate(v) { return v !== 0 }'])
    for (const [example, value, out] of ROWS)
      it(`${example}${predicate && ', with a predicate'}: ${JSON.stringify(
        value
      )}`, () => {
        const T = load(
          `Type T {
  example: ${example}${predicate}
}
Type Item { example: { a: 1 } }
Type Named { example: { name: '' } }
Type Again { example: Named }
Type Checked {
  example: Item
  predicate(v) { return v.a > 0 }
}
Type Tree { example: { kids: [Tree] } }
const uses = () => [T.toJSONSchema(), T.strip(1)]`,
          'T'
        )
        expect(T.check(value)).toBe(true)
        const given = structuredClone(value)
        expect(T.strip(value)).toEqual(out)
        expect(value).toEqual(given)
        // what it gives is still one
        expect(T.check(T.strip(value))).toBe(true)
      })
  it('nor does it make an object of a list', () => {
    const T = load(
      'Type T { example: { a: 1 } }\nconst uses = () => T.strip(1)',
      'T'
    )
    expect(T.strip([1, 2])).toEqual([1, 2])
  })
  it('nor leaves a field in for a name declared the short way', () => {
    const T = load(
      `Type User = { name: '', email: '' }
Type T = User
const uses = () => T.strip(1)`,
      'T'
    )
    const sent = { name: 'Ada', email: 'a@b', isAdmin: true }
    expect(T.strip(sent)).toEqual({ name: 'Ada', email: 'a@b' })
  })
})
