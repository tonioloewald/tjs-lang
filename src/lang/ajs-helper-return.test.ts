/**
 * An AJS helper's declared result is enforced, as the entry's is (decided 2026-11-14: "if you
 * define your function to emit X we should verify we do or emit an error"). `h(x): ''` was
 * accepted and ignored. A mismatch raises an Error naming the helper (catchable, like any
 * Error); a callback's own `return` inside the helper is not checked against it; a helper with
 * no annotation is unchanged. Rows run transpile() output.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from './core'
import { AgentVM } from '../vm/ast'

const run = async (src: string) => {
  const r = await new AgentVM().run(transpile(src).ast, {}, { fuel: 1000 })
  return r.error ? { error: r.error.message } : { result: r.result }
}

describe("a helper's declared result", () => {
  it('a matching value passes through', async () => {
    expect(
      await run(
        `function h(x): '' { return x }\nfunction f({}) { let a = h('ok')\n return { a } }`
      )
    ).toEqual({ result: { a: 'ok' } })
  })
  it('a mismatch is an error naming the helper', async () => {
    expect(
      (
        await run(
          `function h(x): '' { return x }\nfunction f({}) { let a = h(5)\n return { a } }`
        )
      ).error
    ).toMatch(
      /helper h returned a value that does not match its declared result/
    )
  })
  it('the error is catchable', async () => {
    expect(
      await run(
        `function h(x): '' { return x }\nfunction f({}) { try { let a = h(5) } catch (e) { return { caught: true } }\n return {} }`
      )
    ).toEqual({ result: { caught: true } })
  })
  it('an object result is checked member by member', async () => {
    const src = (v: string) =>
      `function h(): { n: 0 } { return ${v} }\nfunction f({}) { let r = h()\n return { r } }`
    expect((await run(src('{ n: 3 }'))).result).toEqual({ r: { n: 3 } })
    expect((await run(src("{ n: 'x' }"))).error).toMatch(/helper h/)
  })
})

describe('what is not checked (the other direction)', () => {
  it("a callback's return inside the helper is the callback's own", async () => {
    expect(
      await run(
        `function h(xs): 0 { let ys = xs.map((x) => { return x + 'a' })\n return ys.length }\nfunction f({}) { let n = h([1, 2])\n return { n } }`
      )
    ).toEqual({ result: { n: 2 } })
  })
  it('a helper with no annotation returns anything', async () => {
    expect(
      await run(
        `function h(x) { return x }\nfunction f({}) { let a = h(5)\n return { a } }`
      )
    ).toEqual({ result: { a: 5 } })
  })
})

describe("a helper's declared result is compiled once, however many returns it has", () => {
  it('the AST grows with the source, not with returns × schema', () => {
    const size = (k: number) => {
      const type =
        '{ ' + Array.from({ length: k }, (_, i) => `k${i}: 0`).join(', ') + ' }'
      const src = `function h(x: 0): ${type} {\n${'  return 1\n'.repeat(
        k * 2
      )}}\nfunction g() { const r = h(1)\n return { r } }`
      return { src: src.length, ast: JSON.stringify(transpile(src).ast).length }
    }
    const small = size(25)
    const large = size(100)
    // Source ×4; the AST was ×14 (returns × schema). Linear now: about ×5.
    expect(large.ast / small.ast).toBeLessThan(8)
    expect(large.ast).toBeLessThan(large.src * 60)
  })

  it('still refuses a return that does not match', async () => {
    const { ast } = transpile(`function h(x: 0): { n: 0 } {
  if (x > 1) { return { n: 'no' } }
  return { n: x }
}
function g(input: { x: 0 }) { const r = h(input.x)
 return { r } }`)
    const ok = await new AgentVM().run(ast, { input: { x: 1 } })
    expect(ok.result).toEqual({ r: { n: 1 } })
    const bad = await new AgentVM().run(ast, { input: { x: 2 } })
    expect(String(bad.error?.message)).toMatch(
      /does not match its declared result/
    )
  })
})

describe('a declared result that cannot be read is refused, never read as any (0.14.4 security review L1)', () => {
  // Too deep to parse, it silently became `{}` (any), so the contract checked nothing.
  const deep = (d: number) =>
    '{ v: ' + '['.repeat(d) + '0' + ']'.repeat(d) + ' }'
  it("the agent's declared result", () => {
    expect(() =>
      transpile(`function f(x: 0): ${deep(20000)} { return { v: 1 } }`)
    ).toThrow(
      /Declared result: the example could not be read \(nested too deeply\)/
    )
  })
  it("a helper's declared result", () => {
    expect(() =>
      transpile(`function h(x: 0): ${deep(20000)} { return { v: 1 } }
function f() { const r = h(1)
 return { r } }`)
    ).toThrow(/Helper h's declared result: the example could not be read/)
  })
})

describe('a type name is a readable declared result (0.14.5 pre-release review, L1 collateral)', () => {
  // The L1 fix refused every unreadable result, and `void` (a JavaScript operator, so not an
  // expression) was refused with "Unexpected token". 0.14.4 accepted it.
  it('`: void` on the agent and on a helper is unconstrained, as before', async () => {
    const { ast } = transpile(`function h(x: 0): void { return { v: x } }
function f(): void { const r = h(1)
 return { r } }`)
    const r = await new AgentVM().run(ast, {})
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ r: { v: 1 } })
  })
  it('an example that still cannot be read says how to write it', () => {
    expect(() =>
      transpile(`function f(): { items: string[] } { return { items: [] } }`)
    ).toThrow(/write \{ items: \[''\] \} for a list of strings/)
  })
})
