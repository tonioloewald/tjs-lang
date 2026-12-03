/**
 * A literal union stays a CLOSED SET when it is also nullable (#4639).
 *
 * `'C' | 'F'` accepts only `'C'` and `'F'` (TJS-SYNTAX.md, "Literal unions"). Adding
 * `| undefined` turned it into "any string or undefined", so `f('K')` passed: the nullish
 * member made the union MIXED, and a mixed union is read as a union of its members' TYPES
 * (#4112), which widened every literal. It failed OPEN, in plain functions, object members and
 * polymorphic constructors. `| null` kept the set only when `null` came LAST (`null | 'C' | 'F'`
 * widened). A `Type` example already read all of these as the set plus the nullish member
 * (`markExampleKinds`), so the two paths disagreed about one source.
 *
 * The rule, on every path: the nullish members (`null`, `undefined`) leave the union, the rest
 * is judged as if they were not there, and they are added back. So `'C' | 'F' | undefined` is
 * "C, F, or absent". A union with ONE literal is unchanged — `'C' | undefined` is a string or
 * undefined, as `0 | null` is an integer or null (the docs' rule: a set needs a union to say
 * something its type does not).
 *
 * `| undefined` admits `undefined` and NOT `null`; `| null` admits `null` and NOT `undefined`.
 * That is what every other union already meant in a type position (`'' | undefined` and
 * `0 | null` in a parameter, and every `Type` example), and the `.d.ts` says the same. `==`
 * equating them is a rule about COMPARISON, not about which values a type admits.
 *
 * Both runtime modes (the emitted inline stub alone, and a full runtime installed).
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'
import { transpile } from './core'
import { createRuntime, isMonadicError } from './runtime'
import { generateDTS } from './emitters/dts'
import { functionMetaToJSONSchema } from './json-schema'
import { lint } from './linter'
import { AgentVM } from '../vm/ast'

function load(source: string, name: string, withRuntime: boolean) {
  const { code } = tjs(source, { filename: 'n.tjs' })
  const saved = (globalThis as any).__tjs
  if (withRuntime) (globalThis as any).__tjs = createRuntime()
  else delete (globalThis as any).__tjs
  try {
    return new Function(`${code}\nreturn ${name}`)()
  } finally {
    ;(globalThis as any).__tjs = saved
  }
}

const NO = Symbol('refused')

/** Every place a type example is read, as `(spelling) => (value) => result | NO`. */
const SITES: Record<
  string,
  (sp: string, withRuntime: boolean) => (v: unknown) => unknown
> = {
  'a function parameter': (sp, rt) => {
    const f = load(`function f(unit: ${sp}) { return unit }`, 'f', rt)
    return (v) => (isMonadicError(f(v)) ? NO : v)
  },
  'an object member of a parameter': (sp, rt) => {
    const f = load(`function f(r: { unit: ${sp} }) { return r }`, 'f', rt)
    return (v) => (isMonadicError(f({ unit: v })) ? NO : v)
  },
  'a Type example member': (sp, rt) => {
    const T = load(`Type T { example: { unit: ${sp} } }`, 'T', rt)
    return (v) => (T.check({ unit: v }) ? v : NO)
  },
  'a Type example': (sp, rt) => {
    const T = load(`Type T = ${sp}`, 'T', rt)
    return (v) => (T.check(v) ? v : NO)
  },
  'a polymorphic constructor parameter': (sp, rt) => {
    const C = load(
      `class Temp {
  constructor(c: 0.0) { this.c = c }
  constructor(c: 0.0, unit: ${sp}) { this.c = c; this.unit = unit }
}`,
      'Temp',
      rt
    )
    return (v) => {
      const t = C(1, v)
      return isMonadicError(t) || !(t instanceof C) ? NO : v
    }
  },
  'an object member of a polymorphic constructor parameter': (sp, rt) => {
    const C = load(
      `class Temp {
  constructor(c: 0.0) { this.c = c }
  constructor(r: { value: 0.0, unit: ${sp} }) { this.c = r.value }
}`,
      'Temp',
      rt
    )
    return (v) => {
      const t = C({ value: 1, unit: v })
      return isMonadicError(t) || !(t instanceof C) ? NO : v
    }
  },
  'a polymorphic function parameter': (sp, rt) => {
    const g = load(
      `function g(c: 0.0) { return c }
function g(c: 0.0, unit: ${sp}) { return unit }`,
      'g',
      rt
    )
    return (v) => (isMonadicError(g(1, v)) ? NO : v)
  },
}

/** [spelling, values that must pass, values that must be refused] */
const SPELLINGS: [string, unknown[], unknown[]][] = [
  // `| undefined`, in every position
  ["'C' | 'F' | undefined", ['C', 'F', undefined], ['K', '', null, 1]],
  ["undefined | 'C' | 'F'", ['C', 'F', undefined], ['K', '', null, 1]],
  ["'C' | undefined | 'F'", ['C', 'F', undefined], ['K', '', null, 1]],
  // `| null`, in every position (it held only when null came LAST)
  ["'C' | 'F' | null", ['C', 'F', null], ['K', '', undefined, 1]],
  ["null | 'C' | 'F'", ['C', 'F', null], ['K', '', undefined, 1]],
  ["'C' | null | 'F'", ['C', 'F', null], ['K', '', undefined, 1]],
  // both
  ["'C' | 'F' | null | undefined", ['C', 'F', null, undefined], ['K', 1]],
  ["undefined | null | 'C' | 'F'", ['C', 'F', null, undefined], ['K', 1]],
  // numeric and boolean sets take the same path
  ['1 | 2 | undefined', [1, 2, undefined], [3, 1.5, '1', null]],
  ['undefined | 1 | 2', [1, 2, undefined], [3, 1.5, '1', null]],
  ['1 | 2 | null', [1, 2, null], [3, '1', undefined]],
  ['-1 | -2 | undefined', [-1, -2, undefined], [1, 0, null]],
  ['1.5 | 2.5 | undefined', [1.5, 2.5, undefined], [2, 3.5, null]],
  ['true | false | undefined', [true, false, undefined], [0, 'true', null]],
  // `+1` and `1` are one value, at every site (#4667: a Type read `+0 | +1` as two types)
  ['+0 | +1', [0, 1], [2, 7, -1, undefined]],
  ['+0 | +1 | undefined', [0, 1, undefined], [2, 7, null]],
  // a ONE-literal union is its type, nullable — unchanged (the other direction)
  ["'C' | undefined", ['C', 'K', undefined], [1, null]],
  ["'C' | null", ['C', 'K', null], [1, undefined]],
  ['0 | null', [0, 7, null], [1.5, 'x', undefined]],
  // a mixed union stays a union of types (#4112) — unchanged
  ["'S' | 0 | undefined", ['S', 'X', 5, undefined], [true, 1.5, null]],
]

const label = (v: unknown) =>
  v === undefined ? 'undefined' : typeof v === 'string' ? `'${v}'` : String(v)

for (const [site, make] of Object.entries(SITES)) {
  describe(`${site}: a nullable literal union is still a closed set`, () => {
    for (const [sp, pass, fail] of SPELLINGS) {
      it(sp, () => {
        for (const withRuntime of [false, true]) {
          const check = make(sp, withRuntime)
          const verdict = (v: unknown) =>
            `${label(v)}: ${check(v) === NO ? 'refused' : 'accepted'}`
          expect({ withRuntime, verdicts: pass.map(verdict) }).toEqual({
            withRuntime,
            verdicts: pass.map((v) => `${label(v)}: accepted`),
          })
          expect({ withRuntime, verdicts: fail.map(verdict) }).toEqual({
            withRuntime,
            verdicts: fail.map((v) => `${label(v)}: refused`),
          })
        }
      })
    }
  })
}

describe('an optional member of a nullable literal union may be absent', () => {
  it('in a parameter shape and in a Type example', () => {
    for (const withRuntime of [false, true]) {
      const f = load(
        "function f(r: { unit: 'C' | 'F' | undefined }) { return r }",
        'f',
        withRuntime
      )
      const T = load(
        "Type T { example: { unit: 'C' | 'F' | undefined } }",
        'T',
        withRuntime
      )
      expect(isMonadicError(f({}))).toBe(false)
      expect(T.check({})).toBe(true)
      expect(isMonadicError(f({ unit: 'K' }))).toBe(true)
      expect(T.check({ unit: 'K' })).toBe(false)
    }
  })
})

describe('a typed default with a nullable literal union', () => {
  it("'C' | 'F' | undefined = 'C': missing takes the default, the set still holds", () => {
    for (const withRuntime of [false, true]) {
      const f = load(
        "function f(unit: 'C' | 'F' | undefined = 'C') { return unit }",
        'f',
        withRuntime
      )
      expect(f()).toBe('C')
      expect(f('F')).toBe('F')
      expect(isMonadicError(f('K'))).toBe(true)
    }
  })
  it("'C' | 'F' | null = null: null is the set's own default", () => {
    // It was refused at build: a set was checked with a bare `includes`, blind to `nullable`.
    for (const withRuntime of [false, true]) {
      const f = load(
        "function f(unit: 'C' | 'F' | null = null) { return unit }",
        'f',
        withRuntime
      )
      expect(f()).toBe(null)
      expect(f('C')).toBe('C')
      expect(isMonadicError(f('K'))).toBe(true)
    }
  })
  it('a literal default outside the set does not transpile', () => {
    expect(() =>
      tjs("function f(unit: 'C' | 'F' | undefined = 'K') { return unit }")
    ).toThrow(/does not satisfy its own type/)
    expect(() =>
      tjs("function f(unit: 'C' | 'F' | null = 'K') { return unit }")
    ).toThrow(/does not satisfy its own type/)
  })
})

describe('what the descriptor and every consumer of it say', () => {
  const meta = (sp: string) =>
    tjs(`function f(unit: ${sp}) { return unit }`).types.f.params.unit

  it('the descriptor keeps the set and adds the nullish member', () => {
    const set = { kind: 'literal-union', values: ['C', 'F'] }
    expect(meta("'C' | 'F' | undefined").type).toEqual({
      kind: 'union',
      members: [set, { kind: 'undefined' }],
    })
    expect(meta("undefined | 'C' | 'F'").type).toEqual({
      kind: 'union',
      members: [set, { kind: 'undefined' }],
    })
    expect(meta("null | 'C' | 'F'").type).toEqual({ ...set, nullable: true })
    // unchanged: the trailing-null spelling already read this way
    expect(meta("'C' | 'F' | null").type).toEqual({ ...set, nullable: true })
    expect(meta("'C' | 'F' | undefined").required).toBe(false)
  })

  it('the type error names the set', () => {
    const f = load(
      "function f(unit: 'C' | 'F' | undefined) { return unit }",
      'f',
      false
    )
    expect(f('K').message).toContain('"C" | "F" | undefined')
  })

  it('the .d.ts says the set, not `string | string`', () => {
    const dts = (src: string) => generateDTS(tjs(src), src)
    expect(
      dts("export function f(unit: 'C' | 'F' | undefined) { return unit }")
    ).toContain('f(unit?: "C" | "F" | undefined)')
    expect(
      dts("export function f(unit: null | 'C' | 'F') { return unit }")
    ).toContain('f(unit: "C" | "F" | null)')
    expect(
      dts("export function f(r: { unit: 'C' | 'F' | undefined }) { return r }")
    ).toContain('r: { unit?: "C" | "F" | undefined }')
    expect(
      dts('export function f(n: 1 | 2 | undefined) { return n }')
    ).toContain('f(n?: 1 | 2 | undefined)')
    // A class method is declared from its source text, which split the union member by
    // member and widened each literal (`string | undefined`).
    const method = dts(
      "export class K {\n  m(unit: 'C' | 'F' | undefined) { return unit }\n  n(unit: 'C' | 'F') { return unit }\n}"
    )
    expect(method).toContain('m(unit: "C" | "F" | undefined)')
    expect(method).toContain('n(unit: "C" | "F")')
    // So is a `Union` declaration's member list: it was declared `type Dir = string`.
    expect(dts("export Union Dir 'a direction' 'north' | 'south'")).toContain(
      'export type Dir = "north" | "south";'
    )
    // A mixed union is still a union of types.
    expect(
      dts("export class K {\n  m(x: '' | 0 | null) { return x }\n}")
    ).toContain('m(x: string | number | null)')
  })

  it('the JSON Schema says the set, and does not accept anything', () => {
    const schema = (src: string) => {
      const input: any = functionMetaToJSONSchema(
        load(src, 'f', false).__tjs
      ).input
      for (const p of Object.values(input.properties) as any[])
        delete p.examples
      return input
    }
    // `undefined` is "may be absent" (not required) plus a branch for a key that holds it,
    // never a `{}` that admits anything. The set is a TYPED enum: the bare `{ enum }` this
    // pinned admitted `{ unit: undefined }` under tosijs-schema wherever the function refuses
    // it (0.14.2 review; schema-differential.test.ts runs the whole corpus).
    const undef = { type: 'null', 'x-tjs-undefined': true }
    const set = { type: 'string', enum: ['C', 'F'] }
    expect(
      schema("function f(unit: 'C' | 'F' | undefined) { return unit }")
    ).toEqual({
      type: 'object',
      properties: { unit: { anyOf: [set, undef] } },
      required: [],
    })
    expect(
      schema("function f(unit: null | 'C' | 'F') { return unit }").properties
        .unit
    ).toEqual({ anyOf: [set, { type: 'null' }] })
    // An object member that admits undefined is optional in the schema, as at run time.
    expect(
      schema(
        "function f(r: { unit: 'C' | 'F' | undefined, v: 0 }) { return r }"
      ).properties.r
    ).toEqual({
      type: 'object',
      properties: { unit: { anyOf: [set, undef] }, v: { type: 'integer' } },
      required: ['v'],
      additionalProperties: false,
    })
  })
})

describe('the linter reads an annotated let the same way', () => {
  const findings = (src: string) =>
    lint(src).diagnostics.filter((d) => d.rule === 'safe-assign-type-mismatch')
  it('reports a value outside the set, quoting the annotation once', () => {
    const [d, ...rest] = findings(
      "let u: 'C' | 'F' | undefined = 'K'\nconsole.log(u)"
    )
    expect(rest).toEqual([])
    expect(d?.message).toContain("annotated `'C' | 'F' | undefined`, and")
  })
  it('accepts a member and undefined', () => {
    expect(
      findings("let u: 'C' | 'F' | undefined = 'C'\nconsole.log(u)")
    ).toEqual([])
    expect(
      findings("let u: 'C' | 'F' | undefined = undefined\nconsole.log(u)")
    ).toEqual([])
  })
})

describe('AJS reads the same example the same way', () => {
  const run = (src: string, args: Record<string, unknown>) =>
    new AgentVM().run(transpile(src).ast, args, { fuel: 1000 })
  const INPUT = `function f({ label: 'low' | 'high' | undefined }) { return { label } }`

  it('refuses a value outside the set', async () => {
    expect((await run(INPUT, { label: 'mid' })).error).toBeDefined()
  })
  it('accepts a member, and an absent value', async () => {
    expect((await run(INPUT, { label: 'high' })).result).toEqual({
      label: 'high',
    })
    expect((await run(INPUT, {})).error).toBeUndefined()
  })
})

describe('`| void` is not a spelling of optional', () => {
  // It does not parse in a value position. If it ever does, it must mean what `| undefined`
  // means here: replace this row with `void` rows in SPELLINGS, never a silent widening.
  it('does not transpile', () => {
    expect(() =>
      tjs("function f(unit: 'C' | 'F' | void) { return unit }")
    ).toThrow()
  })
})
