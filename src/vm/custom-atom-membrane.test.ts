/**
 * A custom atom is host code whatever its `effects` tag, and crosses the membrane both ways
 * (0.14.4 security review M1). A custom `pure` atom's return was CHECKED, not copied: a guest
 * held the host's own object (pushing into a host constant that every later run saw, mutating
 * a host Date), and a reactive Proxy passed the check and ran host code on each later guest
 * read. Its inputs reached host code by reference. `pure` now means deterministic and
 * predicate-eligible; the boundary is decided by whether the atom is the VM's own. transpile()
 * rows.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/core'
import { AgentVM } from './vm'
import { defineAtom } from './runtime'

const runWith = (atoms: Record<string, any>, src: string) => {
  const vm = new AgentVM(atoms)
  return vm.run(
    transpile(src, { atoms: vm.atoms } as any).ast,
    {},
    { fuel: 10_000 }
  )
}

describe('a custom pure atom returns a copy', () => {
  it('a host constant it returns is not shared with the guest (or with the next run)', async () => {
    const SHARED = { items: [1] }
    const config = defineAtom(
      'config',
      s.object({}),
      s.any,
      async () => SHARED,
      {
        effects: 'pure',
      }
    )
    const src = `function f() {
  const c = config({})
  c.items.push(99)
  return { n: c.items.length }
}`
    expect((await runWith({ config }, src)).result).toEqual({ n: 2 })
    expect((await runWith({ config }, src)).result).toEqual({ n: 2 })
    expect(SHARED.items).toEqual([1])
  })

  it('a reactive Proxy is read once, at the boundary, never on the guest reads', async () => {
    let reads = 0
    const target = { a: 1, b: 2 }
    const proxy = new Proxy(target, {
      get(t, k) {
        reads++
        return (t as any)[k]
      },
      getOwnPropertyDescriptor(t, k) {
        reads++
        return Reflect.getOwnPropertyDescriptor(t, k)
      },
    })
    const live = defineAtom('live', s.object({}), s.any, async () => proxy, {
      effects: 'pure',
    })
    const r = await runWith(
      { live },
      `function f() {
  const o = live({})
  let i = 0
  let sum = 0
  while (i < 50) { sum = sum + o.a + o.b
    i = i + 1 }
  return { sum }
}`
    )
    expect(r.result).toEqual({ sum: 150 })
    const atBoundary = reads
    expect(atBoundary).toBeLessThan(10) // the copy's reads, not 100 guest reads
  })
})

describe('a custom pure atom receives a copy, checked against its declared schema', () => {
  it('what it does to its input never reaches the guest value', async () => {
    let held: any
    const keep = defineAtom(
      'keep',
      s.object({ v: s.any }),
      s.any,
      async ({ v }: any) => {
        held = v
        v.push('from the host')
        return null
      },
      { effects: 'pure' }
    )
    const r = await runWith(
      { keep },
      `function f() {
  const xs = [1, 2]
  keep({ v: xs })
  return { xs }
}`
    )
    expect(r.result).toEqual({ xs: [1, 2] })
    expect(held).toEqual([1, 2, 'from the host'])
  })

  it('an input that breaks its declared schema is refused at the boundary', async () => {
    const add = defineAtom(
      'add',
      s.object({ a: s.number, b: s.number }),
      s.number,
      async ({ a, b }: any) => a + b,
      { effects: 'pure' }
    )
    const r = await runWith(
      { add },
      `function f() {
  const n = add({ a: 1, b: [2] })
  return { n }
}`
    )
    expect(String(r.error?.message)).toMatch(
      /'add': its input does not have the shape the atom declares/
    )
  })
})
