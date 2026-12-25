/**
 * Predicate-aware JSON-Schema — "the missing computational half."
 *
 * A normal JSON-Schema node may carry a `$predicate` keyword whose value is the
 * *source* of a predicate: a cluster of pure functions whose last is the entry, or
 * a single arrow function, which is the entry. The entry takes the value being
 * validated and returns a boolean. The format is specified in
 * `docs/predicate-source-format.md` (#26). The source is trivially
 * serializable (it's a string). The predicate verifier (`./predicate`) checks that
 * it is pure and synchronous, and compilation bounds it with fuel. That is a check
 * of an author's OWN code, not a sandbox: a syntactic verifier cannot make hostile
 * JavaScript safe (the 0.14.1 review found a tagged template that verified and ran
 * host code), so only sources the host trusts run here (`trustPredicate`, or
 * `trustAllPredicates`). See the Trust section of the format doc.
 *
 * Progressive enhancement falls out for free:
 *   - A *naive* JSON-Schema validator ignores the unknown `$predicate` keyword
 *     and validates only the structural part (`type`, `properties`, …).
 *   - A *predicate-aware* validator (this module — and, in production, an
 *     incoming `tosijs-schema`) ALSO runs the `$predicate`, validating the value
 *     grammar that JSON-Schema and TS can't express (var()/calc()/!important,
 *     order-flexible shorthands, recursive structure).
 *
 * This is the reference evaluator that lives with the predicate engine; the
 * structural subset is intentionally small (type/properties/required/items) —
 * full JSON-Schema structural validation is `tosijs-schema`'s job. The novel
 * part is `$predicate`.
 */
import {
  compileWatchedEntry,
  assertTrustedPredicate,
  PredicateFuelExhausted,
} from './predicate'
import type { CompilePredicateOptions } from './predicate'

/** A JSON-Schema node, optionally carrying a `$predicate` (predicate source). */
export interface PredicateSchema {
  type?:
    | 'string'
    | 'number'
    | 'integer'
    | 'boolean'
    | 'object'
    | 'array'
    | 'null'
  properties?: Record<string, PredicateSchema>
  required?: string[]
  items?: PredicateSchema
  /**
   * Predicate source: a cluster whose LAST top-level function is the entry, or a
   * single arrow function (`'(cart) => cart.length >= 3'`). The entry receives the
   * value at this node and returns a boolean. Ignored by naive validators (it's a
   * custom keyword); run by predicate-aware ones. See docs/predicate-source-format.md.
   */
  $predicate?: string
  // description, title, examples, etc. are allowed and ignored.
  [k: string]: unknown
}

export interface SchemaError {
  /** JSON-pointer-ish path to the offending value, e.g. `/style/color`. */
  path: string
  message: string
}

export interface SchemaValidationResult {
  valid: boolean
  errors: SchemaError[]
}

export interface PredicateSchemaOptions extends CompilePredicateOptions {
  /**
   * Validate structure only — skip every `$predicate` (i.e. behave like a naive
   * JSON-Schema validator). Useful for demonstrating progressive enhancement.
   */
  ignorePredicates?: boolean
  /** Run every `$predicate` source, trusted or not (see `trustPredicate`). Default false. */
  trustAllPredicates?: boolean
}

const typeOf = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v

/** The most objects held to one node that are remembered (V8's `Set` ends at 2^24). */
const HELD_MAX = 2 ** 23

/** The most of a thrown message a validation error repeats. */
const THROWN_TEXT_MAX = 200

/**
 * What a predicate threw, for a validation error: an Error's message or a thrown text, cut at
 * 200 characters; for anything else only its kind. A predicate can throw the very value it was
 * given, and `String(e)` of one can itself throw (`{ "toString": 1 }` is JSON), out of a
 * validator that never throws on a value.
 */
function thrownText(e: unknown): string {
  let text: unknown = e
  try {
    if (e instanceof Error) text = e.message
  } catch {
    // (a getter: the value threw an error of its own making)
  }
  if (typeof text !== 'string') return `it threw a value of type ${typeOf(e)}`
  return `it threw: ${
    text.length > THROWN_TEXT_MAX ? `${text.slice(0, THROWN_TEXT_MAX)}…` : text
  }`
}

/** Keywords whose value is data, or text: a `$predicate` key in one is not a predicate. */
const DATA_KEYWORDS = new Set([
  'const',
  'default',
  'enum',
  'example',
  'examples',
  '$predicate',
])

/** Keywords whose value maps NAMES to schemas: a key in one is not a keyword. */
const NAME_KEYWORDS = new Set([
  '$defs',
  'definitions',
  'dependentSchemas',
  'patternProperties',
  'properties',
])

/** The keywords under which tosijs-schema's `validate` asks a `$predicate` (measured against
 * 1.16.2 by predicate-schema.test.ts, which fails when this list and the library disagree). */
const VALIDATE_READS = new Set([
  'additionalProperties',
  'anyOf',
  'items',
  'oneOf',
  'properties',
])

interface Found {
  /** Where it stands, as a path of keywords, names and indices. */
  at: string
  /** Whether every keyword on the way there is one tosijs-schema's `validate` reads. */
  byValidate: boolean
}

/**
 * The first schema node at or under `value` that `test` holds of, or undefined. `keyword` is the
 * keyword `value` stands under ('' for a schema itself). A stack of its own, and each part once: a
 * schema can be deep, and can hold itself.
 */
function findNode(
  keyword: string,
  value: unknown,
  at: string,
  test: (node: PredicateSchema) => boolean
): Found | undefined {
  const seen = new Set<unknown>()
  const stack = [
    {
      part: value,
      at,
      names: NAME_KEYWORDS.has(keyword),
      byValidate: keyword === '' || VALIDATE_READS.has(keyword),
    },
  ]
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { part, names, byValidate } = next
    if (typeof part !== 'object' || part === null || seen.has(part)) continue
    seen.add(part)
    const list = Array.isArray(part)
    if (!names && !list && test(part as PredicateSchema))
      return { at: next.at, byValidate }
    for (const [key, child] of Object.entries(part))
      if (names || list || !DATA_KEYWORDS.has(key))
        stack.push({
          part: child,
          at: `${next.at}/${key}`,
          names: !names && !list && NAME_KEYWORDS.has(key),
          // (a name or an index is not a keyword)
          byValidate: byValidate && (names || list || VALIDATE_READS.has(key)),
        })
  }
  return undefined
}
const hasPredicate = (node: PredicateSchema) =>
  typeof node.$predicate === 'string'
const hasRef = (node: PredicateSchema) => typeof node.$ref === 'string'

function typeMatches(value: unknown, type: string): boolean {
  if (type === 'integer')
    return typeof value === 'number' && Number.isInteger(value)
  return typeOf(value) === type
}

/**
 * Compile a predicate-aware JSON-Schema into a reusable validator. Every
 * `$predicate` cluster is verified + compiled once (fuel-bounded); an untrusted or
 * unverifiable predicate throws here, at compile time.
 *
 * At validation a predicate passes a value only by returning `true`. Any other
 * result, a throw, running out of fuel, or a bounded string method refusing the
 * value is a validation error at that path (`failed predicate at /x`, with the
 * reason for the last three); the validator itself never throws on a value.
 */
export function compilePredicateSchema(
  schema: PredicateSchema,
  opts: PredicateSchemaOptions = {}
): (value: unknown) => SchemaValidationResult {
  const { ignorePredicates, trustAllPredicates, ...compileOpts } = opts
  // Compile every distinct $predicate once.
  const compiled = new Map<string, ReturnType<typeof compileWatchedEntry>>()
  const prepared = new Set<PredicateSchema>()
  const prepare = (node: PredicateSchema, at: string) => {
    if (prepared.has(node)) return
    prepared.add(node)
    if (node.$predicate && !compiled.has(node.$predicate)) {
      const src = node.$predicate
      // only source the host trusts compiles to native code (rc.2 twelfth re-review)
      assertTrustedPredicate(src, trustAllPredicates)
      // one verification and one regex budget for the source (rc.2 tenth re-review)
      compiled.set(src, compileWatchedEntry(src, compileOpts))
    }
    // A predicate this validator would never ask is a rule that silently holds for nothing.
    for (const [key, part] of Object.entries(node)) {
      if (DATA_KEYWORDS.has(key) || key === 'properties') continue
      if (key === 'items' && !Array.isArray(part)) continue
      const found = findNode(key, part, `${at}/${key}`, hasPredicate)
      if (found)
        throw new Error(
          `the $predicate at ${found.at} would never run: this validator reads only \`type\`, ` +
            '`properties`, `required` and `items`. ' +
            (found.byValidate
              ? '`validate` from `tjs-lang/schema` runs a predicate there.'
              : 'No validator of ours runs a predicate there (`unenforcedKeywords` from ' +
                '`tjs-lang/schema` lists what its `validate` skips): move the rule to a node ' +
                'that is read.')
        )
    }
    for (const [key, child] of Object.entries(node.properties ?? {}))
      prepare(child, `${at}/properties/${key}`)
    if (node.items && !Array.isArray(node.items))
      prepare(node.items, `${at}/items`)
  }
  if (!ignorePredicates) {
    prepare(schema, '')
    // The same for a reference: it is not followed, so what it points at is not asked there.
    const ref = compiled.size > 0 && findNode('', schema, '', hasRef)
    if (ref)
      throw new Error(
        `the $ref at ${
          ref.at || '/'
        } is not followed, so a $predicate it leads to would never ` +
          'run there. No validator of ours follows `$ref`: write the node out where it is used.'
      )
  }

  /** What each schema node has been held to, in one validation. */
  type Held = Map<PredicateSchema, Set<object>>
  /** The FIRST error, or undefined. One is enough: the value is not valid. */
  const check = (
    node: PredicateSchema,
    value: unknown,
    path: string,
    held: Held
  ): SchemaError | undefined => {
    // A list or an object that stands in many places is held to a node once: the same value and
    // the same node have the same answer, and an error would have ended the walk. (Never a text:
    // V8 hashes a long one by its length alone, so a set of them is quadratic; ASSUMPTIONS.md S7.)
    if (typeof value === 'object' && value !== null) {
      let seen = held.get(node)
      if (seen === undefined) held.set(node, (seen = new Set()))
      if (seen.has(value)) return undefined
      if (seen.size < HELD_MAX) seen.add(value)
    }
    if (node.type && !typeMatches(value, node.type))
      return {
        path: path || '/',
        message: `expected ${node.type}, got ${typeOf(value)}`,
      }
    // (with a `type` or without: `properties` is about objects, and `items` about lists)
    if (typeOf(value) === 'object') {
      const obj = value as Record<string, unknown>
      for (const key of Array.isArray(node.required) ? node.required : [])
        if (!(key in obj))
          return {
            path: `${path}/${key}`,
            message: `missing required '${key}'`,
          }
      for (const [key, child] of Object.entries(node.properties ?? {})) {
        if (!(key in obj)) continue
        const error = check(child, obj[key], `${path}/${key}`, held)
        if (error) return error
      }
    }
    if (node.items && !Array.isArray(node.items) && Array.isArray(value))
      for (let i = 0; i < value.length; i++) {
        // A list as data has no holes. (They used to be skipped, one at a time, to the length
        // the list claims, and the list was valid.)
        if (!(i in value))
          return {
            path: `${path}/${i}`,
            message: 'missing: the list has a hole here',
          }
        const error = check(node.items, value[i], `${path}/${i}`, held)
        if (error) return error
      }
    // The computational half — only the aware validator runs it. Only `true` passes, and a
    // throw or fuel exhaustion fails the value, exactly as in createPredicateEvaluator: this
    // path used to accept any TRUTHY result (`(s) => s.length` passed every non-empty string)
    // and let a throwing predicate throw out of the validator (board #4579).
    if (node.$predicate && !ignorePredicates) {
      const at = path || '/'
      const failed = (why = '') => ({
        path: at,
        message: `failed predicate at ${at}${why && ` (${why})`}`,
      })
      try {
        const { run, watch } = compiled.get(node.$predicate)!
        const before = watch.n
        const answer = run(value)
        if (watch.n !== before)
          return failed(
            'it was stopped, and answered from a `catch` or a `finally`'
          )
        if (answer !== true) return failed()
      } catch (e) {
        return failed(
          e instanceof PredicateFuelExhausted
            ? e.refused === undefined
              ? 'it ran out of fuel'
              : // a bounded string method refused the value (predicate-strings.ts)
                `it refused the value: ${e.refused}`
            : thrownText(e)
        )
      }
    }
    return undefined
  }

  return (value: unknown) => {
    let error: SchemaError | undefined
    try {
      error = check(schema, value, '', new Map())
    } catch (e) {
      // The walk itself was stopped: a value nested deeper than the stack, under a schema that
      // holds itself. Not a throw: the validator never throws on a value.
      error = {
        path: '/',
        message: `could not check the value (${thrownText(e)})`,
      }
    }
    return error
      ? { valid: false, errors: [error] }
      : { valid: true, errors: [] }
  }
}

/** One-shot convenience: compile + validate. */
export function validatePredicateSchema(
  schema: PredicateSchema,
  value: unknown,
  opts?: PredicateSchemaOptions
): SchemaValidationResult {
  return compilePredicateSchema(schema, opts)(value)
}
