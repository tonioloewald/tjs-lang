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
  compilePredicateEntry,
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
  const compiled = new Map<string, (value: unknown) => boolean>()
  const prepare = (node: PredicateSchema) => {
    if (
      node.$predicate &&
      !ignorePredicates &&
      !compiled.has(node.$predicate)
    ) {
      const src = node.$predicate
      // only source the host trusts compiles to native code (rc.2 twelfth re-review)
      assertTrustedPredicate(src, trustAllPredicates)
      // one verification and one regex budget for the source (rc.2 tenth re-review)
      compiled.set(
        src,
        compilePredicateEntry(src, compileOpts) as (value: unknown) => boolean
      )
    }
    if (node.properties)
      for (const child of Object.values(node.properties)) prepare(child)
    if (node.items) prepare(node.items)
  }
  prepare(schema)

  const check = (
    node: PredicateSchema,
    value: unknown,
    path: string,
    errors: SchemaError[]
  ) => {
    if (node.type && !typeMatches(value, node.type)) {
      errors.push({
        path: path || '/',
        message: `expected ${node.type}, got ${typeOf(value)}`,
      })
      return // structural mismatch — don't run value-grammar checks on it
    }
    if (
      node.type === 'object' &&
      node.properties &&
      value &&
      typeof value === 'object'
    ) {
      const obj = value as Record<string, unknown>
      for (const key of node.required ?? []) {
        if (!(key in obj))
          errors.push({
            path: `${path}/${key}`,
            message: `missing required '${key}'`,
          })
      }
      for (const [key, child] of Object.entries(node.properties)) {
        if (key in obj) check(child, obj[key], `${path}/${key}`, errors)
      }
    }
    if (node.type === 'array' && node.items && Array.isArray(value)) {
      value.forEach((el, i) => check(node.items!, el, `${path}/${i}`, errors))
    }
    // The computational half — only the aware validator runs it. Only `true` passes, and a
    // throw or fuel exhaustion fails the value, exactly as in createPredicateEvaluator: this
    // path used to accept any TRUTHY result (`(s) => s.length` passed every non-empty string)
    // and let a throwing predicate throw out of the validator (board #4579).
    if (node.$predicate && !ignorePredicates) {
      const fn = compiled.get(node.$predicate)!
      const at = path || '/'
      let why = ''
      try {
        if (fn(value) !== true) why = `failed predicate at ${at}`
      } catch (e) {
        why =
          e instanceof PredicateFuelExhausted
            ? e.refused === undefined
              ? `failed predicate at ${at} (it ran out of fuel)`
              : // a bounded string method refused the value (predicate-strings.ts)
                `failed predicate at ${at} (it refused the value: ${e.refused})`
            : `failed predicate at ${at} (it threw: ${
                e instanceof Error ? e.message : String(e)
              })`
      }
      if (why) errors.push({ path: at, message: why })
    }
  }

  return (value: unknown) => {
    const errors: SchemaError[] = []
    check(schema, value, '', errors)
    return { valid: errors.length === 0, errors }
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
