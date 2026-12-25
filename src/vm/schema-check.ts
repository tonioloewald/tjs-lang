/**
 * The VM's own check of a value against a schema, and its own strip-to-a-schema.
 *
 * The VM enforced its contracts with tosijs-schema's `validate` and `filter`. That library is
 * meant to stand ON the VM (`docs/vm-package.md`), so the VM cannot import it; and the VM
 * needs two things the library does not promise it. EVERY element is checked, with no option
 * not to: the library can be told to look at a spread of a long list, and did so by default
 * until its 1.16.0, which is how 0.14.5's contracts went unenforced past 97 elements. And
 * nothing here calls the host's regex engine or URL
 * parser: the formats are plain scans over the string, each linear in it.
 *
 * It decides the dialect the VM admits (`admitGuestSchema`, and an atom's own schema), and for
 * that dialect it answers exactly as tosijs-schema does when told `strict`: the same verdict,
 * the same first error and path, the same stripped value. `schema-check.test.ts` holds it to
 * the library over generated schemas and values. The order of the checks below is the
 * library's, on purpose, because the first error reported is part of the answer.
 *
 * A keyword this does not know is ignored, as the library ignores it. `$predicate` is never
 * run here; a schema that carries one is refused where it is admitted, not here.
 *
 * A leaf: the emoji table and the kit's one constant.
 */
import { EMOJI_RANGES_HEX } from './emoji-ranges'
import { EMOJI_PATTERN } from './schema-kit'

/** Told the first failure: where (`a.b.0`, or `root`) and what. */
export type SchemaErrorHandler = (path: string, message: string) => void

const hasOwn = (o: object, k: string): boolean =>
  Object.prototype.hasOwnProperty.call(o, k)
const ownKeys = (o: object): string[] => Object.getOwnPropertyNames(o)
const isObject = (x: unknown): x is Record<string, any> =>
  x !== null && typeof x === 'object'

const matchesType = (v: unknown, type: string): boolean =>
  type === 'integer'
    ? typeof v === 'number' && Number.isInteger(v)
    : type === 'array'
    ? Array.isArray(v)
    : type === 'object'
    ? typeof v === 'object' && !Array.isArray(v)
    : type === 'number'
    ? typeof v === 'number'
    : typeof v === type

/** Object keywords present: they apply to an object even where the schema names no type. */
const objectKeywordsPresent = (s: Record<string, any>): boolean =>
  s.properties !== undefined ||
  s.required !== undefined ||
  s.additionalProperties !== undefined ||
  s.minProperties !== undefined ||
  s.maxProperties !== undefined

const arrayKeywordsPresent = (s: Record<string, any>): boolean =>
  s.items !== undefined || s.minItems !== undefined || s.maxItems !== undefined

// --- formats: scans, each linear in the string, none through the host's regex engine ------

const EMOJI_RANGES: readonly number[] = EMOJI_RANGES_HEX.split(' ').map((h) =>
  parseInt(h, 16)
)

/** Does `cp` have the Unicode property Extended_Pictographic? Binary search over the pairs. */
function isPictographic(cp: number): boolean {
  let lo = 0
  let hi = EMOJI_RANGES.length / 2 - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (cp < EMOJI_RANGES[2 * mid]) hi = mid - 1
    else if (cp > EMOJI_RANGES[2 * mid + 1]) lo = mid + 1
    else return true
  }
  return false
}

const isDigit = (c: number): boolean => c >= 48 && c <= 57
const isHex = (c: number): boolean =>
  isDigit(c) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70)

/** Every character of `v` in `[from, to)` is an ASCII digit, and the range is inside `v`. */
function digitsAt(v: string, from: number, to: number): boolean {
  if (to > v.length) return false
  for (let i = from; i < to; i++) if (!isDigit(v.charCodeAt(i))) return false
  return true
}

/** What a JavaScript regex's `\s` matches, by code unit. */
function isWhitespace(c: number): boolean {
  return (
    (c >= 9 && c <= 13) ||
    c === 0x20 ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  )
}

/** RFC 3339 full-date at `v[at, at + 10)`: `YYYY-MM-DD`, and a day that month has. */
function isFullDateAt(v: string, at: number): boolean {
  if (
    !digitsAt(v, at, at + 4) ||
    v.charCodeAt(at + 4) !== 45 ||
    !digitsAt(v, at + 5, at + 7) ||
    v.charCodeAt(at + 7) !== 45 ||
    !digitsAt(v, at + 8, at + 10)
  )
    return false
  const y = +v.slice(at, at + 4)
  const mo = +v.slice(at + 5, at + 7)
  const d = +v.slice(at + 8, at + 10)
  if (mo < 1 || mo > 12 || d < 1) return false
  const max =
    mo === 2 && y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)
      ? 29
      : [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]
  return d <= max
}

const FORMATS: Record<string, (v: string) => boolean> = Object.assign(
  Object.create(null),
  {
    // no whitespace, an `@` after the first character, and after it a `.` that is neither next
    // to the `@` nor last
    email: (v: string) => {
      for (let i = 0; i < v.length; i++)
        if (isWhitespace(v.charCodeAt(i))) return false
      const at = v.indexOf('@', 1)
      if (at === -1) return false
      const dot = v.indexOf('.', at + 2)
      return dot !== -1 && dot < v.length - 1
    },
    // 8-4-4-4-12 hex digits, either case
    uuid: (v: string) => {
      if (v.length !== 36) return false
      for (let i = 0; i < 36; i++) {
        const c = v.charCodeAt(i)
        if (i === 8 || i === 13 || i === 18 || i === 23) {
          if (c !== 45) return false
        } else if (!isHex(c)) return false
      }
      return true
    },
    // four numbers 0 to 255, of one to three digits each (a leading zero is allowed)
    ipv4: (v: string) => {
      let i = 0
      for (let part = 0; part < 4; part++) {
        const start = i
        while (i < v.length && i - start < 3 && isDigit(v.charCodeAt(i))) i++
        const n = i - start
        if (n === 0) return false
        if (n === 3 && +v.slice(start, i) > 255) return false
        if (part < 3) {
          if (v.charCodeAt(i) !== 46) return false
          i++
        }
      }
      return i === v.length
    },
    date: (v: string) => v.length === 10 && isFullDateAt(v, 0),
    // RFC 3339: a full-date, `T`, `hh:mm:ss`, an optional fraction, and `Z` or an offset
    'date-time': (v: string) => {
      if (!isFullDateAt(v, 0)) return false
      const t = v.charCodeAt(10)
      if (t !== 84 && t !== 116) return false
      if (
        !digitsAt(v, 11, 13) ||
        v.charCodeAt(13) !== 58 ||
        !digitsAt(v, 14, 16) ||
        v.charCodeAt(16) !== 58 ||
        !digitsAt(v, 17, 19)
      )
        return false
      let i = 19
      if (v.charCodeAt(i) === 46) {
        const start = ++i
        while (i < v.length && isDigit(v.charCodeAt(i))) i++
        if (i === start) return false
      }
      const z = v.charCodeAt(i)
      let offset = 0 // in minutes; `Z` is +00:00
      if (z === 90 || z === 122) i++
      else if (z === 43 || z === 45) {
        if (
          !digitsAt(v, i + 1, i + 3) ||
          v.charCodeAt(i + 3) !== 58 ||
          !digitsAt(v, i + 4, i + 6)
        )
          return false
        const oh = +v.slice(i + 1, i + 3)
        const om = +v.slice(i + 4, i + 6)
        if (oh > 23 || om > 59) return false
        offset = (oh * 60 + om) * (z === 45 ? -1 : 1)
        i += 6
      } else return false
      if (i !== v.length) return false
      const hh = +v.slice(11, 13)
      const mm = +v.slice(14, 16)
      const ss = +v.slice(17, 19)
      if (hh > 23 || mm > 59) return false
      // a leap second is legal only at 23:59 UTC, whatever the local time reads (a day is
      // added so that the remainder is never negative)
      return (
        ss <= 59 ||
        (ss === 60 && (hh * 60 + mm - offset + 1440) % 1440 === 1439)
      )
    },
    // holds at least one pictographic character
    emoji: (v: string) => {
      for (const ch of v) if (isPictographic(ch.codePointAt(0)!)) return true
      return false
    },
    // The library checks `uri` with the host's URL parser, whose cost the VM cannot charge, so
    // a schema that names it is refused where schemas are admitted. If one reached here
    // anyway, nothing passes: an unchecked format must not read as a checked one.
    uri: () => false,
  }
)

/**
 * The one `pattern` the VM admits is the emoji format's own. With the format beside it the
 * library compiles it as Unicode (every character pictographic, at least one). WITHOUT the
 * format it compiles the same text as a plain pattern, where `\p` is the letter p and the
 * braces are literal: it then matches `p{Extended_Pictographic` and one or more `}`. Strange,
 * and what the library does; so it is what this does.
 */
function matchesEmojiPattern(v: string, unicode: boolean): boolean {
  if (unicode) {
    if (v === '') return false
    for (const ch of v) if (!isPictographic(ch.codePointAt(0)!)) return false
    return true
  }
  const head = 'p{Extended_Pictographic'
  if (!v.startsWith(head) || v.length === head.length) return false
  for (let i = head.length; i < v.length; i++)
    if (v.charCodeAt(i) !== 125) return false
  return true
}

/**
 * A numeric keyword of `s`: its number, `undefined` if the schema does not carry it, or `BAD`
 * if it carries something that is not a number. A keyword of the wrong type cannot be compared
 * with anything, so a schema that has one satisfies nothing (the library would coerce it;
 * admission refuses such a schema before either is asked).
 */
const BAD = Symbol('not a number')
const numberAt = (
  s: Record<string, unknown>,
  keyword: string
): number | undefined | typeof BAD => {
  const x = s[keyword]
  return x === undefined ? undefined : typeof x === 'number' ? x : BAD
}

/** A read that cannot throw into the check: an unreadable property does not satisfy anything. */
const UNREADABLE = Symbol('unreadable')
const readProp = (o: any, k: string): unknown => {
  try {
    return o[k]
  } catch {
    return UNREADABLE
  }
}

/**
 * Does a node's own type, or a cap on size, already refuse this value? Asked before its
 * unions, whose branches may read the whole of it. `null` and `undefined` are the walk's.
 */
function capRefusal(v: unknown, s: Record<string, any>): string | undefined {
  if (v === null || v === undefined) return undefined
  const types = (Array.isArray(s.type) ? s.type : [s.type]).filter(
    (ty: unknown): ty is string => typeof ty === 'string'
  )
  if (types.length && !types.some((ty) => matchesType(v, ty)))
    return `Expected ${
      types.filter((ty) => ty !== 'null').join(' | ') || 'null'
    }`
  // a bound that is not a number is the walk's to refuse, as an invalid schema
  const over = (n: number, cap: ReturnType<typeof numberAt>): boolean =>
    typeof cap === 'number' && n > cap
  if (typeof v === 'string')
    return over(v.length, numberAt(s, 'maxLength')) ? 'Len > max' : undefined
  if (Array.isArray(v))
    return over(v.length, numberAt(s, 'maxItems'))
      ? 'Array too long'
      : undefined
  if (typeof v === 'object' && s.maxProperties !== undefined)
    return over(ownKeys(v as object).length, numberAt(s, 'maxProperties'))
      ? 'Too many props'
      : undefined
  return undefined
}

/**
 * Does `value` satisfy `schema`? Checks all of it. `onError` is told the FIRST failure.
 * Never throws for a schema that was admitted.
 */
export function checkSchema(
  value: unknown,
  schema: unknown,
  onError?: SchemaErrorHandler
): boolean {
  const path: string[] = []
  const err = (message: string): false => {
    if (onError) onError(path.join('.') || 'root', message)
    return false
  }

  const walk = (v: any, s: any): boolean => {
    if (s === true) return true
    if (s === false) return err('Schema forbids value')
    // not a schema at all: nothing can be shown to satisfy it
    if (!isObject(s)) return err('Invalid schema')

    // What the node pins, before anything else: null passes an enum only if the enum lists it.
    // undefined is left to the type, unless there is none to decide it.
    if (s.const !== undefined && v !== s.const) return err('Const mismatch')
    if (
      Array.isArray(s.enum) &&
      (v !== undefined || s.type === undefined) &&
      !s.enum.includes(v)
    )
      return err('Enum mismatch')

    if (Array.isArray(s.anyOf) || Array.isArray(s.oneOf)) {
      const refusal = capRefusal(v, s)
      if (refusal) return err(refusal)
    }

    if (Array.isArray(s.anyOf)) {
      let matched = false
      // a branch is tried in silence: only the union as a whole fails
      for (const sub of s.anyOf)
        if (checkSchema(v, sub)) {
          matched = true
          break
        }
      if (!matched) return err('Union mismatch')
    }

    if (Array.isArray(s.oneOf)) {
      let matches = 0
      for (const sub of s.oneOf)
        if (checkSchema(v, sub)) {
          matches++
          if (matches > 1) break
        }
      if (matches !== 1)
        return err(`oneOf: matched ${matches} branches, need exactly 1`)
    }

    if (v === null) {
      const expectsNull = s.type === 'null' && !s['x-tjs-undefined']
      const typeIncludesNull = Array.isArray(s.type) && s.type.includes('null')
      return (
        expectsNull ||
        typeIncludesNull ||
        !s.type ||
        err('Expected value, got null')
      )
    }

    if (v === undefined) {
      const expectsUndefined = s.type === 'null' && s['x-tjs-undefined']
      const typeIncludesNull = Array.isArray(s.type) && s.type.includes('null')
      return (
        !!expectsUndefined ||
        typeIncludesNull ||
        !s.type ||
        err('Expected value, got undefined')
      )
    }

    // The type the value matched: for a list of types, the first one it fits.
    let t: string | undefined
    if (typeof s.type === 'string') {
      if (s.type === 'null') return err('Expected null')
      if (!matchesType(v, s.type)) return err(`Expected ${s.type}`)
      t = s.type
    } else if (Array.isArray(s.type)) {
      let hasNonNull = false
      for (const ty of s.type) {
        if (typeof ty !== 'string' || ty === 'null') continue
        hasNonNull = true
        if (matchesType(v, ty)) {
          t = ty
          break
        }
      }
      if (hasNonNull && t === undefined)
        return err(
          `Expected ${s.type
            .filter((e: unknown) => typeof e === 'string' && e !== 'null')
            .join(' | ')}`
        )
      if (!hasNonNull && s.type.includes('null')) return err('Expected null')
    }

    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return err('Expected finite number')
      const minimum = numberAt(s, 'minimum')
      const maximum = numberAt(s, 'maximum')
      const exclusiveMinimum = numberAt(s, 'exclusiveMinimum')
      const exclusiveMaximum = numberAt(s, 'exclusiveMaximum')
      const multipleOf = numberAt(s, 'multipleOf')
      if (
        minimum === BAD ||
        maximum === BAD ||
        exclusiveMinimum === BAD ||
        exclusiveMaximum === BAD ||
        multipleOf === BAD
      )
        return err('Invalid schema')
      if (minimum !== undefined && v < minimum) return err('Value < min')
      if (maximum !== undefined && v > maximum) return err('Value > max')
      if (exclusiveMinimum !== undefined && v <= exclusiveMinimum)
        return err('Value <= exclusive min')
      if (exclusiveMaximum !== undefined && v >= exclusiveMaximum)
        return err('Value >= exclusive max')
      if (multipleOf !== undefined) {
        const remainder = Math.abs(v % multipleOf)
        const tolerance = 1e-10
        if (
          remainder > tolerance &&
          Math.abs(remainder - Math.abs(multipleOf)) > tolerance
        )
          return err('Value not step')
      }
    }

    if (typeof v === 'string') {
      const minLength = numberAt(s, 'minLength')
      const maxLength = numberAt(s, 'maxLength')
      if (minLength === BAD || maxLength === BAD) return err('Invalid schema')
      if (minLength !== undefined && v.length < minLength)
        return err('Len < min')
      if (maxLength !== undefined && v.length > maxLength)
        return err('Len > max')
      if (s.pattern) {
        // only the emoji pattern is admitted; any other cannot prove the value valid
        if (s.pattern !== EMOJI_PATTERN) return err('Invalid pattern')
        if (!matchesEmojiPattern(v, s.format === 'emoji'))
          return err('Pattern mismatch')
      }
      if (
        typeof s.format === 'string' &&
        s.format &&
        FORMATS[s.format] &&
        !FORMATS[s.format](v)
      )
        return err('Format invalid')
    }

    if (
      t === 'object' ||
      (!t &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        objectKeywordsPresent(s))
    ) {
      const min = numberAt(s, 'minProperties')
      const max = numberAt(s, 'maxProperties')
      if (min === BAD || max === BAD) return err('Invalid schema')
      if (min !== undefined || max !== undefined) {
        const count = ownKeys(v).length
        if (max !== undefined && count > max) return err('Too many props')
        if (min !== undefined && count < min) return err('Too few props')
      }

      if (s.required) {
        if (!Array.isArray(s.required)) return err('Invalid schema')
        for (const k of s.required) {
          if (typeof k !== 'string') return err('Invalid schema')
          if (!hasOwn(v, k)) return err(`Missing ${k}`)
        }
      }

      if (s.additionalProperties === false)
        for (const k of ownKeys(v)) {
          if (s.properties && hasOwn(s.properties, k)) continue
          return err(`Unexpected ${k}`)
        }

      if (s.properties)
        for (const k in s.properties)
          if (hasOwn(v, k)) {
            path.push(k)
            const val = readProp(v, k)
            if (val === UNREADABLE) return err(`Unreadable ${k}`)
            const ok = walk(val, s.properties[k])
            path.pop()
            if (!ok) return false
          }

      if (s.additionalProperties)
        // EVERY key the schema does not name, not a spread of them
        for (const k of ownKeys(v)) {
          if (s.properties && hasOwn(s.properties, k)) continue
          path.push(k)
          const val = readProp(v, k)
          if (val === UNREADABLE) return err(`Unreadable ${k}`)
          const ok = walk(val, s.additionalProperties)
          path.pop()
          if (!ok) return false
        }
      return true
    }

    if (t === 'array' || (!t && Array.isArray(v) && arrayKeywordsPresent(s))) {
      // an array by now: the type matched it, or the test above did
      const list: readonly unknown[] = Array.isArray(v) ? v : []
      const len = list.length
      const minItems = numberAt(s, 'minItems')
      const maxItems = numberAt(s, 'maxItems')
      if (minItems === BAD || maxItems === BAD) return err('Invalid schema')
      if (minItems !== undefined && len < minItems)
        return err('Array too short')
      if (maxItems !== undefined && len > maxItems) return err('Array too long')
      if (s.items === undefined) return true

      if (Array.isArray(s.items)) {
        for (let i = 0; i < s.items.length; i++) {
          path.push(String(i))
          if (!walk(v[i], s.items[i])) {
            path.pop()
            return false
          }
          path.pop()
        }
        return true
      }

      // EVERY element, not a spread of them
      for (let i = 0; i < len; i++) {
        path.push(String(i))
        const ok = walk(v[i], s.items)
        path.pop()
        if (!ok) return false
      }
      return true
    }

    return true
  }

  return walk(value, schema)
}

// --- strip -------------------------------------------------------------------------------

/**
 * How a key is written into an object the strip builds. The VM passes its own guarded write
 * (`setGuestKey`), so no key chosen by guest data is written here by a bare `o[k] = v`.
 */
export type SetKey = (
  target: Record<string, unknown>,
  key: string,
  value: unknown
) => void

export type Stripped =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string }

/**
 * A merge of two union-bearing schemas that cannot be made into one schema: strip only what
 * each side forbids.
 */
class Prune {
  constructor(readonly sides: unknown[]) {}
}

/**
 * `data` with everything `schema` does not declare removed, checked against `schema`
 * afterwards: the stripped value, or why the stripped value still does not fit.
 */
export function stripToSchema(
  data: unknown,
  schema: unknown,
  setKey: SetKey
): Stripped {
  // The keys a schema FORBIDS outright (`additionalProperties: false`, key undeclared). The
  // floor the strip falls back to where it cannot fit a union branch.
  const pruneForbidden = (d: any, s: any): any => {
    if (!isObject(d) || !isObject(s)) return d
    if (Array.isArray(d)) {
      const items = s.items
      if (!isObject(items)) return d
      return d.map((v: any, i: number) =>
        pruneForbidden(v, Array.isArray(items) ? items[i] : items)
      )
    }
    const props = isObject(s.properties) ? s.properties : null
    const ap = s.additionalProperties
    if (!props && ap !== false && !isObject(ap)) return d
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(d)) {
      const declared = props !== null && hasOwn(props, k)
      if (!declared && ap === false) continue
      setKey(out, k, pruneForbidden(d[k], declared ? props![k] : ap))
    }
    return out
  }

  // What to KEEP when stripping against a union branch AND the keywords beside the union: a
  // key either declares and neither forbids.
  const stripSchema = (rest: any, branch: any): any => {
    if (rest === true || !isObject(rest)) return branch
    if (branch === true || !isObject(branch)) return rest
    const hasUnion = (x: any) =>
      Array.isArray(x.anyOf) || Array.isArray(x.oneOf)
    if (hasUnion(rest) && hasUnion(branch)) return new Prune([rest, branch])
    const out: any = { ...rest, ...branch }
    if (rest.properties || branch.properties) {
      const props: any = { ...rest.properties, ...branch.properties }
      if (rest.properties && branch.properties)
        for (const k of Object.keys(branch.properties))
          if (hasOwn(rest.properties, k))
            setKey(
              props,
              k,
              stripSchema(rest.properties[k], branch.properties[k])
            )
      for (const side of [rest, branch]) {
        if (side.additionalProperties !== false) continue
        for (const k of Object.keys(props))
          if (!side.properties || !hasOwn(side.properties, k)) delete props[k]
      }
      out.properties = props
    }
    if (
      isObject(rest.items) &&
      isObject(branch.items) &&
      !Array.isArray(rest.items) &&
      !Array.isArray(branch.items)
    )
      out.items = stripSchema(rest.items, branch.items)
    out.additionalProperties =
      rest.additionalProperties === false ||
      branch.additionalProperties === false
        ? false
        : branch.additionalProperties ?? rest.additionalProperties
    if (out.additionalProperties === undefined) delete out.additionalProperties
    return out
  }

  const fitsBoth = (v: unknown, rest: unknown, branch: unknown): boolean =>
    checkSchema(v, branch) && (rest === null || checkSchema(v, rest))

  // anyOf: the first branch whose stripped candidate fits.
  const stripAnyOf = (d: any, branches: any[], rest: any): any => {
    for (const sub of branches) {
      const candidate = strip(d, stripSchema(rest, sub))
      if (fitsBoth(candidate, rest, sub)) return candidate
    }
    return pruneForbidden(d, rest)
  }

  // oneOf: the branch the data already fits, if exactly one; else the candidate that keeps
  // the most; a tie is ambiguous and is left for the check to refuse.
  const stripOneOf = (d: any, branches: any[], rest: any): any => {
    const fits: any[] = []
    for (const sub of branches) {
      if (fitsBoth(d, rest, sub)) fits.push(sub)
      if (fits.length > 1) break
    }
    if (fits.length === 1) return strip(d, stripSchema(rest, fits[0]))
    if (fits.length > 1) return d
    const size = (x: any): number => {
      if (!isObject(x)) return 0
      let n = 0
      for (const k in x) if (hasOwn(x, k)) n += 1 + size((x as any)[k])
      return n
    }
    let best: any = null
    let bestScore = -1
    let tie = false
    for (const sub of branches) {
      const candidate = strip(d, stripSchema(rest, sub))
      if (!fitsBoth(candidate, rest, sub)) continue
      const score = size(candidate)
      if (score > bestScore) {
        best = candidate
        bestScore = score
        tie = false
      } else if (score === bestScore) tie = true
    }
    return best !== null && !tie ? best : pruneForbidden(d, rest)
  }

  const strip = (d: any, s: any): any => {
    if (d === null || d === undefined) return d
    if (s instanceof Prune)
      return s.sides.reduce((acc, side) => pruneForbidden(acc, side), d)
    // a boolean schema strips nothing; nor does something that is not a schema
    if (!isObject(s)) return d

    if (Array.isArray(s.anyOf) || Array.isArray(s.oneOf)) {
      const { anyOf, oneOf, ...siblings } = s as any
      const rest = Object.keys(siblings).length ? siblings : null
      if (Array.isArray(oneOf))
        return stripOneOf(
          d,
          oneOf,
          Array.isArray(anyOf) ? { ...siblings, anyOf } : rest
        )
      return stripAnyOf(d, anyOf, rest)
    }

    const t = s.type
    const asObject =
      (t === 'object' || (!t && objectKeywordsPresent(s))) &&
      typeof d === 'object' &&
      !Array.isArray(d)
    const asArray =
      (t === 'array' || (!t && arrayKeywordsPresent(s))) && Array.isArray(d)

    // a closed object schema with no properties means the empty object
    if (asObject && !s.properties && s.additionalProperties === false) return {}

    const apSchema = isObject(s.additionalProperties)
      ? s.additionalProperties
      : s.additionalProperties === true
      ? {}
      : null
    if (asObject && (s.properties || apSchema)) {
      const result: Record<string, unknown> = {}
      if (s.properties)
        for (const key of Object.keys(s.properties))
          if (hasOwn(d, key))
            setKey(result, key, strip(d[key], s.properties[key]))
      if (apSchema)
        for (const key of Object.keys(d)) {
          if (s.properties && hasOwn(s.properties, key)) continue
          setKey(result, key, strip(d[key], apSchema))
        }
      return result
    }

    if (asArray) {
      if (s.items) {
        if (Array.isArray(s.items))
          return d
            .slice(0, s.items.length)
            .map((item: any, i: number) => strip(item, s.items[i]))
        return d.map((item: any) => strip(item, s.items))
      }
      return d
    }

    return d
  }

  // Not caught: the only thing that throws in here is the key write the VM passed in, and
  // its refusal (a prototype key) is the VM's own to report.
  const value: unknown = strip(data, schema)
  let errorPath = ''
  let errorMessage = ''
  const ok = checkSchema(value, schema, (path, message) => {
    if (!errorPath) {
      errorPath = path
      errorMessage = message
    }
  })
  return ok
    ? { ok: true, value }
    : { ok: false, error: `${errorPath}: ${errorMessage}` }
}
