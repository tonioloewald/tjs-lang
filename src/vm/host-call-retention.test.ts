/**
 * A host call leaves nothing on the run behind it (0.14.5 pre-release review B2).
 *
 * The first pass gave each timed host call `AbortSignal.any([run, call])` and an abort listener,
 * and removed neither: both lived until the run ended, outside maxHeapBytes. 50,000 `storeSet`
 * calls held 84 MB on Bun and 266 MB on Node. Now each call has its own controller and ONE
 * forwarding listener on the run's signal, removed when the call ends. Measured inside the run
 * (a probe atom forces a collection and reads the heap), under Bun and in a real `node` process
 * against dist/.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/core'
import { AgentVM } from './vm'
import { defineAtom } from './runtime'
import { settledHeap } from './settled-heap.probe'

const N = 40_000
const SRC = `function f() {
  const before = heap({})
  let i = 0
  while (i < ${N}) {
    storeSet({ key: 'k', value: i })
    i = i + 1
  }
  const after = heap({})
  return { grew: after - before }
}`

describe('host calls leave nothing behind on the run', () => {
  it('under Bun: the heap inside the run stays flat across many host calls', async () => {
    const LIMIT = 20 * 1024 * 1024
    let first: number | undefined
    const heap = defineAtom(
      'heap',
      s.object({}),
      s.number,
      async () =>
        first === undefined
          ? (first = await settledHeap())
          : await settledHeap(first + LIMIT / 2),
      { effects: 'pure', timeoutMs: 30_000 }
    )
    const vm = new AgentVM({ heap })
    const r = await vm.run(
      transpile(SRC, { atoms: vm.atoms } as any).ast,
      {},
      {
        fuel: 1e7,
        timeoutMs: 120_000,
      }
    )
    expect(r.error?.message).toBeUndefined()
    // was ~70 MB. Measured ~0.3 MB alone, 7.5 MB inside the full suite (one shared Bun heap):
    // the ceiling sits between that noise and the defect
    expect((r.result as any).grew).toBeLessThan(LIMIT)
  }, 120_000)

  const dist = join(import.meta.dir, '..', '..', 'dist', 'tjs-vm-ast.js')
  const lang = join(import.meta.dir, '..', '..', 'dist', 'tjs-lang.js')
  it('under Node, against dist/', async () => {
    if (!existsSync(dist)) {
      // dist/ is built before the tests in CI; a skip there would read as a pass
      expect(process.env.CI).toBeUndefined()
      return
    }
    const script = `
      const { transpile } = await import(${JSON.stringify(lang)})
      const { AgentVM, defineAtom } = await import(${JSON.stringify(dist)})
      const { s } = await import('tosijs-schema')
      const heap = defineAtom('heap', s.object({}), s.number, async () => {
        globalThis.gc(); return process.memoryUsage().heapUsed
      }, { effects: 'pure' })
      const vm = new AgentVM({ heap })
      const r = await vm.run(transpile(${JSON.stringify(
        SRC
      )}, { atoms: vm.atoms }).ast, {}, { fuel: 1e7, timeoutMs: 120000 })
      console.log(JSON.stringify({ grew: r.result?.grew, error: r.error?.message }))
    `
    const proc = Bun.spawn(
      ['node', '--expose-gc', '--input-type=module', '-e', script],
      { cwd: join(import.meta.dir, '..', '..'), stdout: 'pipe', stderr: 'pipe' }
    )
    const out = await new Response(proc.stdout).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? '{}'
    const { grew, error } = JSON.parse(line)
    expect(error).toBeUndefined()
    expect(grew).toBeLessThan(10 * 1024 * 1024) // was ~266 MB at 50k; its own process
  }, 180_000)
})

describe('an UNTIMED host call gets its own signal too (0.14.5 re-review)', () => {
  // With its timeout switched off, a call was handed the RUN's signal, so a store that honours
  // its signal (adds an abort listener, as documented) left one listener on the run per call:
  // on Node 150k calls held ~19 MB and ran 15 times slower (each add walks the list). Checked as
  // the contract, which is deterministic where heap readings are not: every call gets a signal of
  // its own, and it is aborted when the call ends.
  it('every untimed storeSet gets a distinct signal, aborted once the call is over', async () => {
    const seen: AbortSignal[] = []
    const store = {
      get: async () => undefined,
      set: async (_k: string, _v: unknown, call?: { signal?: AbortSignal }) => {
        if (call?.signal) seen.push(call.signal)
      },
    }
    const r = await new AgentVM().run(
      transpile(`function f() {
  let i = 0
  while (i < 50) {
    storeSet({ key: 'k', value: i })
    i = i + 1
  }
  return { ok: 1 }
}`).ast,
      {},
      { fuel: 1e5, timeoutOverrides: { storeSet: 0 }, capabilities: { store } }
    )
    expect(r.error).toBeUndefined()
    expect(seen.length).toBe(50)
    expect(new Set(seen).size).toBe(50) // never one shared signal, the run's
    expect(seen.every((sig) => sig.aborted)).toBe(true) // aborted when its call ended
  })
})
