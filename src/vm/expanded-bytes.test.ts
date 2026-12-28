/**
 * `JsonMeasure`, the one measure every door from the VM to the host uses, is exactly what
 * `JSON.stringify` writes, reports a CYCLE exactly where `JSON.stringify` throws, and does work
 * linear in the value (0.14.5 re-reviews 3 to 6; owner, 2026-12-07: values leaving the VM are
 * acyclic, so every object is sized once).
 *
 * The first version cached a node's size even when it was computed while a back-reference reached
 * an ancestor above it (a cyclic value measured by DFS order), the second checked its limit per
 * frame (refusing cost depth x limit), and both priced leaves in a VM table that undercounted JSON
 * by up to 3x. The guards could not see the first because they measured with the function under
 * test. The oracle here shares no code with it: the real `JSON.stringify`, which writes acyclic
 * values and throws exactly where the measure must report a cycle.
 */
import { describe, it, expect } from 'bun:test'
import { expandedBytes, JsonMeasure, JSON_CYCLE } from './runtime'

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
  // text that writes a number takes its own path (0.14.12: it was counted at half its size)
  '7',
  '65536',
  '9999999999',
  '10000000000',
  'quote " and backslash \\',
  'tab\tnewline\ncr\rff\fbs\b',
  '\u0001\u001f control',
  'é ü 中文 😀',
  '\ud800 lone high',
  'lone low \udc00',
  '\u2028\u2029',
  new Date(0),
  new Date(NaN),
  new Date(8.64e15), // +275760-09-13: an extended year (re-review 7, n1)
  new Date(-8.64e15),
  new Date(-1e12),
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

describe('JsonMeasure is what JSON.stringify writes', () => {
  it('3,000 generated DAGs, every JSON-relevant leaf, holes, odd keys', () => {
    const disagree: string[] = []
    for (let seed = 1; seed <= 3000; seed++) {
      const g = graph(seed, false)
      const real = JSON.stringify(g).length * 2
      const a = expandedBytes(g)
      if (a !== real) disagree.push(`seed ${seed}: ${a} vs ${real}`)
    }
    expect(disagree.slice(0, 5)).toEqual([])
  })

  it('every leaf on its own, in an array and under a key', () => {
    for (const x of LEAVES) {
      expect(expandedBytes([x])).toBe(JSON.stringify([x]).length * 2)
      expect(expandedBytes({ k: x })).toBe(JSON.stringify({ k: x }).length * 2)
    }
  })

  it("a tree's distinct size is its serialized size; a shared value's is smaller", () => {
    const tree = { a: [1, 2, { b: 'x' }], c: 'y' }
    const t = new JsonMeasure()
    expect(t.measure(tree)).toBe(JSON.stringify(tree).length * 2)
    expect(t.distinct).toBe(JSON.stringify(tree).length * 2)
    const o = { big: 'z'.repeat(100) }
    const shared = { a: o, b: o, c: [o, o] }
    const m = new JsonMeasure()
    expect(m.measure(shared)).toBe(JSON.stringify(shared).length * 2)
    expect(m.distinct).toBeLessThan(JSON.stringify(shared).length * 2)
  })

  it('an object two measured values share counts once in what they hold (the trace)', () => {
    const o = { big: 'z'.repeat(1000) }
    const m = new JsonMeasure()
    m.measure({ e: o })
    const after = m.distinct
    m.measure({ e: o })
    expect(m.distinct - after).toBeLessThan(100) // the second event's own braces and key
  })
})

describe('a CYCLE is reported exactly where JSON.stringify throws', () => {
  it('2,000 generated graphs with sharing and cycles', () => {
    const disagree: string[] = []
    for (let seed = 1; seed <= 2000; seed++) {
      const g = graph(seed, true)
      let real: number
      try {
        real = JSON.stringify(g).length * 2
      } catch {
        real = JSON_CYCLE
      }
      const a = expandedBytes(g)
      if (a !== real) disagree.push(`seed ${seed}: ${a} vs ${real}`)
    }
    expect(disagree.slice(0, 5)).toEqual([])
  })

  it('the Y2 shape is a cycle whichever order its children are in', () => {
    const a: any[] = ['a']
    const b: any[] = [a, 'x'.repeat(500_000)]
    a.push(b)
    let d: unknown = a
    for (let i = 0; i < 15; i++) d = [d, d]
    expect(expandedBytes([d, b])).toBe(JSON_CYCLE)
    expect(expandedBytes([b, d])).toBe(JSON_CYCLE)
  })
})

describe('the work is linear in the value (re-reviews 4 to 6: nothing is ever re-walked)', () => {
  it('a 60-level DAG: 60 objects sized, its 2^60 expansion reported as a number', () => {
    let d: unknown = ['xxxxxxxx']
    for (let i = 0; i < 60; i++) d = [d, d]
    const m = new JsonMeasure()
    const t = performance.now()
    const bytes = m.measure(d)
    expect(m.objects).toBe(61)
    expect(bytes).toBeGreaterThan(2 ** 60)
    expect(performance.now() - t).toBeLessThan(50)
  })

  it('100,000 undefined-valued keys, shared by 200 parents: the wide object is walked once', () => {
    const wide: Record<string, unknown> = {}
    for (let i = 0; i < 100_000; i++) wide['k' + i] = undefined
    const parents = Array.from({ length: 200 }, () => ({ w: wide }))
    const m = new JsonMeasure()
    const t = performance.now()
    m.measure(parents)
    expect(m.objects).toBe(202)
    expect(performance.now() - t).toBeLessThan(500)
  })

  it('stops once what it holds passes its limit (a long string is scanned at most to the limit)', () => {
    const m = new JsonMeasure(1000)
    expect(m.measure(['x'.repeat(10_000)])).toBe(Infinity)
    expect(new JsonMeasure(100).measure(new Array(1000))).toBe(Infinity)
    expect(expandedBytes(new Array(1000))).toBe(
      JSON.stringify(new Array(1000)).length * 2
    )
  })
})
