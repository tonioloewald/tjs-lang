/**
 * In-VM sub-agents nest at most MAX_AGENT_DEPTH (10) deep (0.14.4 security review M3).
 *
 * Each level holds a context, a scope and host stack the heap measurement does not see, and
 * only agentRun's HTTP route counted levels: a guest passing its own AST to agentRun recursed
 * until fuel ran out (800 MB of host memory under a 4 MB heap ceiling at 200k fuel). runCode has
 * the same limit. Rows are transpile() output.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'

const child = transpile(`function g({ self, d, stop }) {
  if (d >= stop) { return { d } }
  const r = agentRun({ agentId: self, input: { self, d: d + 1, stop } })
  return r
}`).ast

const start = (stop: number, opts: Record<string, unknown> = {}) =>
  new AgentVM({}, { coreAtoms: 'all' }).run(
    transpile(`function f({ child, stop }) {
  const r = agentRun({ agentId: child, input: { self: child, d: 1, stop } })
  return { r }
}`).ast,
    { child, stop },
    { fuel: 200_000, maxHeapBytes: 4 * 1024 * 1024, timeoutMs: 30_000, ...opts }
  )

describe('sub-agent nesting', () => {
  it('a self-recursive agent is refused at the limit, cheaply', async () => {
    const rss = process.memoryUsage().rss
    const t = performance.now()
    const r = await start(1e9)
    expect(String(r.error?.message)).toMatch(
      /Sub-agent nesting limit exceeded \(max 10\)/
    )
    expect(r.fuelUsed).toBeLessThan(1000)
    expect(performance.now() - t).toBeLessThan(1000)
    expect(process.memoryUsage().rss - rss).toBeLessThan(100 * 1024 * 1024)
  })

  it('nesting up to the limit runs', async () => {
    const r = await start(10)
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ r: { d: 10 } })
  })
})
