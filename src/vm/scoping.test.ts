/**
 * AJS scoping at the VM: `const` belongs to a binding in a scope, and a callback body is a
 * function. Found by the 0.14.0 final re-review of `Eval` (M-1) and the probes around it.
 */
import { describe, it, expect } from 'bun:test'
import { AgentVM } from './vm'
import { transpile } from '../lang/index'

const vm = new AgentVM({}, { coreAtoms: 'all' })
/**
 * `src` compiled with `let NAME`, then that binding's declaration made a `constSet`: the AST the
 * transpiler emitted before it refused assigning a const at transpile time (#4107). Hand-shaped
 * because the transpiler can no longer produce it; the VM's own const rule must still hold for an
 * AST built by hand or persisted.
 */
function constifiedAst(src: string, name: string): any {
  const ast: any = transpile(
    src.replace(new RegExp(`\\bconst ${name}\\b`), `let ${name}`)
  ).ast
  let done = false
  const walk = (n: any): void => {
    if (done || !n || typeof n !== 'object') return
    if (n.op === 'varSet' && n.key === name) {
      n.op = 'constSet'
      done = true
      return
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk)
      else walk(v)
    }
  }
  walk(ast)
  if (!done) throw new Error(`no declaration of ${name}`)
  return ast
}

const run = async (body: string) => {
  const r = await vm.run(
    transpile(`function f() {\n${body}\n}`).ast,
    {},
    { fuel: 200 }
  )
  return { result: r.result as any, error: r.error?.message }
}

describe('const is per binding, per scope', () => {
  it('a block const shadows an outer let', async () => {
    expect(
      (await run('let x = 1\n{ const x = 5 }\nreturn { x }')).result
    ).toEqual({ x: 1 })
  })
  it('an inner const does not make the OUTER binding const', async () => {
    expect(
      (await run('let x = 1\n{ const x = 5 }\nx = 7\nreturn { x }')).result
    ).toEqual({ x: 7 })
  })
  it('reassigning a const — in its own scope or from a block — is still refused', async () => {
    // The transpiler refuses this source (#4107); the VM still refuses the AST.
    for (const body of [
      'const x = 1\nx = 2\nreturn { x }',
      'const x = 1\n{ x = 2 }\nreturn { x }',
    ]) {
      expect(() => transpile(`function f() {\n${body}\n}`)).toThrow(
        /is a const/
      )
      const r = await vm.run(
        constifiedAst(`function f() {\n${body}\n}`, 'x'),
        {},
        { fuel: 200 }
      )
      expect(r.error?.message).toMatch(/reassign const/)
    }
  })
})

describe('a callback body is a function', () => {
  it('a block-bodied map callback may return a scalar', async () => {
    expect(
      (await run('const r = [1, 2].map(v => { return v * 3 })\nreturn { r }'))
        .result
    ).toEqual({ r: [3, 6] })
  })
  it('…or an object, which is not dropped', async () => {
    expect(
      (
        await run(
          'const r = [1, 2].map(v => { return { d: v } })\nreturn { r }'
        )
      ).result
    ).toEqual({ r: [{ d: 1 }, { d: 2 }] })
  })
  it('early return inside a callback', async () => {
    expect(
      (
        await run(
          'const r = [1, 2, 3].map(v => { if (v > 1) { return 9 }\nreturn 0 })\nreturn { r }'
        )
      ).result
    ).toEqual({ r: [0, 9, 9] })
  })
  it('a block-bodied reduce callback', async () => {
    expect(
      (
        await run(
          'const r = [1, 2].reduce((a, v) => { return a + v }, 0)\nreturn { r }'
        )
      ).result
    ).toEqual({ r: 3 })
  })
  it('a callback return does not end the agent, and the agent rule still holds', async () => {
    expect(
      (
        await run(
          'const r = [1].map(v => { return 5 })\nreturn { r, after: 1 }'
        )
      ).result
    ).toEqual({ r: [5], after: 1 })
    expect((await run('return 5')).error).toMatch(/must return an object/)
  })
})

describe('a for...of body is a LOOP, not a callback (0.14.0 final re-review 2, M-1)', () => {
  const runWith = async (body: string, args: any) => {
    const r = await vm.run(
      transpile(`function f({ users }) {\n${body}\n}`).ast,
      args,
      { fuel: 200 }
    )
    return { result: r.result as any, error: r.error?.message }
  }
  it('a `return` inside the loop ends the agent — an object deny is honoured', async () => {
    const r = await runWith(
      "for (const u of users) { if (u == 'bad') { return { allowed: false } } }\nreturn { allowed: true }",
      { users: ['ok', 'bad', 'ok'] }
    )
    expect(r.result).toEqual({ allowed: false })
  })
  it('a scalar return inside the loop fails CLOSED under the agent rule', async () => {
    const r = await runWith(
      "for (const u of users) { if (u == 'bad') { return false } }\nreturn { allowed: true }",
      { users: ['bad'] }
    )
    expect(r.error).toMatch(/must return an object/)
  })
})

describe('callback bodies elsewhere, and what they must not leak', () => {
  // memoize/cache are builder ops (no source syntax), so the AST is written directly.
  const ast = (op: string) =>
    ({
      op: 'seq',
      steps: [
        { op, key: 'k', steps: [{ op: 'return', value: 7 }], result: 'v' },
        { op: 'return', value: { v: 'v' } },
      ],
    } as any)
  it('a memoized body may return a scalar', async () => {
    const r = await vm.run(ast('memoize'), {}, { fuel: 100 })
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ v: 7 })
  })
})

describe('guest-built source is admitted before it is transpiled (0.14.0 final re-review 3, M-1)', () => {
  const vmc = new AgentVM({}, { coreAtoms: 'all' })
  let transpiled = 0
  const code = {
    transpile: (src: string) => {
      transpiled++
      return transpile(src).ast
    },
  }
  const ast = {
    op: 'seq',
    steps: [
      { op: 'runCode', code: { $kind: 'arg', path: 'src' }, result: 'r' },
      { op: 'return', value: { r: 'r' } },
    ],
  } as any
  it('oversized source is refused quickly, and never reaches the transpiler', async () => {
    const src = 'function f() { return { a: 1 } }\n' + '// pad\n'.repeat(20_000)
    // A delta, not an absolute: the counter is shared with the row below, and test order is
    // not fixed (a randomized run put that row first).
    const before = transpiled
    const t = performance.now()
    const r = await vmc.run(
      ast,
      { src },
      { fuel: 10_000, capabilities: { code } }
    )
    expect(r.error?.message).toMatch(/over the 8192-byte limit/)
    expect(transpiled - before).toBe(0)
    expect(performance.now() - t).toBeLessThan(100)
  })
  it('ordinary source still runs', async () => {
    const r = await vmc.run(
      ast,
      { src: 'function f() { return { a: 1 } }' },
      { fuel: 1000, capabilities: { code } }
    )
    expect(r.error).toBeUndefined()
  })
})
