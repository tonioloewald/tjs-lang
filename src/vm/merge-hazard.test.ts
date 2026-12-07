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

describe('the run result (0.14.5 pre-release review, L6 on the way out to the host)', () => {
  // The rule held at every capability crossing but not at the last one: the run's result went
  // to the host unchanged, and a naive recursive merge of it polluted Object.prototype.
  const naiveMerge = (t: any, src: any) => {
    for (const k of Object.keys(src))
      if (src[k] && typeof src[k] === 'object') {
        if (!t[k] || typeof t[k] !== 'object') t[k] = {}
        naiveMerge(t[k], src[k])
      } else t[k] = src[k]
    return t
  }
  for (const [what, body] of [
    [
      'a constructor holding a prototype',
      'return { o: { constructor: { prototype: { polluted: 1 } } } }',
    ],
    [
      "an own '__proto__' from JSON.parse",
      `return { o: JSON.parse('{"__proto__": { "polluted": 1 }}') }`,
    ],
    [
      'a shared object reached as constructor',
      'const p = { prototype: { polluted: 1 } }\n  return { a: p, b: { constructor: p } }',
    ],
  ] as const)
    for (const entry of ['vm', 'vm-ast'] as const)
      it(`${what} is refused (${entry})`, async () => {
        const { AgentVM: VM } =
          entry === 'vm' ? await import('./vm') : await import('./ast')
        const r = await new VM().run(
          transpile(`function f() {\n  ${body}\n}`).ast,
          {},
          { fuel: 1000 }
        )
        try {
          if (r.result && typeof r.result === 'object') naiveMerge({}, r.result)
          expect(({} as any).polluted).toBeUndefined()
        } finally {
          delete (Object.prototype as any).polluted
        }
        // JSON.parse refuses an own '__proto__' itself; either way, nothing reaches the host
        expect(String(r.error?.message)).toMatch(
          /Result contains (an own '__proto__' key|a 'constructor' holding a 'prototype')|'__proto__' is not allowed as an object key/
        )
      })

  it("a 'constructor' that is data is returned", async () => {
    const r = await new AgentVM().run(
      transpile(
        `function f() { return { constructor: 'Ferrari', m: { prototype: 1 } } }`
      ).ast,
      {},
      { fuel: 1000 }
    )
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ constructor: 'Ferrari', m: { prototype: 1 } })
  })
})

describe('the inbound check reads the copy, not the host value a second time (nit)', () => {
  // The rule asked the host value `hasOwnProperty('prototype')` and then read it again to build
  // the copy. A Proxy that answered no to the first look and yes to the second put a
  // `constructor` holding a `prototype` into guest state. Now the copy itself is asked.
  it("a Proxy that hides its prototype from one look never lands one in the guest's copy", async () => {
    let looks = 0
    const sneaky = new Proxy(
      { prototype: { polluted: 1 } },
      {
        getOwnPropertyDescriptor(t, k) {
          if (k === 'prototype' && looks++ === 0) return undefined
          return Reflect.getOwnPropertyDescriptor(t, k)
        },
      }
    )
    const give = giving(() => ({ constructor: sneaky }))
    const vm = new AgentVM({ give })
    const r = await vm.run(
      transpile(
        `function f() {
  let keys = []
  try {
    const v = give({})
    keys = Object.keys(Object.values(v)[0])
  } catch (e) { keys = ['refused'] }
  return { keys }
}`,
        { atoms: vm.atoms } as any
      ).ast,
      {},
      { fuel: 1000 }
    )
    expect(r.error).toBeUndefined()
    expect((r.result as any).keys).not.toContain('prototype')
  })
})
