/**
 * STRUCTURE IS PAID FOR where a value crosses the capability boundary (0.15, board #5549).
 *
 * A crossing was charged by the bytes it moves, and what it takes follows the number of slots and
 * containers: a list of 4,000 one-element lists took up to 0.4 ms a call for 5 fuel, four times
 * the 100 µs a unit of fuel is held to, on both engines and in both directions. (0.14.7 shipped
 * with that known, in `hostile-pace.test.ts`'s KNOWN_OVERSHOOTS.) So a walk is charged for each
 * SLOT it reads (an element, a hole it steps over, a key) and each CONTAINER it copies, on top of
 * the bytes, and it stops where the fuel can pay for no more.
 *
 * Two halves, because either alone passes a wrong price: the rows below COUNT what is charged for
 * known shapes, and the pace rows time every shape at both doors, on Bun and in `node` against
 * `dist/`. The value is an argument, so the marginal time and fuel between a few calls and many
 * are the crossings' alone.
 *
 * The last suite holds the two other places where structure was not paid for (the rest of
 * 0.14.7's list): PRINTING a value nested deep, where Node looks back through every list a list
 * stands in, and the schema builders and `filter` given thousands of members.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import {
  defineAtom,
  egressValue,
  FUEL_PER_ALLOCATED_BYTE,
  membraneValue,
  WALK_CONTAINER_FUEL,
  WALK_SLOT_FUEL,
} from './runtime'
import { PACE_TAG, withinPace } from './pace-verdict.probe'

/** What `egressValue` reads of a run, with `fuel` left. */
const run = (fuel: number, membraneMaxBytes?: number): any => ({
  fuel: { current: fuel },
  membraneMaxBytes,
  heapAccount: { bytes: 0, transient: 0 },
  heapRoots: new Set(),
})
const many = (n: number, f: (i: number) => unknown) =>
  Array.from({ length: n }, (_, i) => f(i))

describe('what a walk is charged for', () => {
  /** [name, the value, its slots, its containers, bytes billed on the way out beside the copy's] */
  const COUNTED: Array<[string, unknown, number, number, number?]> = [
    ['a primitive', 7, 0, 0],
    // crosses as it is, with no copy to pay for
    ['a string', 'abc', 0, 0, -6],
    ['an empty list', [], 0, 1],
    ['an empty object', {}, 0, 1],
    ['a flat list', [1, 'a', null, true], 4, 1],
    ['a flat object', { a: 1, b: 'x' }, 2, 1],
    ['lists in a list', [[], [1]], 3, 3],
    ['objects in a list', [{ a: 1 }, { b: { c: 2 } }], 5, 4],
    ['a Date', { at: new Date(0) }, 1, 2],
    ['holes, stepped over', new Array(5), 5, 1],
    // the second reference is a slot, and the object it names is copied once; a host writes it
    // out twice, so that `{"a":1}` is billed again
    ['a shared object', ((o) => [o, o])({ a: 1 }), 3, 2, 14],
  ]
  for (const [name, value, slots, containers, beside = 0] of COUNTED)
    it(name, () => {
      const r = membraneValue(value, Infinity) as any
      expect(r.ok).toBe(true)
      const owed = slots * WALK_SLOT_FUEL + containers * WALK_CONTAINER_FUEL
      expect((r.work ?? 0) * FUEL_PER_ALLOCATED_BYTE).toBeCloseTo(owed, 9)

      const ctx = run(1000)
      egressValue(ctx, 'op', value)
      expect(1000 - ctx.fuel.current).toBeCloseTo(
        owed + ((r.bytes ?? 0) + beside) * FUEL_PER_ALLOCATED_BYTE,
        6
      )
    })

  it('the prices are the measured ones', () => {
    // a change here is a change to what every agent pays: measure first (STRUCTURE_PACE_STATS=1)
    expect([WALK_SLOT_FUEL, WALK_CONTAINER_FUEL]).toEqual([0.0015, 0.003])
  })

  it('a walk stops where the fuel can pay for no more, and spends all of it', () => {
    for (const value of [
      many(200_000, (i) => i),
      many(200_000, () => []),
      Object.fromEntries(many(200_000, (i) => ['k' + i, i]) as any),
      new Array(200_000),
    ]) {
      const real = Object.getOwnPropertyDescriptor
      let reads = 0
      const ctx = run(1, 1e9)
      Object.getOwnPropertyDescriptor = ((o: any, k: any) => {
        reads++
        return real(o, k)
      }) as any
      try {
        expect(() => egressValue(ctx, 'op', value)).toThrow('Out of Fuel')
      } finally {
        Object.getOwnPropertyDescriptor = real
      }
      expect(ctx.fuel.current).toBe(0)
      // a slot is WALK_SLOT_FUEL, so one fuel reads at most this many (and its last)
      expect(reads).toBeGreaterThan(0)
      expect(reads).toBeLessThanOrEqual(1 / WALK_SLOT_FUEL + 5)
    }
  })

  it('a refusal reports its work, whatever refused it', () => {
    for (const [value, maxBytes] of [
      [[1, 2, () => 1], Infinity],
      [{ a: [1, 2, 3], b: Symbol('x') }, Infinity],
      [many(100, (i) => i), 400],
      [[[[]]], Infinity],
    ] as Array<[unknown, number]>) {
      const r = membraneValue(value, maxBytes, undefined, 2) as any
      expect(r.ok).toBe(false)
      expect(r.work).toBeGreaterThan(0)
    }
  })

  it('a caught refusal of a large return is billed for its structure, each time', async () => {
    const fuelFor = async (n: number) => {
      const vm = new AgentVM(
        {
          load: defineAtom(
            'load',
            s.object({}),
            s.any,
            async () => many(5_000, () => []),
            { effects: 'io', cost: 0 }
          ),
        },
        { coreAtoms: 'all' }
      )
      const r = await vm.run(
        transpile(
          `function f(n: 0) {
            let k = 0
            while (k < n) { try { const x = load({}) } catch (e) { } k = k + 1 }
            return { k }
          }`,
          { atoms: vm.atoms }
        ).ast,
        { n },
        { fuel: 1e6, membraneMaxBytes: 50_000 }
      )
      expect([r.error?.message, r.result?.k]).toEqual([undefined, n])
      return r.fuelUsed
    }
    // refused at 50,000 bytes: over 2,000 lists read each time, a slot and a container each
    expect((await fuelFor(11)) - (await fuelFor(1))).toBeGreaterThan(
      10 * 2_000 * (WALK_SLOT_FUEL + WALK_CONTAINER_FUEL)
    )
  })
})

// ------------------------------------------------------------------------------- the pace

const CEILING_US = 100

/** The measure, as source text, so that it is the same code here and in `node`. */
const MEASURE = `(async ({ AgentVM, defineAtom, transpile, schema, ast }) => {
  const list = (n, f) => Array.from({ length: n }, (_, i) => f(i))
  const nest = (n, wrap, v) => { for (let i = 0; i < n; i++) v = wrap(v); return v }
  const SHAPES = {
    'numbers': (n) => list(n, (i) => i),
    'short strings': (n) => list(n, (i) => 's' + (i % 90)),
    'empty lists': (n) => list(n, () => []),
    'empty objects': (n) => list(n, () => ({})),
    'one-element lists': (n) => list(n, (i) => [i]),
    'pairs': (n) => list(n, (i) => ['k' + i, i]),
    'one-key objects': (n) => list(n, (i) => ({ a: i })),
    'four-key objects': (n) => list(n, (i) => ({ a: i, b: i, c: i, d: i })),
    'one object of n keys': (n) => Object.fromEntries(list(n, (i) => ['k' + i, i])),
    'lists nested deep': (n) => list(4, () => nest(n / 4, (v) => [v], [])),
    'objects nested deep': (n) => list(4, () => nest(n / 4, (v) => ({ a: v }), {})),
    'dates': (n) => list(n, (i) => new Date(i)),
  }
  let held
  const vm = new AgentVM({
    send: defineAtom('send', schema.input, schema.any, async () => 1, { effects: 'io', cost: 0 }),
    load: defineAtom('load', schema.none, schema.any, async () => held, { effects: 'io', cost: 0 }),
  }, { coreAtoms: 'all' })
  const out = {}
  for (const [shape, make] of Object.entries(SHAPES))
    for (const [door, program] of Object.entries(ast)) {
      const v = make(4000)
      held = v
      const at = async (n) => {
        let ms = Infinity, fuel = 0
        for (let i = 0; i < 5; i++) {
          const t = performance.now()
          const r = await vm.run(program, { v: door === 'send' ? v : null, n }, {
            fuel: 1e9, argsMaxBytes: 1e9, membraneMaxBytes: 1e9, maxHeapBytes: 1e10,
          })
          ms = Math.min(ms, performance.now() - t)
          if (r.error) return { error: r.error.message }
          fuel = r.fuelUsed
        }
        return { ms, fuel }
      }
      // a pause of the machine is not a pace: the quickest of three readings counts
      let us = Infinity, error
      for (let i = 0; i < 3 && us >= ${CEILING_US}; i++) {
        const few = await at(2), more = await at(12)
        error = few.error ?? more.error
        if (error) break
        us = Math.min(us, ((more.ms - few.ms) * 1000) / (more.fuel - few.fuel))
      }
      out[shape + ', ' + door] = { us, error }
    }
  return out
})`

const PROGRAMS = {
  send: `function f({ v, n }) {
    let k = 0
    while (k < n) { send({ v }); k = k + 1 }
    return { k }
  }`,
  load: `function f({ v, n }) {
    let k = 0
    while (k < n) { const x = load({}); k = k + 1 }
    return { k }
  }`,
}
const schema = {
  input: s.object({ v: s.any }).schema,
  none: s.object({}).schema,
  any: s.any.schema,
}
const ast = Object.fromEntries(
  Object.entries(PROGRAMS).map(([door, src]) => [door, transpile(src).ast])
)
type Read = Record<string, { us: number; error?: string }>

/** `rows`: apparatus, that every one was measured (twelve shapes at two doors, by default). */
function judge(read: Read, rows = 24) {
  expect(Object.keys(read).length).toBe(rows)
  if (process.env.STRUCTURE_PACE_STATS)
    for (const [row, r] of Object.entries(read))
      console.log(`  ${r.us.toFixed(0).padStart(4)} us/fuel  ${row}`)
  expect(
    Object.entries(read).filter(
      ([, r]) => r.error || !(r.us > 0) || !withinPace(r.us, CEILING_US)
    )
  ).toEqual([])
}

describe(`every shape crosses at the pace of its fuel${PACE_TAG}`, () => {
  it('on Bun', async () => {
    const measure = new Function(`return ${MEASURE}`)()
    judge(await measure({ AgentVM, defineAtom, schema, ast }))
  }, 120_000)

  const ROOT = join(import.meta.dir, '..', '..')
  const dist = join(ROOT, 'dist', 'tjs-vm-ast.js')
  let line = ''
  let stderr = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const proc = Bun.spawn(['node', '--input-type=module', '-'], {
      stdin: new Blob([
        `const { AgentVM, defineAtom } = await import(${JSON.stringify(dist)})
        const measure = ${MEASURE}
        console.log(JSON.stringify(await measure({ AgentVM, defineAtom, schema: ${JSON.stringify(
          schema
        )}, ast: ${JSON.stringify(ast)} })))`,
      ]),
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    ;[line, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
  }, 120_000)
  it.skipIf(!existsSync(dist) && !process.env.CI)(
    'in a real node, against dist/',
    () => {
      expect([line.startsWith('{'), stderr.slice(0, 400)]).toEqual([true, ''])
      judge(JSON.parse(line))
    }
  )
})

// ---------------------------------------------------------------- printing, and wide schemas

/** Expressions over an argument `v`, each called a few times and many, as above. */
const EXPRESSIONS: Record<string, string> = {
  'join, 1,600 deep': "v.join(',')",
  'toString, 1,600 deep': 'v.toString()',
  'JSON.stringify, 1,600 deep': 'JSON.stringify(v)',
  'join, 1,600 deep and 2,000 wide': "v.join(',')",
  'JSON.stringify, objects 1,600 deep': 'JSON.stringify(v)',
  'Schema.union of 8,000 strings': 'Schema.union(v)',
  'Schema.tuple of 8,000 strings': 'Schema.tuple(v)',
  'Schema.object of 8,000 keys': 'Schema.object(v)',
  'filter by a schema of 4,000 keys': 'filter({ s1: 1 }, v)',
}
const EXPRESSION_MEASURE = `(async ({ AgentVM, ast }) => {
  const strings = (n) => Array.from({ length: n }, (_, i) => 's' + i)
  const nest = (n, wrap, v) => { for (let i = 0; i < n; i++) v = wrap(v); return v }
  const deep = (inner) => nest(1600, (v) => [v], inner)
  const keyed = (n, x) => Object.fromEntries(strings(n).map((k) => [k, x]))
  const VALUES = {
    'join, 1,600 deep': deep([1]),
    'toString, 1,600 deep': deep([1]),
    'JSON.stringify, 1,600 deep': deep([1]),
    'join, 1,600 deep and 2,000 wide': deep(strings(2000).map(() => [1])),
    'JSON.stringify, objects 1,600 deep': nest(1600, (v) => ({ a: v }), {}),
    'Schema.union of 8,000 strings': strings(8000),
    'Schema.tuple of 8,000 strings': strings(8000),
    'Schema.object of 8,000 keys': keyed(8000, 'x'),
    'filter by a schema of 4,000 keys': { type: 'object', properties: keyed(4000, { type: 'number' }) },
  }
  const vm = new AgentVM()
  const out = {}
  for (const [name, program] of Object.entries(ast)) {
    const at = async (n) => {
      let ms = Infinity, r
      for (let i = 0; i < 5; i++) {
        const t = performance.now()
        r = await vm.run(program, { v: VALUES[name], n }, { fuel: 1e8, argsMaxBytes: 1e8, maxHeapBytes: 1e9 })
        ms = Math.min(ms, performance.now() - t)
      }
      return { ms, fuel: r.fuelUsed, error: r.error?.message }
    }
    let us = Infinity, error
    for (let i = 0; i < 3 && us >= ${CEILING_US}; i++) {
      const few = await at(2), more = await at(10)
      error = few.error ?? more.error
      if (error) break
      us = Math.min(us, ((more.ms - few.ms) * 1000) / (more.fuel - few.fuel))
    }
    out[name] = { us, error }
  }
  return out
})`

describe(`printing at depth and wide schemas keep pace with their fuel${PACE_TAG}`, () => {
  const ast = Object.fromEntries(
    Object.entries(EXPRESSIONS).map(([name, e]) => [
      name,
      transpile(`function f({ v, n }) {
        let k = 0
        let x = 0
        while (k < n) { x = ${e}; k = k + 1 }
        return { k }
      }`).ast,
    ])
  )
  const names = Object.keys(EXPRESSIONS)

  it('on Bun', async () => {
    judge(
      await new Function(`return ${EXPRESSION_MEASURE}`)()({ AgentVM, ast }),
      names.length
    )
  }, 120_000)

  const ROOT = join(import.meta.dir, '..', '..')
  const dist = join(ROOT, 'dist', 'tjs-vm-ast.js')
  it.skipIf(!existsSync(dist) && !process.env.CI)(
    'in a real node, against dist/',
    async () => {
      const proc = Bun.spawn(['node', '--input-type=module', '-'], {
        stdin: new Blob([
          `const { AgentVM } = await import(${JSON.stringify(dist)})
          const measure = ${EXPRESSION_MEASURE}
          console.log(JSON.stringify(await measure({ AgentVM, ast: ${JSON.stringify(
            ast
          )} })))`,
        ]),
        cwd: ROOT,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect([out.startsWith('{'), err.slice(0, 400)]).toEqual([true, ''])
      judge(JSON.parse(out), names.length)
    },
    120_000
  )
})
