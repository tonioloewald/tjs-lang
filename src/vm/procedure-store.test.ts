/**
 * The procedure store is a capability with the host's ceilings (#4897).
 *
 * tosijs-platform's 0.7.0 review (B1, on 0.14.2): `storeProcedure` wrote a module-level `Map`
 * with no capability. The guest chose `maxSize` (so the 100 KB "limit" was the guest's own) and
 * `ttl`. Five fuel-exhausted runs left 115 entries and 23 MB, and a token stored by one VM ran in
 * every other VM in the process. Reproduced on main 2026-12-06: a guest with `capabilities: {}`
 * spent 448 fuel to keep 2 MB for 31,746 years.
 *
 * Rows run `transpile()` output (CLAUDE.md: VM rows are built from what the transpiler emits).
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/index'
import { AgentVM } from './ast'
import { createProcedureStore, type ProcedureStore } from './procedure-store'

const SUB = transpile(`function add(a: 1, b: 2) { return { sum: a + b } }`).ast

const run = (
  src: string,
  args: Record<string, unknown>,
  capabilities: Record<string, unknown> = {},
  vm = new AgentVM()
) => vm.run(transpile(src).ast, args, { fuel: 10_000, capabilities })

const STORE = `function f(input: { ast: {} }) {
  const token = storeProcedure({ ast: input.ast })
  return { token }
}`

const message = (r: any) => String(r.error?.message ?? '')

describe('without the procedures capability, nothing is stored or resolved', () => {
  it('storeProcedure is refused, naming the capability', async () => {
    const r = await run(STORE, { input: { ast: SUB } })
    expect(message(r)).toMatch(/Capability 'procedures' missing/)
  })
  it('releaseProcedure and clearExpiredProcedures are refused', async () => {
    for (const src of [
      `function f(input: { t: '' }) { const ok = releaseProcedure({ token: input.t })
    return { ok } }`,
      `function f(input: { t: '' }) { const n = clearExpiredProcedures({})
    return { n } }`,
    ]) {
      const r = await run(src, { input: { t: 'proc_x' } })
      expect(message(r)).toMatch(/Capability 'procedures' missing/)
    }
  })
  it("agentRun with a token is refused, not run from another VM's store", async () => {
    const procedures = createProcedureStore()
    const stored = await run(STORE, { input: { ast: SUB } }, { procedures })
    const token = (stored.result as any).token
    expect(token).toMatch(/^proc_/)
    const r = await run(
      `function f(input: { t: '' }) { const out = agentRun({ agentId: input.t, input: { a: 1, b: 2 } })
    return { out } }`,
      { input: { t: token } }
    )
    expect(message(r)).toMatch(/Capability 'procedures' missing/)
  })
  it('vm.run(token) is refused', async () => {
    const procedures = createProcedureStore()
    const stored = await run(STORE, { input: { ast: SUB } }, { procedures })
    await expect(
      new AgentVM().run((stored.result as any).token, { input: {} })
    ).rejects.toThrow(/Capability 'procedures' missing/)
  })
  it('the platform repro: five fuel-exhausted runs leave nothing behind', async () => {
    const src = `function f(input: { ast: {} }) {
      while (true) { const t = storeProcedure({ ast: input.ast, ttl: 1e15, maxSize: 1e9 }) }
      return {}
    }`
    for (let i = 0; i < 5; i++) {
      const r = await new AgentVM().run(
        transpile(src).ast,
        { input: { ast: SUB } },
        { fuel: 200, capabilities: {} }
      )
      expect(message(r)).toMatch(/Capability 'procedures' missing/)
    }
  })
})

describe("the store's ceilings are the host's; a guest can only lower them", () => {
  it("a guest's maxSize cannot raise the host's maxAstBytes", async () => {
    const procedures = createProcedureStore({ maxAstBytes: 500 })
    const r = await run(
      `function f(input: { pad: '' }) {
        const t = storeProcedure({ ast: { op: 'seq', steps: [], pad: input.pad }, maxSize: 1e9 })
        return { t }
      }`,
      { input: { pad: 'x'.repeat(2000) } },
      { procedures }
    )
    expect(message(r)).toMatch(
      /AST too large: \d+ bytes exceeds the limit of 500/
    )
  })
  it("a guest's maxSize can lower it", async () => {
    const procedures = createProcedureStore()
    const r = await run(
      `function f(input: { ast: {} }) { const t = storeProcedure({ ast: input.ast, maxSize: 10 })
    return { t } }`,
      { input: { ast: SUB } },
      { procedures }
    )
    expect(message(r)).toMatch(/limit of 10 bytes/)
  })
  it("a guest's ttl cannot outlive the host's maxTtlMs", async () => {
    let t = 1_000_000
    const procedures = createProcedureStore({
      maxTtlMs: 1000,
      clock: { now: () => t },
    })
    const r = await run(
      `function f(input: { ast: {} }) { const token = storeProcedure({ ast: input.ast, ttl: 1e15 })
    return { token } }`,
      { input: { ast: SUB } },
      { procedures }
    )
    const token = (r.result as any).token
    expect(await procedures.get(token)).toBeDefined()
    t += 1001
    expect(await procedures.get(token)).toBeUndefined()
  })
  it('a bad ttl or maxSize is refused, not coerced', async () => {
    const procedures = createProcedureStore()
    for (const opt of ['ttl: -1', 'ttl: 0', 'maxSize: -5']) {
      const r = await run(
        `function f(input: { ast: {} }) { const t = storeProcedure({ ast: input.ast, ${opt} })
    return { t } }`,
        { input: { ast: SUB } },
        { procedures }
      )
      expect(message(r)).toMatch(/must be a positive number/)
    }
  })
  it('maxEntries and maxBytes are ceilings on what the store holds', async () => {
    const byCount = createProcedureStore({ maxEntries: 2 })
    const results = []
    for (let i = 0; i < 3; i++)
      results.push(
        message(
          await run(STORE, { input: { ast: SUB } }, { procedures: byCount })
        )
      )
    expect(results.slice(0, 2)).toEqual(['', ''])
    expect(results[2]).toMatch(/full: 2 procedures/)

    const size = JSON.stringify(SUB).length
    const byBytes = createProcedureStore({ maxBytes: size * 2 + 1 })
    for (let i = 0; i < 2; i++)
      expect(
        message(
          await run(STORE, { input: { ast: SUB } }, { procedures: byBytes })
        )
      ).toBe('')
    expect(
      message(
        await run(STORE, { input: { ast: SUB } }, { procedures: byBytes })
      )
    ).toMatch(/full: \d+ of \d+ bytes/)
  })
  it('an expired entry frees its room', async () => {
    let t = 0
    const procedures = createProcedureStore({
      maxEntries: 1,
      maxTtlMs: 10,
      clock: { now: () => t },
    })
    expect(
      message(await run(STORE, { input: { ast: SUB } }, { procedures }))
    ).toBe('')
    t = 11
    expect(
      message(await run(STORE, { input: { ast: SUB } }, { procedures }))
    ).toBe('')
  })
})

describe('a token belongs to the store that issued it', () => {
  it("one store's token is unknown to another", async () => {
    const a = createProcedureStore()
    const b = createProcedureStore()
    const token = (
      (await run(STORE, { input: { ast: SUB } }, { procedures: a }))
        .result as any
    ).token
    const call = `function f(input: { t: '' }) { const out = agentRun({ agentId: input.t, input: { a: 1, b: 2 } })
    return { out } }`
    const viaA = await run(call, { input: { t: token } }, { procedures: a })
    expect(viaA.result).toEqual({ out: { sum: 3 } })
    const viaB = await run(call, { input: { t: token } }, { procedures: b })
    expect(message(viaB)).toMatch(/Procedure not found/)
  })
  it('vm.run(token) resolves through the store the host passes', async () => {
    const procedures = createProcedureStore()
    const token = (
      (await run(STORE, { input: { ast: SUB } }, { procedures })).result as any
    ).token
    const r = await new AgentVM().run(
      token,
      { a: 2, b: 3 },
      { capabilities: { procedures } }
    )
    expect(r.result).toEqual({ sum: 5 })
    await expect(
      new AgentVM().run(
        token,
        { input: {} },
        { capabilities: { procedures: createProcedureStore() } }
      )
    ).rejects.toThrow(/Procedure not found/)
  })
  it('release and sweep reach the same store', async () => {
    const procedures = createProcedureStore()
    const token = (
      (await run(STORE, { input: { ast: SUB } }, { procedures })).result as any
    ).token
    const r = await run(
      `function f(input: { t: '' }) { const ok = releaseProcedure({ token: input.t })
    const n = clearExpiredProcedures({})
    return { ok, n } }`,
      { input: { t: token } },
      { procedures }
    )
    expect(r.result).toEqual({ ok: true, n: 0 })
    expect(await procedures.get(token)).toBeUndefined()
  })
})

describe("a host's own store", () => {
  it('an async store works, and receives a copy, not the guest object', async () => {
    const kept = new Map<string, unknown>()
    let n = 0
    const procedures: ProcedureStore = {
      async put(ast, { bytes }) {
        expect(bytes).toBe(JSON.stringify(ast).length)
        const token = `proc_host_${n++}`
        kept.set(token, ast)
        return token
      },
      async get(token) {
        return kept.get(token)
      },
      async delete(token) {
        return kept.delete(token)
      },
      async sweep() {
        return 0
      },
    }
    const r = await run(
      `function f(input: { ast: {} }) {
        let ast = input.ast
        const token = storeProcedure({ ast })
        const out = agentRun({ agentId: token, input: { a: 4, b: 5 } })
        return { token, out }
      }`,
      { input: { ast: SUB } },
      { procedures }
    )
    expect(r.result).toEqual({ token: 'proc_host_0', out: { sum: 9 } })
  })
  it('a store that returns something other than a token is refused', async () => {
    const procedures = { ...createProcedureStore(), put: () => 'not-a-token' }
    const r = await run(STORE, { input: { ast: SUB } }, { procedures })
    expect(message(r)).toMatch(
      /procedure store returned .* not a 'proc_' token/
    )
  })
})

describe('createProcedureStore refuses a bad ceiling where it is built', () => {
  it.each([
    ['maxEntries', 0],
    ['maxBytes', -1],
    ['maxAstBytes', NaN],
    ['maxTtlMs', 'x'],
  ])('%s = %p', (name, value) => {
    expect(() => createProcedureStore({ [name]: value } as any)).toThrow(
      /must be a positive number/
    )
  })
})
