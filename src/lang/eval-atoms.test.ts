/**
 * The atoms `Eval` and `SafeFunction` give code follow the capabilities their caller passes
 * (0.15; owner, 2026-12-09). The capability is the whole grant: no second list has to agree
 * with it, and code reaches nothing its caller did not hand over. `coreAtoms`, when passed,
 * is the whole answer instead.
 */
import { describe, it, expect } from 'bun:test'
import { Eval, SafeFunction } from './eval'

const FETCH = "return httpFetch({ url: 'https://api.example.test/x' })"
const said = (r: { error?: { message: string } }) => String(r.error?.message)

describe('Eval: atoms follow capabilities', () => {
  it('with no capabilities, code has the pure core and the random atoms', async () => {
    expect(
      (await Eval({ code: '[1, 2, 3].map((x) => x * 2)' })).result
    ).toEqual([2, 4, 6])
    // the random source is granted by default, and its atoms come with it
    const id = await Eval({ code: 'return uuid()' })
    expect(id.error).toBeUndefined()
    expect(String(id.result)).toMatch(/^[0-9a-f-]{36}$/)
    const n = await Eval({
      code: "return random({ format: 'base36', length: 8 })",
    })
    expect(String(n.result)).toMatch(/^[0-9a-z]{8}$/)
    // nothing else that reaches outside
    expect(said(await Eval({ code: FETCH }))).toMatch(
      /'httpFetch' needs the 'fetch' capability, which this call was not given: pass capabilities: \{ fetch \}, or set fetchPolicy\.domains/
    )
    expect(
      said(await Eval({ code: "return llmPredict({ prompt: 'hi' })" }))
    ).toMatch(
      /'llmPredict' needs the 'llm' capability, which this call was not given: pass capabilities: \{ llm \}\./
    )
    expect(said(await Eval({ code: "return storeGet({ key: 'k' })" }))).toMatch(
      /'storeGet' needs the 'store' capability/
    )
  })

  it('a capability brings its atoms, and only its own', async () => {
    const calls: string[] = []
    const fetch = async (url: string) => (calls.push(url), { ok: true })
    const r = await Eval({ code: FETCH, capabilities: { fetch } })
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ ok: true })
    expect(calls).toEqual(['https://api.example.test/x'])
    expect(
      said(
        await Eval({
          code: "return llmPredict({ prompt: 'hi' })",
          capabilities: { fetch },
        })
      )
    ).toMatch(/'llmPredict' needs the 'llm' capability/)
    const llm = { predict: async () => 'hello' }
    const model = await Eval({
      code: "return llmPredict({ prompt: 'hi' })",
      capabilities: { llm } as any,
    })
    expect(model.error).toBeUndefined()
    expect(model.result).toBe('hello')
  })

  it('fetchPolicy.domains brings httpFetch too: it turns on the built-in fetch', async () => {
    // refused for the address, which only the atom itself can say
    const r = await Eval({
      code: "return httpFetch({ url: 'http://127.0.0.1/x' })",
      fetchPolicy: { domains: ['127.0.0.1'] },
    })
    expect(said(r)).not.toMatch(/needs the 'fetch' capability/)
    expect(said(r)).toMatch(/privateNetwork/)
    // a policy with no domains turns nothing on
    expect(
      said(await Eval({ code: FETCH, fetchPolicy: { methods: ['POST'] } }))
    ).toMatch(/needs the 'fetch' capability/)
    expect(
      said(await Eval({ code: FETCH, fetchPolicy: { domains: [] } }))
    ).toMatch(/needs the 'fetch' capability/)
  })

  it('a withheld source takes its atoms with it', async () => {
    const r = await Eval({
      code: 'return uuid()',
      capabilities: { random: undefined },
    })
    expect(said(r)).toMatch(/'uuid' needs the 'random' capability/)
    expect(
      said(
        await Eval({
          code: 'return uuid()',
          capabilities: { random: null } as any,
        })
      )
    ).toMatch(/'uuid' needs the 'random' capability/)
  })

  it('an atom that reads no capability is one the caller names', async () => {
    const missing = said(
      await Eval({ code: "consoleWarn({ message: 'x' })\nreturn 1" })
    )
    expect(missing).toMatch(
      /'consoleWarn' is an atom a call has only by name: pass coreAtoms: \['pure', 'consoleWarn'\]/
    )
    const named = await Eval({
      code: "consoleWarn({ message: 'x' })\nreturn 1",
      coreAtoms: ['pure', 'consoleWarn'],
    })
    expect(named.error).toBeUndefined()
    expect(named.result).toBe(1)
  })

  it('coreAtoms, when passed, is the whole answer', async () => {
    const fetch = async () => ({ ok: true })
    // narrower than the capabilities
    expect(
      said(
        await Eval({ code: FETCH, capabilities: { fetch }, coreAtoms: 'pure' })
      )
    ).toMatch(
      /'httpFetch' is not among the atoms this call names \(coreAtoms\)\. Add it: coreAtoms: \['pure', 'httpFetch'\]/
    )
    expect(
      said(
        await Eval({ code: 'return uuid()', coreAtoms: ['pure', 'httpFetch'] })
      )
    ).toMatch(/'uuid' is not among the atoms this call names/)
    // wider: the atom is there, and what it lacks is the capability
    expect(
      said(
        await Eval({
          code: "return llmPredict({ prompt: 'hi' })",
          coreAtoms: 'all',
        })
      )
    ).toMatch(/Capability 'llm\.predict' missing/)
    // a bad choice is an error value, like any other failure of Eval
    expect(said(await Eval({ code: '1', coreAtoms: ['nope'] as any }))).toMatch(
      /'nope', which is not a core atom/
    )
  })
})

describe('SafeFunction: the same rule, decided when the function is made', () => {
  it('follows the capabilities it was made with', async () => {
    const calls: string[] = []
    const fn = await SafeFunction({
      body: 'return httpFetch({ url })',
      params: ['url'],
      capabilities: { fetch: async (url: string) => (calls.push(url), 'ok') },
    })
    expect((await fn('https://a.example.test/')).result).toBe('ok')
    expect(calls).toEqual(['https://a.example.test/'])
    await expect(
      SafeFunction({ body: 'return httpFetch({ url })', params: ['url'] })
    ).rejects.toThrow(/'httpFetch' needs the 'fetch' capability/)
    await expect(
      SafeFunction({ body: 'return uuid()', coreAtoms: 'pure' })
    ).rejects.toThrow(/'uuid' is not among the atoms this call names/)
  })
})
