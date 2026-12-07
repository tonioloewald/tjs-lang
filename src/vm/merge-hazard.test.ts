/**
 * Nothing that would poison a host's naive merge crosses the capability boundary (0.14.4
 * security review L4, L6): an own `__proto__` key (refused on objects since #4099, but not on
 * arrays), or `constructor` holding an object with its own `prototype`, which a naive merge
 * follows to `Object.prototype`. Inbound it is catchable (JSON can express it); outbound it ends
 * the run, like every outbound refusal. A `constructor` that is data still crosses.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/core'
import { AgentVM } from './vm'
import { defineAtom } from './runtime'

const giving = (value: () => unknown) =>
  defineAtom('give', s.object({}), s.any, async () => value())

const runGive = async (value: () => unknown) => {
  const give = giving(value)
  const vm = new AgentVM({ give })
  return vm.run(
    transpile(
      `function f() {
  let got = 'ok'
  try { const v = give({}) } catch (e) { got = e }
  return { got }
}`,
      { atoms: vm.atoms } as any
    ).ast,
    {},
    { fuel: 1000 }
  )
}

describe('inbound', () => {
  it("an array with an own '__proto__' is refused, catchably (L4)", async () => {
    const r = await runGive(() => {
      const a: any = [1]
      Object.defineProperty(a, '__proto__', {
        value: { polluted: 1 },
        enumerable: true,
        writable: true,
        configurable: true,
      })
      return a
    })
    expect(String((r.result as any).got)).toMatch(/own '__proto__' key/)
  })

  it("'constructor' holding a 'prototype' is refused, catchably (L6)", async () => {
    const r = await runGive(() => ({
      constructor: { prototype: { polluted: 1 } },
    }))
    expect(String((r.result as any).got)).toMatch(
      /'constructor' holding a 'prototype'/
    )
  })

  it("a 'constructor' that is data crosses", async () => {
    const r = await runGive(() => ({
      constructor: 'Ferrari',
      model: { prototype: false },
    }))
    expect((r.result as any).got).toBe('ok')
  })
})

describe('outbound', () => {
  it("a guest's 'constructor' holding a 'prototype' never reaches a capability: the run ends", async () => {
    let received: unknown
    const send = defineAtom(
      'send',
      s.object({ v: s.any }),
      s.any,
      async ({ v }: any) => {
        received = v
        return 1
      }
    )
    const vm = new AgentVM({ send })
    const r = await vm.run(
      transpile(
        `function f() {
  let got = 'sent'
  try { const x = send({ v: { constructor: { prototype: { polluted: 1 } } } }) } catch (e) { got = e }
  return { got }
}`,
        { atoms: vm.atoms } as any
      ).ast,
      {},
      { fuel: 1000 }
    )
    expect(received).toBeUndefined()
    expect(String(r.error?.message)).toMatch(
      /'constructor' holding a 'prototype'/
    )
  })
})
