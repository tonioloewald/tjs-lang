/**
 * `expandedBytes`, the one measure every door from the VM to the host uses, agrees with an
 * independent ORACLE over generated graphs with sharing and cycles (0.14.5 re-review 3, Y2).
 *
 * The first version cached a node's size even when it was computed while a back-reference reached
 * an ancestor above it, so a cyclic value measured by DFS order (2.6 MB at the door, 32 GB to a
 * path-based serializer), and the guard could not see it because it measured with the function
 * under test. The oracle here shares no code with it: a naive path-by-path expansion that cuts
 * only TRUE cycles (an object already on the current path) and stops at a limit. Exponential, so
 * it is only ever run under a small limit.
 */
import { describe, it, expect } from 'bun:test'
import { expandedBytes } from './runtime'
import { oracleBytes } from './expansion-oracle.probe'

/** A seeded generator (mulberry32), so a failure replays. */
function rng(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A random graph of up to 7 containers: children pick among nodes (sharing, cycles) or leaves. */
function graph(seed: number): unknown {
  const r = rng(seed)
  const n = 1 + Math.floor(r() * 7)
  const nodes: any[] = Array.from({ length: n }, () => (r() < 0.5 ? [] : {}))
  for (const node of nodes) {
    const kids = Math.floor(r() * 4)
    for (let i = 0; i < kids; i++) {
      const pick = r()
      const child =
        pick < 0.55
          ? nodes[Math.floor(r() * n)]
          : pick < 0.75
          ? 'x'.repeat(Math.floor(r() * 40))
          : pick < 0.85
          ? null
          : pick < 0.92
          ? new Date(0)
          : Math.floor(r() * 100)
      if (Array.isArray(node)) node.push(child)
      else node['k' + i] = child
    }
  }
  return nodes[0]
}

describe('expandedBytes agrees with an independent oracle', () => {
  it('2,000 generated graphs with sharing and cycles, under a generous and a tight limit', () => {
    const disagree: string[] = []
    for (let seed = 1; seed <= 2000; seed++) {
      const g = graph(seed)
      for (const limit of [1e6, 400]) {
        const a = expandedBytes(g, limit)
        const b = oracleBytes(g, limit)
        if (a !== b) disagree.push(`seed ${seed}, limit ${limit}: ${a} vs ${b}`)
      }
    }
    expect(disagree.slice(0, 5)).toEqual([])
  })

  it('a cyclic value is measured the same whichever order its children are in (the Y2 shape)', () => {
    const big = 'x'.repeat(500_000)
    const a: any[] = ['a']
    const b: any[] = [a, big]
    a.push(b)
    let d: unknown = a
    for (let i = 0; i < 15; i++) d = [d, d]
    const BUDGET = 4 * 1024 * 1024
    // both orders expand far past the budget; the first version passed [d, b] at 2.6 MB
    expect(expandedBytes([d, b], BUDGET)).toBe(Infinity)
    expect(expandedBytes([b, d], BUDGET)).toBe(Infinity)
    expect(oracleBytes([d, b], BUDGET)).toBe(Infinity)
  })

  it('stays linear on a long shared chain, and stops at the limit on a wide expansion', () => {
    let d: unknown = ['xxxxxxxx']
    for (let i = 0; i < 40; i++) d = [d, d]
    const t = performance.now()
    expect(expandedBytes(d, 4 * 1024 * 1024)).toBe(Infinity)
    expect(performance.now() - t).toBeLessThan(200)
  })
})
