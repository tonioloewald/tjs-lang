/**
 * The VM changes only what it owns (0.14.4 re-review, R1 and R2).
 *
 * The first fix for B1 (a stored procedure keeping state between runs) deep-froze every
 * literal's value as it was evaluated. A literal's value can be the GUEST's own live value (an
 * AST a guest builds for agentRun's inline route) or the HOST's (a hand-built AST), so that:
 *
 * - R2: froze a guest's own Set, after which each failed `add` still grew the Set's native index,
 *   which the heap walk does not measure: 300 MB to 1 GB live under a 1 MB `maxHeapBytes`;
 *   froze the parent's arrays so its own `push` failed; froze host objects in place.
 * - R1: re-walked a guest's whole array for every fresh wrapper, uncharged: about 200 ms of host
 *   CPU per unit of fuel.
 *
 * Nothing is frozen now. A run gets a copy of every array or object an AST holds (or, for one
 * held as data in a v2 expression, a refusal), charged as it is built: see astData and
 * resolveValue, and ast-data-doors.test.ts for the generated closed set. Rows run transpile()
 * output where the transpiler can express the program (CLAUDE.md); the host-object row is
 * hand-built because only a host builds that shape, and says so.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
import { PACE_TAG, stopwatch, withinPace } from './pace-verdict.probe'
import { transpile } from '../lang/index'
import { AgentVM, defineAtom } from './ast'
import { createProcedureStore, type ProcedureStore } from './procedure-store'

const run = (src: string, args: Record<string, unknown> = {}, opts = {}) =>
  new AgentVM().run(transpile(src).ast, args, { fuel: 100_000, ...opts })

// A guest builds an AST for agentRun's inline route whose literal holds one of its own values.
const CHILD_WITH = (name: string) =>
  `{ op: 'seq', steps: [{ op: 'varSet', key: 'x', value: { $expr: 'literal', value: ${name} } }] }`

describe("a literal's value is not frozen: it may be the guest's or the host's (R2)", () => {
  it("the parent's array stays writable after a child evaluates it in a literal", async () => {
    const r = await run(`function f() {
  const big = [1]
  const out = agentRun({ agentId: ${CHILD_WITH('big')}, input: {} })
  big.push(2)
  return { n: big.length }
}`)
    expect(r.error?.message).toBeUndefined()
    expect(r.result).toEqual({ n: 2 })
  })

  it("a guest Set reached by a child's literal still counts against maxHeapBytes", async () => {
    const r = await run(
      `function f() {
  const set = Set([1])
  const out = agentRun({ agentId: ${CHILD_WITH('set')}, input: {} })
  let i = 0
  while (i < 400) {
    set.add('x'.repeat(10000) + i)
    i = i + 1
  }
  return { n: set.size }
}`,
      {},
      { maxHeapBytes: 1024 * 1024 }
    )
    expect(String(r.error?.message)).toMatch(/Heap limit/)
  })

  it('a host object in a hand-built AST literal is not frozen by running it', async () => {
    // HAND-BUILT: only a host writes an object into a literal node.
    const tags = ['a']
    const r = await new AgentVM().run(
      {
        op: 'seq',
        steps: [
          { op: 'varSet', key: 't', value: { $expr: 'literal', value: tags } },
        ],
      } as any,
      {}
    )
    expect(r.error).toBeUndefined()
    expect(Object.isFrozen(tags)).toBe(false)
    tags.push('b')
    expect(tags).toEqual(['a', 'b'])
  })
})

describe('a host atom cannot change a guest Set: it receives a copy (0.14.5, M1)', () => {
  it('freezing what it received leaves the guest Set working', async () => {
    // Until 0.14.5 a pure host atom received the LIVE value, so freezing it made the Set's
    // array unwritable (the Set kept its index in step, which this row pinned). A custom atom
    // is host code whatever its tag, and now receives a copy: nothing it does reaches the Set.
    const freezeIt = defineAtom(
      'freezeIt',
      s.object({ v: s.any }),
      s.any,
      async ({ v }: any) => {
        Object.freeze(v)
        return null
      },
      { effects: 'pure' }
    )
    const vm = new AgentVM({ freezeIt })
    const { ast } = transpile(
      `function f() {
  const set = Set([1, 2])
  freezeIt({ v: set })
  try { set.add(3) } catch (e) {}
  try { set.remove(1) } catch (e) {}
  try { set.clear() } catch (e) {}
  return { size: set.size, has3: set.has(3), has1: set.has(1) }
}`,
      { atoms: vm.atoms }
    )
    const r = await vm.run(ast, {})
    expect(r.error?.message).toBeUndefined()
    // add(3), remove(1) and clear() all took effect
    expect(r.result).toEqual({ size: 0, has3: false, has1: false })
  })
})

describe('what a run costs is what fuel says (R1)', () => {
  it(`fresh wrappers over one large array cost what fuel says${PACE_TAG}`, async () => {
    const big = Array.from({ length: 300_000 }, (_, i) => i)
    // The quickest of three: a busy machine is not the price (1,531 ms once on GitHub's runner,
    // under the dogfood lane's load). A run that freezes the array is slow every time.
    let quickest = Infinity
    let readings = 0
    const errors: unknown[] = []
    // once at least, and once only where the pace is not judged: three slow readings there took
    // longer than a test may (2026-12-29)
    do {
      const worked = stopwatch()
      const r = await run(
        `function f(input: { big: [0] }) {
  const big = input.big
  let i = 0
  while (i < 30) {
    const out = agentRun({ agentId: ${CHILD_WITH('[big]')}, input: {} })
    i = i + 1
  }
  return { i }
}`,
        { input: { big } },
        { argsMaxBytes: 8 * 1024 * 1024 }
      )
      quickest = Math.min(quickest, worked())
      if (r.error) errors.push(r.error.message)
    } while (++readings < 3 && !withinPace(quickest, 1500))
    // Checked once, not per reading: the dogfood gate compares how many checks two runs of the
    // suite make, and here each slow reading made one more.
    expect(errors).toEqual([])
    // Measured: under 250 ms on a busy release machine. With each evaluation freezing the array:
    // about 3 s. GitHub's runner takes 1,260 to 1,570, so it is not judged there.
    expect(withinPace(quickest, 1500), `${quickest} ms`).toBe(true)
  })

  it('what a host store returns is not frozen (re-review 2, F1)', async () => {
    // Freezing a fresh copy per get was charged per object while the walk works per key: a wide
    // primitive array cost about 100 ms of host CPU per fuel. The VM no longer walks it at all.
    const returned: any[] = []
    const procedures: ProcedureStore = {
      put: () => 'proc_x',
      get: () => {
        const ast = {
          $ajs: 2,
          op: 'seq',
          steps: [
            { op: 'return', value: { ok: { $expr: 'literal', value: 1 } } },
          ],
          pad: '0'.repeat(50_000).split(''),
        }
        returned.push(ast)
        return ast
      },
      delete: () => true,
      sweep: () => 0,
    }
    const r = await run(
      `function f() {
  let i = 0
  while (i < 5) {
    const out = agentRun({ agentId: 'proc_x', input: {} })
    i = i + 1
  }
  return { i }
}`,
      {},
      { capabilities: { procedures } }
    )
    expect(r.error?.message).toBeUndefined()
    expect(returned).toHaveLength(5)
    for (const ast of returned) expect(Object.isFrozen(ast.pad)).toBe(false)
  })

  it('running a stored procedure again walks nothing', async () => {
    const procedures = createProcedureStore()
    const token = await procedures.put(
      {
        $ajs: 2,
        op: 'seq',
        steps: [],
        pad: Array.from({ length: 20_000 }, (_, i) => ({ i })),
      },
      { bytes: 10 }
    )
    const fuelFor = async (n: number) =>
      (
        await run(
          `function f(input: { t: '', n: 0 }) {
  let i = 0
  while (i < input.n) {
    const out = agentRun({ agentId: input.t, input: {} })
    i = i + 1
  }
  return { i }
}`,
          { input: { t: token, n } },
          { capabilities: { procedures } }
        )
      ).fuelUsed
    const one = await fuelFor(1)
    const five = await fuelFor(5)
    // Four more agentRun calls cost a few fuel, not 4 × 20 more for a walk.
    expect(five - one).toBeLessThan(40)
  })
})

describe('a v1 literal is copied, and the copy is paid for (re-review 3)', () => {
  const v1 = (n: number) =>
    ({
      op: 'seq',
      steps: [
        {
          op: 'varSet',
          key: 'x',
          value: {
            $expr: 'literal',
            value: Array.from({ length: n }, (_, i) => i),
          },
        },
        { op: 'return', value: { ok: { $expr: 'literal', value: true } } },
      ],
    } as any)

  it('the charge grows with what is copied', async () => {
    const small = (await new AgentVM().run(v1(1), {}, { fuel: 100_000 }))
      .fuelUsed
    const large = (await new AgentVM().run(v1(100_000), {}, { fuel: 100_000 }))
      .fuelUsed
    // Measured: about 0.3 and 140 (16 bytes a container, 8 a slot, as the heap counts them).
    expect(large - small).toBeGreaterThan(100)
    const r = await new AgentVM().run(v1(100_000), {}, { fuel: 5 })
    expect(r.error?.message).toBe('Out of Fuel')
  })

  it('cyclic data is refused, not followed', async () => {
    const r = await run(`function f() {
  const xs = [1]
  xs.push(xs)
  const out = agentRun({ agentId: ${CHILD_WITH('xs')}, input: {} })
  return { ok: true }
}`)
    expect(String(r.error?.message)).toMatch(/cyclic data/)
  })
})

/**
 * One door for values leaving an AST, charged as the copy is built, in the units the heap counts
 * (re-review 4, Fix 1): resolveValue's step-level copy charged nothing (a guest's DAG in
 * agentRun's inline AST reached GBs of host memory for about 13 fuel: S1), and astData's v1 copy
 * was charged in the printers' units (undercounting nested containers, and refusing a large
 * literal it could copy).
 */
describe('every copy of AST data is charged as it is built (re-review 4)', () => {
  const dagThrough = (where: string) =>
    transpile(`function f() {
  let d = [1]
  let i = 0
  while (i < 21) {
    d = [d, d]
    i = i + 1
  }
  const out = agentRun({ agentId: ${where}, input: {} })
  return { ok: true }
}`).ast

  for (const [name, where] of [
    [
      'a v1 literal (a)',
      "{ op: 'seq', steps: [{ op: 'varSet', key: 'x', value: { $expr: 'literal', value: d } }] }",
    ],
    [
      'a step value (e)',
      "{ op: 'seq', steps: [{ op: 'evaluate', value: d }] }",
    ],
  ])
    it(`a DAG in ${name} of agentRun's inline AST is refused before it is built`, async () => {
      const t = performance.now()
      const r = await new AgentVM().run(
        dagThrough(where),
        {},
        { fuel: 100_000, maxHeapBytes: 4 * 1024 * 1024 }
      )
      expect(String(r.error?.message)).toMatch(/Heap limit exceeded/)
      // Measured: under 20 ms. Uncharged, 2^21 leaves were built first: seconds and GBs.
      expect(performance.now() - t).toBeLessThan(2000)
    })

  it('a 1.1M-number v1 literal is copied, not refused (b)', async () => {
    const r = await new AgentVM().run(
      {
        op: 'seq',
        steps: [
          {
            op: 'varSet',
            key: 'x',
            value: {
              $expr: 'literal',
              value: Array.from({ length: 1_100_000 }, (_, i) => i),
            },
          },
          {
            op: 'return',
            value: {
              n: {
                $expr: 'member',
                object: { $expr: 'ident', name: 'x' },
                property: 'length',
              },
            },
          },
        ],
      } as any,
      {},
      { fuel: 1e6 }
    )
    expect(r.error?.message).toBeUndefined()
    expect(r.result).toEqual({ n: 1_100_000 })
  })

  it('literals that share one large array are each charged, and refused at the ceiling (c)', async () => {
    const shared = Array.from({ length: 100_000 }, () => [])
    const r = await new AgentVM().run(
      {
        op: 'seq',
        steps: Array.from({ length: 60 }, (_, i) => ({
          op: 'varSet',
          key: `x${i}`,
          value: { $expr: 'literal', value: shared },
        })),
      } as any,
      {},
      { fuel: 1e7 }
    )
    expect(String(r.error?.message)).toMatch(/Heap limit exceeded/)
    // refused by the copy, before it is built; the printers' units let it reach the bind
    expect(r.error?.op).toBe('expr.literal')
  })

  it('a literal of many references to one empty array is charged in heap units (a)', async () => {
    // 3M references to one []: the printers' units counted it as ~30 MB, under the 64 MB
    // default, so it was copied (1.4 GB of RSS) and refused only at the bind.
    const empty: unknown[] = []
    const r = await new AgentVM().run(
      {
        op: 'seq',
        steps: [
          {
            op: 'varSet',
            key: 'x',
            value: {
              $expr: 'literal',
              value: new Array(3_000_000).fill(empty),
            },
          },
        ],
      } as any,
      {},
      { fuel: 1e7 }
    )
    expect(String(r.error?.message)).toMatch(/Heap limit exceeded/)
    expect(r.error?.op).toBe('expr.literal')
  })

  it('evaluating a bare array costs fuel that grows with it (d)', async () => {
    const fuel = async (n: number) =>
      (
        await new AgentVM().run(
          {
            $ajs: 2,
            op: 'seq',
            steps: [
              { op: 'evaluate', value: Array.from({ length: n }, (_, i) => i) },
              { op: 'return', value: { ok: { $expr: 'literal', value: 1 } } },
            ],
          } as any,
          {},
          { fuel: 1e6 }
        )
      ).fuelUsed
    // Measured: 0.3 and 40.
    expect((await fuel(100_000)) - (await fuel(1))).toBeGreaterThan(20)
  })
})
