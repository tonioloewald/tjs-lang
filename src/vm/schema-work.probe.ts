/**
 * What `schema-work.test.ts` measures, run in Bun and, bundled from this source, in a real `node`
 * (so the Node rows never wait for a build). Test apparatus, not shipped.
 *
 * `measure`: microseconds per step of `schema-check.ts`, for each kind of thing it does, over a
 * value or a schema made of a great many of that thing. `doors`: the same shapes and long text
 * through every place a guest's own schema meets a value, against the run's fuel. `admissions`:
 * schemas that are read a great deal before anything is checked, against the same. `memory`: the
 * most a process ever held, around one example that contains itself.
 *
 * Every row REPEATS its kind of work, so that what is measured is that work and not the row's
 * one-off setup, and is read several times, the quickest kept.
 */
import { checkSchema, stripToSchema, type Work } from './schema-check'
import { AgentVM } from './ast'
import { AgentVM as BatteryVM, batteryAtoms } from './index'
import { transpile } from '../lang/core'
import { peakMB } from './own-process.probe'
import { stopwatch } from './pace-verdict.probe'

type Json = Record<string, any>
export type Row = readonly [
  name: string,
  door: 'check' | 'strip',
  value: unknown,
  schema: Json
]

const setKey = (o: Json, k: string, v: unknown): void => {
  o[k] = v
}
const times = <T>(n: number, f: (i: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => f(i))
const keyed = <T>(n: number, f: (i: number) => T): Record<string, T> =>
  Object.fromEntries(times(n, (i) => [`key${i}`, f(i)]))
/** A string with no slack: built, not joined from shared parts. */
const flat = (s: string): string => JSON.parse(JSON.stringify(s))

/**
 * @param n how many of the thing one value or schema holds
 * @param reps how many schema nodes or values meet it
 */
export function workRows(n: number, reps: number): Row[] {
  const wide = keyed(n, (i) => i)
  // refused at the LAST key or item, so that every branch reads all of it
  const nearly: Json = { ...wide, last: 'x' }
  const longList: unknown[] = [...times(n, (i) => i), 'x']
  const nums = keyed(n, () => ({ type: 'number' }))
  const branches = (f: (i: number) => Json): Json => ({
    type: 'object',
    anyOf: times(reps, f),
  })
  const q = flat('q'.repeat(20 * n - 1) + 'a')
  // as long a name as V8 hashes by its text
  const absent = flat('r'.repeat(Math.min(16_000, 20 * n)))
  const longNamed = Object.fromEntries(
    times(Math.min(n, 300), (i) => ['n'.repeat(16_400) + (1000 + i), 1])
  )
  // as long as each of those, and none of them
  const unhashed = flat('n'.repeat(16_400) + 'none')
  const text = (s: Json): Json => ({
    anyOf: times(reps, () => ({ type: 'string', ...s })),
  })
  const rows: Row[] = [
    [
      'a closed object refused at its first key',
      'check',
      wide,
      branches(() => ({ additionalProperties: false })),
    ],
    [
      'a closed object refused at its last key',
      'check',
      nearly,
      branches(() => ({ properties: nums, additionalProperties: false })),
    ],
    [
      'a dictionary',
      'check',
      wide,
      branches((i) => ({
        additionalProperties: { type: 'number' },
        minProperties: i % 2 ? n + 1 : 0,
      })),
    ],
    [
      'a dictionary, every value read',
      'check',
      nearly,
      branches(() => ({ additionalProperties: { type: 'number' } })),
    ],
    [
      'a dictionary refused at its first value',
      'check',
      wide,
      branches(() => ({ additionalProperties: { type: 'string' } })),
    ],
    [
      'properties refused at the first',
      'check',
      wide,
      branches(() => ({ properties: { ...nums, key0: { type: 'string' } } })),
    ],
    [
      'properties that are absent',
      'check',
      { last: 1 },
      branches(() => ({ properties: { ...nums, last: { type: 'string' } } })),
    ],
    [
      'properties, every value read',
      'check',
      nearly,
      branches(() => ({ properties: { ...nums, last: { type: 'number' } } })),
    ],
    [
      'a cap on properties',
      'check',
      wide,
      branches(() => ({ maxProperties: 1 })),
    ],
    [
      'a cap on properties beside a union',
      'check',
      wide,
      { anyOf: times(reps, () => ({ maxProperties: 1, anyOf: [{}] })) },
    ],
    [
      'required, present',
      'check',
      wide,
      branches(() => ({ required: [...Object.keys(wide), 'absent'] })),
    ],
    [
      'a list of types, none of them it',
      'check',
      'x',
      { anyOf: times(reps, () => ({ type: times(n, () => 'number') })) },
    ],
    [
      'a list of types, and null',
      'check',
      null,
      { anyOf: times(reps, () => ({ type: times(n, () => 'number') })) },
    ],
    [
      'a list of types beside a union',
      'check',
      'x',
      {
        anyOf: times(reps, () => ({
          type: times(n, () => 'number'),
          anyOf: [{}],
        })),
      },
    ],
    [
      'an enum of numbers',
      'check',
      -1,
      { anyOf: times(reps, () => ({ enum: times(n, (i) => i) })) },
    ],
    [
      'an enum of short strings',
      'check',
      'none',
      { anyOf: times(reps, () => ({ enum: times(n, (i) => `k${i}`) })) },
    ],
    [
      'an enum of long strings',
      'check',
      q,
      {
        anyOf: times(reps, () => ({
          enum: times(20, () => flat('q'.repeat(20 * n - 1) + 'b')),
        })),
      },
    ],
    [
      'a list, every item read',
      'check',
      longList,
      {
        anyOf: times(reps, () => ({
          type: 'array',
          items: { type: 'number' },
        })),
      },
    ],
    [
      'a tuple',
      'check',
      longList,
      {
        anyOf: times(reps, () => ({
          type: 'array',
          items: times(n + 1, () => ({ type: 'number' })),
        })),
      },
    ],
    [
      'small branches',
      'check',
      'x',
      { anyOf: times(n, () => ({ type: 'number' })) },
    ],
    [
      'small branches, oneOf',
      'check',
      'x',
      { oneOf: times(n, () => ({ type: 'number' })) },
    ],
    [
      'a long const',
      'check',
      q,
      {
        anyOf: times(reps, () => ({
          const: flat('q'.repeat(20 * n - 1) + 'b'),
        })),
      },
    ],
    [
      'a long const of two-byte characters',
      'check',
      '一'.repeat(20 * n) + 'a',
      { anyOf: times(reps, () => ({ const: '一'.repeat(20 * n) + 'b' })) },
    ],
    [
      'a long const, one byte against two',
      'check',
      q,
      {
        anyOf: times(reps, () => ({
          const: ('q'.repeat(20 * n - 2) + '一a').slice(0, 20 * n),
        })),
      },
    ],
    ['email', 'check', q, text({ format: 'email' })],
    ['uuid', 'check', q, text({ format: 'uuid' })],
    ['ipv4', 'check', flat('1'.repeat(20 * n)), text({ format: 'ipv4' })],
    [
      'date-time',
      'check',
      flat('2024-01-01T00:00:00.' + '1'.repeat(20 * n)),
      text({ format: 'date-time' }),
    ],
    ['emoji', 'check', q, text({ format: 'emoji' })],
    [
      'emoji, two bytes a character',
      'check',
      '一'.repeat(20 * n),
      text({ format: 'emoji' }),
    ],
    [
      'the emoji pattern',
      'check',
      '\u{1F600}'.repeat(10 * n),
      text({
        format: 'emoji',
        pattern: '^\\p{Extended_Pictographic}+$',
        maxLength: 1e9,
      }),
    ],

    [
      'strip: a dictionary',
      'strip',
      wide,
      { type: 'object', additionalProperties: {} },
    ],
    ['strip: properties', 'strip', wide, { type: 'object', properties: nums }],
    [
      'strip: properties that are absent',
      'strip',
      {},
      { type: 'object', properties: nums },
    ],
    [
      'strip: a list',
      'strip',
      times(n, (i) => i),
      { type: 'array', items: { type: 'number' } },
    ],
    [
      'strip: a list of objects',
      'strip',
      times(n, (i) => ({ a: i, b: 1 })),
      {
        type: 'array',
        items: { type: 'object', properties: { a: { type: 'number' } } },
      },
    ],
    [
      'strip: a tuple',
      'strip',
      times(n, (i) => i),
      { type: 'array', items: times(n, () => ({ type: 'number' })) },
    ],
    [
      'strip: small branches',
      'strip',
      { a: 1 },
      {
        type: 'object',
        anyOf: [...times(n, (i) => ({ required: [`k${i}`] })), {}],
      },
    ],
    [
      'strip: branches with a key beside them',
      'strip',
      { a: 1 },
      {
        type: 'object',
        properties: { a: { type: 'number' } },
        anyOf: [...times(n, (i) => ({ required: [`k${i}`] })), {}],
      },
    ],
    [
      'strip: wide branches',
      'strip',
      wide,
      {
        type: 'object',
        anyOf: [
          ...times(reps, () => ({ properties: nums, required: ['absent'] })),
          { properties: nums },
        ],
      },
    ],
    [
      'strip: wide keywords beside a union',
      'strip',
      wide,
      {
        type: 'object',
        properties: nums,
        anyOf: [...times(reps, () => ({ required: ['absent'] })), {}],
      },
    ],
    [
      'strip: wide on both sides',
      'strip',
      wide,
      {
        type: 'object',
        properties: nums,
        anyOf: [
          ...times(reps, () => ({ properties: nums, required: ['absent'] })),
          {},
        ],
      },
    ],
    [
      'strip: wide, closed on both sides',
      'strip',
      wide,
      {
        type: 'object',
        properties: nums,
        additionalProperties: false,
        anyOf: [
          ...times(reps, () => ({
            properties: nums,
            additionalProperties: false,
            required: ['absent'],
          })),
          {},
        ],
      },
    ],
    [
      'strip: closed branches',
      'strip',
      wide,
      {
        type: 'object',
        anyOf: [
          ...times(reps, () => ({
            additionalProperties: false,
            required: ['absent'],
          })),
          {},
        ],
      },
    ],
    [
      'strip: a schema with many keywords',
      'strip',
      { a: 1 },
      {
        type: 'object',
        ...keyed(n, () => 1),
        anyOf: [...times(reps, () => ({ required: ['absent'] })), {}],
      },
    ],
    [
      'strip: oneOf, sizes compared',
      'strip',
      { ...wide, extra: {}, junk: 1 },
      {
        type: 'object',
        oneOf: times(reps, (i) => ({
          properties: {
            ...nums,
            extra: { type: 'object', required: i ? ['absent'] : [] },
          },
          additionalProperties: false,
        })),
      },
    ],
    [
      'strip: nothing fits, and one side forbids',
      'strip',
      wide,
      {
        type: 'object',
        properties: nums,
        additionalProperties: false,
        anyOf: times(reps, () => ({ required: ['absent'] })),
      },
    ],
    [
      'strip: a list nothing fits, and one side forbids',
      'strip',
      times(n, (i) => ({ a: i, junk: 1 })),
      {
        type: 'array',
        items: { properties: { a: {} }, additionalProperties: false },
        anyOf: times(reps, () => ({ minItems: n + 1 })),
      },
    ],
    [
      'strip: a list of types beside a union, none of them it',
      'strip',
      { a: 1 },
      { type: times(n, () => 'number'), anyOf: times(reps, () => ({})) },
    ],
    [
      'strip: a list of types beside oneOf, none of them it',
      'strip',
      { a: 1 },
      { type: times(n, () => 'number'), oneOf: times(reps, () => ({})) },
    ],
    [
      'required, a long name that is absent',
      'check',
      { a: 1 },
      { anyOf: times(reps, () => ({ required: [absent] })) },
    ],
    [
      'required, a name too long for V8 to hash, among others as long',
      'check',
      longNamed,
      { anyOf: times(reps, () => ({ required: [unhashed] })) },
    ],
    [
      'required, a name too long for V8 to hash, others as long elsewhere',
      'check',
      { a: 1 },
      { anyOf: times(reps, () => ({ required: [unhashed] })) },
    ],
    [
      'strip: refused, naming a long key',
      'strip',
      { a: 1 },
      { type: 'object', required: [flat('r'.repeat(200 * n))] },
    ],
    [
      'strip: names V8 hashes by their length alone',
      'strip',
      longNamed,
      {
        type: 'object',
        anyOf: [
          ...times(reps, () => ({
            additionalProperties: {},
            required: ['absent'],
          })),
          { additionalProperties: {} },
        ],
      },
    ],
    [
      'multipleOf, sizes far apart',
      'check',
      1.7e308,
      { anyOf: times(reps * 10, () => ({ multipleOf: 5e-300 })) },
    ],
    [
      'multipleOf, ordinary sizes',
      'check',
      12.35,
      { anyOf: times(reps * 10, () => ({ multipleOf: 0.1 })) },
    ],
    [
      'strip: two unions that cannot be merged',
      'strip',
      { k: wide },
      {
        type: 'object',
        properties: {
          k: { anyOf: [{ properties: nums, additionalProperties: false }] },
        },
        anyOf: [
          ...times(reps, () => ({
            properties: {
              k: { anyOf: [{ properties: nums, additionalProperties: false }] },
            },
            required: ['absent'],
          })),
          {},
        ],
      },
    ],
  ]
  return rows
}

/** Runs one row, counting: the steps it reports. */
export function stepsOf(
  [, door, value, schema]: Row,
  limit = Infinity,
  from: Pick<
    typeof import('./schema-check'),
    'checkSchema' | 'stripToSchema'
  > = { checkSchema, stripToSchema }
): number {
  let steps = 0
  const work: Work = (k) => {
    steps += k
    if (steps > limit) throw new Error('limit')
  }
  if (door === 'check') from.checkSchema(value, schema, undefined, work)
  else from.stripToSchema(value, schema, setKey, work)
  return steps
}

/** What costs more by the key when there are a great many of them. */
export function hugeRows(n: number): Row[] {
  const wide = keyed(n, (i) => i)
  const closed = { additionalProperties: false }
  return [
    [
      'a very wide object, listed',
      'check',
      wide,
      { type: 'object', anyOf: times(4, () => closed) },
    ],
    [
      'a very wide dictionary',
      'check',
      wide,
      { type: 'object', additionalProperties: { type: 'number' } },
    ],
    [
      'strip: a very wide dictionary',
      'strip',
      wide,
      { type: 'object', additionalProperties: {} },
    ],
  ]
}

/** Each row's time per step: of enough runs to time, the quickest of several readings. */
export function measure(
  n: number,
  reps: number
): Array<{ name: string; steps: number; usPerStep: number }> {
  return timed(workRows(n, reps))
}

export function timed(
  rows: Row[]
): Array<{ name: string; steps: number; usPerStep: number }> {
  return rows.map((row) => {
    const steps = stepsOf(row)
    const reading = (runs: number): number => {
      const worked = stopwatch()
      for (let i = 0; i < runs; i++) stepsOf(row)
      return (worked() * 1000) / runs
    }
    let runs = 1
    while (runs < 5_000 && reading(runs) * runs < 1_000) runs *= 4
    let us = Infinity
    const began = performance.now()
    for (let i = 0; i < 30 && (i < 5 || performance.now() - began < 80); i++)
      us = Math.min(us, reading(runs))
    return { name: row[0], steps, usPerStep: us / steps }
  })
}

// --- the doors ---------------------------------------------------------------------------

export interface Reading {
  name: string
  fuel: number
  ms: number
  error: string | undefined
}

const program = (source: string): any => transpile(source).ast
const TRY = (call: string) =>
  `let r = 'refused'
  try { ${call} } catch (e) { r = 'refused' }
  return { r }`

/** Every place a schema the GUEST chose meets a value: how to run it, given the two. */
const DOORS: Record<
  string,
  (schema: Json, value: unknown) => { ast: any; args: Json }
> = {
  filter: (schema, value) => ({
    ast: program(
      `function f(v: any, sc: any) { ${TRY("filter(v, sc); r = 'ok'")} }`
    ),
    args: { v: value, sc: schema },
  }),
  'Schema.isValid': (schema, value) => ({
    ast: program(
      `function f(v: any, sc: any) { ${TRY('r = Schema.isValid(v, sc)')} }`
    ),
    args: { v: value, sc: schema },
  }),
  'a v1 return schema': (schema, value) => ({
    // hand-built: a persisted format the transpiler no longer writes
    ast: {
      op: 'seq',
      steps: [
        { op: 'varSet', key: 'v', value: { $kind: 'arg', path: 'v' } },
        { op: 'return', schema: { type: 'object', properties: { v: schema } } },
      ],
    },
    args: { v: value },
  }),
  "the run's inputSchema": (schema, value) => ({
    ast: {
      ...program(`function f(v: any) { return { r: 'ok' } }`),
      inputSchema: { type: 'object', properties: { v: schema } },
    },
    args: { v: value },
  }),
  "the run's outputSchema": (schema, value) => ({
    ast: {
      ...program(`function f(v: any) { return { v } }`),
      outputSchema: { type: 'object', properties: { v: schema } },
    },
    args: { v: value },
  }),
  "a sub-agent's inputSchema": (schema, value) => ({
    ast: program(
      `function f(v: any, child: any) { const r = agentRun({ agentId: child, input: { v } })
  return { r } }`
    ),
    args: {
      v: value,
      child: {
        ...program(`function g(v: any) { return { r: 'ok' } }`),
        inputSchema: { type: 'object', properties: { v: schema } },
      },
    },
  }),
  "a sub-agent's outputSchema": (schema, value) => ({
    ast: program(
      `function f(v: any, child: any) { const r = agentRun({ agentId: child, input: { v } })
  return { r } }`
    ),
    args: {
      v: value,
      child: {
        ...program(`function g(v: any) { return { v } }`),
        outputSchema: { type: 'object', properties: { v: schema } },
      },
    },
  }),
}
export const DOOR_NAMES = Object.keys(DOORS)

/** One long string at 4,096 places: `d = [d, d]`, and a schema as deep. */
const shared = (leaf: Json, text: string): { schema: Json; value: unknown } => {
  let schema = leaf
  let value: unknown = text
  for (let i = 0; i < 12; i++) {
    schema = { type: 'array', items: schema }
    value = [value, value]
  }
  return { schema, value }
}

/** Nested unions that fail late, over a wide value: each level multiplies what one reads. */
const nestedWide = (levels: number, kinds: number, keys: number) => {
  const wide = keyed(keys, (i) => i)
  let schema: Json = { type: 'object' }
  let value: Json = { ...wide }
  for (let i = 0; i < levels; i++) {
    const next = schema
    schema = {
      type: 'object',
      properties: { k: next },
      anyOf: times(kinds, () => ({
        properties: { k: { type: 'object' } },
        additionalProperties: false,
      })),
    }
    value = { k: value, ...wide }
  }
  return { schema, value }
}

export function doorCases(): Array<{
  name: string
  schema: Json
  value: unknown
}> {
  const L = 300_000
  const q = flat('q'.repeat(L))
  const text: Array<[string, Json, string]> = [
    ['email', { type: 'string', format: 'email' }, q],
    ['uuid', { type: 'string', format: 'uuid' }, q],
    ['ipv4', { type: 'string', format: 'ipv4' }, flat('1'.repeat(L))],
    ['date', { type: 'string', format: 'date' }, flat('1'.repeat(L))],
    [
      'date-time',
      { type: 'string', format: 'date-time' },
      flat('2024-01-01T00:00:00.' + '1'.repeat(L)),
    ],
    ['emoji', { type: 'string', format: 'emoji' }, q],
    ['const', { const: flat('q'.repeat(L - 1) + 'b') }, q],
    ['enum', { enum: [flat('q'.repeat(L - 1) + 'b'), q] }, q],
  ]
  return [
    ...text.map(([name, leaf, t]) => ({
      name: `${name}, one string at 4,096 places`,
      // the other branch fits, so that every place is read
      ...shared({ anyOf: [leaf, { type: 'string' }] }, t),
    })),
    ...text.map(([name, leaf, t]) => ({
      name: `${name}, one string and 1,000 branches`,
      schema: {
        type: 'object',
        properties: { t: { type: 'string', anyOf: times(1000, () => leaf) } },
      },
      value: { t },
    })),
    {
      name: 'a long list of types beside a union',
      schema: {
        type: 'object',
        properties: {
          t: {
            type: 'array',
            items: {
              type: times(4_000, () => 'number'),
              anyOf: times(1_500, () => false),
            },
          },
        },
      },
      value: { t: times(20, () => ({ a: 1 })) },
    },
    {
      name: 'a long name that is absent, at many places',
      schema: {
        type: 'object',
        properties: {
          t: {
            type: 'array',
            items: {
              type: 'object',
              anyOf: [
                ...times(200, () => ({ required: [flat('r'.repeat(16_000))] })),
                {},
              ],
            },
          },
        },
      },
      value: { t: times(250, () => ({ a: 1 })) },
    },
    {
      name: 'numbers far apart in size',
      schema: {
        type: 'object',
        properties: {
          t: {
            type: 'array',
            items: {
              anyOf: [...times(500, () => ({ multipleOf: 5e-300 })), {}],
            },
          },
        },
      },
      value: { t: times(500, () => 1.7e308) },
    },
    ...workRows(400, 8).map(([name, , value, schema]) => ({
      name: `wide: ${name}`,
      schema: { type: 'object', properties: { w: schema } },
      value: { w: value },
    })),
    ...(
      [
        [15, 3, 2000],
        [28, 2, 300],
        [6, 12, 3000],
      ] as const
    ).map(([levels, kinds, keys]) => ({
      name: `${levels} levels of ${kinds} closed branches over ${keys} keys`,
      ...nestedWide(levels, kinds, keys),
    })),
  ]
}

/** Every case through every door, the quickest of three readings. */
export async function doors(fuel: number): Promise<Reading[]> {
  const out: Reading[] = []
  const vm = new AgentVM()
  for (const c of doorCases())
    for (const [door, make] of Object.entries(DOORS)) {
      const { ast, args } = make(c.schema, c.value)
      let ms = Infinity
      let r: any
      for (let i = 0; i < 3; i++) {
        const worked = stopwatch()
        r = await vm.run(ast, args, {
          fuel,
          timeoutMs: 60_000,
          argsMaxBytes: 1 << 30,
        })
        ms = Math.min(ms, worked())
        if (ms * 1000 < fuel * 100) break
      }
      out.push({
        name: `${door}: ${c.name}`,
        fuel: r.fuelUsed,
        ms,
        error: r.error?.message,
      })
    }
  return out
}

/** One schema at 4,096 places: each level holds the one below it twice. */
const sharedSchema = (): Json => {
  let schema: Json = { type: 'string' }
  for (let i = 0; i < 12; i++)
    schema = { type: 'object', properties: { a: schema, b: schema } }
  return schema
}

/**
 * Schemas and examples that take a great deal of READING, whatever is then checked: a program that
 * hands one over again and again until its fuel is gone, several times in one expression where
 * nothing refuses it, since no deadline comes between two calls there.
 */
export function admissionCases(): Array<{
  name: string
  /** run once, before the loop */
  before?: string
  body: string
  sc: unknown
}> {
  const nothing = (n: number): Json => keyed(n, () => undefined)
  const types = (n: number): Json => ({ type: times(n, () => 'string') })
  const at = (n: number, x: unknown): Json => keyed(n, () => x)
  const many = (n: number, call: string) =>
    `n = [${times(n, () => call).join(', ')}].length`
  const caught = (call: string) => `try { ${call} } catch (e) { n = n + 1 }`
  let deep: Json = { type: 'nothing' }
  for (let i = 0; i < 20; i++)
    deep = {
      type: 'object',
      properties: { ['p'.repeat(20_000) + i]: deep },
    }
  return [
    {
      name: 'keys that hold nothing, at many places',
      body: caught('filter({ a: 1 }, sc)'),
      sc: { type: 'object', anyOf: Object.values(at(2_048, nothing(9_000))) },
    },
    {
      name: 'keys that hold nothing, admitted',
      body: many(40, 'Schema.isValid(1, sc)'),
      sc: { type: 'number', anyOf: Object.values(at(10, nothing(900))) },
    },
    {
      name: 'a list of types in an example, at many places',
      body: caught('filter({ a: 1 }, sc)'),
      sc: at(1_024, types(9_999)),
    },
    {
      name: 'a list of types in an example, admitted',
      body: many(40, 'Schema.isValid(1, sc)'),
      sc: at(8, types(1_000)),
    },
    {
      name: 'an example of many fields',
      body: many(40, 'Schema.isValid(1, sc)'),
      sc: at(4_000, 1),
    },
    {
      name: 'a schema with shared parts, kept',
      body: many(4, 'Schema.array(sc)'),
      sc: sharedSchema(),
    },
    {
      name: 'a union of one such schema, many times',
      body: 'n = Schema.union(sc).anyOf.length',
      sc: Object.values(at(200, sharedSchema())),
    },
    {
      name: 'a schema refused at the end of long names',
      body: caught('filter({ a: 1 }, sc)'),
      sc: deep,
    },
    {
      name: 'an example that contains itself',
      before: ITSELF,
      body: caught('filter({ a: 1 }, sc)'),
      // first, so that it goes down before it has counted the rest
      sc: { a: [], ...at(9_000, 1) },
    },
    {
      name: 'tools that share a schema of keys that hold nothing',
      body: "n = llmPredict({ prompt: 'x', options: { tools: sc } })",
      sc: Object.values(at(2_000, sharedTool())),
    },
    {
      name: 'the same, through the battery atom',
      body: "n = llmPredictBattery({ system: 'x', user: 'y', tools: sc })",
      sc: Object.values(at(2_000, sharedTool())),
    },
  ]
}

/** Put the argument inside itself, as a program can. */
const ITSELF = 'const xs = sc.a\n  xs.push(sc)'

const sharedTool = (): Json => ({
  type: 'function',
  function: { name: 'f', parameters: keyed(9_000, () => undefined) },
})

const MODEL: any = {
  llm: { predict: async () => 'x' },
  llmBattery: { predict: async () => ({ content: 'x' }) },
}

/** Every such program, run until its fuel is gone. */
export async function admissions(fuel: number): Promise<Reading[]> {
  const out: Reading[] = []
  const vm = new BatteryVM(batteryAtoms)
  for (const { name, before = '', body, sc } of admissionCases()) {
    const ast = {
      ...program(`function f(sc: any) {
  let n = 0
  ${before}
  while (true) { ${body} }
  return { n }
}`),
      // its own check of its arguments would stop at how many places share a part
      inputSchema: undefined,
    }
    let ms = Infinity
    let r: any
    for (let i = 0; i < 3; i++) {
      const worked = stopwatch()
      r = await vm.run(
        ast,
        { sc },
        { fuel, timeoutMs: 60_000, argsMaxBytes: 1 << 30, capabilities: MODEL }
      )
      ms = Math.min(ms, worked())
      if (ms * 1000 < fuel * 100) break
    }
    out.push({ name, fuel: r.fuelUsed, ms, error: r.error?.message })
  }
  return out
}

/** One call that is given 10,000 tools and all the fuel there is: what stops it is a count. */
export async function unlimited(): Promise<Reading> {
  const ast = {
    ...program(`function f(sc: any) {
  const r = llmPredict({ prompt: 'x', options: { tools: sc } })
  return { r }
}`),
    inputSchema: undefined,
  }
  const t = performance.now()
  const r = await new BatteryVM(batteryAtoms).run(
    ast,
    { sc: Array(10_000).fill(sharedTool()) },
    { fuel: Infinity, timeoutMs: 60_000, capabilities: MODEL }
  )
  return {
    name: 'tools, with all the fuel there is',
    fuel: 0,
    ms: performance.now() - t,
    error: r.error?.message,
  }
}

/** The most this process ever held, in megabytes, having read one wide example that does or does not hold itself. */
export async function memory(itself: boolean): Promise<number> {
  const ast = {
    ...program(`function f(sc: any) {
  ${itself ? ITSELF : ''}
  ${TRY("filter({ a: 1 }, sc); r = 'ok'")}
}`),
    inputSchema: undefined,
  }
  const sc = { a: [], ...keyed(9_900, () => 1) }
  await new AgentVM().run(ast, { sc }, { argsMaxBytes: 1 << 30 })
  return peakMB()
}

/** Run by itself (in `node`): `measure`, `doors <fuel>`, `admissions <fuel>`,
 * `unlimited` or `memory <itself|not>`, as JSON. */
if (process.argv[2] === 'measure')
  console.log(
    JSON.stringify([
      ...measure(3000, 20),
      ...measure(30, 1500),
      ...timed(hugeRows(200_000)),
    ])
  )
else if (process.argv[2] === 'doors')
  doors(Number(process.argv[3])).then((r) => console.log(JSON.stringify(r)))
else if (process.argv[2] === 'admissions')
  admissions(Number(process.argv[3])).then((r) =>
    console.log(JSON.stringify(r))
  )
else if (process.argv[2] === 'unlimited')
  unlimited().then((r) => console.log(JSON.stringify(r)))
else if (process.argv[2] === 'memory')
  memory(process.argv[3] === 'itself').then((r) => console.log(r))
