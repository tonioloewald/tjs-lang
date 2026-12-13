/**
 * A call that scans without allocating pays for the scan (0.14.4 security review M10).
 *
 * The method table charged what a call allocates, so a scan that allocates nothing was a
 * constant: `parseInt` ran 654 ms per fuel, `parseFloat` 422, `Date.parse` 88, `localeCompare`
 * 22 to 29, and a sort's comparisons were free. `Sig.work` now charges characters or elements
 * scanned at the string rate (1 fuel per 10,000), before the call. Each row compares a run with
 * the call against the same run without it. transpile() rows.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'

const N = 1_000_000
const fuelOf = async (body: string) => {
  const r = await new AgentVM().run(
    transpile(`function f() {
  const s = 'x'.repeat(${N})
  const t = '1'.repeat(${N})
  const xs = Array.from({ length: ${N} })
  ${body}
  return { ok: 1 }
}`).ast,
    {},
    { fuel: 1e6, maxHeapBytes: 256 * 1024 * 1024, timeoutMs: 30_000 }
  )
  expect(r.error?.message).toBeUndefined()
  return r.fuelUsed
}

describe('a scan is charged by its length', () => {
  const rows: Array<[string, string, number]> = [
    // [call, statement, at least this much fuel for N units]
    ['parseInt', 'const v = parseInt(t)', N * 0.0001],
    ['parseFloat', 'const v = parseFloat(t)', N * 0.0001],
    ['Number.parseInt', 'const v = Number.parseInt(t)', N * 0.0001],
    ['Date.parse', "const v = Date.parse('2020-01-01' + s.slice(0, 0))", 0],
    [
      'Date.parse of a long string',
      'let v = 0\n  try { v = Date.parse(s) } catch (e) { v = e.length }',
      N * 0.0001,
    ],
    ['string includes', "const v = s.includes('y')", N * 0.0001],
    ['string indexOf', "const v = s.indexOf('y')", N * 0.0001],
    // at its length limit (0.14.7: longer strings are refused, string-reorder.test.ts)
    [
      'localeCompare',
      'const c = s.slice(0, 4096)\n  const v = c.localeCompare(c)',
      2 * 4096 * 0.0001,
    ],
    ['array includes', 'const v = xs.includes(1)', N * 0.0001],
    ['array lastIndexOf', 'const v = xs.lastIndexOf(1)', N * 0.0001],
  ]
  for (const [name, statement, least] of rows)
    it(name, async () => {
      const base = await fuelOf('')
      const withCall = await fuelOf(statement)
      expect(withCall - base).toBeGreaterThanOrEqual(least * 0.99)
    })

  it("a sort pays for its comparisons, and a shared prefix's characters", async () => {
    const fuel = async (sort: string) => {
      const r = await new AgentVM().run(
        transpile(`function f() {
  let i = 0
  const xs = []
  while (i < 2000) { xs.push('p'.repeat(2000) + i)
    i = i + 1 }
  ${sort}
  return { n: xs.length }
}`).ast,
        {},
        { fuel: 1e6, timeoutMs: 30_000 }
      )
      expect(r.error?.message).toBeUndefined()
      return r.fuelUsed
    }
    const base = await fuel('')
    const sorted = await fuel('const s = xs.toSorted()')
    // 2000 × 11 comparisons × 10 units, plus 2 × 11 × ~4M characters × 0.1 units: ~900 fuel
    expect(sorted - base).toBeGreaterThan(800)
  })
})

describe('a message built from guest text is bounded', () => {
  it('Date of an unparseable megabyte string', async () => {
    const r = await new AgentVM().run(
      transpile(`function f() {
  const s = 'x'.repeat(1000000)
  let m = ''
  try { const d = Date(s) } catch (e) { m = e }
  return { n: m.length }
}`).ast,
      {},
      { fuel: 1e5 }
    )
    expect((r.result as any).n).toBeLessThan(120)
  })
})

describe('guest names quoted in messages are bounded too', () => {
  const big = 'n'.repeat(100_000)
  for (const [what, steps] of [
    ['an unknown atom', [{ op: big }]],
    [
      'a const reassigned',
      [
        { op: 'constSet', key: big, value: 1 },
        { op: 'varAssign', key: big, value: 2 },
      ],
    ],
    ['an unknown helper', [{ op: 'callLocal', name: big, args: [] }]],
  ] as const)
    it(what, async () => {
      // HAND-BUILT: the transpiler never writes a 100,000-character name; a guest's AST can
      const r = await new AgentVM().run(
        { $ajs: 2, op: 'seq', helpers: {}, steps } as any,
        {},
        { fuel: 1000 }
      )
      expect(r.error).toBeDefined()
      expect(String(r.error?.message).length).toBeLessThan(300)
    })
})
