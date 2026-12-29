/**
 * WHAT A HOST DOES TO A TRACE STAYS IN THE TRACE (#4958).
 *
 * An event's `input` was the step's own fields, out of the program. A host that edited one, to redact it
 * say, changed the program, and a program that is cached and run again then did something else.
 *
 * Each row runs a program, writes over everything the run handed back, and compares the program with
 * what it was. It can't see a class instance in a hand-built program: that stays the host's own.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'
import { copyData } from './own-keys'

const vm = new AgentVM({}, { coreAtoms: 'all' })

/** Writes over every value reachable from `v`, and adds one to every container. */
function scribble(v: any, seen = new Set<object>()): number {
  if (v === null || typeof v !== 'object' || seen.has(v)) return 0
  seen.add(v)
  let n = 1
  for (const k of Object.keys(v))
    if (typeof v[k] === 'object') n += scribble(v[k], seen)
    else v[k] = 'scribbled'
  if (v instanceof Date) v.setTime(0)
  else if (Array.isArray(v)) v.push('scribbled')
  else v.extra = 'scribbled'
  return n
}

const PROGRAMS: Record<string, () => any> = {
  'version 2, with nested blocks': () =>
    transpile(
      `function f({ n }) {
  const o = { a: [1, 2], b: { c: 3 } }
  console.log(o)
  for (const x of [1, 2]) { if (n > 0) { const p = { d: [x] }
    storeSet({ key: 'k', value: p }) } }
  return { o }
}`,
      { atoms: vm.atoms }
    ).ast,
  'version 1, with data in its steps': () =>
    vm.Agent.varSet({
      key: 'o',
      value: { a: [1, 2], when: new Date(5) },
    } as any)
      .push({ list: [1], item: { z: 1 } } as any)
      .as('q')
      .return({} as any)
      .toJSON(),
}

describe("a trace is the host's own", () => {
  for (const [name, program] of Object.entries(PROGRAMS))
    it(name, async () => {
      const ast = program()
      const before = structuredClone(ast)
      const r = await vm.run(ast, { n: 1 }, { trace: true })
      expect(r.error).toBeUndefined()
      const written = scribble(r.trace) + scribble(r.result)
      expect(written).toBeGreaterThan(10) // apparatus: there was something to write over
      expect(ast).toEqual(before)
    })

  it("a loop's events share one copy of its body, so a trace is no larger than it was", async () => {
    const ast = transpile(
      `function f() { let t = 0
  for (const x of [1, 2, 3]) { while (t < x) { t = t + 1 } }
  return { t } }`
    ).ast
    const { trace } = await vm.run(ast, {}, { trace: true })
    const bodies = trace!.filter((e) => e.op === 'while').map((e) => e.input)
    expect(bodies.length).toBe(3)
    expect(new Set(bodies.map((b: any) => b.body)).size).toBe(1)
  })
})

describe('copyData', () => {
  it('copies data, keeps what is shared shared, and follows a cycle', () => {
    const leaf = { n: 1 }
    const from: any = { a: leaf, b: [leaf], u: undefined }
    from.b[2] = new Date(7) // and a hole at 1
    from.self = from
    const to = copyData(from, new Map())
    expect(to).toEqual(from)
    expect(to.a).not.toBe(leaf)
    expect(to.b[0]).toBe(to.a)
    expect(to.b[2]).not.toBe(from.b[2])
    expect(to.self).toBe(to)
  })

  it('runs no getter, and keeps __proto__ a property', () => {
    let ran = 0
    const from = JSON.parse('{ "__proto__": { "polluted": 1 } }')
    Object.defineProperty(from, 'g', { enumerable: true, get: () => ++ran })
    const to = copyData(from, new Map())
    expect(ran).toBe(0)
    expect(Object.keys(to)).toEqual(['__proto__', 'g'])
    expect(to.polluted).toBeUndefined()
    expect(Object.getPrototypeOf(to)).toBe(Object.prototype)
  })

  it('has no depth it cannot copy', () => {
    let deep: any = {}
    for (let i = 0; i < 200_000; i++) deep = { deep }
    let to = copyData(deep, new Map())
    let n = 0
    for (; to.deep; to = to.deep) n++
    expect(n).toBe(200_000)
  })
})
