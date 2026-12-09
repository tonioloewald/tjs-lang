/**
 * What a run keeps for the host until it ends (its default store, its warnings, its trace) is
 * heap the ceiling counts (0.14.4 security review M7). None was a root, so the measurement
 * forgot them: the default store held 2.6 GB under an 8 MB ceiling. Each is now a root, charged
 * as it grows. And warnings are returned once (they were returned twice). transpile() rows; the
 * warnings rows call the `consoleWarn` atom (v2's `console.warn` method is a no-op).
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'

const run = (src: string, opts: Record<string, unknown> = {}) =>
  new AgentVM({}, { coreAtoms: 'all' }).run(
    transpile(src).ast,
    {},
    {
      fuel: 1e6,
      maxHeapBytes: 1 << 20,
      timeoutMs: 30_000,
      ...opts,
    }
  )

describe("a run's own holders count against its heap ceiling", () => {
  it('the default store', async () => {
    const r = await run(`function f() {
  let i = 0
  while (i < 200) {
    storeSet({ key: 'k' + i, value: 'x'.repeat(50000) + i })
    i = i + 1
  }
  return { i }
}`)
    expect(String(r.error?.message)).toMatch(/Heap limit exceeded/)
  })

  it('warnings', async () => {
    const r = await run(`function f() {
  let i = 0
  while (i < 200) {
    consoleWarn({ message: 'x'.repeat(50000) + i })
    i = i + 1
  }
  return { i }
}`)
    expect(String(r.error?.message)).toMatch(/Heap limit exceeded/)
  })

  it('the trace', async () => {
    const r = await run(
      `function f() {
  let i = 0
  while (i < 100000) { i = i + 1 }
  return { i }
}`,
      { trace: true }
    )
    expect(String(r.error?.message)).toMatch(/Heap limit exceeded/)
  })

  it('small uses are unaffected, and each warning is returned once', async () => {
    const r = await run(`function f() {
  storeSet({ key: 'a', value: [1, 2, 3] })
  consoleWarn({ message: 'careful' })
  const v = storeGet({ key: 'a' })
  return { v }
}`)
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ v: [1, 2, 3] })
    expect(r.warnings?.filter((w) => w === 'careful')).toEqual(['careful'])
  })
})
