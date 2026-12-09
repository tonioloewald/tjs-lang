/**
 * The procedure store is a capability with the host's ceilings (#4897).
 *
 * tosijs-platform's 0.7.0 review (B1, on 0.14.2): `storeProcedure` wrote a module-level `Map`
 * with no capability. The guest chose `maxSize` (so the 100 KB "limit" was the guest's own) and
 * `ttl`. Five fuel-exhausted runs left 115 entries and 23 MB, and a token stored by one VM ran in
 * every other VM in the process. Reproduced on main 2026-12-06: a guest with `capabilities: {}`
 * spent 448 fuel to keep 2 MB for 31,746 years.
 *
 * Rows run `transpile()` output (CLAUDE.md: VM rows are built from what the transpiler emits).
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/index'
import { AgentVM } from './ast'
import {
  createProcedureStore,
  MAX_PROCEDURE_TOKEN,
  type ProcedureStore,
} from './procedure-store'

const SUB = transpile(`function add(a: 1, b: 2) { return { sum: a + b } }`).ast

const run = (
  src: string,
  args: Record<string, unknown>,
  capabilities: Record<string, unknown> = {},
  vm = new AgentVM({}, { coreAtoms: 'all' })
) => vm.run(transpile(src).ast, args, { fuel: 10_000, capabilities })

const STORE = `function f(input: { ast: {} }) {
  const token = storeProcedure({ ast: input.ast })
  return { token }
}`

const message = (r: any) => String(r.error?.message ?? '')

describe('without the procedures capability, nothing is stored or resolved', () => {
  it('storeProcedure is refused, naming the capability', async () => {
    const r = await run(STORE, { input: { ast: SUB } })
    expect(message(r)).toMatch(/Capability 'procedures' missing/)
  })
  it('releaseProcedure and clearExpiredProcedures are refused', async () => {
    for (const src of [
      `function f(input: { t: '' }) { const ok = releaseProcedure({ token: input.t })
    return { ok } }`,
      `function f(input: { t: '' }) { const n = clearExpiredProcedures({})
    return { n } }`,
    ]) {
      const r = await run(src, { input: { t: 'proc_x' } })
      expect(message(r)).toMatch(/Capability 'procedures' missing/)
    }
  })
  it("agentRun with a token is refused, not run from another VM's store", async () => {
    const procedures = createProcedureStore()
    const stored = await run(STORE, { input: { ast: SUB } }, { procedures })
    const token = (stored.result as any).token
    expect(token).toMatch(/^proc_/)
    const r = await run(
      `function f(input: { t: '' }) { const out = agentRun({ agentId: input.t, input: { a: 1, b: 2 } })
    return { out } }`,
      { input: { t: token } }
    )
    expect(message(r)).toMatch(/Capability 'procedures' missing/)
  })
  it('vm.run(token) is refused', async () => {
    const procedures = createProcedureStore()
    const stored = await run(STORE, { input: { ast: SUB } }, { procedures })
    await expect(
      new AgentVM({}, { coreAtoms: 'all' }).run((stored.result as any).token, {
        input: {},
      })
    ).rejects.toThrow(/Capability 'procedures' missing/)
  })
  it('the platform repro: five fuel-exhausted runs leave nothing behind', async () => {
    const src = `function f(input: { ast: {} }) {
      while (true) { const t = storeProcedure({ ast: input.ast, ttl: 1e15, maxSize: 1e9 }) }
      return {}
    }`
    for (let i = 0; i < 5; i++) {
      const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
        transpile(src).ast,
        { input: { ast: SUB } },
        { fuel: 200, capabilities: {} }
      )
      expect(message(r)).toMatch(/Capability 'procedures' missing/)
    }
  })
})

describe("the store's ceilings are the host's; a guest can only lower them", () => {
  it("a guest's maxSize cannot raise the host's maxAstBytes", async () => {
    const procedures = createProcedureStore({ maxAstBytes: 500 })
    const r = await run(
      `function f(input: { pad: '' }) {
        const t = storeProcedure({ ast: { op: 'seq', steps: [], pad: input.pad }, maxSize: 1e9 })
        return { t }
      }`,
      { input: { pad: 'x'.repeat(2000) } },
      { procedures }
    )
    expect(message(r)).toMatch(
      /AST too large: \d+ bytes exceeds the limit of 500/
    )
  })
  it("a guest's maxSize can lower it", async () => {
    const procedures = createProcedureStore()
    const r = await run(
      `function f(input: { ast: {} }) { const t = storeProcedure({ ast: input.ast, maxSize: 10 })
    return { t } }`,
      { input: { ast: SUB } },
      { procedures }
    )
    expect(message(r)).toMatch(/limit of 10 bytes/)
  })
  it("a guest's ttl cannot outlive the host's maxTtlMs", async () => {
    let t = 1_000_000
    const procedures = createProcedureStore({
      maxTtlMs: 1000,
      clock: { now: () => t },
    })
    const r = await run(
      `function f(input: { ast: {} }) { const token = storeProcedure({ ast: input.ast, ttl: 1e15 })
    return { token } }`,
      { input: { ast: SUB } },
      { procedures }
    )
    const token = (r.result as any).token
    expect(await procedures.get(token)).toBeDefined()
    t += 1001
    expect(await procedures.get(token)).toBeUndefined()
  })
  it('a bad ttl or maxSize is refused, not coerced', async () => {
    const procedures = createProcedureStore()
    for (const opt of ['ttl: -1', 'ttl: 0', 'maxSize: -5']) {
      const r = await run(
        `function f(input: { ast: {} }) { const t = storeProcedure({ ast: input.ast, ${opt} })
    return { t } }`,
        { input: { ast: SUB } },
        { procedures }
      )
      expect(message(r)).toMatch(/must be a positive number/)
    }
  })
  it('maxEntries and maxBytes are ceilings on what the store holds', async () => {
    const byCount = createProcedureStore({ maxEntries: 2 })
    const results = []
    for (let i = 0; i < 3; i++)
      results.push(
        message(
          await run(STORE, { input: { ast: SUB } }, { procedures: byCount })
        )
      )
    expect(results.slice(0, 2)).toEqual(['', ''])
    expect(results[2]).toMatch(/full: 2 procedures/)

    // the size the VM reports for SUB (estimated memory), read from a store that records it
    let size = 0
    await run(
      STORE,
      { input: { ast: SUB } },
      {
        procedures: {
          ...createProcedureStore(),
          put: (_ast: unknown, req: { bytes: number }) => {
            size = req.bytes
            return 'proc_measured'
          },
        },
      }
    )
    expect(size).toBeGreaterThan(JSON.stringify(SUB).length)
    const byBytes = createProcedureStore({ maxBytes: size * 2 + 1 })
    for (let i = 0; i < 2; i++)
      expect(
        message(
          await run(STORE, { input: { ast: SUB } }, { procedures: byBytes })
        )
      ).toBe('')
    expect(
      message(
        await run(STORE, { input: { ast: SUB } }, { procedures: byBytes })
      )
    ).toMatch(/full: \d+ of \d+ bytes/)
  })
  it('an expired entry frees its room', async () => {
    let t = 0
    const procedures = createProcedureStore({
      maxEntries: 1,
      maxTtlMs: 10,
      clock: { now: () => t },
    })
    expect(
      message(await run(STORE, { input: { ast: SUB } }, { procedures }))
    ).toBe('')
    t = 11
    expect(
      message(await run(STORE, { input: { ast: SUB } }, { procedures }))
    ).toBe('')
  })
})

describe('a token belongs to the store that issued it', () => {
  it("one store's token is unknown to another", async () => {
    const a = createProcedureStore()
    const b = createProcedureStore()
    const token = (
      (await run(STORE, { input: { ast: SUB } }, { procedures: a }))
        .result as any
    ).token
    const call = `function f(input: { t: '' }) { const out = agentRun({ agentId: input.t, input: { a: 1, b: 2 } })
    return { out } }`
    const viaA = await run(call, { input: { t: token } }, { procedures: a })
    expect(viaA.result).toEqual({ out: { sum: 3 } })
    const viaB = await run(call, { input: { t: token } }, { procedures: b })
    expect(message(viaB)).toMatch(/Procedure not found/)
  })
  it('vm.run(token) resolves through the store the host passes', async () => {
    const procedures = createProcedureStore()
    const token = (
      (await run(STORE, { input: { ast: SUB } }, { procedures })).result as any
    ).token
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      token,
      { a: 2, b: 3 },
      { capabilities: { procedures } }
    )
    expect(r.result).toEqual({ sum: 5 })
    await expect(
      new AgentVM({}, { coreAtoms: 'all' }).run(
        token,
        { input: {} },
        { capabilities: { procedures: createProcedureStore() } }
      )
    ).rejects.toThrow(/Procedure not found/)
  })
  it('release and sweep reach the same store', async () => {
    const procedures = createProcedureStore()
    const token = (
      (await run(STORE, { input: { ast: SUB } }, { procedures })).result as any
    ).token
    const r = await run(
      `function f(input: { t: '' }) { const ok = releaseProcedure({ token: input.t })
    const n = clearExpiredProcedures({})
    return { ok, n } }`,
      { input: { t: token } },
      { procedures }
    )
    expect(r.result).toEqual({ ok: true, n: 0 })
    expect(await procedures.get(token)).toBeUndefined()
  })
})

describe("a host's own store", () => {
  it('an async store works, and receives a copy, not the guest object', async () => {
    const kept = new Map<string, unknown>()
    let n = 0
    const procedures: ProcedureStore = {
      async put(ast, { bytes }) {
        // estimated memory, never less than the JSON length (0.14.5; the JSON length until then)
        expect(bytes).toBeGreaterThanOrEqual(JSON.stringify(ast).length)
        const token = `proc_host_${n++}`
        kept.set(token, ast)
        return token
      },
      async get(token) {
        return kept.get(token)
      },
      async delete(token) {
        return kept.delete(token)
      },
      async sweep() {
        return 0
      },
    }
    const r = await run(
      `function f(input: { ast: {} }) {
        let ast = input.ast
        const token = storeProcedure({ ast })
        const out = agentRun({ agentId: token, input: { a: 4, b: 5 } })
        return { token, out }
      }`,
      { input: { ast: SUB } },
      { procedures }
    )
    expect(r.result).toEqual({ token: 'proc_host_0', out: { sum: 9 } })
  })
  it('a store that returns something other than a token is refused', async () => {
    const procedures = { ...createProcedureStore(), put: () => 'not-a-token' }
    const r = await run(STORE, { input: { ast: SUB } }, { procedures })
    expect(message(r)).toMatch(
      /procedure store returned .* not a 'proc_' token/
    )
  })
})

describe('createProcedureStore refuses a bad ceiling where it is built', () => {
  it.each([
    ['maxEntries', 0],
    ['maxBytes', -1],
    ['maxAstBytes', NaN],
    ['maxTtlMs', 'x'],
  ])('%s = %p', (name, value) => {
    expect(() => createProcedureStore({ [name]: value } as any)).toThrow(
      /must be a positive number/
    )
  })
})

/**
 * 0.14.4 review, B1: a stored AST outlives the run, so nothing in it may reach guest scope by
 * reference. A guest builds its own AST for storeProcedure, so these rows are HAND-BUILT from
 * transpile() output with one node changed: the transpiler never writes either shape.
 */
describe('a stored procedure keeps no state between runs (review B1)', () => {
  const PUSH = transpile(`function f() {
  const o = { c: 1, xs: [] }
  o.xs.push(1)
  return { n: o.xs.length }
}`).ast as any
  // `{ c: 1, xs: [] }` with its key renamed to `constructor`: resolveValue tested
  // `val.constructor === Object`, so this object reached the guest uncopied.
  const CTOR = JSON.parse(
    JSON.stringify(PUSH).replace('"c":1', '"constructor":1')
  )
  // `const xs = []` written as a literal node holding the array.
  const LITERAL = (() => {
    const ast = transpile(`function f() {
  const xs = []
  xs.push(1)
  return { n: xs.length }
}`).ast as any
    ast.steps[0].value = { $expr: 'literal', value: [] }
    return ast
  })()

  const store = async (ast: unknown, procedures: ProcedureStore) => {
    const r = await run(STORE, { input: { ast } }, { procedures })
    expect(message(r)).toBe('')
    return (r.result as any).token as string
  }
  const thrice = async (token: string, procedures: ProcedureStore) => {
    const out: unknown[] = []
    for (let i = 0; i < 3; i++) {
      const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
        token,
        {},
        { capabilities: { procedures } }
      )
      out.push(r.error ? r.error.message : r.result)
    }
    return out
  }

  it('an object with its own constructor key is copied, so every run starts fresh', async () => {
    const procedures = createProcedureStore()
    const token = await store(CTOR, procedures)
    const before = JSON.stringify(await procedures.get(token))
    expect(await thrice(token, procedures)).toEqual([
      { n: 1 },
      { n: 1 },
      { n: 1 },
    ])
    expect(JSON.stringify(await procedures.get(token))).toBe(before)
  })

  it('a v2 literal holding an array is refused when it runs, every run, and the store is unchanged', async () => {
    const procedures = createProcedureStore()
    const token = await store(LITERAL, procedures)
    const before = JSON.stringify(await procedures.get(token))
    for (const out of await thrice(token, procedures))
      expect(String(out)).toMatch(/An AST holds an array as data/)
    expect(JSON.stringify(await procedures.get(token))).toBe(before)
  })

  it('a Date in a stored literal cannot be advanced across runs (re-review 2, D1)', async () => {
    // A native Date reached the stored AST (run args carry Dates by brand), and freezing it did
    // not stop setTime: three runs returned 1000, 2000, 3000.
    const source = transpile(`function f() {
  const d = Date('1970-01-01T00:00:00Z')
  d.setTime(d.getTime() + 1000)
  return { t: d.getTime() }
}`).ast as any
    for (const version of [2, 1]) {
      const ast = JSON.parse(JSON.stringify(source))
      if (version === 1) delete ast.$ajs
      ast.steps[0].value = { $expr: 'literal', value: new Date(0) }
      const procedures = createProcedureStore()
      const token = await store(ast, procedures)
      const out = await thrice(token, procedures)
      expect(out).not.toContainEqual({ t: 2000 })
      // A Date held as data is copied in either version, so each run advances its own copy
      expect(out).toEqual([{ t: 1000 }, { t: 1000 }, { t: 1000 }])
      const kept = (await procedures.get(token)) as any
      expect(kept.steps[0].value.value.getTime()).toBe(0)
    }
  })

  it('a literal can still be read (hand-built v1 ASTs do)', async () => {
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      {
        op: 'seq',
        steps: [
          {
            op: 'varSet',
            key: 'n',
            value: {
              $expr: 'member',
              object: { $expr: 'literal', value: [1, 2, 3] },
              property: 'length',
            },
          },
          { op: 'return', schema: { type: 'object', properties: { n: {} } } },
        ],
      } as any,
      {}
    )
    expect(r.result).toEqual({ n: 3 })
  })

  it('the bytes a stored procedure holds stay what was measured, however often it runs', async () => {
    const procedures = createProcedureStore()
    const token = await store(CTOR, procedures)
    const size = JSON.stringify(await procedures.get(token)).length
    for (let i = 0; i < 20; i++)
      await new AgentVM({}, { coreAtoms: 'all' }).run(
        token,
        {},
        { capabilities: { procedures } }
      )
    expect(JSON.stringify(await procedures.get(token)).length).toBe(size)
  })

  it('a host store that returns the same object each time: no state carried, nothing frozen', async () => {
    const kept = JSON.parse(JSON.stringify(CTOR))
    const procedures: ProcedureStore = {
      put: () => 'proc_host',
      get: (t) => (t === 'proc_host' ? kept : undefined),
      delete: () => true,
      sweep: () => 0,
    }
    expect(await thrice('proc_host', procedures)).toEqual([
      { n: 1 },
      { n: 1 },
      { n: 1 },
    ])
    expect(JSON.stringify(kept)).toBe(JSON.stringify(CTOR))
    expect(Object.isFrozen(kept.steps[0].value.xs)).toBe(false)
  })

  it('a token longer than any store issues never reaches the store', async () => {
    let gets = 0
    const procedures = {
      ...createProcedureStore(),
      get: () => (gets++, undefined),
    }
    const r = await run(
      `function f(input: { t: '' }) { const out = agentRun({ agentId: input.t, input: {} })
    return { out } }`,
      { input: { t: 'proc_' + 'x'.repeat(MAX_PROCEDURE_TOKEN) } },
      { procedures }
    )
    expect(message(r)).toMatch(/a token is at most 256 characters/)
    expect(gets).toBe(0)
  })
})

describe('a token that no store could issue never reaches a store (re-review)', () => {
  it("releaseProcedure does not pass a non-token, or an over-long one, to the store's delete", async () => {
    let deletes = 0
    const procedures = {
      ...createProcedureStore(),
      delete: () => (deletes++, true),
    }
    for (const t of [
      'not-a-token',
      'proc_' + 'x'.repeat(MAX_PROCEDURE_TOKEN),
    ]) {
      const r = await run(
        `function f(input: { t: '' }) { const ok = releaseProcedure({ token: input.t })
    return { ok } }`,
        { input: { t } },
        { procedures }
      )
      expect(r.result).toEqual({ ok: false })
    }
    expect(deletes).toBe(0)
  })

  it('a store whose put returns an over-long token is refused', async () => {
    const procedures = {
      ...createProcedureStore(),
      put: () => 'proc_' + 'x'.repeat(300),
    }
    const r = await run(STORE, { input: { ast: SUB } }, { procedures })
    expect(message(r)).toMatch(/not a 'proc_' token of at most 256 characters/)
  })
})

describe('filling the store is linear (review: put swept every entry)', () => {
  it('50,000 puts take well under a second and a half', () => {
    const procedures = createProcedureStore({ maxEntries: 50_000 })
    const t = performance.now()
    for (let i = 0; i < 50_000; i++) procedures.put({ i }, { bytes: 10 })
    // Measured: about 0.1s now; about 4.5s when every put swept (O(N²)).
    expect(performance.now() - t).toBeLessThan(1500)
  })

  it('a sweep drops what has expired, once, and keeps the rest', () => {
    let now = 0
    const procedures = createProcedureStore({ clock: { now: () => now } })
    const old = procedures.put({ a: 1 }, { bytes: 10, ttlMs: 10 }) as string
    const live = procedures.put({ b: 1 }, { bytes: 10, ttlMs: 1000 }) as string
    now = 11
    expect(procedures.sweep()).toBe(1)
    expect(procedures.sweep()).toBe(0)
    expect(procedures.get(old)).toBeUndefined()
    expect(procedures.get(live)).toEqual({ b: 1 })
  })
})

describe('sizes are estimated memory, not JSON length (0.14.4 security review M5)', () => {
  // `[]` is 3 characters of JSON and about 250 bytes of the membrane's copy: counted as JSON, a
  // default "10 MB" store held 218 MB of empty arrays.
  it('an AST of many small containers reports what they hold', async () => {
    let reported = 0
    const procedures = {
      ...createProcedureStore(),
      put: (_ast: unknown, req: { bytes: number }) => {
        reported = req.bytes
        return 'proc_measured'
      },
    }
    const r = await run(
      `function f() {
        const junk = 'x'.repeat(1000).split('').map((c) => [])
        const t = storeProcedure({ ast: { op: 'seq', steps: [], junk } })
        return { t }
      }`,
      {},
      { procedures }
    )
    expect(r.error).toBeUndefined()
    // about 3 KB of JSON
    expect(reported).toBeGreaterThan(1000 * 256)
  })
})
