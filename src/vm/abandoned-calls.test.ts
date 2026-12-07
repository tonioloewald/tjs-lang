/**
 * Host calls that time out are cancelled, counted and bounded (0.14.4 security review M6).
 *
 * The VM cannot stop host work. A guest that caught each atom timeout started another call while
 * the last kept running, so host work multiplied; capabilities got no signal to stop; and an
 * atom's timer stayed armed after the run ended. Now each host call gets its own signal, aborted
 * when it times out or the run ends (passed as `ctx.signal`, and as `{ signal }` to `llm.predict`,
 * `llm.embed` and `agent.run`); a run may hold at most MAX_ABANDONED_CALLS timed-out calls still
 * running; and the timer is cleared when the run ends. transpile() rows.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/core'
import { AgentVM } from './vm'
import { defineAtom, MAX_ABANDONED_CALLS } from './runtime'

describe('host calls that time out', () => {
  it('a guest catching timeouts cannot keep more than MAX_ABANDONED_CALLS running', async () => {
    let started = 0
    const signals: AbortSignal[] = []
    const hang = defineAtom(
      'hang',
      s.object({}),
      s.any,
      (_input: unknown, ctx: any) => {
        started++
        signals.push(ctx.signal)
        return new Promise(() => {}) // a capability that ignores its signal
      },
      { timeoutMs: 20 }
    )
    const vm = new AgentVM({ hang })
    const r = await vm.run(
      transpile(
        `function f() {
  let i = 0
  let refused = ''
  while (i < 50) {
    try { hang({}) } catch (e) { refused = e }
    i = i + 1
  }
  return { refused }
}`,
        { atoms: vm.atoms } as any
      ).ast,
      {},
      { fuel: 10_000, timeoutMs: 30_000 }
    )
    expect(started).toBe(MAX_ABANDONED_CALLS)
    expect(String((r.result as any)?.refused)).toMatch(
      /capability calls that timed out are still running/
    )
    // each was told to stop
    expect(signals.every((sig) => sig.aborted)).toBe(true)
  })

  it('llm.predict receives a signal that aborts when the call times out', async () => {
    let received: AbortSignal | undefined
    const llm = {
      predict: (_p: string, _o: unknown, call?: { signal?: AbortSignal }) => {
        received = call?.signal
        return new Promise<string>(() => {})
      },
    }
    const r = await new AgentVM().run(
      transpile(`function f() {
  let out = ''
  try { out = llmPredict({ prompt: 'hi' }) } catch (e) { out = e }
  return { out }
}`).ast,
      {},
      {
        fuel: 10_000,
        capabilities: { llm },
        timeoutOverrides: { llmPredict: 20 },
      }
    )
    expect(String((r.result as any).out)).toMatch(/timed out/)
    expect(received?.aborted).toBe(true)
  })

  it("the run ending clears a pending call's timer", async () => {
    const armed = new Set<unknown>()
    const realSet = globalThis.setTimeout
    const realClear = globalThis.clearTimeout
    ;(globalThis as any).setTimeout = (fn: any, ms: number, ...rest: any[]) => {
      const t = realSet(fn, ms, ...rest)
      if (ms >= 50_000) armed.add(t)
      return t
    }
    ;(globalThis as any).clearTimeout = (t: any) => {
      armed.delete(t)
      return realClear(t)
    }
    try {
      const slow = defineAtom(
        'slow',
        s.object({}),
        s.any,
        () => new Promise(() => {}),
        { timeoutMs: 60_000 }
      )
      const vm = new AgentVM({ slow })
      const r = await vm.run(
        transpile(`function f() { const x = slow({})\n return { x } }`, {
          atoms: vm.atoms,
        } as any).ast,
        {},
        { fuel: 1000, timeoutMs: 50 }
      )
      expect(r.error).toBeDefined()
      expect(armed.size).toBe(0)
    } finally {
      globalThis.setTimeout = realSet
      globalThis.clearTimeout = realClear
    }
  })
})
