/**
 * Guest transpiles are priced as transpiling, and AJS bounds the nesting that made one
 * quadratic (0.14.4 security review L2). `transpileCode` and `runCode` charged a source per
 * character at the string rate (0.8 fuel for 8 KB), and 2000 nested `{a:` in a parameter took
 * 343 ms to preprocess.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from './core'
import { tjs } from './index'
import { AgentVM } from '../vm/ast'

describe('parameter pattern depth', () => {
  it('AJS refuses a pattern nested past MAX_PAREN_DEPTH, promptly', () => {
    const src = `(function (${'{a:'.repeat(2000)}b${'}'.repeat(
      2000
    )}) { return 1 })`
    const t = performance.now()
    expect(() => transpile(src)).toThrow(
      /Parameter patterns nest more than 64 deep/
    )
    expect(performance.now() - t).toBeLessThan(200) // was 343 ms, and accepted
  })

  it('TJS (trusted source) still accepts deep patterns', () => {
    expect(() =>
      tjs(`function f(${'{a:'.repeat(100)}0${'}'.repeat(100)}) { return 1 }`)
    ).not.toThrow()
  })
})

describe('a guest transpile is priced as transpiling', () => {
  it('transpileCode charges 0.05 fuel a character of source', async () => {
    const code = { transpile: (s: string) => transpile(s).ast }
    const fuel = async (body: string) =>
      (
        await new AgentVM({}, { coreAtoms: 'all' }).run(
          transpile(`function f() {
  const src = 'function g() { return { a: 1 } }' + ' '.repeat(4000)
  ${body}
  return { ok: 1 }
}`).ast,
          {},
          { fuel: 10_000, capabilities: { code } }
        )
      ).fuelUsed
    const extra =
      (await fuel('const a = transpileCode({ code: src })')) - (await fuel(''))
    expect(extra).toBeGreaterThanOrEqual(4000 * 0.05)
  })
})
