/**
 * WHAT THE VM ASSUMES OF A HOST, CHECKED.
 *
 * A host's reply, the depth it read from a request, a schema it wrote and the crypto it runs beside
 * are all taken as they come, and each was trusted once too often. A getter on a reply was run before
 * the reply was copied; a depth of `NaN` switched the recursion guard off; a format nobody checks
 * looked checked; and a missing WebCrypto turned SHA-512 into a 32-bit checksum.
 *
 * It can't see a host atom that misuses its own capabilities.
 */
import { describe, it, expect } from 'bun:test'
import { AgentVM, defineAtom } from './ast'

const all = () => new AgentVM({}, { coreAtoms: 'all' })
const seq = (...steps: any[]) => ({ $ajs: 2, op: 'seq', steps } as any)
const back = (name: string) => ({
  op: 'return',
  value: {
    $expr: 'object',
    properties: [{ key: name, value: { $expr: 'ident', name } }],
  },
})
/** An object whose every field is a getter that says it ran. */
const loud = (ran: string[], fields: Record<string, unknown>) => {
  const o = {}
  for (const k of Object.keys(fields))
    Object.defineProperty(o, k, {
      enumerable: true,
      get: () => (ran.push(k), fields[k]),
    })
  return o
}

describe("a host's reply is read without running it", () => {
  it("a sub-agent's", async () => {
    const ran: string[] = []
    const run = (reply: unknown) =>
      all().run(
        seq(
          { op: 'agentRun', agentId: 'a', input: {}, result: 'x' },
          back('x')
        ),
        {},
        { capabilities: { agent: { run: async () => reply } } as any }
      )
    const r = await run(loud(ran, { fuelUsed: 1, error: null, result: 2 }))
    expect(ran).toEqual([])
    expect(r.error).toBeDefined()
    // (the count is data and the failure is not: it was taken for a success)
    const hidden = Object.defineProperty({ fuelUsed: 1, result: 2 }, 'error', {
      enumerable: true,
      get: () => 'no',
    })
    expect((await run(hidden)).error).toBeDefined()
    expect((await run({ fuelUsed: 1, result: 2 })).result).toEqual({ x: 2 })
    expect(
      String((await run({ fuelUsed: 1, error: { message: 'no' } })).error)
    ).toMatch(/no/)
  })

  it("a cache's", async () => {
    const ran: string[] = []
    const run = (cached: unknown) =>
      all().run(
        seq(
          {
            op: 'cache',
            key: 'k',
            steps: [{ op: 'return', value: 'made' }],
            result: 'x',
          },
          back('x')
        ),
        {},
        {
          capabilities: {
            store: { get: async () => cached, set: async () => {} },
          } as any,
        }
      )
    expect(
      (await run(loud(ran, { _exp: Date.now() + 1e6, val: 'got' }))).result
    ).toEqual({ x: 'made' })
    expect(ran).toEqual([])
    expect((await run({ _exp: Date.now() + 1e6, val: 'got' })).result).toEqual({
      x: 'got',
    })
    // an expiry of 0 is one, and is past
    expect((await run({ _exp: 0, val: 'old' })).result).toEqual({ x: 'made' })
  })
})

describe('the depth a host read from a request', () => {
  const at = async (requestDepth: unknown) => {
    let sent: string | undefined
    const r = await all().run(
      seq({ op: 'httpFetch', url: 'https://example.com/' }),
      {},
      {
        context: { requestDepth, allowedFetchDomains: ['example.com'] },
        capabilities: {
          fetch: async (_: string, init: any) => {
            sent = init.headers['X-Agent-Depth']
            return { ok: true }
          },
        } as any,
      }
    )
    return sent ?? String(r.error?.message)
  }
  it('is a whole number, 0 or more, or nothing is fetched', async () => {
    for (const bad of [NaN, -1000, '3', 1.5, Infinity, {}])
      expect(await at(bad)).toMatch(/requestDepth must be a whole number/)
    expect(await at(undefined)).toBe('1')
    expect(await at(3)).toBe('4')
    expect(await at(10)).toMatch(/depth exceeded/)
  })
})

describe('hash without WebCrypto', () => {
  it('is SHA-256 or a refusal, never a weaker one', async () => {
    const run = (algorithm?: string) =>
      all().run(
        seq({ op: 'hash', value: 'abc', algorithm, result: 'x' }, back('x')),
        {}
      )
    const real = (await run()).result
    const had = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!
    Object.defineProperty(globalThis, 'crypto', {
      value: undefined,
      configurable: true,
      writable: true,
    })
    try {
      expect((await run()).result).toEqual(real)
      expect(String((await run('SHA-512')).error?.message)).toMatch(
        /not available here/
      )
    } finally {
      Object.defineProperty(globalThis, 'crypto', had)
    }
  })
})

describe('a return over the budget by its length alone', () => {
  it('is an ordinary failure, whatever its gaps would come to', async () => {
    const sparse = defineAtom(
      'sparse',
      { type: 'object' } as any,
      undefined,
      async () => new Array(1e9),
      { cost: 0 }
    )
    const r = await new AgentVM({ sparse } as any).run(
      seq({
        op: 'try',
        try: [{ op: 'sparse', result: 'x' }],
        catch: [{ op: 'return', value: { $expr: 'object', properties: [] } }],
      }),
      {},
      { fuel: 1000 }
    )
    expect(r.error).toBeUndefined()
    // 4 MB, the default budget, at the crossing's rate; it was 1000, all there was
    expect(r.fuelUsed).toBeLessThan(250)
  })
})

describe('a program nested deeper than the host stack', () => {
  // Node's is the smaller: `dist/`, in a process of its own
  it('runs, though its blocks make no scope', async () => {
    const dist = new URL('../../dist/tjs-vm-ast.js', import.meta.url).pathname
    if (!(await Bun.file(dist).exists())) {
      expect(process.env.CI).toBeUndefined()
      return
    }
    const script = `
      const { AgentVM } = await import(${JSON.stringify(dist)})
      const end = { op: 'return', schema: { type: 'object', properties: {} } }
      const nest = (n, wrap) => { let s = end; for (let i = 0; i < n; i++) s = wrap(s); return { op: 'seq', steps: [s] } }
      const vm = new AgentVM({}, { coreAtoms: 'all' })
      const out = []
      for (const wrap of [(s) => ({ op: 'seq', steps: [s] }), (s) => ({ op: 'if', condition: { $expr: 'literal', value: true }, then: [s] })])
        out.push((await vm.run(nest(3000, wrap), {}, { fuel: 1e6 })).error?.message ?? 'ran')
      console.log(JSON.stringify(out))`
    for (const command of ['node', process.execPath]) {
      const proc = Bun.spawn(
        command === 'node'
          ? ['node', '--input-type=module', '-e', script]
          : [command, '-e', script],
        { stdout: 'pipe', stderr: 'pipe', timeout: 30_000 }
      )
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(out.trim() || err).toBe('["ran","ran"]')
    }
  }, 60_000)
})
