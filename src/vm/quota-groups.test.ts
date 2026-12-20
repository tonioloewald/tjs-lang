/**
 * `quotas: { llm: n }` caps every op that reaches a model together (0.14.4 security review L8).
 * Quotas were per op name, and three ops reach the same model, so `quotas: { llmPredict: 3 }`
 * left `llmPredictBattery` and `llmVision` uncapped. An op's own quota still applies.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './vm'
import { batteryAtoms } from '../batteries/atoms'

const capabilities = {
  llm: { predict: async () => 'a' },
  llmBattery: {
    predict: async () => ({ content: 'b' }),
    embed: async () => [1],
  },
}

const run = (quotas: Record<string, number>) => {
  const vm = new AgentVM(batteryAtoms, { coreAtoms: 'all' })
  return vm.run(
    transpile(
      `function f() {
  let n = 0
  let stopped = ''
  try {
    const a = llmPredict({ prompt: 'x' })
    n = n + 1
    const b = llmPredictBattery({ user: 'x' })
    n = n + 1
    const c = llmPredict({ prompt: 'y' })
    n = n + 1
  } catch (e) { stopped = e }
  return { n, stopped }
}`,
      { atoms: vm.atoms } as any
    ).ast,
    {},
    { fuel: 10_000, capabilities, quotas }
  )
}

describe('the llm quota group', () => {
  it('counts every model op together', async () => {
    const r = await run({ llm: 2 })
    expect((r.result as any).n).toBe(2)
    expect(String((r.result as any).stopped)).toMatch(
      /Quota exceeded for 'llm': 2 calls/
    )
  })

  it("an op's own quota still applies", async () => {
    const r = await run({ llm: 10, llmPredict: 1 })
    expect((r.result as any).n).toBe(2)
    expect(String((r.result as any).stopped)).toMatch(
      /Quota exceeded for 'llmPredict'/
    )
  })

  it('a refused call is counted against neither', async () => {
    const used: Record<string, number> = {}
    const vm = new AgentVM(batteryAtoms, { coreAtoms: 'all' })
    await vm.run(
      transpile(
        `function f() { const a = llmPredict({ prompt: 'x' })\n return { a } }`,
        {
          atoms: vm.atoms,
        } as any
      ).ast,
      {},
      {
        fuel: 10_000,
        capabilities,
        quotas: { llm: 5, llmPredict: 0 },
        quotaUsed: used,
      }
    )
    expect(used.llm ?? 0).toBe(0)
  })
})

describe('a quota key that caps nothing is reported (0.14.5 pre-release review)', () => {
  // `{ LLM: 3 }` matched no op and no group, so every model call went uncapped and nothing said so.
  const run = (quotas: Record<string, number>) =>
    new AgentVM({}, { coreAtoms: 'all' }).run(
      transpile(`function f() { return { ok: 1 } }`).ast,
      {},
      {
        fuel: 100,
        quotas,
      }
    )
  it('a misspelled group is a warning, and names the groups', async () => {
    const r = await run({ LLM: 3 })
    expect(r.warnings?.join('\n')).toMatch(
      /quotas: 'LLM' names no atom of this VM and no group \(llm\), so it caps nothing/
    )
  })
  it('an atom and a group are not', async () => {
    const r = await run({ llm: 3, llmPredict: 1, httpFetch: 2 })
    expect(r.warnings ?? []).toEqual([])
  })
})
