/**
 * A run's result is bounded as the host will expand it (0.14.4 security review).
 *
 * A value shared in many places (`d = [d, d]`, k levels) is k objects to the VM and 2^k values
 * to a host's JSON.stringify or deep copy: 13 fuel made a result whose host serialisation built
 * 134M characters. vm.run now measures the result as a TREE (linearly, each object's size
 * computed once) and refuses one larger than the heap ceiling's worth of slots. A plain tree is
 * never larger than the heap that held it, so ordinary results are untouched.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/index'
import { AgentVM } from './ast'
import { oracleBytes } from './expansion-oracle.probe'

const run = (src: string, opts: Record<string, unknown> = {}) =>
  new AgentVM().run(transpile(src).ast, {}, { fuel: 100_000, ...opts })

describe('the run result is bounded as a tree', () => {
  it('a shared-reference result too large to expand is refused, cheaply', async () => {
    const t = performance.now()
    const r = await run(`function f() {
  let d = ['xxxxxxxx']
  let i = 0
  while (i < 24) { d = [d, d]; i = i + 1 }
  return { d }
}`)
    expect(String(r.error?.message)).toMatch(/Result too large as a tree/)
    expect(JSON.stringify(r.result).length).toBeLessThan(500)
    expect(performance.now() - t).toBeLessThan(1000)
  })

  it('a large plain result, and a small shared one, are returned', async () => {
    const big = await run(`function f() {
  const xs = Array.from({ length: 200000 })
  return { xs }
}`)
    expect(big.error?.message).toBeUndefined()
    expect((big.result as any).xs.length).toBe(200000)
    const shared = await run(`function f() {
  const o = { a: 1 }
  return { x: o, y: o, z: [o, o] }
}`)
    expect(shared.result).toEqual({
      x: { a: 1 },
      y: { a: 1 },
      z: [{ a: 1 }, { a: 1 }],
    })
  })

  it('a cyclic result is returned: a back-reference counts once', async () => {
    const r = await run(`function f() {
  const xs = [1]
  xs.push(xs)
  return { xs }
}`)
    expect(r.error?.message).toBeUndefined()
    const xs = (r.result as any).xs
    expect(xs[1]).toBe(xs)
  })

  it('the measurement is linear in what the run holds', async () => {
    // 1M distinct values: one pass, each object once
    const t = performance.now()
    const r = await run(
      `function f() {
  const xs = Array.from({ length: 1000000 })
  return { xs }
}`,
      { fuel: 1e7 }
    )
    expect(r.error?.message).toBeUndefined()
    expect(performance.now() - t).toBeLessThan(3000)
  })
})

describe('the result is measured in BYTES, and a cycle cannot hide its size (0.14.5 re-review 3)', () => {
  // Y1: the door counted VALUES, so a string of any length was one, and a DAG of 500,000-character
  // strings left for 61 fuel and expanded to ~2 TB in a host's JSON.stringify.
  const longLeaves = `function f() {
  const s = 'x'.repeat(500000)
  let d = [s, s]
  let i = 0
  while (i < 20) { d = [d, d]; i = i + 1 }
  return { d }
}`
  it('a DAG of long strings is refused', async () => {
    const r = await run(longLeaves, { fuel: 10_000 })
    expect(String(r.error?.message)).toMatch(/Result too large as a tree/)
    expect(oracleBytes(r.result, 1_000_000)).toBeLessThan(1_000_000)
  })
  it('through Eval, as the hosted endpoints run it (8 KB, fuel 10,000)', async () => {
    const { Eval } = await import('../lang/eval')
    const out: any = await Eval({
      code: longLeaves.replace('function f() {', '').replace(/\}\s*$/, ''),
      fuel: 10_000,
    })
    expect(oracleBytes(out?.result ?? out, 1_000_000)).toBeLessThan(1_000_000)
    expect(String(out?.error?.message ?? out?.error)).toMatch(
      /Result too large as a tree/
    )
  })
  // Y2: a cyclic value measured by DFS order passed in one child order and not the other
  for (const order of ['[d, b]', '[b, d]'])
    it(`a cyclic DAG with a long partner is refused in either order (${order})`, async () => {
      const r = await run(`function f() {
  const a = ['a']
  const b = [a, 'x'.repeat(200000)]
  a.push(b)
  let d = a
  let i = 0
  while (i < 15) { d = [d, d]; i = i + 1 }
  return { r: ${order} }
}`)
      expect(String(r.error?.message)).toMatch(/Result too large as a tree/)
    })
  it('a trace that expands past the bound is dropped, with a warning', async () => {
    const r = await new AgentVM().run(
      transpile(`function f() {
  let d = ['xxxxxxxx']
  let i = 0
  while (i < 22) { d = [d, d]; i = i + 1 }
  return { n: 1 }
}`).ast,
      {},
      { fuel: 100_000, trace: true, maxHeapBytes: 4 * 1024 * 1024 }
    )
    expect(r.trace).toBeUndefined()
    expect(r.warnings?.join('\n')).toMatch(/trace omitted: it expands past/)
  })
})
