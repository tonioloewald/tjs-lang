/**
 * JSON Schema generation from TJS TypeDescriptors and example values
 *
 * Converts TJS type information into standard JSON Schema (draft 2020-12).
 */

import type { TypeDescriptor } from './types'

export interface JSONSchemaObject {
  type?: string | string[]
  properties?: Record<string, JSONSchemaObject>
  items?: JSONSchemaObject | JSONSchemaObject[]
  required?: string[]
  additionalProperties?: boolean
  anyOf?: JSONSchemaObject[]
  minimum?: number
  examples?: unknown[]
  description?: string
  [key: string]: unknown
}

/**
 * ONE renderer of a type as JSON Schema (0.14.2 review, blast-radius minor).
 *
 * `typeDescriptorToJSONSchema` below is what `functionMetaToJSONSchema` publishes, what the
 * AJS emitter writes into an agent's input and result contracts (`emitters/ast.ts`), which the
 * VM validates arguments and results against, and what `getToolDefinitions` hands an LLM
 * (`toolParameters`, core.ts). `literalSetSchema` is the closed-set rendering that it, a `Union`,
 * an `Enum` (`src/types/Type.ts`) and a `Type` example share, and `LITERAL_SET_SCHEMA_SOURCE` is
 * its emittable twin for the inline runtime.
 *
 * There used to be separate renderers, and they drifted: #4639 dropped an `undefined` union member
 * here but kept the BARE `{ enum }`, which tosijs-schema skips for an undefined value, so the
 * schema for `opts: { unit: 'C' | 'F' }` accepted `{ unit: undefined }` while the function
 * refused it. The AJS emitter had typed its enum for that reason two releases earlier (#4100);
 * `Union` and `Enum` had the bare form too. `schema-differential.test.ts` now runs one corpus
 * through every renderer and the runtime check each describes, and demands they agree.
 *
 * The rule each rendering follows: under tosijs-schema (`tjs-lang/schema`, the VM) a schema
 * accepts exactly what the runtime check accepts, including a key that is present and holds
 * `undefined`; under a validator that knows only standard JSON Schema it may be looser, never
 * stricter (permissive when naive, the rule the `$predicate` work follows).
 */

/**
 * `undefined`, as tosijs-schema spells it: its own `s.undefined`, and what `Schema(undefined)`
 * infers. tosijs-schema admits `undefined` and refuses `null` here. JSON has no `undefined`, so a
 * standard validator reads `{ type: 'null' }`: looser, which is the rule above.
 *
 * A union with an `undefined` member gets this branch, and an object member that admits
 * `undefined` is not `required`. Both are needed: `required` is about a MISSING key, while
 * `{ unit: undefined }` has the key, and tosijs-schema checks its value. Before this, the member
 * was dropped from the union, so `note: '' | undefined` refused `{ note: undefined }` (TJS
 * accepts it), and an AJS agent returning `{ label: x }` for an absent `x` ended its run.
 */
export function undefinedSchema(): JSONSchemaObject {
  return { type: 'null', 'x-tjs-undefined': true }
}

/** Does a value of this type admit `undefined`, so a member of it may be absent? */
export function admitsUndefined(td: TypeDescriptor): boolean {
  if (td.kind === 'undefined') return true
  return td.kind === 'union' && (td.members ?? []).some(admitsUndefined)
}

/**
 * A closed set of values as schema branches: one TYPED `enum` per type among the values.
 *
 * Typed, because tosijs-schema skips an `enum` for an undefined value, so a bare `{ enum }`
 * admitted `undefined` (#4100, and the 0.14.2 review); tosijs-schema's own lint flags it as
 * failing open. A `null` among the values admits `undefined` too, because membership folds
 * `undefined` to `null` (`__oneOf`, `Union`'s `memberValue`, and a literal set's descriptor,
 * which stores values canonicalised), so an `undefined` value counts as `null` here. A bigint
 * has no JSON form: `{ type: 'integer' }`, looser, as for a bigint type.
 */
export function literalSetBranches(
  values: readonly unknown[]
): JSONSchemaObject[] {
  const byType = new Map<string, unknown[]>()
  for (const v of values) {
    const t = v == null ? 'null' : typeof v
    const group = byType.get(t)
    if (group) group.push(v)
    else byType.set(t, [v])
  }
  const branches: JSONSchemaObject[] = []
  for (const [t, vs] of byType) {
    if (t === 'null') branches.push({ type: 'null' }, undefinedSchema())
    else if (t === 'bigint') branches.push({ type: 'integer' })
    else branches.push({ type: t, enum: vs })
  }
  return branches
}

/** A closed set of values as one schema; see `literalSetBranches`. */
export function literalSetSchema(values: readonly unknown[]): JSONSchemaObject {
  const branches = literalSetBranches(values)
  return branches.length === 1 ? branches[0]! : { anyOf: branches }
}

/**
 * `literalSetBranches`/`literalSetSchema` as emittable text, for the inline runtime
 * (`__setjs(values, asBranches)`): emitted code cannot import. Held to the function by
 * `schema-differential.test.ts`, which runs both over one corpus, as `unwrap-boxed.ts` does.
 */
export const LITERAL_SET_SCHEMA_SOURCE =
  `function __setjs(vs,br){const g=new Map();for(const v of vs){const t=v==null?'null':typeof v;` +
  `if(g.has(t))g.get(t).push(v);else g.set(t,[v])}const b=[];for(const[t,xs]of g){` +
  `if(t==='null')b.push({type:'null'},{type:'null','x-tjs-undefined':true});` +
  `else if(t==='bigint')b.push({type:'integer'});else b.push({type:t,enum:xs})}` +
  `return br?b:b.length===1?b[0]:{anyOf:b}}`

/**
 * Where the contracts differ, and only there: what the AJS contract may not carry, how it reads
 * one example, and whether the values can hold `undefined` at all. Everything else is the same
 * rendering.
 */
export interface SchemaRenderOptions {
  /**
   * Called (and must throw) for a type this contract refuses: a regex pattern, a bigint (also
   * in a literal set), a function, and a named type that cannot be resolved here. Without it
   * those render permissively (`pattern`, `integer`, `{}`). The AJS emitter passes one: a guest
   * schema may not carry a host regex, and an agent's inputs and result are JSON.
   */
  refuse?: (td: TypeDescriptor) => never
  /**
   * Read a `null` EXAMPLE as "anything, defaulting to null" (`{}`), as AJS does for
   * `{ x = null }`. In TJS `x: null` is the null type.
   */
  nullMeansAny?: boolean
  /**
   * The values will arrive as JSON (an LLM's tool call), which has no `undefined`, so a member
   * that admits it is said by `required` alone, without the `undefinedSchema` branch, which a
   * standard reader takes to mean `null` is allowed. Only the tool definitions pass it: every
   * other schema here is also checked against JavaScript values (`tjs-lang/schema`, the VM),
   * where a key can hold `undefined`.
   */
  jsonOnly?: boolean
}

/**
 * Convert a TypeDescriptor to JSON Schema
 */
export function typeDescriptorToJSONSchema(
  td: TypeDescriptor,
  opts: SchemaRenderOptions = {}
): JSONSchemaObject {
  const render = (t: TypeDescriptor) => typeDescriptorToJSONSchema(t, opts)
  if (td.nullable) {
    const base = render({ ...td, nullable: false })
    return { anyOf: [base, { type: 'null' }] }
  }

  // EVERY kind, exhaustively (#3835): a kind added to TypeDescriptor fails to compile here.
  // A partial switch ending in `default: return {}` admitted anything for the kinds it missed.
  const kind = td.kind
  switch (kind) {
    case 'string':
      if (td.pattern) opts.refuse?.(td)
      // A regexp type example lands on JSON Schema's NATIVE `pattern` keyword — no
      // `$predicate` extension needed, so even a naive validator enforces it.
      // Flags have no JSON-Schema equivalent; when any are set we emit the looser
      // `{type:'string'}` rather than a pattern that would be wrong (e.g. `/…/i`
      // applied case-SENSITIVELY). Permissive-when-naive is the same progressive
      // -enhancement rule the `$predicate` work follows.
      return td.pattern && !td.flags
        ? { type: 'string', pattern: td.pattern }
        : { type: 'string' }
    case 'number':
      return { type: 'number' }
    case 'integer':
      return { type: 'integer' }
    case 'non-negative-integer':
      return { type: 'integer', minimum: 0 }
    case 'bigint':
      opts.refuse?.(td)
      // JSON has no bigint, and `JSON.stringify(1n)` throws. `integer` is the honest
      // description of the VALUE domain (arbitrary precision, no bound — which is
      // exactly what unbounded `integer` means in JSON Schema); how a bigint crosses
      // the wire is a transport question this schema deliberately does not answer.
      return { type: 'integer' }
    case 'boolean':
      return { type: 'boolean' }
    case 'null':
      return opts.nullMeansAny ? {} : { type: 'null' }
    case 'undefined':
      // Alone, an `undefined` example says nothing. As a union member it is the
      // `undefinedSchema` branch (below).
      return {}
    case 'any':
      return {}
    case 'array':
      if (td.items) return { type: 'array', items: render(td.items) }
      return { type: 'array' }
    case 'object': {
      // `{}` as an example says "an object", not "an object with no keys": closing an empty
      // property set refused every object with a key, which the runtime accepts (docs-swarm
      // digest A.30 found it on the AJS path first).
      if (!td.shape || Object.keys(td.shape).length === 0)
        return { type: 'object' }
      const properties: Record<string, JSONSchemaObject> = {}
      const required: string[] = []
      for (const [key, fieldTd] of Object.entries(td.shape)) {
        properties[key] = render(fieldTd)
        // Every member is required unless its type admits `undefined` (`T | undefined`), as
        // the runtime check and the `.d.ts` say (#4591). A member that admits `null` and not
        // `undefined` stays required, and its schema admits `null`.
        if (!admitsUndefined(fieldTd)) required.push(key)
      }
      // In the order the AJS emitter has always written, so a persisted contract that did not
      // change in meaning does not change in bytes either.
      return {
        type: 'object',
        properties,
        additionalProperties: false,
        ...(required.length > 0 && { required }),
      }
    }
    case 'union': {
      // anyOf, not oneOf: a union admits a value matching ANY member (`oneOf` refused the
      // overlap). An `undefined` member is the `undefinedSchema` branch: as `{}` it admitted
      // anything, so `'C' | 'F' | undefined` accepted 'K' (#4639), and dropped it refused
      // a key holding `undefined` (`jsonOnly` leaves it to `required`).
      if (!td.members) return {}
      const present = td.members.filter((m) => m.kind !== 'undefined')
      const branches = present.map(render)
      if (present.length < td.members.length && !opts.jsonOnly)
        branches.push(undefinedSchema())
      if (branches.length === 0) return {}
      return branches.length === 1 ? branches[0]! : { anyOf: branches }
    }
    case 'literal-union': {
      // A closed set of literals is exactly a typed `enum` (`literalSetSchema`). It had no
      // case at all once and fell through to `{}`, accept-anything.
      const values = td.values ?? []
      if (values.some((v) => typeof v === 'bigint')) opts.refuse?.(td)
      return values.length > 0 ? literalSetSchema(values) : {}
    }
    case 'function':
    case 'declared':
    case 'declared-import':
    case 'declared-binding':
      opts.refuse?.(td)
      return {}
    default: {
      const unhandled: never = kind
      throw new Error(
        `tjs internal error: no JSON Schema for kind ${unhandled}`
      )
    }
  }
}

/**
 * Infer a JSON Schema from an example value (without going through TypeDescriptor)
 */
export function exampleToJSONSchema(value: unknown): JSONSchemaObject {
  if (value === null) return { type: 'null' }
  if (value === undefined) return {}

  switch (typeof value) {
    case 'string':
      return { type: 'string' }
    case 'number':
      return Number.isInteger(value) ? { type: 'integer' } : { type: 'number' }
    case 'boolean':
      return { type: 'boolean' }
    case 'object': {
      if (Array.isArray(value)) {
        if (value.length === 0) return { type: 'array' }
        // Infer item type from first element
        return { type: 'array', items: exampleToJSONSchema(value[0]) }
      }
      // Object; `{}` says "an object", not "one with nothing in it", as in typeDescriptorToJSONSchema
      if (Object.keys(value as object).length === 0) return { type: 'object' }
      const properties: Record<string, JSONSchemaObject> = {}
      const required: string[] = []
      for (const [key, val] of Object.entries(
        value as Record<string, unknown>
      )) {
        properties[key] = exampleToJSONSchema(val)
        required.push(key)
      }
      return {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      }
    }
    default:
      return {}
  }
}

/**
 * A record that is a parameter's DEFAULT, `opts = { notify: false }`, fills in what a caller leaves out, at
 * every depth, so none of its members is required (#3827). In a list or a union nothing is filled in.
 */
function filledIn(schema: JSONSchemaObject): JSONSchemaObject {
  if (schema.type !== 'object' || !schema.properties) return schema
  const { required: _, ...rest } = schema
  return {
    ...rest,
    properties: Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, filledIn(v)])
    ),
  }
}

/**
 * Generate JSON Schema for function parameters (as an object schema)
 * and return type from __tjs metadata
 */
export function functionMetaToJSONSchema(meta: {
  params: Record<string, any>
  returns?: { type: any; example?: any }
}): { input: JSONSchemaObject; output?: JSONSchemaObject } {
  const properties: Record<string, JSONSchemaObject> = {}
  const required: string[] = []

  for (const [name, paramInfo] of Object.entries(meta.params)) {
    if (paramInfo?.type?.kind) {
      // Has TypeDescriptor
      properties[name] = typeDescriptorToJSONSchema(paramInfo.type)
    } else if (paramInfo?.example !== undefined) {
      // Has example value
      properties[name] = exampleToJSONSchema(paramInfo.example)
    } else {
      properties[name] = {}
    }
    if (paramInfo?.required !== false) {
      required.push(name)
    } else if (paramInfo.default && typeof paramInfo.default === 'object') {
      properties[name] = filledIn(properties[name])
    }
    if (paramInfo?.example !== undefined) {
      properties[name].examples = [paramInfo.example]
    }
  }

  const input: JSONSchemaObject = {
    type: 'object',
    properties,
    required,
  }

  let output: JSONSchemaObject | undefined
  if (meta.returns) {
    if (meta.returns.type?.kind) {
      output = typeDescriptorToJSONSchema(meta.returns.type)
    } else if (meta.returns.example !== undefined) {
      output = exampleToJSONSchema(meta.returns.example)
    }
  }

  return { input, output }
}
