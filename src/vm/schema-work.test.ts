/**
 * A schema check costs what it takes, however the schema and the value are made (0.14.10).
 *
 * What a check does depends on how the two MEET: the branches of a union tried in turn, the keys
 * beside them merged into each, all the keys of a wide object listed before the first one is
 * refused, a long string read by a format at every place that holds it. The VM charged an estimate
 * made from the two sizes (schema nodes × data paths) and handed the work to a library that does
 * not count it. Now every check of a schema a GUEST chose goes through the VM's own
 * (`schema-check.ts`), which reports each step before or as it takes it, and pays for whatever
 * goes past the estimate (`stepsPaidFrom`).
 *
 * What is held here, and how:
 *   - each KIND of step takes at most its price, timed on Bun and in a real `node`, over values
 *     and schemas made of a great many of that thing (`schema-work.probe.ts`, bundled from this
 *     source, so no row waits for a build);
 *   - every DOOR (`filter`, `Schema.isValid`, a v1 `return` schema, the run's and a sub-agent's
 *     inputSchema and outputSchema) keeps to the pace of its fuel on those shapes, on one long
 *     string read at thousands of places, and on nested unions over wide values, on both engines;
 *   - 540 GENERATED ways a union can nest answer or are refused in time;
 *   - an ordinary check still costs its estimate and no more;
 *   - every loop and listing in `schema-check.ts` is listed with the report that covers it, and
 *     taking any one report out makes a row here count less.
 */
import { afterAll, beforeAll, describe, it, expect } from 'bun:test'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ts from 'typescript'
import { AgentVM } from './index'
import { AgentVM as AstVM } from './ast'
import { transpile } from '../lang/index'
import { s } from 'tosijs-schema'
import {
  admitGuestSchemaShape,
  MAX_UNPAID_STEPS,
  schemaReader,
  SCHEMA_READ_STEPS,
  SCHEMA_STEP_FUEL,
  VALIDATION_FUEL_PER_STEP,
} from './runtime'
import {
  admissionCases,
  admissions,
  DOOR_NAMES,
  doorCases,
  doors,
  hugeRows,
  measure,
  timed,
  stepsOf,
  unlimited,
  workRows,
  type Reading,
} from './schema-work.probe'
import { checkSchema, stripToSchema, type Work } from './schema-check'
import { withinPace, PACE_TAG } from './pace-verdict.probe'

type Json = Record<string, any>

/** How a part declares the key the next level is under. */
const DECLARES: Record<string, (next: Json) => Json> = {
  'by name': (next) => ({ properties: { k: next } }),
  'as every other key': (next) => ({ additionalProperties: next }),
}
/** What the other parts of the node say about that key. */
const OTHERS: Record<string, () => Json> = {
  nothing: () => ({}),
  'anything ({})': () => ({ properties: { k: {} } }),
  'anything (true)': () => ({ properties: { k: true } }),
  'an object': () => ({ properties: { k: { type: 'object' } } }),
  'an object with a key of its own': () => ({
    properties: {
      k: { type: 'object', properties: { x: { type: 'number' } } },
    },
  }),
}
/** Where the next level's own union is, from the key. */
const STEP: Record<
  string,
  { schema: (n: Json) => Json; value: (v: unknown) => unknown }
> = {
  'at the key': { schema: (n) => n, value: (v) => v },
  'one property in': {
    schema: (n) => ({ type: 'object', properties: { q: n } }),
    value: (v) => ({ q: v }),
  },
  'in a list': {
    schema: (n) => ({ type: 'array', items: n }),
    value: (v) => [v],
  },
}
const UNION: Record<string, (a: Json, b: Json, other: Json) => Json> = {
  anyOf: (a, b) => ({ anyOf: [a, b] }),
  oneOf: (a, b) => ({ oneOf: [a, b] }),
  'both unions': (a, b, other) => ({
    anyOf: [a, b],
    oneOf: [{ ...other, required: ['absent'] }, other],
  }),
}
const PLACES = ['beside the union', 'the first branch', 'the second branch']

interface Case {
  name: string
  schema: (levels: number) => Json
  value: (levels: number) => unknown
}
// The next level is in ONE part of a node (in two, the schema itself doubles per level, and the
// admission's limit on its size is what stops it).
const cases: Case[] = []
for (const [u, union] of Object.entries(UNION))
  for (const place of PLACES)
    for (const [d, declares] of Object.entries(DECLARES))
      for (const [o, others] of Object.entries(OTHERS))
        for (const [st, step] of Object.entries(STEP))
          for (const fails of [true, false])
            cases.push({
              name: `${u}; the next level in ${place}, ${d}; the others say ${o}; its union ${st}; ${
                fails ? 'the first branch fails' : 'either branch fits'
              }`,
              schema: (levels) => {
                let s: Json = { type: 'object' }
                for (let i = 0; i < levels; i++) {
                  const at = (p: string): Json =>
                    p === place ? declares(step.schema(s)) : others()
                  const first = at(PLACES[1])
                  s = {
                    type: 'object',
                    ...at(PLACES[0]),
                    ...union(
                      fails ? { ...first, required: ['absent'] } : first,
                      at(PLACES[2]),
                      others()
                    ),
                  }
                }
                return s
              },
              value: (levels) => {
                let v: unknown = { v: 1 }
                for (let i = 0; i < levels; i++)
                  v = { k: step.value(v), extra: 1 }
                return v
              },
            })

const nodes = (x: unknown): number =>
  x !== null && typeof x === 'object'
    ? 1 + Object.values(x).reduce((n: number, y) => n + nodes(y), 0)
    : 1

/** Nested as far as any case is: inside the 64 levels a schema may have. */
const LEVELS: Record<string, number> = {}
for (const c of cases) LEVELS[c.name] = / at the key/.test(c.name) ? 30 : 15

/** The guest's program: `filter` with a schema written into it. */
const filterProgram = (schema: Json) =>
  transpile(
    `function f(v: any) { let r = null
  try { r = filter(v, ${JSON.stringify(schema)}) } catch (e) { r = 'refused' }
  return { r } }`
  ).ast
/** A v1 program (a persisted format, which the transpiler no longer writes): a `return` schema. */
const returnProgram = (schema: Json): any => ({
  op: 'seq',
  steps: [
    { op: 'varSet', key: 'v', value: { $kind: 'arg', path: 'v' } },
    { op: 'return', schema: { type: 'object', properties: { v: schema } } },
  ],
})

const COUNTS: Record<string, number> = {
  'a closed object refused at its first key': 1176,
  'a closed object refused at its last key': 1914,
  'a dictionary': 744,
  'a dictionary, every value read': 3378,
  'a dictionary refused at its first value': 1200,
  'properties refused at the first': 1200,
  'properties that are absent': 1938,
  'properties, every value read': 3378,
  'a cap on properties': 1164,
  'a cap on properties beside a union': 1164,
  'required, present': 816,
  'a list of types, none of them it': 2964,
  'a list of types, and null': 2964,
  'a list of types beside a union': 5124,
  'an enum of numbers': 804,
  'an enum of short strings': 804,
  'an enum of long strings': 2574,
  'a list, every item read': 2280,
  'a tuple': 2280,
  'small branches': 732,
  'small branches, oneOf': 732,
  'a long const': 198,
  'a long const of two-byte characters': 198,
  'a long const, one byte against two': 198,
  email: 1524,
  uuid: 1524,
  ipv4: 1524,
  'date-time': 1548,
  emoji: 7284,
  'emoji, two bytes a character': 7284,
  'the emoji pattern': 1224,
  'strip: a dictionary': 1336,
  'strip: properties': 1336,
  'strip: properties that are absent': 616,
  'strip: a list': 736,
  'strip: a list of objects': 2056,
  'strip: a tuple': 736,
  'strip: small branches': 5317,
  'strip: branches with a key beside them': 7729,
  'strip: wide branches': 11938,
  'strip: wide keywords beside a union': 11953,
  'strip: wide on both sides': 37243,
  'strip: wide, closed on both sides': 41953,
  'strip: closed branches': 763,
  'strip: a schema with many keywords': 7873,
  'strip: oneOf, sizes compared': 23851,
  'strip: nothing fits, and one side forbids': 12031,
  'strip: a list nothing fits, and one side forbids': 3278,
  'strip: a list of types beside a union, none of them it': 3450,
  'strip: a list of types beside oneOf, none of them it': 5634,
  'required, a long name that is absent': 996,
  'required, a name too long for V8 to hash, among others as long': 128316,
  'required, a name too long for V8 to hash, others as long elsewhere': 12426,
  'strip: refused, naming a long key': 3920,
  'strip: names V8 hashes by their length alone': 38038,
  'multipleOf, sizes far apart': 529,
  'multipleOf, ordinary sizes': 852,
  'strip: two unions that cannot be merged': 4686,
}
/** What one node of the estimate pays for, in steps. */
const STEPS_PER_ESTIMATE = VALIDATION_FUEL_PER_STEP / SCHEMA_STEP_FUEL
const FUEL = 200
/** Microseconds a unit of fuel may take (hostile-pace.test.ts holds the whole VM to it). */
const US_PER_FUEL = 100

describe('a strip is paid for by the steps it takes', () => {
  it('the generator makes schemas the estimate is far too small for', () => {
    // Apparatus: counted, not timed. If no case outgrows sizes multiplied, nothing here is tested.
    let grew = 0
    const doors = new Set<string>()
    for (const c of cases) {
      const at = (levels: number) => {
        let n = 0
        const LIMIT = 2_000_000
        const work: Work = (k) => {
          n += k
          if (n > LIMIT) throw new Error('limit')
        }
        try {
          stripToSchema(
            c.value(levels),
            c.schema(levels),
            (o, k, v) => void (o[k] = v),
            work
          )
        } catch (e: any) {
          if (e.message !== 'limit') throw e
        }
        return n
      }
      const levels = LEVELS[c.name]
      const paid = nodes(c.schema(levels)) * nodes(c.value(levels))
      if (at(levels) > 10 * paid) {
        grew++
        doors.add(c.name.split(';')[0])
      }
    }
    expect(cases.length).toBe(540)
    expect(grew).toBeGreaterThan(20)
    expect([...doors].sort()).toEqual(['anyOf', 'both unions', 'oneOf'])
  }, 120_000)

  for (const [door, program] of [
    ['filter', filterProgram],
    ['a v1 return schema', returnProgram],
  ] as const)
    for (const [entry, VM] of [
      ['vm', AgentVM],
      ['vm-ast', AstVM],
    ] as const)
      it(`${door} on ${entry}: every case answers or is refused, at the pace of its fuel${PACE_TAG}`, async () => {
        const vm = new VM()
        const slow: string[] = []
        let refused = 0
        let answered = 0
        for (const c of cases) {
          const levels = LEVELS[c.name]
          const ast = program(c.schema(levels))
          const v = c.value(levels)
          let best = Infinity
          for (let reading = 0; reading < 3; reading++) {
            const t = performance.now()
            const r = await vm.run(
              ast,
              { v },
              { fuel: FUEL, timeoutMs: 60_000 }
            )
            const us = (performance.now() - t) * 1000
            if (reading === 0) {
              if (r.error) {
                expect(r.error.message, c.name).toMatch(
                  /Out of Fuel|Too large|too deep|deep/i
                )
                refused++
              } else answered++
            }
            // the first run compiles; a millisecond is allowed for the run itself
            best = Math.min(best, (us - 1000) / Math.max(r.fuelUsed, 1))
            if (withinPace(best, US_PER_FUEL)) break
          }
          if (!withinPace(best, US_PER_FUEL))
            slow.push(`${best.toFixed(0)} us/fuel, ${levels} levels: ${c.name}`)
        }
        expect(slow).toEqual([])
        expect(refused).toBeGreaterThan(0)
        expect(answered).toBeGreaterThan(0)
      }, 240_000)

  it('an ordinary check costs its estimate, and no more', () => {
    // Counted: the steps against what is charged for the two sizes before the strip begins. The
    // first draft of this tried every branch on values that have nothing to strip, and made a
    // list of one-of-twenty strings five times dearer.
    const str = { type: 'string' }
    const num = { type: 'number' }
    const obj = (p: Json, more: Json = {}): Json => ({
      type: 'object',
      properties: p,
      required: Object.keys(p),
      ...more,
    })
    const times = <T>(n: number, f: (i: number) => T): T[] =>
      Array.from({ length: n }, (_, i) => f(i))
    const kinds = (n: number) =>
      times(n, (i) =>
        obj({
          kind: { const: `k${i}` },
          rows: { type: 'array', items: obj({ a: num, [`f${i}`]: str }) },
        })
      )
    const list = (items: Json): Json => ({ type: 'array', items })
    let tree: Json = obj({ text: str })
    let comment: Json = { text: 'x', junk: 1 }
    for (let i = 0; i < 6; i++) {
      tree = obj({ text: str, replies: list(tree) })
      comment = { text: 'x', replies: [comment, comment], junk: 1 }
    }
    const ORDINARY: Array<[string, Json, unknown]> = [
      [
        'rows',
        list(obj({ a: num, b: str })),
        times(500, () => ({ a: 1, b: 'x', junk: true })),
      ],
      [
        'one of twenty strings',
        list({ type: 'string', anyOf: times(20, (i) => ({ const: `k${i}` })) }),
        times(500, (i) => `k${i % 20}`),
      ],
      [
        'a number, a string or null',
        list({ anyOf: [num, str, { type: 'null' }] }),
        times(500, (i) => (i % 3 ? i : 'a')),
      ],
      [
        'objects told apart by a kind, with a key beside the union',
        list({
          type: 'object',
          properties: { id: num },
          anyOf: times(10, (i) =>
            obj({ kind: { const: `k${i}` }, [`v${i}`]: num })
          ),
        }),
        times(500, (i) => ({
          id: i,
          kind: `k${i % 10}`,
          [`v${i % 10}`]: 1,
          junk: 'x',
        })),
      ],
      [
        'twenty kinds, each with rows',
        list({ anyOf: kinds(20) }),
        times(100, (i) => ({
          kind: `k${i % 20}`,
          rows: times(3, () => ({ a: 1, [`f${i % 20}`]: 'x', junk: 1 })),
        })),
      ],
      [
        'oneOf',
        { type: 'object', oneOf: kinds(5) },
        { kind: 'k3', rows: times(200, () => ({ a: 1, f3: 'x', junk: 1 })) },
      ],
      ['a tree', tree, comment],
      [
        'a dictionary of numbers',
        { type: 'object', additionalProperties: num },
        Object.fromEntries(times(500, (i) => [`key${i}`, i])),
      ],
      [
        'formats',
        list(
          obj({
            email: { type: 'string', format: 'email' },
            at: { type: 'string', format: 'date-time' },
            id: { type: 'string', format: 'uuid' },
          })
        ),
        times(200, () => ({
          email: 'someone.with.a.name@example.com',
          at: '2024-01-01T00:00:00Z',
          id: '123e4567-e89b-12d3-a456-426614174000',
          junk: 1,
        })),
      ],
      [
        'an email or a phone number',
        list({
          type: 'object',
          properties: { name: str, email: str, phone: str },
          anyOf: [{ required: ['email'] }, { required: ['phone'] }],
        }),
        times(500, (i) => ({
          name: 'n',
          [i % 2 ? 'email' : 'phone']: 'x',
          junk: 1,
        })),
      ],
      [
        'an object or null',
        list({ anyOf: [obj({ a: num, b: str }), { type: 'null' }] }),
        times(500, (i) => (i % 5 ? { a: 1, b: 'x', junk: 1 } : null)),
      ],
      // the library's memo, without which these cost 25 to 130 times more
      ...(
        [
          [10, 4],
          [5, 5],
          [3, 6],
        ] as const
      ).map(([n, levels]): [string, Json, unknown] => {
        let schema: Json = obj({ leaf: num })
        let value: Json = { leaf: 1, junk: 1 }
        for (let l = 0; l < levels; l++) {
          schema = {
            type: 'object',
            properties: { id: num, child: schema },
            anyOf: times(n, (i) => ({
              properties: { kind: { const: `k${i}` }, [`v${i}`]: num },
              required: ['kind'],
            })),
          }
          value = {
            id: l,
            child: value,
            kind: `k${n - 1}`,
            [`v${n - 1}`]: 1,
            junk: 1,
          }
        }
        return [
          `${n} kinds, ${levels} levels, a child beside them`,
          schema,
          value,
        ]
      }),
    ]
    const dearer: string[] = []
    for (const [name, schema, value] of ORDINARY) {
      let steps = 0
      const r = stripToSchema(
        value,
        schema,
        (o, k, v) => void (o[k] = v),
        (n) => void (steps += n)
      )
      expect(r.ok, name).toBe(true)
      expect(JSON.stringify(r), name).not.toContain('junk')
      const paid = STEPS_PER_ESTIMATE * nodes(schema) * nodes(value)
      if (steps > paid) dearer.push(`${name}: ${steps} steps, ${paid} paid for`)
      let checking = 0
      expect(
        checkSchema(r.ok && r.value, schema, undefined, (n) => {
          checking += n
        }),
        name
      ).toBe(true)
      if (checking > paid)
        dearer.push(`${name}, checked: ${checking} steps, ${paid} paid for`)
    }
    expect(dearer).toEqual([])
  })

  /** Microseconds a unit of fuel, of a program that does one thing until its fuel is gone. */
  const paceOf = async (body: string, args: Json): Promise<number> => {
    const { ast } = transpile(`function f(sc: any, v: any) {
  let n = 0
  while (true) { ${body} }
  return { n }
}`)
    let best = Infinity
    let readings = 0
    const ends = new Set<string | undefined>()
    // once at least: where the pace is not judged, every reading is within it, no reading
    // included, and the program must still run there
    do {
      const t = performance.now()
      const r = await new AstVM().run(ast, args, {
        fuel: 1_000,
        timeoutMs: 60_000,
        argsMaxBytes: 1 << 30,
      })
      ends.add(r.error?.message)
      // twenty milliseconds for the arguments, which are admitted once
      const us = (performance.now() - t - 20) * 1000
      best = Math.min(best, us / 1_000)
      // the quickest is the price; on a busy machine it can take a few tries to see it
    } while (++readings < 8 && !withinPace(best, US_PER_FUEL))
    // once, however many readings it took: the dogfood gate compares the number of checks
    expect([...ends]).toEqual(['Out of Fuel'])
    return best
  }

  it(`a schema that is refused costs what reading it does${PACE_TAG}`, async () => {
    // caught and tried again, thousands of times: a refusal that cost nothing would be free work
    const wide = Object.fromEntries(
      Array.from({ length: 100_000 }, (_, i) => [`key${i}`, 1])
    )
    const REFUSED: Record<string, Json> = {
      'at its last node': {
        type: 'object',
        anyOf: [
          ...Array.from({ length: 4_000 }, () => ({ type: 'string' })),
          { type: 'string', pattern: '^a' },
        ],
      },
      'for its many properties': { type: 'object', properties: wide },
      'for a list of types too long to read': {
        type: Array.from({ length: 200_000 }, () => 'string'),
      },
      'as an example too wide to convert': wide,
    }
    const slow: string[] = []
    for (const [why, sc] of Object.entries(REFUSED)) {
      const pace = await paceOf(
        'try { filter({}, sc) } catch (e) { n = n + 1 }',
        { sc, v: 0 }
      )
      if (!withinPace(pace, US_PER_FUEL))
        slow.push(`${why}: ${pace.toFixed(0)} us/fuel`)
    }
    expect(slow).toEqual([])
  }, 120_000)

  it(`a schema's text costs nothing to check against, because it is not copied${PACE_TAG}`, async () => {
    const title = 'q'.repeat(500_000)
    const sc = {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [
          `k${i}`,
          { type: 'number', title },
        ])
      ),
    }
    // many calls in one expression, which no deadline can come between
    const calls = Array.from({ length: 200 }, () => 'filter(v, sc)').join(', ')
    expect(
      withinPace(
        await paceOf(`n = [${calls}].length`, { sc, v: { k1: 1 } }),
        US_PER_FUEL
      )
    ).toBe(true)
  }, 120_000)

  it('with fuel: Infinity it stops at a number of steps, instead of running on', async () => {
    const more = new Error('more')
    const runsOn = (x: Case): boolean => {
      let steps = 0
      try {
        stripToSchema(
          x.value(30),
          x.schema(30),
          (o, k, v) => void (o[k] = v),
          (n) => {
            steps += n
            if (steps > MAX_UNPAID_STEPS) throw more
          }
        )
      } catch (e) {
        if (e !== more) throw e
        return true
      }
      return false
    }
    // one that would run on: the ones with a union at the key itself, both kinds on the node
    const c = cases.find((x) => /^both unions/.test(x.name) && runsOn(x))!
    expect(c).toBeDefined()
    const t = performance.now()
    const r = await new AstVM().run(
      filterProgram(c.schema(30)),
      { v: c.value(30) },
      { fuel: Infinity, timeoutMs: 60_000 }
    )
    expect(r.result?.r).toBe('refused')
    expect(performance.now() - t).toBeLessThan(10_000)
  }, 60_000)
})

// --- both engines ------------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), 'tjs-schema-work-'))
const bundled = join(dir, 'probe.mjs')
beforeAll(async () => {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'schema-work.probe.ts')],
    target: 'node',
    format: 'esm',
  })
  expect(built.success).toBe(true)
  writeFileSync(bundled, await built.outputs[0].text())
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const inNode = async <T>(...args: string[]): Promise<T> => {
  const p = Bun.spawn(['node', bundled, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  // thrown, not checked: a slow reading is taken again, and the dogfood lane counts the checks
  if ((await p.exited) !== 0) throw new Error(`the probe failed: ${err}`)
  return JSON.parse(out)
}

type Timed = ReturnType<typeof measure>
const ENGINES = [
  [
    'Bun',
    () => [
      ...measure(3000, 20),
      ...measure(30, 1500),
      ...timed(hugeRows(200_000)),
    ],
    () => doors(1000),
    () => admissions(1000),
    () => unlimited(),
  ],
  [
    'node',
    () => inNode<Timed>('measure'),
    () => inNode<Reading[]>('doors', '1000'),
    () => inNode<Reading[]>('admissions', '1000'),
    () => inNode<Reading>('unlimited'),
  ],
] as const

for (const [engine, timeSteps, throughDoors, admitting, oneCall] of ENGINES) {
  describe(`each kind of step takes at most its price (${engine})${PACE_TAG}`, () => {
    it('over wide values, long lists and long text', async () => {
      const ceiling = SCHEMA_STEP_FUEL * US_PER_FUEL // microseconds a step
      let slow: string[] = []
      const measured = new Set<number>()
      // a reading over the ceiling is taken again: a busy machine is slow once, a price that is
      // wrong is wrong every time
      for (let sweep = 0; sweep < 3; sweep++) {
        const rows = await timeSteps()
        measured.add(rows.length)
        slow = rows
          .filter((r) => !withinPace(r.usPerStep, ceiling))
          .map((r) => `${r.name}: ${(r.usPerStep * 1000).toFixed(1)} ns a step`)
        if (slow.length === 0) break
      }
      expect(slow).toEqual([])
      // every sweep measured every row
      expect([...measured]).toEqual([
        2 * workRows(1, 1).length + hugeRows(1).length,
      ])
    }, 240_000)
  })

  describe(`every door keeps to the pace of its fuel (${engine})${PACE_TAG}`, () => {
    it('on wide values, on one long string at many places, and on both nested', async () => {
      let slow: string[] = []
      let rows: Reading[] = []
      for (let sweep = 0; sweep < 3; sweep++) {
        rows = await throughDoors()
        // ten milliseconds for the run itself, which these small programs do not pay for
        slow = rows
          .filter(
            (r) =>
              !withinPace(
                ((r.ms - 10) * 1000) / Math.max(r.fuel, 1),
                US_PER_FUEL
              )
          )
          .map((r) => `${r.name}: ${r.ms.toFixed(0)} ms, ${r.fuel} fuel`)
        if (slow.length === 0) break
      }
      expect(slow).toEqual([])
      // apparatus: every door was asked every case, and each both answered and ran out
      expect(rows.length).toBe(DOOR_NAMES.length * doorCases().length)
      for (const door of DOOR_NAMES) {
        const own = rows.filter((r) => r.name.startsWith(`${door}: `))
        expect(
          own.filter((r) => r.error === 'Out of Fuel').length
        ).toBeGreaterThan(10)
        expect(
          own.filter((r) => r.error !== 'Out of Fuel').length
        ).toBeGreaterThan(20)
      }
    }, 240_000)
  })

  describe(`reading a schema in order to admit it is paid for (${engine})${PACE_TAG}`, () => {
    it('whether it is refused, checked against, or kept', async () => {
      // Keys that hold nothing were skipped before they were counted, and a list of types in an
      // example was read again at every place that shared it (0.14.10 re-review 2, Fix 2).
      let slow: string[] = []
      let rows: Reading[] = []
      for (let sweep = 0; sweep < 3; sweep++) {
        rows = await admitting()
        slow = rows
          .filter(
            (r) => !withinPace(((r.ms - 10) * 1000) / r.fuel, US_PER_FUEL)
          )
          .map((r) => `${r.name}: ${r.ms.toFixed(0)} ms, ${r.fuel} fuel`)
        if (slow.length === 0) break
      }
      expect(slow).toEqual([])
      // apparatus: each spent its fuel on this, and none on being refused at the door
      expect(rows.length).toBe(admissionCases().length)
      expect(rows.map((r) => r.error)).toEqual(rows.map(() => 'Out of Fuel'))
      for (const r of rows) expect(r.fuel, r.name).toBeGreaterThan(900)
    }, 240_000)

    it('and one call that reads many schemas stops, with fuel: Infinity', async () => {
      // one meter for the call: a meter for each schema would start again at each
      const r = await oneCall()
      expect(r.error).toContain('Too much work')
      expect(r.ms).toBeLessThan(20_000)
    }, 60_000)

    it('and an example that contains itself holds no more than one that does not', async () => {
      // It held a listing of all its keys for every level down: a gigabyte for 10,000 keys, and
      // the process for 60,000, none of it seen by maxHeapBytes (0.14.10 re-review 3, Blocker 2).
      const most = async (which: string): Promise<number> => {
        const p = Bun.spawn(
          [engine === 'Bun' ? 'bun' : 'node', bundled, 'memory', which],
          { stdout: 'pipe', stderr: 'inherit' }
        )
        const text = await new Response(p.stdout).text()
        if ((await p.exited) !== 0)
          throw new Error(`the probe failed: ${which}`)
        return Number(text)
      }
      const plain = await most('not')
      expect(plain).toBeGreaterThan(0)
      expect(await most('itself')).toBeLessThan(2 * plain)
    }, 60_000)
  })
}

describe('reading a schema is paid for, once, by whoever has it read', () => {
  const nothing = (n: number): Json =>
    Object.fromEntries(
      Array.from({ length: n }, (_, i) => [`u${i}`, undefined])
    )
  const fuelOf = async (
    source: string,
    args: Json,
    more: Json = {}
  ): Promise<number> => {
    const ast = { ...transpile(source).ast, inputSchema: undefined, ...more }
    const r = await new AstVM().run(ast as any, args, {
      fuel: 10_000,
      capabilities: { llm: { predict: async () => 'x' } } as any,
    })
    expect(r.error).toBeUndefined()
    return r.fuelUsed
  }

  it('a keyword that is undefined adds nothing for each value checked', async () => {
    // `{ type: 'string', maxLength: opts.max }` with no `max`. Counted as a node, it was charged
    // for every value: 103 fuel became 199 (0.14.10 re-review 3, Blocker 1).
    const items = (more: Json): Json => ({
      type: 'array',
      items: {
        type: 'object',
        properties: Object.fromEntries(
          ['a', 'b', 'c'].map((k) => [k, { type: 'string', ...more }])
        ),
      },
    })
    const absent = {
      minLength: undefined,
      maxLength: undefined,
      title: undefined,
      description: undefined,
    }
    const v = Array.from({ length: 1_000 }, () => ({ a: 'x', b: 'y', c: 'z' }))
    const f = (call: string) =>
      `function f(v: any, sc: any) { const r = ${call}\n return { r } }`
    for (const call of ['filter(v, sc).length', 'Schema.isValid(v, sc)']) {
      const plain = await fuelOf(f(call), { v, sc: items({}) })
      const more = await fuelOf(f(call), { v, sc: items(absent) })
      // the twelve keys are copied in and read, once; nothing for the 3,000 strings
      expect(more - plain, call).toBeLessThan(0.5)
    }
    for (const key of ['inputSchema', 'outputSchema']) {
      const contract = (more: Json) => ({
        [key]: { type: 'object', properties: { v: items(more) } },
      })
      const same = 'function f(v: any) { return { v } }'
      expect(await fuelOf(same, { v }, contract(absent)), key).toBeCloseTo(
        await fuelOf(same, { v }, contract({})),
        6
      )
    }
  })

  it('at every door, whether it is refused, checked against or kept', async () => {
    // Asserted as fuel: a payment taken out is a failure on any machine. One object of 900 keys
    // that hold nothing, at ten places, is 9,000 keys read and eleven nodes.
    const at = (o: Json) => ({
      type: 'object',
      anyOf: Array.from({ length: 10 }, () => o),
    })
    const refused = (o: Json) => ({
      type: 'object',
      anyOf: [...at(o).anyOf, { nope: 1 }],
    })
    const f = (call: string) =>
      `function f(sc: any) { let r = 0\n try { ${call} } catch (e) { r = 1 }\n return { r } }`
    const tools = (sc: Json) => [
      { type: 'function', function: { name: 'f', parameters: sc } },
    ]
    const format = (sc: Json) => ({
      type: 'json_schema',
      json_schema: { name: 'x', schema: sc },
    })
    const model = (what: string) =>
      `llmPredict({ prompt: 'x', options: { ${what}: sc } })`
    const idle = 'function f(sc: any) { return { r: 1 } }'
    /** What the call itself costs: the run, less one that is handed the same and does nothing. */
    const spent = async (call: string, sc: unknown) =>
      (await fuelOf(f(call), { sc })) - (await fuelOf(idle, { sc }))
    const contract = async (key: string, o: Json) =>
      fuelOf(
        idle,
        { sc: 1 },
        { [key]: { type: 'object', properties: { r: { anyOf: [at(o), {}] } } } }
      )
    const keys = nothing(900)
    /** Each door, and the keys or entries its call must read. */
    const READ: Array<[string, number, () => Promise<number>]> = []
    const door = (
      name: string,
      call: string,
      sc: (o: Json) => unknown = at,
      times = 1
    ) =>
      READ.push([
        name,
        9_000 * times,
        async () => (await spent(call, sc(keys))) - (await spent(call, sc({}))),
      ])
    door('filter', 'filter({}, sc)')
    door('filter, refused', 'filter({}, sc)', refused)
    door('isValid', 'Schema.isValid(1, sc)')
    door('kept', 'const k = Schema.array(sc)')
    door('kept, in a union', 'const k = Schema.union([sc, sc])', at, 2)
    door('a tool', `const k = ${model('tools')}`, (o) => tools(at(o)))
    door('a tool, refused', `const k = ${model('tools')}`, (o) =>
      tools(refused(o))
    )
    door('a response format', `const k = ${model('responseFormat')}`, (o) =>
      format(at(o))
    )
    for (const key of ['inputSchema', 'outputSchema'])
      READ.push([
        `the run's ${key}`,
        9_000,
        async () => (await contract(key, keys)) - (await contract(key, {})),
      ])
    // examples: a list of types that is not all types, so an example, read at each of ten places;
    // and one with too many fields, whose keys are listed before it is refused. (Through `filter`:
    // `Schema.isValid` is charged for the size of what it is given too, which would hide it.)
    const list = [...Array.from({ length: 900 }, () => 'string'), 'zzz']
    const places = (type: unknown) =>
      Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i, { type }]))
    READ.push([
      'an example, its lists of types',
      9_000,
      async () =>
        (await spent('filter({}, sc)', places(list))) -
        (await spent('filter({}, sc)', places(['zzz']))),
    ])
    READ.push([
      'an example, its keys',
      20_000,
      async () => spent('filter({}, sc)', nothing(20_000)),
    ])
    expect(READ.length).toBe(12)
    for (const [name, read, of] of READ)
      expect(await of(), name).toBeGreaterThan(
        0.9 * read * SCHEMA_READ_STEPS * SCHEMA_STEP_FUEL
      )
  })

  it('exactly what it reads: each node, each key, each entry of a list of types', () => {
    const steps = (schema: Json): number => {
      const pay = schemaReader({ current: 1_000 }, 'x')
      admitGuestSchemaShape(schema, 'x', pay)
      return pay.steps / SCHEMA_READ_STEPS
    }
    expect(steps({})).toBe(1)
    expect(steps({ type: 'string' })).toBe(2)
    expect(steps({ type: 'string', title: undefined })).toBe(3)
    expect(steps({ type: ['string', 'null'] })).toBe(4)
    expect(steps({ properties: { a: {}, b: {} } })).toBe(6)
  })

  it('a schema or an example at its limit is admitted, and one past it is refused', async () => {
    // The limit counts what 0.14.9's did: keys that hold nothing, and an example's list of types,
    // are paid for and not counted (counting them refused schemas that had been admitted).
    const run = async (sc: Json) =>
      (
        await new AstVM().run(
          {
            ...transpile(
              `function f(sc: any) { const r = Schema.isValid(1, sc)\n return { r } }`
            ).ast,
            inputSchema: undefined,
          } as any,
          { sc },
          { fuel: 10_000 }
        )
      ).error?.message ?? 'ok'
    const fields = (n: number, x: unknown): Json =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, x]))
    const absent = { type: 'string', title: undefined, description: undefined }
    expect(
      await run({ type: 'object', properties: fields(9_999, absent) })
    ).toBe('ok')
    expect(
      await run({ type: 'object', properties: fields(10_000, absent) })
    ).toMatch(/more than 10000 nodes/)
    // a field of an example is two nodes of the schema it makes: a property, and a required name
    expect(await run(fields(4_999, 1))).toBe('ok')
    expect(await run(fields(5_000, 1))).toMatch(/more than 10000 nodes/)
    let deep: unknown = 1
    for (let i = 0; i < 64; i++) deep = [deep]
    expect(await run(deep as Json)).toBe('ok')
    expect(await run([deep] as any)).toMatch(/nested more than 64 deep/)
  })

  it('every call in the VM that reads one says who pays', () => {
    // The meter is the last argument, optional because these are exported for hosts. A door that
    // left it out read for free, twice (0.14.10 re-reviews 2 and 3), and a hand-written list of
    // doors did not show it.
    const TAKES: Record<string, number> = {
      admitGuestSchema: 3,
      admitGuestSchemaShape: 3,
      convertExampleToSchema: 2,
      admitTools: 3,
      admitResponseFormat: 3,
      admittedSchema: 3,
    }
    const scan = (name: string, source: string) => {
      const file = ts.createSourceFile(
        name,
        source,
        ts.ScriptTarget.Latest,
        true
      )
      const calls: string[] = []
      const free: string[] = []
      const nobody: string[] = []
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n)) {
          const callee = n.expression.getText().split('.').pop()!
          if (Object.hasOwn(TAKES, callee)) {
            calls.push(callee)
            if (n.arguments.length < TAKES[callee]) free.push(n.getText())
          }
          if (
            callee === 'schemaReader' &&
            n.arguments[0].getText() === 'undefined'
          )
            nobody.push(n.parent.getText().replace(/\s+/g, ' '))
        }
        ts.forEachChild(n, visit)
      }
      visit(file)
      return { calls, free, nobody }
    }
    const probe = scan(
      'x.ts',
      "admitTools(t, 'x'); a.admitGuestSchema(s); schemaReader(undefined, 'x')"
    )
    expect(probe.free.length).toBe(2)
    expect(probe.nobody.length).toBe(1)
    const files = readdirSync(import.meta.dir, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith('.ts') && !/\.(test|probe|d)\.ts$/.test(f))
    expect(files).toContain('runtime.ts')
    expect(files).toContain('atoms/batteries.ts')
    const all = files.map((f) =>
      scan(f, readFileSync(join(import.meta.dir, f), 'utf8'))
    )
    expect(all.flatMap((x) => x.calls).length).toBeGreaterThan(20)
    expect(all.flatMap((x) => x.free)).toEqual([])
    // a host's own calls: the two defaults, and `filter` as the host's `builtins` hold it
    expect(all.flatMap((x) => x.nobody)).toEqual([
      "admittedSchema(schema, 'filter', schemaReader(undefined, 'filter'))",
      'pay: SchemaReader = schemaReader(undefined, op)',
      'pay: SchemaReader = schemaReader(undefined, op)',
    ])
  })

  it('a required name too long for V8 to hash is found where it is', () => {
    const name = 'n'.repeat(16_500)
    const other = 'n'.repeat(16_499) + 'm'
    const schema = { type: 'object', required: [name] }
    expect(checkSchema({ [other]: 1, [name]: 1 }, schema)).toBe(true)
    expect(checkSchema({ [other]: 1 }, schema)).toBe(false)
    expect(checkSchema({}, schema)).toBe(false)
  })
})

describe('every loop in schema-check.ts reports its work', () => {
  const FILE = join(import.meta.dir, 'schema-check.ts')
  const text = readFileSync(FILE, 'utf8')
  const file = ts.createSourceFile(FILE, text, ts.ScriptTarget.Latest, true)

  /** Everything here that costs by the size of something: loops, and calls that loop inside. */
  const sites = (source: ts.SourceFile): string[] => {
    const found: string[] = []
    const inside = (node: ts.Node): string => {
      for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
        if (ts.isFunctionDeclaration(n) && n.name) return n.name.text
        if (
          (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
          (ts.isVariableDeclaration(n.parent) ||
            ts.isPropertyAssignment(n.parent))
        )
          return n.parent.name.getText()
      }
      return '<module>'
    }
    const add = (node: ts.Node, what: string) =>
      found.push(`${inside(node)} › ${what.replace(/\s+/g, ' ')}`)
    const visit = (node: ts.Node) => {
      if (ts.isForOfStatement(node) || ts.isForInStatement(node))
        add(node, `for ${node.expression.getText()}`)
      else if (ts.isForStatement(node) || ts.isWhileStatement(node))
        add(
          node,
          `loop ${(ts.isForStatement(node)
            ? node.condition
            : node.expression
          )?.getText()}`
        )
      else if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node))
        add(node, `...${node.expression.getText()}`)
      else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        /^(map|filter|some|every|find|includes|indexOf|join|slice|reduce|concat|flat|sort|keys|values|entries|getOwnPropertyNames|split|startsWith|forEach|fill)$/.test(
          node.expression.name.text
        )
      )
        add(node, node.getText().slice(0, 60))
      else if (
        ts.isCallExpression(node) &&
        node.expression.getText() === 'copyOwn'
      )
        // a copy made with own-keys.ts is a listing of its source
        add(node, `copyOwn(${node.arguments[1].getText()})`)
      ts.forEachChild(node, visit)
    }
    visit(source)
    return found
  }

  const HERE = 'listed(), which reports the listing, around it'
  const TYPES =
    "the list of types is reported at the top of the check's walk (four reads of it)"
  const TEXT =
    'the characters are reported before the format is asked (CHARS_PER_STEP)'
  const EACH = 'each turn reports itself (work at the top of the loop)'
  const FEW = 'a fixed few'
  const LOAD = 'a constant of ours, when the module loads'
  /** Each site, and the report that covers it. */
  const COVERED: Record<string, string> = {
    "'date-time' › loop i < v.length && isDigit(v.charCodeAt(i))": TEXT,
    ...Object.fromEntries(
      [
        "'date-time' › v.slice(11, 13)",
        "'date-time' › v.slice(14, 16)",
        "'date-time' › v.slice(17, 19)",
        "'date-time' › v.slice(i + 1, i + 3)",
        "'date-time' › v.slice(i + 4, i + 6)",
        'isFullDateAt › v.slice(at + 5, at + 7)',
        'isFullDateAt › v.slice(at + 8, at + 10)',
        'isFullDateAt › v.slice(at, at + 4)',
        'ipv4 › v.slice(start, i)',
        'digitsAt › loop i < to',
        'uuid › loop i < 36',
        'ipv4 › loop part < 4',
        'isPictographic › loop lo <= hi',
        'strip › for s.sides',
        'stripSchema › for [rest, branch]',
      ].map((k) => [k, FEW])
    ),
    'email › loop i < v.length': TEXT,
    "email › v.indexOf('.', at + 2)": TEXT,
    "email › v.indexOf('@', 1)": TEXT,
    'emoji › for v': TEXT,
    'ipv4 › loop i < v.length && i - start < 3 && isDigit(v.charCodeAt(i))':
      TEXT,
    'matchesEmojiPattern › for v': TEXT,
    'matchesEmojiPattern › loop i < v.length': TEXT,
    'matchesEmojiPattern › v.startsWith(head)': TEXT,
    "<module> › EMOJI_RANGES_HEX.split(' ')": LOAD,
    "<module> › EMOJI_RANGES_HEX.split(' ').map((h) => parseInt(h, 16) )": LOAD,
    'capRefusal › (Array.isArray(s.type) ? s.type : [s.type]).filter( (ty:':
      TYPES,
    "capRefusal › types.filter((ty) => ty !== 'null')": TYPES,
    "capRefusal › types.filter((ty) => ty !== 'null').join(' | ')": TYPES,
    'capRefusal › types.some((ty) => matchesType(v, ty))': TYPES,
    'walk › for s.type': TYPES,
    "walk › s.type .filter((e: unknown) => typeof e === 'str": TYPES,
    "walk › s.type.includes('null')": TYPES,
    'err › for path': "err's own report, of the characters it is about to copy",
    'listed › for keys':
      'listed itself: a length read for each key it has just reported',
    "err › path.join('.')":
      'once, for the first failure of the whole check, and as long as the schema is deep',
    'holding › ...(outer ?? [])':
      "holding's own report: the unions this is inside",
    'stripHeld › kept.find((k) => besideNode(k.rest, key) === node)':
      "stripHeld's own report: the unions this is inside",
    'keyCount › Object.keys(o)': HERE,
    'ownKeys › Object.getOwnPropertyNames(o)': HERE,
    'ownKeys › Object.keys(o)': HERE,
    'pruneForbidden › Object.keys(d)': HERE,
    'size › Object.keys(x)': HERE,
    'strip › Object.keys(d)': HERE,
    'strip › Object.keys(s.properties)': HERE,
    'stripSchema › Object.keys(branch.properties)': HERE,
    'stripSchema › Object.keys(props)': HERE,
    'walk › Object.keys(s.properties)': HERE,
    'hasLong › for listed(ownKeys(o), work)': EACH,
    'pruneForbidden › for listed(Object.keys(d), work)': EACH,
    'size › for listed(Object.keys(x), work)': EACH,
    'strip › for listed(Object.keys(d), work)': EACH,
    'strip › for listed(Object.keys(s.properties), work)': EACH,
    'stripSchema › for listed(Object.keys(branch.properties), work)': EACH,
    'stripSchema › for listed(Object.keys(props), work)': EACH,
    'walk › for listed(Object.keys(s.properties), work)': EACH,
    'walk › for listed(ownKeys(v), work)': EACH,
    'walk › for s.required': EACH,
    'walk › loop i < len': EACH,
    'walk › loop i < s.items.length': EACH,
    'stripAnyOf › for branches': EACH,
    'stripOneOf › for branches': EACH,
    'walk › for s.anyOf': 'each branch is a check, which reports as it begins',
    'walk › for s.oneOf': 'each branch is a check, which reports as it begins',
    'walk › for s.enum': "the enum's length, reported before it",
    'walk › s.enum.includes(v)':
      "the enum's length, and the characters of each string as long as the value",
    'pruneForbidden › d.map((v: any, i: number) => pruneForbidden(v, Array':
      "the list's length, reported before it; each item reports itself",
    'strip › d.map((item: any) => strip(item, s.items))':
      "the list's length, reported before it; each item reports itself",
    'strip › d .slice(0, s.items.length)':
      "the tuple's length, reported before it",
    'strip › d .slice(0, s.items.length) .map((item: ':
      "the tuple's length, reported before it",
    'strip › ...siblings': "the node's keys, reported before it (keyCount)",
    'strip › Object.keys(siblings)':
      "the node's keys, reported before it (keyCount)",
    'stripSchema › ...branch':
      "both sides' keys, reported before it (keyCount)",
    'stripSchema › ...rest': "both sides' keys, reported before it (keyCount)",
    'stripSchema › copyOwn(branch.properties)':
      "both sides' keys, reported before it (keyCount)",
    'stripSchema › copyOwn(rest.properties)':
      "both sides' keys, reported before it (keyCount)",
  }

  it('apparatus: the scan sees each form', () => {
    const probe = ts.createSourceFile(
      'x.ts',
      `const f = (a) => { for (const x of a) ; for (const k in a) ; for (let i = 0; i < 3; i++) ;
while (a) ; return { ...a, b: [...a], c: a.map(g), d: Object.keys(a), e: a.includes(1) } }`,
      ts.ScriptTarget.Latest,
      true
    )
    expect(sites(probe).length).toBe(9)
  })

  it('every site is listed with the report that covers it, and none is stale', () => {
    const now = [...new Set(sites(file))].sort()
    expect(now.filter((k) => !(k in COVERED))).toEqual([])
    expect(Object.keys(COVERED).filter((k) => !now.includes(k))).toEqual([])
  })

  // The second list. A loop can be seen; what one native operation costs cannot: a name looked up
  // in an object is hashed or compared by its length, a remainder is divided out bit by bit. The
  // 0.14.10 re-review found three of them under a list of loops that was complete.
  const NAMED = 'by a name that is an object’s own key: found by identity'
  const OPERATIONS: Record<string, string> = {
    'hasOwn(v, k)':
      'listed keys, by identity; and a required name, whose length is reported before it (NAME_CHARS_PER_STEP)',
    'hasOwn(s.properties, k)': NAMED,
    'hasOwn(props, k)': NAMED,
    'hasOwn(rest.properties, k)': NAMED,
    'hasOwn(side.properties, k)': NAMED,
    'hasOwn(rest.properties, key)': NAMED,
    'hasOwn(d, key)': NAMED,
    'hasOwn(s.properties, key)': NAMED,
    'hasOwn(home.keys, key)': NAMED,
    'setKey(out, k, pruneForbidden(d[k], declared ? props![k] : ap))': NAMED,
    'setKey( props, k, stripSchema(rest.properties[k], branch.properties[k]) )':
      NAMED,
    'setKey( result, key, kept ? stripHeld(key, d[key], node, kept) : strip(d[key], node) )':
      NAMED,
    'setKey(home.keys, key, strip(v, whole))': NAMED,
    'delete props[k]': NAMED,
    'delete out.additionalProperties': 'a name of ours',
    'v % multipleOf': 'remainderSteps, reported before it',
    'v !== s.const':
      'the characters of two strings of one length, reported before it',
  }

  it('every native operation whose cost depends on a guest’s text or number is listed too', () => {
    const operations = (source: ts.SourceFile): string[] => {
      const found: string[] = []
      const add = (n: ts.Node) => found.push(n.getText().replace(/\s+/g, ' '))
      const visit = (n: ts.Node) => {
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          ['hasOwn', 'setKey'].includes(n.expression.text)
        )
          add(n)
        else if (ts.isDeleteExpression(n)) add(n)
        else if (
          ts.isNewExpression(n) &&
          /^(Map|Set|RegExp|Date)$/.test(n.expression.getText())
        )
          add(n)
        else if (
          ts.isBinaryExpression(n) &&
          (/^(%|\*\*|in)$/.test(n.operatorToken.getText()) ||
            // two values of the guest's compared: not one with a literal, or with one of ours
            (/^[!=]==$/.test(n.operatorToken.getText()) &&
              /^(v|d|x)$/.test(n.left.getText()) &&
              /^(s|schema)\b/.test(n.right.getText())))
        )
          add(n)
        ts.forEachChild(n, visit)
      }
      visit(source)
      return found
    }
    const probe = ts.createSourceFile(
      'x.ts',
      'hasOwn(a, b); setKey(a, b, c); delete a[b]; new Map(); a % b; a in b; v !== s.const; v === null',
      ts.ScriptTarget.Latest,
      true
    )
    expect(operations(probe).length).toBe(7)
    const ours = (k: string) =>
      // arithmetic of our own: a year, a time of day
      !/^(y|\(hh) .*%|^y %/.test(k) && !/^\(hh/.test(k)
    const now = [...new Set(operations(file))].filter(ours).sort()
    expect(now.filter((k) => !(k in OPERATIONS))).toEqual([])
    expect(Object.keys(OPERATIONS).filter((k) => !now.includes(k))).toEqual([])
  })

  it('the count of each kind of work is what it was', () => {
    // Exact, so that a report taken out, or a weight changed, is a failure on any machine. After
    // a change made on purpose, take the new numbers from the failure, and look at each.
    expect(
      Object.fromEntries(workRows(60, 6).map((r) => [r[0], stepsOf(r)]))
    ).toEqual(COUNTS)
  })

  it('with any one report taken out, a row counts less', async () => {
    // So a report that stops reporting is seen here by its count, whatever the machine's speed.
    const calls: ts.CallExpression[] = []
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'work'
      )
        calls.push(node)
      ts.forEachChild(node, visit)
    }
    visit(file)
    expect(calls.length).toBeGreaterThan(25)
    const rows = workRows(60, 6)
    const whole = rows.map((r) => stepsOf(r))
    // written before any is imported: the resolver reads a directory once
    const mutants = calls.map((call, i) => {
      const out = join(dir, `without-${i}.ts`)
      const cut =
        text.slice(0, call.getStart()) + 'void 0' + text.slice(call.getEnd())
      writeFileSync(
        out,
        // it is written outside src/, so what it imports is named in full
        cut.replace(
          /from '(\.[^']*)'/g,
          (_, spec) => `from ${JSON.stringify(join(import.meta.dir, spec))}`
        )
      )
      return out
    })
    const unseen: string[] = []
    for (const [i, call] of calls.entries()) {
      const mutant: typeof import('./schema-check') = await import(mutants[i])
      const less = rows.some((r, k) => stepsOf(r, Infinity, mutant) < whole[k])
      if (!less)
        unseen.push(
          `line ${
            file.getLineAndCharacterOfPosition(call.getStart()).line + 1
          }: ${call.getText()}`
        )
    }
    expect(unseen).toEqual([])
  }, 60_000)
})

describe('a schema given as a tosijs-schema builder is the schema it holds', () => {
  // Admission reads a builder's own schema, so what is checked must be that one: checked as it
  // was given, a builder is an object with no keyword in it, which anything satisfies (0.14.10
  // re-review: 0.14.9 refused these).
  const contract = s.object({ v: s.number }) as any
  const ok = { v: 1 }
  const wrong = { v: 'x' }
  const agent = transpile('function f(v: any) { return { v } }').ast as any
  const seen = async (ast: any, args: Json) =>
    (await new AstVM().run(ast, args, { fuel: 100 })).error?.message ?? 'ok'

  it("the run's inputSchema and outputSchema", async () => {
    for (const key of ['inputSchema', 'outputSchema']) {
      const ast = { ...agent, inputSchema: undefined, [key]: contract }
      expect(await seen(ast, ok)).toBe('ok')
      expect(await seen(ast, wrong)).toMatch(
        /Input validation failed|does not match/
      )
    }
  })

  it("a sub-agent's program cannot hold one at all, and is refused", async () => {
    // It is copied as data, and a builder is not data: never run with a schema nobody read.
    for (const key of ['inputSchema', 'outputSchema']) {
      const calling = JSON.parse(
        JSON.stringify(
          transpile(`function f(v: any, child: any) {
  const r = agentRun({ agentId: child, input: { v } })
  return { r }
}`).ast
        )
      )
      const step = calling.steps.find((x: any) => x.op === 'agentRun')
      step.agentId = { ...agent, inputSchema: undefined, [key]: contract }
      calling.inputSchema = undefined
      for (const v of [1, 'x'])
        expect(await seen(calling, { v })).toMatch(/only data can be copied/)
    }
  })

  it('a v1 return schema strips by the schema it holds', async () => {
    const ast = {
      op: 'seq',
      steps: [
        { op: 'varSet', key: 'v', value: { $kind: 'arg', path: 'v' } },
        { op: 'return', schema: contract.schema },
      ],
    }
    const r = await new AstVM().run(ast as any, { v: 1 }, { fuel: 100 })
    expect(r.result).toEqual({ v: 1 })
  })

  it('and admission says which schema it admitted', () => {
    expect(admitGuestSchemaShape(contract).schema).toBe(contract.schema)
    expect(admitGuestSchemaShape(contract.schema).schema).toBe(contract.schema)
  })
})
