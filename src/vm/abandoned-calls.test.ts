/**
 * A host call that times out is told to stop, and abandoning it ends the run (0.14.4 security
 * review M6; the rule, owner 2026-12-07).
 *
 * The VM cannot stop host work. A guest that caught each atom timeout started another call while
 * the last kept running, so host work multiplied; capabilities got no signal to stop; and an
 * atom's timer stayed armed after the run ended. Now each host call gets its own signal (passed as
 * `ctx.signal`, and as `{ signal }` to `llm.predict`, `llm.embed` and `agent.run`), aborted when
 * it times out or the run ends. A call that stops within ABANDON_GRACE_MS is an ordinary timeout
 * the agent may catch; one that does not ends the run, which can no longer account for work it
 * started. transpile() rows.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/core'
import { AgentVM } from './vm'
import { defineAtom } from './runtime'

const LOOP = `function f() {
  let i = 0
  let caught = 0
  while (i < 5) {
    try { hang({}) } catch (e) { caught = caught + 1 }
    i = i + 1
  }
  return { caught }
}`

const runLoop = async (honours: boolean) => {
  let started = 0
  const signals: AbortSignal[] = []
  const hang = defineAtom(
    'hang',
    s.object({}),
    s.any,
    (_input: unknown, ctx: any) => {
      started++
      signals.push(ctx.signal)
      return new Promise((_, reject) => {
        // a capability that honours its signal stops; one that ignores it never settles
        if (honours)
          ctx.signal.addEventListener('abort', () =>
            reject(new Error('aborted'))
          )
      })
    },
    { timeoutMs: 20 }
  )
  const vm = new AgentVM({ hang })
  const r = await vm.run(
    transpile(LOOP, { atoms: vm.atoms } as any).ast,
    {},
    { fuel: 10_000, timeoutMs: 30_000 }
  )
  return { r, started, signals }
}

describe('a host call that times out', () => {
  it('and ignores its signal ends the run: the agent cannot catch it and try again', async () => {
    const { r, started, signals } = await runLoop(false)
    expect(started).toBe(1)
    expect(String(r.error?.message)).toMatch(
      /'hang' timed out and did not stop when told to: the run ends/
    )
    expect(signals[0].aborted).toBe(true)
  })

  it('and honours its signal is an ordinary timeout, which the agent may catch', async () => {
    const { r, started } = await runLoop(true)
    expect(r.error).toBeUndefined()
    expect(started).toBe(5)
    expect(r.result).toEqual({ caught: 5 })
  })

  it('llm.predict receives a signal that aborts when the call times out', async () => {
    let received: AbortSignal | undefined
    const llm = {
      predict: (_p: string, _o: unknown, call?: { signal?: AbortSignal }) => {
        received = call?.signal
        return new Promise<string>((_, reject) =>
          call?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted'))
          )
        )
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
