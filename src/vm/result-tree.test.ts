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
  it('a trace that expands past the bound is TRUNCATED to the events that fit, with a warning', async () => {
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
    expect(Array.isArray(r.trace)).toBe(true)
    expect(r.warnings?.join('\n')).toMatch(
      /trace truncated to its first \d+ of \d+ events: event \d+ may not go to the host/
    )
    expect(oracleBytes(r.trace, 3 * 4 * 1024 * 1024)).toBeLessThanOrEqual(
      3 * 4 * 1024 * 1024
    )
  })
})

describe('a plain result near the heap ceiling is returned (re-review 4, M1)', () => {
  // the door priced leaves above the heap model, so plain, unshared results at ~43-73% of the heap
  // were refused, blaming shared values
  it('44,000 objects of six short keys at maxHeapBytes 4 MB', async () => {
    const r = await run(
      `function f() {
  const xs = []
  let i = 0
  while (i < 44000) { xs.push({ a: i, b: i, c: i, d: i, e: i, f: i }); i = i + 1 }
  return { xs }
}`,
      { fuel: 1e7, maxHeapBytes: 4 * 1024 * 1024 }
    )
    expect(r.error?.message).toBeUndefined()
    expect((r.result as any).xs.length).toBe(44000)
  })
  it("an ordinary long run's trace is kept whole", async () => {
    const r = await new AgentVM().run(
      transpile(`function f() {
  let i = 0
  let t = 0
  while (i < 2000) { t = t + i; i = i + 1 }
  return { t }
}`).ast,
      {},
      { fuel: 1e6, trace: true }
    )
    expect(r.warnings ?? []).toEqual([])
    expect((r.trace ?? []).length).toBeGreaterThan(2000)
  })
})

describe('the work of measuring is bounded, before any refusal (re-review 4, B1)', () => {
  // a cyclic graph whose nodes are all in one cycle (never cached), at the end of a chain: the
  // first rewrite checked the limit per frame, and refusing it cost depth x limit (seconds, after
  // fuel and the timeout)
  const shape = `
  const nodes = []
  let i = 0
  while (i < 17) { nodes.push([]); i = i + 1 }
  i = 0
  while (i < 16) { const n = nodes[i]; n.push(nodes[i + 1]); n.push(nodes[i + 1]); i = i + 1 }
  const last = nodes[16]
  last.push(nodes[0])
  let c = [nodes[0]]
  let j = 0
  while (j < 200) { c = [nodes[0], c]; j = j + 1 }`
  it('the result door, through Eval as the hosted endpoints run it', async () => {
    const { Eval } = await import('../lang/eval')
    const t = performance.now()
    const out: any = await Eval({
      code: `${shape}\n  return { c }`,
      fuel: 10_000,
      timeoutMs: 1000,
    })
    // the exact bound is the visit meter (expanded-bytes.test.ts); this is the door, end to end,
    // with room for a loaded machine: the defect took ~44 s at this depth
    expect(performance.now() - t).toBeLessThan(4000)
    expect(String(out?.error?.message ?? out?.error)).toMatch(
      /Result too large as a tree/
    )
  })
  it('the outbound door (storeSet)', async () => {
    const t = performance.now()
    const r = await run(
      `function f() {${shape}
  storeSet({ key: 'k', value: c })
  return { ok: 1 }
}`,
      { fuel: 10_000, timeoutMs: 1000 }
    )
    expect(performance.now() - t).toBeLessThan(4000) // was 14 s at depth 400
    expect(String(r.error?.message)).toMatch(
      /shares values that expand past|expands past the \d+-byte budget/
    )
  })
})

describe('the doors hold whatever the host set to Infinity, and their work is paid for (re-review 5)', () => {
  const allCycle = (n: number) => `
  const nodes = []
  let i = 0
  while (i <= ${n}) { nodes.push([]); i = i + 1 }
  i = 0
  while (i < ${n}) { const m = nodes[i]; m.push(nodes[i + 1]); m.push(nodes[i + 1]); i = i + 1 }
  const last = nodes[${n}]
  last.push(nodes[0])`
  it('Z1: with maxHeapBytes Infinity, a 60-level DAG result is refused', async () => {
    const r = await run(
      `function f() {
  let d = ['xxxxxxxx']
  let i = 0
  while (i < 60) { d = [d, d]; i = i + 1 }
  return { d }
}`,
      { fuel: 10_000, maxHeapBytes: Infinity }
    )
    expect(String(r.error?.message)).toMatch(/Result too large as a tree/)
  })
  it('Z1/M-A: a 24-node all-cycle result is refused promptly, Infinity heap or not, even under a 50 ms timeout', async () => {
    for (const maxHeapBytes of [Infinity, undefined]) {
      const t = performance.now()
      const r = await run(
        `function f() {${allCycle(24)}
  return { g: nodes[0] }
}`,
        {
          fuel: 10_000,
          timeoutMs: 50,
          ...(maxHeapBytes ? { maxHeapBytes } : {}),
        }
      )
      expect(performance.now() - t).toBeLessThan(1000) // was 12 s at n=27, and ~1 s at defaults
      expect(String(r.error?.message)).toMatch(/Result too large as a tree/)
    }
  })
  it('Z1: the trace door too', async () => {
    const t = performance.now()
    const r = await new AgentVM().run(
      transpile(`function f() {${allCycle(24)}
  console.log(nodes[0])
  return { ok: 1 }
}`).ast,
      {},
      { fuel: 10_000, trace: true, maxHeapBytes: Infinity }
    )
    expect(performance.now() - t).toBeLessThan(1000)
    expect(r.warnings?.join('\n')).toMatch(/trace truncated/)
  })
  it('Z1: the outbound door, with membraneMaxBytes Infinity', async () => {
    const t = performance.now()
    const r = await run(
      `function f() {${allCycle(24)}
  storeSet({ key: 'k', value: nodes[0] })
  return { ok: 1 }
}`,
      { fuel: 10_000, membraneMaxBytes: Infinity }
    )
    expect(performance.now() - t).toBeLessThan(1000) // was minutes at n=34
    expect(String(r.error?.message)).toMatch(/shares values that expand past/)
  })
})

describe('an admitted result can be stringified, and the measure is the JSON (re-review 5, M-B)', () => {
  it('control characters (6 characters each in JSON) shared nine times are refused', async () => {
    const r = await run(
      `function f() {
  const o = { s: String.fromCharCode(1).repeat(1000000) }
  return { r: [o, o, o, o, o, o, o, o, o] }
}`,
      { fuel: 1e6 }
    )
    expect(String(r.error?.message)).toMatch(/Result too large as a tree/)
  })
  it('a result that IS admitted stringifies within the bound it was measured against', async () => {
    const r = await run(
      `function f() {
  const o = { s: String.fromCharCode(1).repeat(200000), n: [1.2345678901234567, 1e21, -0.000001] }
  return { r: [o, o] }
}`,
      { fuel: 1e6 }
    )
    expect(r.error?.message).toBeUndefined()
    // the door's measure IS the JSON: what it admitted against its bound is what a host builds
    const { expandedBytes } = await import('./runtime')
    expect(expandedBytes(r.result, Infinity)).toBe(
      JSON.stringify(r.result).length * 2
    )
  })
})

describe('the door walks build nothing per array index (re-review 5, M-C)', () => {
  it('a 3,000,000-element result costs no key string per index', async () => {
    Bun.gc(true)
    const before = process.memoryUsage().rss
    const r = await run(
      `function f() {
  const a = Array.from({ length: 3000000 })
  return { a }
}`,
      { fuel: 1e7 }
    )
    expect(r.error?.message).toBeUndefined()
    Bun.gc(true)
    // Object.keys/entries made ~3M strings here (~600 MB); the array itself is ~24 MB
    expect(process.memoryUsage().rss - before).toBeLessThan(300 * 1024 * 1024)
  }, 60_000)
  it('no door walk calls Object.entries, Object.values or getOwnPropertyDescriptors (parsed)', () => {
    const ts = require('typescript')
    const { readFileSync } = require('fs')
    const { join } = require('path')
    const offenders: string[] = []
    for (const [file, fns] of [
      ['runtime.ts', ['expandedBytes', 'distinctBytes']],
      ['vm.ts', ['resultHazard', 'hostVerdict']],
    ] as const) {
      const path = join(import.meta.dir, file)
      const sf = ts.createSourceFile(
        path,
        readFileSync(path, 'utf8'),
        ts.ScriptTarget.Latest,
        true
      )
      sf.forEachChild((n: any) => {
        if (!ts.isFunctionDeclaration(n) || !fns.includes(n.name?.text)) return
        const visit = (m: any) => {
          if (ts.isCallExpression(m)) {
            const callee = m.expression.getText(sf)
            if (
              /^Object\.(entries|values|getOwnPropertyDescriptors)$/.test(
                callee
              )
            )
              offenders.push(`${file} › ${n.name.text} › ${callee}`)
          }
          ts.forEachChild(m, visit)
        }
        visit(n)
      })
    }
    expect(offenders).toEqual([])
  })
})
