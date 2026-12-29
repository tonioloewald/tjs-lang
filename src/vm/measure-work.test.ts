/**
 * Measuring is charged as work, even when it ends in a refusal (0.14.4 security review M11).
 *
 * The size walks charged per NODE, so an object of a million keys, or a 20-million-character
 * string `JSON.stringify` had to scan, was one node; and `Object.keys`'s bound enumerated every
 * key uncharged. A catchable refusal let a loop repeat the walk for its own fuel (up to 1.1 ms
 * per fuel). Now a walk charges per key and per scanned character, and `Object.keys`, `values`,
 * `entries` and `assign` charge per key. Each row compares a run with the refused call against
 * the same run without it. transpile() rows.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'

const fuelOf = async (setup: string, call: string, megabytes: number) => {
  const r = await new AgentVM().run(
    transpile(`function f() {
  ${setup}
  let refused = 0
  ${
    call
      ? `try { const v = ${call}\n refused = 0 } catch (e) { refused = 1 }`
      : ''
  }
  return { refused }
}`).ast,
    {},
    { fuel: 1e6, maxHeapBytes: megabytes * 1024 * 1024, timeoutMs: 30_000 }
  )
  expect(r.error?.message).toBeUndefined()
  return { fuel: r.fuelUsed, refused: (r.result as any).refused }
}

describe('a refused measurement still pays for the walk', () => {
  // 300k keys, about 30 MB: with the result's bound that is over the 36 MB ceiling, so the call is
  // REFUSED
  const OBJ = `const o = Object.assign({}, Array.from({ length: 300000 }))`
  const rows: Array<[string, string, string, number, number]> = [
    // [name, setup, call, at least this much fuel, ceiling in MB]
    [
      'JSON.stringify scans every character',
      `const s = 'x'.repeat(3000000)`,
      'JSON.stringify([s, s])',
      // two strings, a walk unit per ten characters, 0.001 fuel a unit
      2 * (3_000_000 / 10) * 0.001 * 0.99,
      16,
    ],
    [
      'Object.keys walks every key',
      OBJ,
      'Object.keys(o)',
      100_000 * 30 * 0.0001,
      36,
    ],
    [
      'Object.entries walks every key',
      OBJ,
      'Object.entries(o)',
      100_000 * 30 * 0.0001,
      36,
    ],
  ]
  for (const [name, setup, call, least, megabytes] of rows)
    it(name, async () => {
      const base = await fuelOf(setup, '', megabytes)
      const withCall = await fuelOf(setup, call, megabytes)
      expect(withCall.refused).toBe(1)
      expect(withCall.fuel - base.fuel).toBeGreaterThanOrEqual(least)
    })
})
