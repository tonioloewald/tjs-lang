/**
 * `expandedBytes`, the one measure every door from the VM to the host uses, is exactly what
 * `JSON.stringify` writes for data JSON can express, and agrees with an independent ORACLE over
 * generated graphs with sharing and cycles (0.14.5 re-reviews 3 to 5).
 *
 * The first version cached a node's size even when it was computed while a back-reference reached
 * an ancestor above it (a cyclic value measured by DFS order), the second checked its limit per
 * frame (refusing cost depth x limit), and both priced leaves in a VM table that undercounted JSON
 * by up to 3x. The guards could not see the first because they measured with the function under
 * test. The oracles here share no code with it: the real `JSON.stringify` for acyclic values, and a
 * naive path expansion (`expansion-oracle.probe.ts`) for cyclic ones.
 */
import { describe, it, expect } from 'bun:test'
import {
  expandedBytes,
  distinctBytes,
  doorLimit,
  DOOR_SHARE_FACTOR,
  DOOR_SHARE_SLACK,
} from './runtime'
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

/** Leaves that exercise JSON: escapes, control characters, surrogates, odd numbers, undefined. */
const LEAVES: unknown[] = [
  null,
  undefined,
  true,
  false,
  0,
  -0,
  1.5,
  -123456.789,
  1e21,
  5e-324,
  NaN,
  Infinity,
  '',
  'plain',
  'quote " and backslash \\',
  'tab\tnewline\ncr\rff\fbs\b',
  '\u0001\u001f control',
  'é ü 中文 😀',
  '\ud800 lone high',
  'lone low \udc00',
  '\u2028\u2029',
  new Date(0),
  new Date(NaN),
  'x'.repeat(37),
]

/**
 * A random graph of up to `max` containers: children pick among nodes (sharing; cycles when
 * `cycles`) or leaves; arrays get holes. With `cycles` false a child only points FORWARD, so the
 * graph is a DAG.
 */
function graph(seed: number, cycles: boolean, max = 7): unknown {
  const r = rng(seed)
  const n = 1 + Math.floor(r() * max)
  const nodes: any[] = Array.from({ length: n }, () => (r() < 0.5 ? [] : {}))
  nodes.forEach((node, at) => {
    const kids = Math.floor(r() * 4)
    for (let i = 0; i < kids; i++) {
      const pick = r()
      let child: unknown
      if (pick < 0.5) {
        const lo = cycles ? 0 : at + 1
        child = lo < n ? nodes[lo + Math.floor(r() * (n - lo))] : 'end'
      } else child = LEAVES[Math.floor(r() * LEAVES.length)]
      if (Array.isArray(node)) {
        if (r() < 0.1) node.length += 1 // a hole
        node.push(child)
      } else node['k' + i + (r() < 0.2 ? '"\n' : '')] = child
    }
  })
  return nodes[0]
}

describe('expandedBytes is what JSON.stringify writes', () => {
  it('3,000 generated acyclic graphs (DAGs), every JSON-relevant leaf, holes, odd keys', () => {
    const disagree: string[] = []
    for (let seed = 1; seed <= 3000; seed++) {
      const g = graph(seed, false)
      const real = JSON.stringify(g).length * 2
      const a = expandedBytes(g, Infinity)
      if (a !== real) disagree.push(`seed ${seed}: ${a} vs ${real}`)
    }
    expect(disagree.slice(0, 5)).toEqual([])
  })

  it('every leaf on its own, in an array and under a key', () => {
    for (const x of LEAVES) {
      expect(expandedBytes([x], Infinity)).toBe(JSON.stringify([x]).length * 2)
      expect(expandedBytes({ k: x }, Infinity)).toBe(
        JSON.stringify({ k: x }).length * 2
      )
    }
  })

  it("a tree's distinct size is its serialized size; a shared value's is smaller", () => {
    const tree = { a: [1, 2, { b: 'x' }], c: 'y' }
    expect(distinctBytes(tree).bytes).toBe(JSON.stringify(tree).length * 2)
    const o = { big: 'z'.repeat(100) }
    const shared = { a: o, b: o, c: [o, o] }
    expect(distinctBytes(shared).bytes).toBeLessThan(
      JSON.stringify(shared).length * 2
    )
    expect(expandedBytes(shared, Infinity)).toBe(
      JSON.stringify(shared).length * 2
    )
  })
})

describe('expandedBytes agrees with an independent oracle on CYCLIC graphs', () => {
  it('2,000 generated graphs with sharing and cycles, under a generous and a tight limit', () => {
    const disagree: string[] = []
    for (let seed = 1; seed <= 2000; seed++) {
      const g = graph(seed, true)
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
    expect(expandedBytes([d, b], BUDGET)).toBe(Infinity)
    expect(expandedBytes([b, d], BUDGET)).toBe(Infinity)
    expect(oracleBytes([d, b], BUDGET)).toBe(Infinity)
  })
})

describe('the work is bounded, whatever the limit (re-reviews 4 and 5: B1, Z1, M-A)', () => {
  // every node of `g` is in one cycle, so none is cached and each path re-walks it
  const cycleChain = (nodesInCycle: number, depth: number) => {
    const nodes: any[][] = Array.from({ length: nodesInCycle + 1 }, () => [])
    for (let i = 0; i < nodesInCycle; i++)
      nodes[i].push(nodes[i + 1], nodes[i + 1])
    nodes[nodesInCycle].push(nodes[0])
    let c: unknown = [nodes[0]]
    for (let j = 0; j < depth; j++) c = [nodes[0], c]
    return c
  }
  for (const depth of [10, 200])
    it(`a chain of ${depth} over a never-cached cycle: at most limit/4 objects opened`, () => {
      const limit = 4 * 1024 * 1024
      const meter = { visits: 0 }
      expect(expandedBytes(cycleChain(16, depth), limit, meter)).toBe(Infinity)
      expect(meter.visits).toBeLessThanOrEqual(limit / 4 + 1)
    })

  it("a door's limit is finite and proportional to what the value holds, even with an Infinity cap", () => {
    const g = cycleChain(24, 1) // 2^24 paths, a few dozen objects
    const { bytes, objects } = distinctBytes(g)
    expect(objects).toBeLessThan(100)
    const limit = doorLimit(bytes, Infinity)
    expect(limit).toBe(DOOR_SHARE_FACTOR * bytes + DOOR_SHARE_SLACK)
    const meter = { visits: 0 }
    expect(expandedBytes(g, limit, meter)).toBe(Infinity)
    expect(meter.visits).toBeLessThanOrEqual(limit / 4 + 1) // ~17k, not 2^24
  })

  it('a visit cap fails closed (the result door pays re-visits from the remaining fuel)', () => {
    const meter = { visits: 0, exhausted: false }
    expect(expandedBytes(cycleChain(20, 1), Infinity, meter, 500)).toBe(
      Infinity
    )
    expect(meter.exhausted).toBe(true)
    expect(meter.visits).toBeLessThanOrEqual(500)
  })

  it('holes count as they are written (new Array(1000))', () => {
    expect(expandedBytes(new Array(1000), 100)).toBe(Infinity)
    expect(oracleBytes(new Array(1000), 100)).toBe(Infinity)
    expect(expandedBytes(new Array(1000), Infinity)).toBe(
      JSON.stringify(new Array(1000)).length * 2
    )
  })
})
