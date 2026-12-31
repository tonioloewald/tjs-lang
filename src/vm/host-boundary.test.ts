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
import { join } from 'path'
import { AgentVM, defineAtom } from './ast'
import { createChildScope, releaseScope } from './runtime'
import { transpile } from '../lang/core'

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

const agent = (reply: unknown) =>
  all().run(
    seq({ op: 'agentRun', agentId: 'a', input: {}, result: 'x' }, back('x')),
    {},
    { capabilities: { agent: { run: async () => reply } } as any }
  )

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

  // Each was a success on the way to 0.14.16: the field was read as one that isn't there.
  const no = new Error('denied')
  class Fails {
    fuelUsed = 1
    result = { partial: 1 }
    get error() {
      return no
    }
  }
  class Gives {
    fuelUsed = 1
    get result() {
      return { a: 1 }
    }
  }
  class Plain {
    constructor(
      public fuelUsed: number,
      public result?: unknown,
      public error?: unknown
    ) {}
  }
  const own = (key: string, d: PropertyDescriptor, more = {}) =>
    Object.defineProperty({ fuelUsed: 1, ...more }, key, {
      enumerable: true,
      ...d,
    })
  const UNREAD: Array<[string, string, object]> = [
    ['error', 'a getter of its class', new Fails()],
    [
      'error',
      'data of its class',
      Object.assign(Object.create({ error: no }), { fuelUsed: 1, result: 1 }),
    ],
    ['error', 'a setter alone', own('error', { set() {} }, { result: 1 })],
    ['result', 'a getter of its class', new Gives()],
    ['result', 'a getter', own('result', { get: () => ({ a: 1 }) })],
  ]
  for (const [key, how, reply] of UNREAD)
    it(`a sub-agent's '${key}' that is ${how} is refused, and says what to return`, async () => {
      const r = await agent(reply)
      expect(r.error?.message).toContain(`the '${key}' of its reply`)
      expect(r.error?.message).toContain('{ result, error, fuelUsed }')
    })
  it("a sub-agent's reply of a class whose fields are its own is read", async () => {
    expect((await agent(new Plain(1, { a: 1 }))).result).toEqual({
      x: { a: 1 },
    })
    expect(
      String((await agent(new Plain(1, { partial: 1 }, no))).error?.message)
    ).toMatch(/denied/)
    const bare = Object.assign(Object.create(null), { fuelUsed: 1, result: 2 })
    expect((await agent(bare)).result).toEqual({ x: 2 })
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
    // a `val` that can't be read isn't an answer of nothing: the steps make it again
    const _exp = Date.now() + 1e6
    class Entry {
      _exp = _exp
      get val() {
        return 'got'
      }
    }
    for (const entry of [
      new Entry(),
      Object.assign(Object.create({ val: 'got' }), { _exp }),
      Object.defineProperty({ _exp }, 'val', { get: () => 'got' }),
    ])
      expect((await run(entry)).result).toEqual({ x: 'made' })
    // and none at all is what a store of JSON gives back for steps that gave nothing
    expect((await run({ _exp })).result).toEqual({ x: undefined })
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

describe("what a host's atom puts on its own input", () => {
  /** An atom that adds `more` to its input, and then runs steps that make `texts` texts of a million characters. */
  const run = (more: (input: any) => void, texts: number, effects: any) => {
    const each = defineAtom(
      'each',
      { type: 'object' } as any,
      undefined,
      async (input: any, ctx) => {
        more(input)
        const child = createChildScope(ctx)
        try {
          for (let i = 0; i < texts; i++)
            await ctx.resolver('seq')!.exec(
              {
                op: 'seq',
                steps: [
                  {
                    op: 'varSet',
                    key: 't',
                    value: {
                      $expr: 'methodCall',
                      object: { $expr: 'literal', value: String(i % 10) },
                      method: 'repeat',
                      arguments: [{ $expr: 'literal', value: 1e6 }],
                    },
                  },
                ],
              } as any,
              child
            )
          return child.state.t.length
        } finally {
          releaseScope(child)
        }
      },
      { effects }
    )
    return new AgentVM({ each } as any).run(
      seq(
        {
          op: 'each',
          a: { $expr: 'literal', value: 1 },
          deep: {
            $expr: 'object',
            properties: [{ key: 'n', value: { $expr: 'literal', value: 1 } }],
          },
          result: 'x',
        },
        back('x')
      ),
      {},
      { fuel: 1e5 }
    )
  }
  class Client {
    room = new Uint8Array(100 * 2 ** 20)
    call() {}
  }
  const ADDS: Array<[string, (input: any) => void]> = [
    ['nothing', () => {}],
    ['a function', (i) => (i.log = () => {})],
    ['a function inside what it was given', (i) => (i.deep.log = () => {})],
    ['a client of its own', (i) => (i.client = new Client())],
    ['one inside what it was given', (i) => (i.deep.client = new Client())],
    ['100 MB of plain data', (i) => (i.table = [new Uint8Array(1e8)])],
  ]
  // past a quarter of the ceiling, where the run is measured, and not
  for (const effects of ['io', 'pure'])
    for (const [what, more] of ADDS)
      it(`${what} isn't its program's (${effects})`, async () => {
        for (const texts of [2, 40]) {
          const r = await run(more, texts, effects)
          expect(r.error?.message).toBeUndefined()
          expect(r.result).toEqual({ x: 1e6 })
        }
      })
  it('and what the program gave it is still counted', async () => {
    const r = await run((i) => (i.log = () => {}), 40, 'pure')
    expect(r.error).toBeUndefined()
    const big = defineAtom(
      'big',
      { type: 'object' } as any,
      undefined,
      async (input: any, ctx) => {
        input.log = () => {}
        const child = createChildScope(ctx)
        try {
          await ctx.resolver('seq')!.exec(
            {
              op: 'seq',
              steps: [
                {
                  op: 'varSet',
                  key: 't',
                  value: {
                    $expr: 'methodCall',
                    object: { $expr: 'literal', value: 'x' },
                    method: 'repeat',
                    arguments: [{ $expr: 'literal', value: 3e5 }],
                  },
                },
              ],
            } as any,
            child
          )
          return child.error ? 'refused' : 'ran'
        } finally {
          releaseScope(child)
        }
      },
      { effects: 'pure' }
    )
    // 300,000 characters in, the copy the atom has, and 300,000 more: 900,000 of a million, and of 800,000
    const at = (maxHeapBytes: number) =>
      new AgentVM({ big } as any).run(
        seq(
          {
            op: 'big',
            text: {
              $expr: 'methodCall',
              object: { $expr: 'literal', value: 'y' },
              method: 'repeat',
              arguments: [{ $expr: 'literal', value: 3e5 }],
            },
            result: 'x',
          },
          back('x')
        ),
        {},
        { fuel: 1e5, maxHeapBytes }
      )
    expect((await at(2e6)).result).toEqual({ x: 'ran' })
    expect((await at(5e5)).error?.message).toMatch(/Heap limit/)
  })
})

describe('a program nested deeper than the host stack', () => {
  // Node's is the smaller: `dist/`, in a process of its own
  it('runs, though its blocks make no scope', async () => {
    const dist = join(import.meta.dir, '../../dist/tjs-vm-ast.js')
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

  // The copy of it was made by recursion, and Node's stack ended at about 1,300 blocks.
  it('and so does one an agent builds and gives to agentRun', async () => {
    const dist = join(import.meta.dir, '../../dist/tjs-vm-ast.js')
    if (!(await Bun.file(dist).exists())) {
      expect(process.env.CI).toBeUndefined()
      return
    }
    const { ast } = transpile(`function f(kind: 'if') {
      let p = { op: 'return', value: { $expr: 'object', properties: [] } }
      let i = 0
      while (i < 2500) {
        i++
        p = kind == 'if'
          ? { op: 'if', condition: { $expr: 'literal', value: true }, then: [p] }
          : { op: kind, steps: [p] }
      }
      const r = agentRun({ agentId: { $ajs: 2, op: 'seq', steps: [p] }, input: {} })
      return { r }
    }`)
    const script = `
      const { AgentVM } = await import(${JSON.stringify(dist)})
      const out = []
      for (const kind of ['if', 'scope', 'seq'])
        out.push((await new AgentVM().run(${JSON.stringify(
          ast
        )}, { kind }, { fuel: 1e6 })).error?.message ?? 'ran')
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
      expect(out.trim() || err).toBe('["ran","ran","ran"]')
    }
  }, 60_000)
})

/**
 * An engine keeps a table for the number-like names of an object: about 5 KB for these two. It is memory, and
 * no part of what crosses. Counted there, 43 KB of such rows were refused by the 4 MB that arguments, a
 * capability's return and its input may be, and cost up to fifty times their fuel.
 */
describe('objects with number-like names, at the default options', () => {
  const rows = (n: number, names: [string, string] = ['200', '404']) =>
    Array.from({ length: n }, (_, i) => ({
      host: 'h1',
      codes: { [names[0]]: i, [names[1]]: 3 },
    }))
  const compiled = (source: string) => transpile(source).ast
  const COUNT = compiled(
    'function f(rows: [{}]) { return { n: rows.length, last: rows[rows.length - 1].codes } }'
  )
  const GET = compiled(`function f() {
    const rows = storeGet({ key: 'k' })
    return { n: rows.length }
  }`)
  const SET = compiled(`function f(rows: [{}]) {
    storeSet({ key: 'k', value: rows })
    return { n: rows.length }
  }`)
  const PARSE = compiled(
    `function f(text: '') { return { n: JSON.parse(text).length } }`
  )
  const store = (value?: unknown) =>
    ({ store: { get: async () => value, set: async () => {} } } as any)
  const ways: Record<string, (data: unknown[], more?: object) => Promise<any>> =
    {
      'as arguments': (data, more) =>
        new AgentVM().run(COUNT, { rows: data }, more),
      'as a return': (data, more) =>
        new AgentVM().run(GET, {}, { capabilities: store(data), ...more }),
      'as an input': (data, more) =>
        new AgentVM().run(
          SET,
          { rows: data },
          { capabilities: store(), ...more }
        ),
      'as text': (data, more) =>
        new AgentVM().run(PARSE, { text: JSON.stringify(data) }, more),
    }
  for (const [how, run] of Object.entries(ways)) {
    it(`cross ${how}, for about the fuel that words take`, async () => {
      const r = await run(rows(1000))
      expect(r.error?.message).toBeUndefined()
      expect(r.result.n).toBe(1000)
      const words = await run(rows(1000, ['aaa', 'bbb']))
      expect(r.fuelUsed / words.fuelUsed).toBeLessThan(2)
    })
    it(`are held to maxHeapBytes ${how}`, async () => {
      const r = await run(rows(1000), { maxHeapBytes: 3 * 2 ** 20 })
      expect(r.error?.message).toMatch(/maxHeapBytes/)
    })
  }
  it('and what more than fills the heap is refused before it is copied', async () => {
    const many = rows(14_000)
    for (const [how, run] of Object.entries(ways)) {
      const r = await run(many, { fuel: 1e5 })
      expect([how, r.error?.message]).toEqual([
        how,
        expect.stringMatching(/maxHeapBytes/),
      ])
      const room = await run(many, { fuel: 1e5, maxHeapBytes: 2 ** 28 })
      expect([how, room.error?.message]).toEqual([how, undefined])
    }
  })
  it('beside what the run holds already', async () => {
    // 20 MB of tables, beside a text that counts for 46
    const holding = compiled(`function f(times: 0) {
      const text = 'x'.repeat(times)
      const rows = storeGet({ key: 'k' })
      storeSet({ key: 'k', value: rows })
      return { n: rows.length, held: text.length }
    }`)
    const run = (times: number) =>
      new AgentVM().run(
        holding,
        { times },
        { fuel: 1e5, capabilities: store(rows(4_000)) }
      )
    expect((await run(10)).result).toEqual({ n: 4_000, held: 10 })
    expect((await run(23 * 2 ** 20)).error?.message).toMatch(
      /number-like keys take more memory than maxHeapBytes has room for/
    )
    // and what it held once, and let go of, takes none
    const letGo = compiled(`function f(times: 0) {
      let text = 'x'.repeat(times)
      text = ''
      const rows = storeGet({ key: 'k' })
      return { n: rows.length }
    }`)
    const r = await new AgentVM().run(
      letGo,
      { times: 23 * 2 ** 20 },
      { fuel: 1e5, capabilities: store(rows(4_000)) }
    )
    expect(r.result).toEqual({ n: 4_000 })
  })
  it('a program may catch a return that is too large, and has paid for it', async () => {
    const ast = compiled(`function f() {
      let n = 0
      let i = 0
      while (i < 5) {
        i++
        try { const x = storeGet({ key: 'k' }) } catch (e) { n++ }
      }
      return { n }
    }`)
    const r = await new AgentVM().run(
      ast,
      {},
      { capabilities: store(rows(14_000)), fuel: 1e5 }
    )
    expect(r.result).toEqual({ n: 5 })
    expect(r.fuelUsed).toBeGreaterThan(5 * 200)
  })
  it('whatever it is refused for', async () => {
    const catches = compiled(`function f() {
      try { const x = storeGet({ key: 'k' }) } catch (e) { return { said: e } }
      return { said: 'nothing' }
    }`)
    let deep: unknown[] = []
    for (let i = 0; i < 2100; i++) deep = [deep]
    const table = rows(8_000)
    const taken = await new AgentVM().run(
      compiled(`function f() { const x = storeGet({ key: 'k' }); return {} }`),
      {},
      { fuel: 1e5, capabilities: store(table) }
    )
    for (const last of [
      deep,
      JSON.parse('{"__proto__": 1}'),
      { constructor: { prototype: 1 } },
      'x'.repeat(3e6),
    ]) {
      const r = await new AgentVM().run(
        catches,
        {},
        { fuel: 1e5, capabilities: store([...table, last]) }
      )
      expect(r.result.said).not.toBe('nothing')
      expect(r.fuelUsed / taken.fuelUsed).toBeGreaterThan(0.8)
    }
  })
  it('one that picks by number pays what one that omits does', async () => {
    const by = async (how: string) =>
      (
        await new AgentVM({}, { coreAtoms: 'all' }).run(
          seq(
            ...Array.from({ length: 100 }, () => ({
              op: how,
              obj: { $expr: 'ident', name: 'o' },
              keys: how === 'pick' ? ['900'] : [],
              result: 'x',
            })),
            back('x')
          ),
          { o: { 900: 1 } }
        )
      ).fuelUsed
    expect((await by('pick')) / (await by('omit'))).toBeLessThan(1.1)
  })
})
