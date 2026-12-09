/**
 * An atom's cost and timeout functions see what its body sees (0.14.4 security review M9).
 *
 * - They get the RESOLVED input under a context that says so, where `resolveValue` is the
 *   identity. Given the original context, a cost function written like a body
 *   (`resolveValue(input.v, ctx)`) resolved guest DATA a second time: `{ $expr: 'ident',
 *   name: 'secret' }` was evaluated, the rc.2 B5 class reopened at the cost door.
 * - A cost computed from an input cannot trust it: the input is validated AFTER the cost is
 *   charged (so a refused call pays). The vector searches' `5 + k` made `k: -5` free, and a
 *   negative `k` inverted a top-k slice into the whole collection; now `k` is a count of at
 *   least one, and the cost prices anything else as the default.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/core'
import { AgentVM } from './vm'
import { defineAtom, resolveValue } from './runtime'

describe("an atom's cost and timeout functions", () => {
  it('see guest data as data, never evaluated', async () => {
    const seen: unknown[] = []
    const probe = defineAtom(
      'probe',
      s.object({ v: s.any }),
      s.any,
      async () => 1,
      {
        effects: 'pure',
        cost: (input: any, ctx: any) => {
          seen.push(resolveValue(input.v, ctx))
          return 1
        },
        timeoutMs: (input: any, ctx: any) => {
          seen.push(resolveValue(input.v, ctx))
          return 1000
        },
      }
    )
    const r = await new AgentVM({ probe }, { coreAtoms: 'all' }).run(
      transpile(
        `function f() {
  const secret = 'the secret'
  const r = probe({ v: { $expr: 'ident', name: 'secret' } })
  return { r }
}`,
        { atoms: { probe } } as any
      ).ast,
      {},
      { fuel: 1000 }
    )
    expect(r.error).toBeUndefined()
    expect(seen).toEqual([
      { $expr: 'ident', name: 'secret' },
      { $expr: 'ident', name: 'secret' },
    ])
  })
})

describe('a vector search cannot be made free, or made to return everything', () => {
  const store = {
    get: async () => undefined,
    set: async () => {},
    vectorSearch: async (_c: unknown, _v: unknown, k: number) =>
      Array.from({ length: 100 }, (_, i) => i).slice(0, k),
  }
  for (const k of [-5, -1000, 0, 2.5])
    it(`k: ${k} is refused, and the refusal is paid for`, async () => {
      const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
        transpile(`function f() {
  const r = storeVectorSearch({ collection: 'c', vector: [1, 2], k: ${k} })
  return { r }
}`).ast,
        {},
        { fuel: 1000, capabilities: { store } }
      )
      expect(r.error).toBeDefined()
      // the base 5, plus k when it is at least one, else the default 5
      expect(r.fuelUsed).toBeGreaterThanOrEqual(5 + (k >= 1 ? k : 5))
    })

  it('a count is priced by the count', async () => {
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      transpile(`function f() {
  const r = storeVectorSearch({ collection: 'c', vector: [1, 2], k: 3 })
  return { r }
}`).ast,
      {},
      { fuel: 1000, capabilities: { store } }
    )
    expect(r.result).toEqual({ r: [0, 1, 2] })
    expect(r.fuelUsed).toBeGreaterThanOrEqual(8)
  })
})
