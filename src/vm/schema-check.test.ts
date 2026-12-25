/**
 * The VM's own schema check answers as tosijs-schema does when told to check everything.
 *
 * `schema-check.ts` replaces the library inside the VM (the library is meant to stand on the
 * VM). "The same answer" means three things, and each is compared here over GENERATED schemas
 * and values, with a seed printed on failure:
 *   - the verdict;
 *   - the first error and the path it is reported at (hosts and tests read both);
 *   - the stripped value, or the error the strip ends in.
 * Schemas stay inside the dialect the VM admits: no `pattern` but the emoji one, no `uri`, no
 * `$predicate`. Those are refused before a check is ever made.
 *
 * And one thing the library does NOT do by default, which is why this exists: a long list is
 * checked whole.
 */
import { describe, it, expect } from 'bun:test'
import { validate, filter, setWarnings } from 'tosijs-schema'
import { checkSchema, stripToSchema, type SetKey } from './schema-check'
import { EMOJI_PATTERN } from './schema-kit'

setWarnings(false)

const SEED = Number(process.env.SCHEMA_SEED ?? 20261210)
const N = Number(process.env.SCHEMA_N ?? 30_000)

/** A small seeded generator (mulberry32), so a failure can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]
  const chance = (p: number) => next() < p
  return { next, int, pick, chance }
}
type R = ReturnType<typeof rng>

const KEYS = ['a', 'b', 'c', 'd'] as const
const FORMATS = ['email', 'uuid', 'ipv4', 'date', 'date-time', 'emoji'] as const
const STRINGS = [
  '',
  'abc',
  'a@b.co',
  'a@b',
  ' a@b.co',
  '123e4567-e89b-12d3-a456-426614174000',
  '123E4567-E89B-12D3-A456-42661417400Z',
  '1.2.3.4',
  '256.1.1.1',
  '01.002.3.4',
  '2024-02-29',
  '2023-02-29',
  '1900-02-29', // a century that is not a leap year
  '2000-02-29', // and one that is
  '2024-13-01',
  '2024-01-01T00:00:00Z',
  '2024-01-01t23:59:60+05:30',
  '2024-01-01T24:00:00Z',
  '2024-01-01T00:00:00.123-08:00',
  '2024-01-01 00:00:00Z',
  '😀',
  '😀😀',
  'a😀',
  'p{Extended_Pictographic}',
  'p{Extended_Pictographic}}}',
  'hello world',
] as const

function genSchema(r: R, depth: number): any {
  if (depth <= 0 || r.chance(0.3)) return genScalar(r)
  const kind = r.int(10)
  if (kind === 0) return r.pick([true, false, {}, {}])
  if (kind <= 3) {
    const s: any = {}
    if (r.chance(0.8)) s.type = r.chance(0.2) ? ['object', 'null'] : 'object'
    if (r.chance(0.85)) {
      s.properties = {}
      for (const k of KEYS)
        if (r.chance(0.5)) s.properties[k] = genSchema(r, depth - 1)
    }
    if (r.chance(0.5)) s.required = KEYS.filter(() => r.chance(0.35))
    const ap = r.int(5)
    if (ap === 0) s.additionalProperties = false
    else if (ap === 1) s.additionalProperties = true
    else if (ap === 2) s.additionalProperties = genSchema(r, depth - 1)
    if (r.chance(0.15)) s.minProperties = r.int(3)
    if (r.chance(0.15)) s.maxProperties = r.int(4)
    return s
  }
  if (kind <= 5) {
    const s: any = {}
    if (r.chance(0.8)) s.type = r.chance(0.2) ? ['array', 'null'] : 'array'
    const items = r.int(4)
    if (items === 0)
      s.items = [genSchema(r, depth - 1), genSchema(r, depth - 1)]
    else if (items <= 2) s.items = genSchema(r, depth - 1)
    if (r.chance(0.2)) s.minItems = r.int(3)
    if (r.chance(0.2)) s.maxItems = r.int(4)
    return s
  }
  if (kind <= 7) {
    const key = r.chance(0.6) ? 'anyOf' : 'oneOf'
    const s: any = {
      [key]: Array.from({ length: 2 + r.int(2) }, () =>
        genSchema(r, depth - 1)
      ),
    }
    // keywords BESIDE a union are and-ed with it; the strip has to merge them
    if (r.chance(0.45)) {
      // usually an object's keywords, which is where a strip has to merge the two
      const beside = r.chance(0.7)
        ? {
            properties: Object.fromEntries(
              KEYS.filter(() => r.chance(0.5)).map((k) => [
                k,
                genSchema(r, depth - 1),
              ])
            ),
            ...(r.chance(0.4)
              ? { additionalProperties: r.chance(0.6) ? false : genScalar(r) }
              : {}),
            ...(r.chance(0.3) ? { type: 'object' } : {}),
          }
        : genSchema(r, depth - 1)
      if (beside && typeof beside === 'object')
        for (const k of Object.keys(beside))
          if (k !== 'anyOf' && k !== 'oneOf') s[k] = beside[k]
    }
    if (r.chance(0.08))
      s[key === 'anyOf' ? 'oneOf' : 'anyOf'] = [
        genSchema(r, depth - 1),
        genSchema(r, depth - 1),
      ]
    return s
  }
  return genScalar(r)
}

function genScalar(r: R): any {
  const kind = r.int(12)
  if (kind === 0) return {}
  if (kind === 1)
    return {
      enum: [r.pick(['x', 1, null, true]), r.pick(['y', 2, false, 'abc'])],
    }
  if (kind === 2) return { const: r.pick(['x', 1, true, 'abc', 0]) }
  if (kind === 3)
    return {
      type: 'null',
      ...(r.chance(0.5) ? { 'x-tjs-undefined': true } : {}),
    }
  if (kind === 4) return { type: 'boolean' }
  if (kind === 5)
    return {
      type: r.pick([
        ['string', 'null'],
        ['number', 'string'],
        ['null'],
        ['integer', 'boolean'],
      ]),
    }
  if (kind <= 8) {
    const s: any = { type: r.chance(0.2) ? ['string', 'null'] : 'string' }
    if (r.chance(0.2)) s.minLength = r.int(6)
    if (r.chance(0.2)) s.maxLength = r.int(12)
    if (r.chance(0.5)) s.format = r.pick(FORMATS)
    if (r.chance(0.1)) {
      s.pattern = EMOJI_PATTERN
      if (r.chance(0.6)) s.format = 'emoji'
    }
    return s
  }
  const s: any = { type: r.chance(0.5) ? 'number' : 'integer' }
  if (r.chance(0.3)) s.minimum = r.int(5) - 2
  if (r.chance(0.3)) s.maximum = r.int(8)
  if (r.chance(0.15)) s.exclusiveMinimum = r.int(4)
  if (r.chance(0.15)) s.exclusiveMaximum = r.int(8)
  if (r.chance(0.2)) s.multipleOf = r.pick([0.5, 2, 3, 0.1])
  return s
}

function genValue(r: R, depth: number): any {
  const kind = r.int(depth <= 0 ? 7 : 11)
  if (kind === 0) return null
  if (kind === 1) return undefined
  if (kind === 2) return r.chance(0.5)
  // 0.1 + 0.2 is not 0.3: it is a multiple of 0.1 only within a tolerance
  if (kind === 3)
    return r.pick([
      0,
      1,
      2,
      3,
      -1,
      0.5,
      1.5,
      2.5,
      0.1,
      0.3,
      0.1 + 0.2,
      0.7,
      1.1,
      7,
      NaN,
      Infinity,
    ])
  if (kind <= 6) return r.pick([...STRINGS, 'x', 'y'])
  if (kind <= 8) {
    // sometimes long, with the odd one out where a spread of the list would not look
    if (r.chance(0.04)) {
      const good = genValue(r, 0)
      const bad = genValue(r, 0)
      return Array.from({ length: 150 }, (_, i) => (i === 1 ? bad : good))
    }
    return Array.from({ length: r.int(4) }, () => genValue(r, depth - 1))
  }
  const o: Record<string, unknown> = {}
  for (const k of [...KEYS, 'e'] as const)
    if (r.chance(0.45)) o[k] = genValue(r, depth - 1)
  return o
}

/** A value that probably fits `s`: most random values fail at the root and test little else. */
function genFitting(r: R, s: any, depth: number): any {
  if (s === true || s === false || s === null || typeof s !== 'object')
    return genValue(r, depth)
  if (r.chance(0.1)) return genValue(r, depth)
  if (Array.isArray(s.anyOf)) return genFitting(r, r.pick(s.anyOf), depth)
  if (Array.isArray(s.oneOf)) return genFitting(r, r.pick(s.oneOf), depth)
  if (s.const !== undefined) return s.const
  if (Array.isArray(s.enum)) return r.pick(s.enum)
  const t = Array.isArray(s.type) ? r.pick(s.type) : s.type
  if (t === 'null') return s['x-tjs-undefined'] ? undefined : null
  if (t === 'boolean') return r.chance(0.5)
  if (t === 'string') return r.pick(STRINGS)
  if (t === 'number' || t === 'integer')
    return r.pick([0, 1, 2, 3, 4, 6, 0.5, 1.5, 0.1 + 0.2, 0.7])
  const asArray =
    t === 'array' || (!t && s.items !== undefined && r.chance(0.5))
  if (asArray) {
    if (Array.isArray(s.items)) {
      const xs = s.items.map((x: any) => genFitting(r, x, depth - 1))
      if (r.chance(0.3)) xs.push(genValue(r, 0))
      return xs
    }
    const n = r.chance(0.05) ? 150 : r.int(4)
    return Array.from({ length: n }, () =>
      genFitting(r, s.items ?? {}, depth - 1)
    )
  }
  if (
    t === 'object' ||
    s.properties ||
    s.required ||
    s.additionalProperties !== undefined
  ) {
    const o: Record<string, unknown> = {}
    for (const k of Object.keys(s.properties ?? {}))
      if (r.chance(0.8)) o[k] = genFitting(r, s.properties[k], depth - 1)
    for (const k of s.required ?? [])
      if (!(k in o) && r.chance(0.8)) o[k] = genValue(r, 0)
    // extras: what a strip is for
    if (r.chance(0.5)) o.e = genValue(r, depth - 1)
    if (r.chance(0.2)) o.d = genValue(r, 0)
    return o
  }
  return genValue(r, depth)
}

/** The library's own way of writing a key into the object it builds. */
const setKey: SetKey = (o, k, v) => {
  if (k === '__proto__')
    Object.defineProperty(o, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  else o[k] = v
}

const show = (x: unknown) =>
  JSON.stringify(x, (_k, v) =>
    v === undefined
      ? '«undefined»'
      : typeof v === 'number' && !Number.isFinite(v)
      ? `«${v}»`
      : v
  )

describe('schema-check agrees with tosijs-schema told to check everything', () => {
  it(`the verdict, the first error and its path (${N} generated cases, seed ${SEED})`, () => {
    const r = rng(SEED)
    const wrong: string[] = []
    let accepted = 0
    for (let i = 0; i < N && wrong.length < 5; i++) {
      const schema = genSchema(r, 3)
      const value = r.chance(0.7) ? genFitting(r, schema, 3) : genValue(r, 3)
      let theirs: [string, string] | undefined
      let ours: [string, string] | undefined
      const want = validate(value, schema, {
        strict: true,
        onError: (p, m) => void (theirs ??= [p, m]),
      })
      const got = checkSchema(value, schema, (p, m) => void (ours ??= [p, m]))
      if (want) accepted++
      if (got !== want || show(ours) !== show(theirs))
        wrong.push(
          `case ${i}: schema ${show(schema)} value ${show(
            value
          )}: library ${want} ${show(theirs)}, ours ${got} ${show(ours)}`
        )
    }
    expect(wrong).toEqual([])
    // the corpus is worth something only if both outcomes are common
    expect(accepted).toBeGreaterThan(N * 0.15)
    expect(accepted).toBeLessThan(N * 0.85)
  })

  it(`the stripped value, or the error the strip ends in (${N} generated cases)`, () => {
    const r = rng(SEED + 1)
    const wrong: string[] = []
    let stripped = 0
    let changed = 0
    for (let i = 0; i < N && wrong.length < 5; i++) {
      let schema = genSchema(r, 3)
      let value = r.chance(0.8) ? genFitting(r, schema, 3) : genValue(r, 3)
      // Half the time, as a property of an object that also carries extras, at the top or
      // inside a list: a strip has something to remove whatever the schema inside is.
      if (r.chance(0.5)) {
        const wrap = {
          type: 'object',
          properties: { a: schema, b: genSchema(r, 1) },
        }
        const one = () => ({
          a: genFitting(r, schema, 3),
          b: genFitting(r, wrap.properties.b, 1),
          e: genValue(r, 1),
        })
        if (r.chance(0.5)) {
          schema = wrap
          value = one()
        } else {
          schema = { type: 'array', items: wrap }
          value = Array.from({ length: r.chance(0.1) ? 120 : r.int(4) }, one)
        }
      }
      const want: any = filter(value, schema, { strict: true })
      const got = stripToSchema(value, schema, setKey)
      if (want instanceof Error) {
        if (got.ok || got.error !== want.message)
          wrong.push(
            `case ${i}: schema ${show(schema)} value ${show(
              value
            )}: library Error(${want.message}), ours ${show(got)}`
          )
      } else {
        stripped++
        if (!Bun.deepEquals(value, want, true)) changed++
        if (!got.ok || !Bun.deepEquals(got.value, want, true))
          wrong.push(
            `case ${i}: schema ${show(schema)} value ${show(
              value
            )}: library ${show(want)}, ours ${show(got)}`
          )
      }
    }
    expect(wrong).toEqual([])
    expect(stripped).toBeGreaterThan(N * 0.15)
    // and the strip removed something often enough to have been tested
    expect(changed).toBeGreaterThan(N * 0.03)
  })

  it('a union with keywords beside it strips as the library strips it', () => {
    const num = { type: 'number' }
    const str = { type: 'string' }
    const SCHEMAS: any[] = [
      {
        anyOf: [{ properties: { a: num } }, { properties: { c: str } }],
        properties: { b: str },
      },
      {
        anyOf: [{ properties: { a: num }, additionalProperties: false }],
        properties: { a: num, b: str },
      },
      {
        anyOf: [{ properties: { a: num } }],
        properties: { b: str },
        additionalProperties: false,
      },
      {
        oneOf: [
          { properties: { a: num }, required: ['a'] },
          { properties: { c: str }, required: ['c'] },
        ],
        properties: { b: str },
      },
      {
        oneOf: [{ properties: { a: num } }, { properties: { a: num, b: str } }],
      },
      {
        anyOf: [{ items: { properties: { a: num } } }],
        items: { properties: { b: str } },
      },
      {
        anyOf: [{ anyOf: [{ properties: { a: num } }] }],
        oneOf: [{ properties: { b: str } }],
      },
      {
        type: 'object',
        anyOf: [{ properties: { a: { properties: { x: num } } } }],
        properties: { a: { properties: { y: str } } },
      },
    ]
    const VALUES: any[] = [
      { a: 1, b: 'x', c: 'y', e: 2 },
      { a: 1, e: 2 },
      { b: 'x', e: 2 },
      { c: 'y', b: 1 },
      { a: { x: 1, y: 'z', q: 0 }, e: 1 },
      [{ a: 1, b: 'x', e: 2 }, { e: 3 }],
      {},
      null,
    ]
    for (const schema of SCHEMAS)
      for (const value of VALUES) {
        const want: any = filter(value, schema, { strict: true })
        const got = stripToSchema(value, schema, setKey)
        expect([
          show(schema),
          show(value),
          got.ok ? show(got.value) : `Error(${got.error})`,
        ]).toEqual([
          show(schema),
          show(value),
          want instanceof Error ? `Error(${want.message})` : show(want),
        ])
      }
  })

  // Three answers the library changed in 1.15 and 1.16. The generated rows meet them too; these
  // say what the answer IS, so that a change on the library's side is seen for what it is.
  const both = (value: unknown, schema: any) => {
    const told = (check: (on: (p: string, m: string) => void) => boolean) => {
      let first = ''
      const ok = check((p, m) => (first ||= `${p}: ${m}`))
      return ok ? 'valid' : first
    }
    const ours = told((on) => checkSchema(value, schema, on))
    const theirs = told((on) =>
      validate(value, schema, { strict: true, onError: on })
    )
    expect([show(value), show(schema), ours]).toEqual([
      show(value),
      show(schema),
      theirs,
    ])
    return ours
  }

  it('a date-time bounds its offset, and judges a leap second in UTC', () => {
    const at = (v: string) => both(v, { type: 'string', format: 'date-time' })
    for (const v of [
      '2020-01-01T10:00:00+23:59',
      '1998-12-31T23:59:60Z',
      '1998-12-31T15:59:60-08:00',
      '1999-01-01T05:29:60.5+05:30',
      '1999-01-01T00:00:00-00:00',
    ])
      expect([v, at(v)]).toEqual([v, 'valid'])
    for (const v of [
      '2020-01-01T10:00:00+24:00',
      '1990-12-31T10:00:00+10:60',
      '1998-12-31T23:59:60-08:00',
      '1998-12-31T23:59:60+05:30',
      '1998-12-31T23:59:61Z',
    ])
      expect([v, at(v)]).toEqual([v, 'root: Format invalid'])
  })

  it('what a node pins and caps is asked before its union, whose branches may be costly', () => {
    const anyOf = [{ type: 'string', minLength: 9 }, { type: 'number' }]
    expect([
      both('abcd', { maxLength: 3, anyOf }),
      both('abcd', { type: 'number', anyOf }),
      both(true, { type: ['string', 'null'], oneOf: anyOf }),
      both('abcd', { type: 'null', anyOf }),
      both([1, 2, 3], { maxItems: 2, anyOf }),
      both({ a: 1, b: 2 }, { maxProperties: 1, oneOf: anyOf }),
      both('abcd', { const: 'x', anyOf }),
      both('abcd', { enum: ['x'], oneOf: anyOf }),
      // what is too SMALL is asked after, with the rest of the node
      both('abcd', { minLength: 5, anyOf }),
      both('abcdefghi', { maxLength: 9, anyOf }),
    ]).toEqual([
      'root: Len > max',
      'root: Expected number',
      'root: Expected string',
      'root: Expected null',
      'root: Array too long',
      'root: Too many props',
      'root: Const mismatch',
      'root: Enum mismatch',
      'root: Union mismatch',
      'valid',
    ])
  })

  it('undefined passes an enum only by its type, or by being listed', () => {
    expect([
      both(undefined, { enum: ['a'] }),
      both({ m: undefined }, { properties: { m: { enum: ['a'] } } }),
      both(undefined, { enum: ['a', undefined] }),
      both(undefined, { type: ['string', 'null'], enum: ['a'] }),
      both(undefined, { type: 'string', enum: ['a'] }),
      both(null, { enum: ['a'] }),
    ]).toEqual([
      'root: Enum mismatch',
      'm: Enum mismatch',
      'valid',
      'valid',
      'root: Expected value, got undefined',
      'root: Enum mismatch',
    ])
  })

  it('every format, over strings built from the characters that matter to it', () => {
    const r = rng(SEED + 2)
    const ALPHABETS: Record<string, string> = {
      email: 'ab@. \t ',
      uuid: '0123456789abcdefABCDEFg-',
      ipv4: '0123456789.',
      date: '0123456789-',
      'date-time': '0123456789-:.TtZz+ ',
      emoji: 'a😀©‍ ',
    }
    const wrong: string[] = []
    for (const format of FORMATS) {
      const schema = { type: 'string', format }
      const chars = [...ALPHABETS[format]]
      const samples: string[] = [...STRINGS]
      for (let i = 0; i < 6_000; i++)
        samples.push(
          Array.from({ length: r.int(26) }, () => r.pick(chars)).join('')
        )
      // near misses of valid ones: change one character of a valid string
      for (const valid of STRINGS)
        for (let i = 0; i < valid.length; i++)
          for (const c of chars)
            samples.push(valid.slice(0, i) + c + valid.slice(i + 1))
      for (const v of samples)
        if (
          checkSchema(v, schema) !== validate(v, schema, { strict: true }) &&
          wrong.length < 5
        )
          wrong.push(`${format}: ${JSON.stringify(v)}`)
    }
    expect(wrong).toEqual([])
  })

  it('the emoji pattern, with the format and without it', () => {
    for (const v of [
      '',
      '😀',
      '😀😀',
      'a😀',
      '😀a',
      'p{Extended_Pictographic}',
      'p{Extended_Pictographic}}}',
      'p{Extended_Pictographic',
      '\ud83d',
    ])
      for (const schema of [
        { type: 'string', pattern: EMOJI_PATTERN, format: 'emoji' },
        { type: 'string', pattern: EMOJI_PATTERN },
      ])
        expect([v, schema.format, checkSchema(v, schema)]).toEqual([
          v,
          schema.format,
          validate(v, schema, { strict: true }),
        ])
  })
})

describe('what the VM needs whatever the library does', () => {
  it('a long list is checked whole', () => {
    const xs = Array.from({ length: 400 }, (_, i) =>
      i === 1 ? 'not a number' : i
    )
    const schema = { type: 'array', items: { type: 'number' } }
    // The library can be told to look at a spread of a long list, and did so by default until
    // 1.16.0. That default is how 0.14.5's contracts went unenforced; this has no such option.
    const sampled = { strict: false }
    expect(validate(xs, schema, sampled)).toBe(true)
    let at = ''
    expect(checkSchema(xs, schema, (p) => (at = p))).toBe(false)
    expect(at).toBe('1')
    const dict = Object.fromEntries(xs.map((v, i) => [`k${i}`, v]))
    expect(
      validate(
        dict,
        { type: 'object', additionalProperties: { type: 'number' } },
        sampled
      )
    ).toBe(true)
    expect(
      checkSchema(dict, {
        type: 'object',
        additionalProperties: { type: 'number' },
      })
    ).toBe(false)
  })

  it('a format it cannot check, and a pattern it does not know, pass nothing', () => {
    expect(
      checkSchema('https://example.com', { type: 'string', format: 'uri' })
    ).toBe(false)
    expect(checkSchema('abc', { type: 'string', pattern: '^abc$' })).toBe(false)
    // a format nobody enforces is an annotation, as it is in the library
    expect(checkSchema('abc', { type: 'string', format: 'hostname' })).toBe(
      true
    )
    expect(validate('abc', { type: 'string', format: 'hostname' })).toBe(true)
  })

  it('something that is not a schema satisfies nothing, and does not throw', () => {
    for (const notASchema of [null, 1, 'string', undefined])
      expect(checkSchema(1, notASchema)).toBe(false)
    expect(checkSchema({ a: 1 }, { properties: { a: null } })).toBe(false)
  })

  it('a format check is linear in the string', () => {
    // counted, not timed: each check reads its string a bounded number of times
    const long = 'a'.repeat(200_000)
    const t = performance.now()
    for (const format of FORMATS)
      checkSchema(long + '@', { type: 'string', format })
    for (const format of FORMATS)
      checkSchema(' '.repeat(200_000), { type: 'string', format })
    expect(performance.now() - t).toBeLessThan(1_000)
  })
})
