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
 * A stored AST is frozen where it enters and leaves the store, which is all B1 needed. Rows run
 * transpile() output where the transpiler can express the program (CLAUDE.md); the host-object
 * row is hand-built because only a host builds that shape, and says so.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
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

describe('a Set whose array cannot be written keeps its index in step', () => {
  it('a failed add, remove or clear changes neither the array nor the index', async () => {
    // A pure host atom receives the live value; freezing it stands in for any route that might.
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
    expect(r.result).toEqual({ size: 2, has3: false, has1: true })
  })
})

describe('what a run costs is what fuel says (R1)', () => {
  it('fresh wrappers over one large array do not re-walk it', async () => {
    const big = Array.from({ length: 300_000 }, (_, i) => i)
    const t = performance.now()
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
    expect(r.error?.message).toBeUndefined()
    // Measured: well under 100ms. With each evaluation freezing the array: about 3s.
    expect(performance.now() - t).toBeLessThan(1500)
  })

  it('what a host store returns is neither frozen nor walked (re-review 2, F1)', async () => {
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
    // Measured: about 0.3 and 530.
    expect(large - small).toBeGreaterThan(200)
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
