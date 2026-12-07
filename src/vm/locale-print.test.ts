/**
 * An array's `toLocaleString` is charged for what it prints (0.14.4 security review L5). It was
 * bounded like `join`, 64 bytes a scalar, but a number's locale form groups every digit:
 * `Number.MAX_VALUE` prints 412 characters. Now a number is priced at 1 KB, so 2000 of them are
 * refused at the CALL under a 1 MB ceiling, before the 1.6 MB string is built.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'

describe("an array's toLocaleString", () => {
  it('is refused at the call when its numbers would print past the ceiling', async () => {
    const r = await new AgentVM().run(
      transpile(`function f() {
  const xs = Array.from({ length: 2000 }).map((x) => -1.7976931348623157e308)
  const s = xs.toLocaleString()
  return { n: s.length }
}`).ast,
      {},
      { fuel: 1e6, maxHeapBytes: 1024 * 1024 }
    )
    expect(r.error?.op).toBe('expr.toLocaleString')
    expect(String(r.error?.message)).toMatch(/Heap limit exceeded/)
  })

  it('a small one prints', async () => {
    const r = await new AgentVM().run(
      transpile(`function f() {
  const s = [1234567, 2.5].toLocaleString()
  return { s }
}`).ast,
      {},
      { fuel: 1000 }
    )
    expect(r.error).toBeUndefined()
    expect(typeof (r.result as any).s).toBe('string')
  })
})
