/**
 * The VM's own schema builders write the JSON Schema tosijs-schema's write.
 *
 * `schema-kit.ts` exists so that the VM does not import the library that is meant to stand on
 * it. Its atoms were written with that library's builders, so "the same JSON" is the whole
 * requirement: checked here form by form against the library itself, and atom by atom against
 * a fixture recorded while the atoms were still written with the library
 * (`ast-fixtures/atom-schemas.json`).
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { s as lib, isBuilder } from 'tosijs-schema'
import { s as kit, isSchemaBuilder, EMOJI_PATTERN } from './schema-kit'
import { coreAtoms } from './runtime'
import { batteryAtoms } from '../batteries/atoms'

const json = (b: { schema: unknown }) => JSON.parse(JSON.stringify(b.schema))

describe('schema-kit writes what tosijs-schema writes', () => {
  const NAMES = [
    'any',
    'string',
    'number',
    'integer',
    'boolean',
    'null',
    'undefined',
    'email',
    'uuid',
    'ipv4',
    'url',
    'datetime',
    'date',
    'emoji',
  ] as const

  for (const name of NAMES)
    it(`s.${name}`, () => {
      expect(json((kit as any)[name])).toEqual(json((lib as any)[name]))
    })

  it('.optional', () => {
    for (const name of [
      'string',
      'number',
      'integer',
      'boolean',
      'any',
    ] as const)
      expect(json((kit as any)[name].optional)).toEqual(
        json((lib as any)[name].optional)
      )
    expect(json(kit.array(kit.string).optional)).toEqual(
      json(lib.array(lib.string).optional)
    )
    expect(json(kit.record(kit.any).optional)).toEqual(
      json(lib.record(lib.any).optional)
    )
    // twice is once
    expect(json(kit.string.optional.optional)).toEqual(
      json(kit.string.optional)
    )
  })

  it('object: properties, what is required, and closed', () => {
    const shape = (x: any) =>
      x.object({
        a: x.string,
        b: x.number.optional,
        c: x.any,
        d: x.any.optional,
        e: x.object({ f: x.boolean.optional }).optional,
      })
    expect(json(shape(kit))).toEqual(json(shape(lib)))
    expect(json(kit.object({}))).toEqual(json(lib.object({})))
  })

  it('array, record, union, and a minimum', () => {
    expect(json(kit.array(kit.any))).toEqual(json(lib.array(lib.any)))
    expect(json(kit.array(kit.object({ k: kit.string })))).toEqual(
      json(lib.array(lib.object({ k: lib.string })))
    )
    expect(json(kit.record(kit.string))).toEqual(json(lib.record(lib.string)))
    expect(
      json(kit.union([kit.array(kit.string), kit.record(kit.string)]))
    ).toEqual(json(lib.union([lib.array(lib.string), lib.record(lib.string)])))
    expect(json(kit.integer.min(1).optional)).toEqual(
      json((lib as any).integer.min(1).optional)
    )
  })

  it("the emoji pattern is the library's", () => {
    expect(EMOJI_PATTERN).toBe((lib as any).emoji.schema.pattern)
  })

  it("a builder is known by its brand, ours and the library's alike", () => {
    expect(isSchemaBuilder(kit.string)).toBe(true)
    expect(isSchemaBuilder(lib.string)).toBe(true)
    expect(isSchemaBuilder(lib.object({ a: lib.string }))).toBe(true)
    // and the library knows ours, since the brand is the contract
    expect(isBuilder(kit.string)).toBe(true)
    // a schema, and data that merely has a `schema` key, are not builders
    for (const not of [
      kit.string.schema,
      { schema: { type: 'string' } },
      { schema: 1, validate: 1 },
      null,
      'x',
      1,
    ])
      expect(isSchemaBuilder(not)).toBe(false)
  })

  it('what it hands out cannot be edited', () => {
    const b = kit.object({ a: kit.string })
    expect(Object.isFrozen(b)).toBe(true)
    expect(Object.isFrozen(b.schema)).toBe(true)
    expect(Object.isFrozen((b.schema as any).properties.a)).toBe(true)
    // each read is its own
    expect(kit.string).not.toBe(kit.string)
    expect(() => kit.object({ a: { schema: {} } as any })).toThrow(
      /not a builder/
    )
  })
})

describe("every atom's declared schema is what it was", () => {
  const FIXTURE = JSON.parse(
    readFileSync(
      join(import.meta.dir, 'ast-fixtures', 'atom-schemas.json'),
      'utf8'
    )
  ) as Record<string, { input: unknown; output: unknown }>
  const now = (x: any) =>
    x == null
      ? null
      : JSON.parse(JSON.stringify(isSchemaBuilder(x) ? x.schema : x))
  const atoms = { ...coreAtoms, ...batteryAtoms } as Record<string, any>

  it('the same atoms', () => {
    expect(Object.keys(atoms).sort()).toEqual(Object.keys(FIXTURE))
  })

  for (const op of Object.keys(FIXTURE))
    it(op, () => {
      expect({
        input: now(atoms[op]?.inputSchema),
        output: now(atoms[op]?.outputSchema),
      }).toEqual(FIXTURE[op])
    })
})
