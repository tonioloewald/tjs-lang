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
