/**
 * What `AgentVM` of tjs-lang 0.14 has that tosijs-vm's has not. The VM itself is tested there.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { s } from 'tosijs-schema'
import * as tosijsVm from 'tosijs-vm/ast'
import { transpile } from '../lang/core'
import { createRuntime } from '../lang/runtime'
import { AgentVM, batteryAtoms, coreAtoms, defineAtom } from './index'
import { Agent } from '../builder'

const run = (source: string, args = {}, options = {}) =>
  new AgentVM().run(transpile(source).ast, args, options)

describe("0.14's AgentVM over tosijs-vm", () => {
  it('is that VM, with the same atoms and errors, not a copy of it', async () => {
    expect(new AgentVM()).toBeInstanceOf(tosijsVm.AgentVM)
    expect(coreAtoms).toBe(tosijsVm.coreAtoms)
    const { error } = await run(`function f() { Error('no') }`)
    expect(error).toBeInstanceOf(tosijsVm.AgentError)
  })

  it('has every core atom unless the host chooses', () => {
    const all = Object.keys(coreAtoms).sort()
    const of = (...a: ConstructorParameters<typeof AgentVM>) =>
      Object.keys(new AgentVM(...a).atoms).sort()
    expect(of()).toEqual(all)
    expect(of({}, {})).toEqual(all)
    expect(of({}, { coreAtoms: undefined })).toEqual(all)
    expect(of({}, { coreAtoms: 'pure' })).not.toContain('httpFetch')
    expect(of({}, { coreAtoms: ['seq'] })).toEqual(['seq'])
    expect(() => new AgentVM({}, null as any)).toThrow(
      /options must be an object/
    )
    expect(() => new AgentVM({}, { coreAtoms: 'al' as any })).toThrow()
  })

  it('refuses an option nobody has, its own or inherited', () => {
    const typo = { coreAtom: 'pure' } as any
    for (const options of [typo, Object.create(typo), { ...typo, x: 1 }])
      expect(() => new AgentVM({}, options)).toThrow(/coreAtom/)
    const inherited = Object.create({ coreAtoms: 'pure' })
    expect(new AgentVM({}, inherited).atoms).not.toHaveProperty('httpFetch')
    expect(new AgentVM({}, Object.create({})).atoms).toHaveProperty('httpFetch')
  })

  // tosijs-vm reads `a.b` as it is written; 0.14 answered `undefined`, and a condition of the
  // builder's has no way to say `?.`.
  describe('a condition reads a field of nothing as nothing', () => {
    const vm = new AgentVM()
    const u = { $kind: 'arg', path: 'u' } as any
    const out = { properties: { r: {} } }
    const starts: Record<string, () => any> = {
      Agent: () => Agent.take(),
      'vm.Agent': () => vm.Agent,
      'vm.builder': () => vm.builder,
      'vm.A99': () => vm.A99,
    }
    for (const [name, start] of Object.entries(starts))
      for (const [what, args] of Object.entries({
        null: { u: { profile: null } },
        missing: { u: {} },
        'no such argument': {},
      })) {
        const answer = async (build: (b: any) => any) => {
          const program = build(start().varSet({ key: 'u', value: u }))
          const { result, error } = await vm.run(
            program.return(out).toJSON(),
            args
          )
          expect(error).toBeUndefined()
          return result.r
        }
        const set = (value: unknown) => (b: any) =>
          b.varSet({ key: 'r', value })
        const at = { u: 'u' }

        it(`${name}, ${what}`, async () => {
          expect(
            await answer((b) => b.if('u.profile.email', at, set(1), set(2)))
          ).toBe(2)
          expect(
            await answer((b) =>
              b.if('u.profile.email == null', at, set(1), set(2))
            )
          ).toBe(1)
          expect(
            await answer((b) =>
              set(0)(b).while('u.profile.size > 3', at, set(1))
            )
          ).toBe(0)
          const items = [{ a: null }, {}, { a: { b: 1 } }]
          const xs = (b: any) => b.varSet({ key: 'xs', value: items })
          expect(
            await answer((b) => xs(b).filter('xs', 'it', 'it.a.b == 1').as('r'))
          ).toEqual([items[2]])
          expect(
            await answer((b) => xs(b).find('xs', 'it', 'it.a.b == 1').as('r'))
          ).toEqual(items[2])
        })
      }
  })

  it('takes source, and a token is still a token', async () => {
    const vm = new AgentVM()
    const { result } = await vm.run(
      'function f(a: 1) { return { b: a + 1 } }' as any,
      { a: 2 }
    )
    expect(result).toEqual({ b: 3 })
    expect(vm.run('function f( {' as any)).rejects.toThrow(
      /AJS transpilation failed/
    )
    expect(vm.run('proc_x')).rejects.toThrow(/procedure store/)
  })

  it('compiles source against its own atoms', async () => {
    const twice = defineAtom(
      'twice',
      s.object({ n: s.number }),
      s.number,
      async ({ n }) => n * 2
    )
    const vm = new AgentVM({ twice })
    const source: any = 'function f() { let a = twice({ n: 4 }); return { a } }'
    expect((await vm.run(source)).result).toEqual({ a: 8 })
    const typo: any = 'function f() { let a = twice({ m: 4 }); return { a } }'
    expect(vm.run(typo)).rejects.toThrow(/'twice' has no input 'm'/)
  })

  it('caps source before it is read', async () => {
    const long: any = `function f() { return { a: '${'x'.repeat(9000)}' } }`
    const vm = new AgentVM()
    expect((await vm.run(long)).error?.message).toMatch(
      /over the 8192-byte limit/
    )
    expect(
      (await vm.run(long, {}, { maxSourceBytes: 20_000 })).error
    ).toBeUndefined()
    expect(
      (await vm.run(long, {}, { maxSourceBytes: 0 })).error
    ).toBeUndefined()
    const inherited = Object.create({ maxSourceBytes: 100 })
    expect((await vm.run(long, {}, inherited)).error?.message).toMatch(
      /over the 100-byte/
    )
    for (const maxSourceBytes of [NaN, -1, '9' as any])
      expect(
        (await vm.run(long, {}, { maxSourceBytes })).error?.message
      ).toMatch(/Invalid maxSourceBytes/)
  })

  it('may hold 64 MB, unless the host says otherwise', async () => {
    const hold = (mb: number) =>
      `function f() { let a = 'x'.repeat(${
        mb * 1_000_000
      }); return { n: a.length } }`
    const options = { fuel: Infinity } // a character counts as two bytes
    expect((await run(hold(30), {}, options)).result).toEqual({ n: 30_000_000 })
    expect((await run(hold(35), {}, options)).error?.message).toMatch(
      /memory|heap/i
    )
    const small = { ...options, maxHeapBytes: 1_000_000 }
    expect((await run(hold(2), {}, small)).error?.message).toMatch(
      /memory|heap/i
    )
  })

  it('hands the host its options as they are', async () => {
    const program = transpile('function f() { return { a: 1 } }').ast
    const go = async (o: any) =>
      (await new AgentVM().run(program, {}, o)).error?.message
    expect(await go(Object.create({ fuel: 0.01 }))).toMatch(/Out of Fuel/)
    expect(await go({ get fuel() { return 5 } })).toMatch(/fuel/) // prettier-ignore
    expect(await go({ feul: 5 })).toMatch(/feul/)
    expect(await go(null)).toMatch(/option/i)
    expect(await go(() => 1)).toMatch(/option/i)
    const frozen = Object.freeze({ fuel: 100 })
    expect(await go(frozen)).toBeUndefined()
  })
})

describe('a field of null is undefined in AJS, and its method is an error', () => {
  const of = async (e: string) => {
    const { result, error } = await run(
      `function f(o = null, k = 'b') { const a = ${e}; return { a: [a] } }`,
      { o: null }
    )
    return error?.message ?? result.a[0]
  }
  for (const e of [
    'o.b',
    'o.b.c',
    "o['b']",
    'o[k]',
    'o[0]',
    'o?.b',
    'o?.trim()',
    'o.b?.trim()',
    'o.b?.c.d',
  ])
    it(e, async () => expect(await of(e)).toBeUndefined())
  for (const [e, why] of [
    ['o.trim()', "Cannot call method 'trim' on null"],
    ['o.b.trim()', "Cannot read 'b' of null"],
    ['o.b.c.trim()', "Cannot read 'b' of null"],
    ['o[k].trim()', "Cannot read 'b' of null"],
    ['(o?.b.c).trim()', undefined],
    ['({}).b.trim()', "Cannot call method 'trim' on undefined"],
  ])
    it(String(e), async () => expect(await of(e!)).toBe(why))
  it('but not in a program compiled before 0.14.17, which has to be compiled again', async () => {
    const read = {
      $expr: 'member',
      object: { $expr: 'ident', name: 'o' },
      property: 'b',
    }
    const old: any = {
      op: 'seq',
      $ajs: 2,
      steps: [
        { op: 'varSet', key: 'o', value: null },
        { op: 'return', value: { read } },
      ],
    }
    expect((await new AgentVM().run(old)).error?.message).toBe(
      "Cannot read 'b' of null"
    )
  })
  it('in a template, a callback and a condition', async () => {
    expect(await of('`${o.b}`')).toBe('undefined')
    expect(await of('o.b ? 1 : 2')).toBe(2)
    expect(await of('o.b ?? 3')).toBe(3)
    expect(await of('typeof o.b')).toBe('undefined')
  })
})

describe('regular expressions', () => {
  for (const e of [
    '/a/',
    "s.replace(/a/g, 'b')",
    's.split(/,/)',
    's.match(/a/)',
    "s.match('a')",
    "s.search('a')",
    "s.matchAll('a')",
    '/a/.test(s)',
    's.test(s)',
    's.exec(s)',
    '[/a/]',
    '{ r: /a/ }', // prettier-ignore
  ])
    it(`${e} is refused where it is written, with what to write`, () => {
      const source = `function f(s: 'a') {\n  const r = ${e}\n  return { r }\n}`
      expect(() => transpile(source)).toThrow(
        /Regular expressions are not part of AJS.*text\.includes.*:2:/s
      )
    })

  it('regexMatch is refused too, unless the host has one', async () => {
    const source = `function f(s: 'a') { let m = regexMatch({ pattern: 'a', value: s }); return { m } }`
    expect(() => transpile(source)).toThrow(
      /Regular expressions are not part of AJS/
    )
    const regexMatch = defineAtom(
      'regexMatch',
      s.object({ pattern: s.string, value: s.string }),
      s.boolean,
      async ({ pattern, value }) => value.includes(pattern)
    )
    const vm = new AgentVM({ regexMatch })
    const { ast } = transpile(source, { atoms: vm.atoms })
    expect((await vm.run(ast, { s: 'cat' })).result).toEqual({ m: true })
  })

  it('a program compiled before this says why it cannot run', async () => {
    const pattern = { $expr: 'regex', pattern: 'a', flags: '' }
    const old: any = {
      op: 'seq',
      $ajs: 2,
      steps: [{ op: 'return', value: { pattern } }],
    }
    expect((await new AgentVM().run(old)).error?.message).toMatch(
      /Regular expressions left the VM/
    )
  })
})

describe('the flight recorder', () => {
  let before: any
  beforeEach(() => {
    before = (globalThis as any).__tjs
    ;(globalThis as any).__tjs = createRuntime()
  })
  afterEach(() => {
    ;(globalThis as any).__tjs = before
  })
  const records = () =>
    (globalThis as any).__tjs.records({ source: 'vm', severity: 'error' })

  it('holds how a run failed', async () => {
    await run(`function f() { return { a: 1 } }`)
    expect(records()).toEqual([])
    await run(`function f() { Error('no luck') }`)
    expect(records()).toHaveLength(1)
    expect(records()[0].message).toBe('no luck')
    expect(records()[0].data).toEqual({ op: 'Error' })
  })

  it('caps a long message', async () => {
    await run(`function f() { Error('x'.repeat(5000)) }`)
    expect(records()[0].message.length).toBeLessThan(600)
  })

  it('cannot take a run down with it', async () => {
    ;(globalThis as any).__tjs = { record() { throw new Error('full') } } // prettier-ignore
    const { error } = await run(`function f() { Error('no') }`)
    expect(error?.message).toBe('no')
  })
})

describe('the battery atoms', () => {
  it('ask what is the host of each, and hand it what was checked', async () => {
    const seen: any[] = []
    const capabilities: any = {
      vector: { embed: async (text: string) => (seen.push(text), [1, 2]) },
      store: {
        get: async () => null,
        set: async () => {},
        createCollection: async (...a: any[]) => void seen.push(a.slice(0, 3)),
        vectorAdd: async (...a: any[]) => void seen.push(a.slice(0, 2)),
        vectorSearch: async (...a: any[]) => (
          seen.push(a.slice(0, 4)), [{ id: 1 }]
        ),
      },
      llmBattery: {
        predict: async (...a: any[]) => (
          seen.push(a.slice(0, 4)), { content: 'hi' }
        ),
      },
    }
    const vm = new AgentVM(batteryAtoms)
    const source = `function f() {
      let v = storeVectorize({ text: 'a' })
      storeCreateCollection({ collection: 'c', dimension: 2 })
      storeVectorAdd({ collection: 'c', doc: { id: 1, embedding: v } })
      let found = storeSearch({ collection: 'c', queryVector: v })
      let said = llmPredictBattery({ user: 'hello' })
      let saw = llmVision({ prompt: 'what', images: ['data:image/png;base64,AA=='] })
      return { v, found, said, saw }
    }`
    const { ast } = transpile(source, { atoms: vm.atoms })
    const { result, error } = await vm.run(
      ast,
      {},
      { capabilities, fuel: 5000 }
    )
    expect(error).toBeUndefined()
    expect(result).toEqual({
      v: [1, 2],
      found: [{ id: 1 }],
      said: { content: 'hi' },
      saw: { content: 'hi' },
    })
    expect(seen).toEqual([
      'a',
      ['c', undefined, 2],
      ['c', { id: 1, embedding: [1, 2] }],
      ['c', [1, 2], 5, undefined],
      ['You are a helpful agent.', 'hello', undefined, undefined],
      [
        'You analyze images accurately and concisely.',
        { text: 'what', images: ['data:image/png;base64,AA=='] },
        undefined,
        undefined,
      ],
    ])
  })

  it('take a collection by a name, not by a text', async () => {
    const vm = new AgentVM(batteryAtoms)
    const names: string[] = []
    const store: any = {
      createCollection: async (n: string) => void names.push(n),
    }
    const { ast } = transpile(
      `function f(collection: '') { storeCreateCollection({ collection }) }`,
      { atoms: vm.atoms }
    )
    const go = async (n: number) =>
      (
        await vm.run(
          ast,
          { collection: 'c'.repeat(n) },
          { capabilities: { store } }
        )
      ).error
    expect(await go(16_383)).toBeUndefined()
    expect(await go(16_384)).toBeDefined()
    expect(names.map((n) => n.length)).toEqual([16_383])
  })

  it('refuse an image on a host the run may not reach', async () => {
    const vm = new AgentVM(batteryAtoms)
    const capabilities: any = {
      llmBattery: { predict: async () => ({ content: '' }) },
    }
    const see = async (url: string, context?: any) => {
      const { ast } = transpile(
        `function f(url: '') { let r = llmVision({ prompt: 'p', images: [url] }); return { r } }`,
        { atoms: vm.atoms }
      )
      return (await vm.run(ast, { url }, { capabilities, context })).error
        ?.message
    }
    expect(await see('https://example.com/a.png')).toMatch(/image URL refused/)
    expect(
      await see('https://example.com/a.png', {
        allowedFetchDomains: ['example.com'],
      })
    ).toBeUndefined()
    expect(
      await see('http://169.254.169.254/', {
        allowedFetchDomains: ['example.com'],
      })
    ).toMatch(/image URL refused/)
  })
})
