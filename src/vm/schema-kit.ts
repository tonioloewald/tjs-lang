/**
 * The few schema builders the VM's own atoms are written with, and the test for "is this a
 * builder" that needs no import.
 *
 * The VM is meant to stand under tosijs-schema, not on it (`docs/vm-package.md`): it cannot
 * import the library that will import it. Its atoms' schemas were written with that library's
 * builders (`s.object({ key: s.string })`), about 160 calls. This module provides the same
 * spellings and produces the SAME JSON Schema, so no atom changes; `schema-kit.test.ts` holds
 * it to the library's output form by form, and `ast-fixtures/atom-schemas.json` holds every
 * atom's schema to what it was.
 *
 * Deliberately small: what the core atoms use, and nothing a host is offered. A host writes its
 * atoms' schemas with tosijs-schema or as plain JSON Schema.
 *
 * A leaf: no imports but the freezer.
 */
import { deepFreezeCount } from './deep-freeze'

/**
 * The brand tosijs-schema (1.12+) puts on its builders: a registered symbol, so it can be read
 * without importing the library, and JSON cannot carry it.
 */
const BUILDER: symbol = Symbol.for('tosijs-schema.builder')

/**
 * Is `x` a schema BUILDER (ours or tosijs-schema's), as opposed to a schema? By the brand, never
 * by shape: a value that merely has a `schema` key is data (tjs-lang#58).
 */
export function isSchemaBuilder(x: unknown): x is { readonly schema: unknown } {
  return (
    x !== null &&
    typeof x === 'object' &&
    (x as any)[BUILDER] === true &&
    'schema' in x
  )
}

type Json = Record<string, unknown>

export interface SchemaBuilder {
  /** The JSON Schema this builder stands for. Frozen. */
  readonly schema: Json
  /** The same, also accepting `null`; as an object's property, not required. */
  readonly optional: SchemaBuilder
  /** A number's `minimum`. */
  min(n: number): SchemaBuilder
}

/** Which builders are optional: an object's `required` list leaves their keys out. */
const OPTIONAL = new WeakSet<object>()

const frozen = <T extends object>(x: T): T => (deepFreezeCount(x), x)

function builder(schema: Json, optional = false): SchemaBuilder {
  const b: SchemaBuilder = {
    schema: frozen(schema),
    get optional() {
      // a typed schema also admits null; an untyped one (any, a union) already does
      const t = schema.type
      return builder(
        t === undefined
          ? { ...schema }
          : {
              ...schema,
              type: Array.isArray(t)
                ? t.includes('null')
                  ? [...t]
                  : [...t, 'null']
                : [t, 'null'],
            },
        true
      )
    },
    min: (n: number) => builder({ ...schema, minimum: n }, optional),
  }
  Object.defineProperty(b, BUILDER, { value: true })
  if (optional) OPTIONAL.add(b)
  return Object.freeze(b)
}

const typed = (type: string, more: Json = {}) => builder({ type, ...more })

/** The emoji format's pattern, exactly as tosijs-schema writes it (the one `pattern` admitted). */
export const EMOJI_PATTERN = '^\\p{Extended_Pictographic}+$'

export const s = Object.freeze({
  // each read is its own builder over its own frozen schema
  get any() {
    return builder({})
  },
  get string() {
    return typed('string')
  },
  get number() {
    return typed('number')
  },
  get integer() {
    return typed('integer')
  },
  get boolean() {
    return typed('boolean')
  },
  get null() {
    return typed('null')
  },
  get undefined() {
    return typed('null', { 'x-tjs-undefined': true })
  },
  get email() {
    return typed('string', { format: 'email' })
  },
  get uuid() {
    return typed('string', { format: 'uuid' })
  },
  get ipv4() {
    return typed('string', { format: 'ipv4' })
  },
  get url() {
    return typed('string', { format: 'uri' })
  },
  get datetime() {
    return typed('string', { format: 'date-time' })
  },
  get date() {
    return typed('string', { format: 'date' })
  },
  get emoji() {
    return typed('string', { pattern: EMOJI_PATTERN, format: 'emoji' })
  },
  /** An object with exactly these properties; the ones not `.optional` are required. */
  object(shape: Record<string, SchemaBuilder>): SchemaBuilder {
    // null-prototype, and no key that could be read as one: these are names in the VM's own
    // atom schemas, but a table is not the place to find out what `__proto__` does
    const properties: Json = Object.create(null)
    const required: string[] = []
    for (const key of Object.keys(shape)) {
      const b = shape[key]
      if (!isSchemaBuilder(b))
        throw new Error(`schema-kit: object property '${key}' is not a builder`)
      if (key === '__proto__' || key === 'constructor' || key === 'prototype')
        throw new Error(`schema-kit: '${key}' cannot name a property`)
      properties[key] = b.schema
      if (!OPTIONAL.has(b)) required.push(key)
    }
    return builder({
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    })
  },
  /** An array of `items`. */
  array(items: SchemaBuilder): SchemaBuilder {
    return builder({ type: 'array', items: items.schema })
  },
  /** An object used as a dictionary: any keys, each value a `values`. */
  record(values: SchemaBuilder): SchemaBuilder {
    return builder({ type: 'object', additionalProperties: values.schema })
  },
  /** Any one of `branches`. */
  union(branches: readonly SchemaBuilder[]): SchemaBuilder {
    return builder({ anyOf: branches.map((b) => b.schema) })
  },
})
