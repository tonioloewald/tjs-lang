/**
 * Validation is charged per path, as the validator visits the data (0.14.4 security review).
 *
 * `chargeValidation` counted the data with a walk that stops at the heap headroom, so a
 * shared-reference value (`d = [d, d]`, k levels) was charged for the few nodes walked before
 * it stopped and then validated 2^k paths: depth 28, 10.8 s for 83 fuel. Every in-run
 * validation door goes through it: `Schema.isValid`, the `filter` global, a sub-agent's
 * declared contracts, and a v1 `return` schema's filtering.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/index'
import { AgentVM } from './ast'

const DAG = `let d = [1, 1]
  let sc = Schema.array(0)
  let i = 0
  while (i < 28) { d = [d, d]; sc = Schema.array(sc); i = i + 1 }`

const run = (src: string, opts: Record<string, unknown> = {}) =>
  new AgentVM({}, { coreAtoms: 'all' }).run(
    transpile(src).ast,
    {},
    {
      fuel: 10_000,
      timeoutMs: 5000,
      maxHeapBytes: 1 << 20,
      ...opts,
    }
  )

describe('validation is charged per path', () => {
  it('Schema.isValid of a shared-reference value is refused before it runs', async () => {
    for (const fuel of [10_000, Infinity]) {
      const t = performance.now()
      const r = await run(
        `function f() {
  ${DAG}
  return { ok: Schema.isValid(d, sc) }
}`,
        { fuel }
      )
      expect(String(r.error?.message)).toMatch(
        /Too large to validate|Out of Fuel/
      )
      expect(performance.now() - t).toBeLessThan(1000)
    }
  })

  it('a refusal for fuel leaves no fuel to walk again', async () => {
    const t = performance.now()
    const r = await run(
      `function f() {
  ${DAG}
  let n = 0
  while (n < 1000) {
    try { Schema.isValid(d, sc) } catch (e) { n = n + 1 }
  }
  return { n }
}`,
      { fuel: 400, maxHeapBytes: 64 << 20 }
    )
    expect(String(r.error?.message)).toMatch(/Out of Fuel/)
    expect(performance.now() - t).toBeLessThan(1000)
  })

  it("a sub-agent's declared contract is held to the same charge", async () => {
    // Through its INPUT: a DAG written into the child AST itself is copied (and charged)
    // before any contract is checked, so the heap refuses it first. Measured on 0.14.4:
    // 10.5 s, no error.
    const t = performance.now()
    const r = await run(`function f() {
  ${DAG}
  const child = { op: 'seq', inputSchema: { type: 'object', properties: { d: sc } }, steps: [] }
  const r = agentRun({ agentId: child, input: { d } })
  return { r }
}`)
    expect(String(r.error?.message)).toMatch(/Too large to validate/)
    expect(performance.now() - t).toBeLessThan(1000)
  })

  it('the count stops at the schema depth: a cycle under a shallow schema validates', async () => {
    // The validator descends one data level per schema level and no further (no $ref, no
    // uniqueItems in the guest dialect; enum and const are primitives), so a cyclic value
    // checked against `{ v: {} }` is a few paths, not the cycle's infinity.
    const r = await run(`function f() {
  const xs = [1]
  xs.push(xs)
  return { ok: Schema.isValid({ v: xs }, { type: 'object', properties: { v: {} } }) }
}`)
    expect(r.result).toEqual({ ok: true })
  })

  it('...and a cycle under a deep schema is counted as deep as the schema goes', async () => {
    // [xs, xs] holding itself, against 28 nested levels of `items`, is 2^28 paths to the
    // validator
    const t = performance.now()
    const r = await run(`function f() {
  const xs = []
  xs.push(xs)
  xs.push(xs)
  let sc = {}
  let i = 0
  while (i < 28) { sc = { type: 'array', items: sc }; i = i + 1 }
  return { ok: Schema.isValid(xs, sc) }
}`)
    // measured on 0.14.4: 4.3 s, no error
    expect(String(r.error?.message)).toMatch(/Too large to validate/)
    expect(performance.now() - t).toBeLessThan(1000)
  })

  it('ordinary validation is unchanged', async () => {
    const r = await run(`function f() {
  const xs = [[1, 2], [3, 4]]
  return { ok: Schema.isValid(xs, Schema.array(Schema.array(0))), no: Schema.isValid(xs, Schema.array(0)) }
}`)
    expect(r.result).toEqual({ ok: true, no: false })
  })
})
