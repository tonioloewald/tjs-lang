/**
 * No native collection is keyed by a long guest string (0.14.5 re-reviews 7 and 8, M4).
 *
 * V8 hashes a string over 16,383 characters by its length alone, so equal-length long strings
 * share one chain in a native Map or Set and each lookup compares contents. Bun does not, so a row
 * run only on Bun cannot see the hazard. Two remedies, and rows for both:
 *   - NAMES (store keys, collection names, memoize and cache keys, template placeholders, `omit`
 *     keys) are refused past V8's hashing length where they enter (`admitName`);
 *   - DATA (guest Set members) goes in `GuestKeySet`, keyed by a SHA-256 of a long member's UTF-16
 *     code units. Re-review 8's blocker was the first version's SHA-256 over UTF-8,
 *     which mapped lone surrogates and U+FFFD to the same key: the differential below has them.
 * The Node rows run the shipped bundle in ONE node process and compare time per fuel at 16,384
 * characters (the first length V8 hashes by length) against 16,000, with enough keys that a
 * collision chain (cost ~ n^2) cannot hide. A retention row measures, after gc, what a run holds
 * once long members are REMOVED (re-review 9: trie keys that were slices kept them alive).
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import { s as schema } from 'tosijs-schema'
import { GuestKeySet, V8_HASHED_LENGTH, guestKeyWork } from './guest-key-map'
import { JsonMeasure, JSON_TOO_DEEP, defineAtom, storeOf } from './runtime'

const L = V8_HASHED_LENGTH
const base = 'k'.repeat(L + 600)

describe('GuestKeySet behaves as a Set, losslessly', () => {
  const obj = {}
  const members: unknown[] = [
    'a',
    '',
    0,
    -0,
    NaN,
    1,
    obj,
    'x'.repeat(L),
    'x'.repeat(L + 1),
    'x'.repeat(2 * L),
    'x'.repeat(2 * L + 1),
    'x'.repeat(2 * L) + 'y', // a member that extends another past a chunk boundary
    base + '\uD800', // re-review 8: three that UTF-8 maps to the same bytes
    base + '\uDC00',
    base + '�',
    'q' + base, // differs in the first chunk only
    base + 'q', // differs in the last chunk only
  ]
  it('a differential against Set: add, has, delete, size, with surrogates and U+FFFD', () => {
    const ours = new GuestKeySet<unknown>()
    const native = new Set<unknown>()
    const probes = [...members, base + '\uD801', 'x'.repeat(2 * L - 1)]
    const check = () => {
      expect(ours.size).toBe(native.size)
      for (const p of probes)
        expect([p, ours.has(p)]).toEqual([p, native.has(p)])
    }
    for (const m of members) {
      ours.add(m)
      native.add(m)
      check()
    }
    // the same content as another string object is the same member
    ours.add((base + '\uD800').slice(0))
    native.add((base + '\uD800').slice(0))
    check()
    for (const m of [base + '�', 'x'.repeat(2 * L), 'a', 'absent']) {
      expect(ours.delete(m)).toBe(native.delete(m))
      check()
    }
    // the member that extended a deleted one survives its pruning
    expect(ours.has('x'.repeat(2 * L) + 'y')).toBe(true)
    ours.clear()
    expect(ours.size).toBe(0)
  })
  it('a long key costs its length; a short one nothing', () => {
    expect(guestKeyWork('short')).toBe(0)
    expect(guestKeyWork(1)).toBe(0)
    expect(guestKeyWork(base)).toBe(7 * base.length) // ~20 ns a character hashed
  })
  it('a guest Set keeps two long strings that UTF-8 would merge apart', async () => {
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      transpile(`function f() {
  const b = 'k'.repeat(${L + 600})
  const a = b + '\\uD800'
  const c = b + '\\uFFFD'
  const s = Set([a, c])
  s.add(a)
  return { size: s.size, a: s.has(a), c: s.has(c) }
}`).ast,
      {},
      { fuel: 1e5 }
    )
    expect(r.error?.message).toBeUndefined()
    expect(r.result).toEqual({ size: 2, a: true, c: true })
  })
})

describe('a NAME past V8 hashing length ends the run where it enters (re-review 8)', () => {
  const longKey = `'n'.repeat(${L + 1})`
  const run = (body: string, capabilities: any = {}) =>
    new AgentVM({}, { coreAtoms: 'all' }).run(
      transpile(`function f() {
  ${body}
  return { ok: 1 }
}`).ast,
      {},
      { fuel: 1e5, capabilities }
    )
  const hostStore = () => {
    const seen: string[] = []
    return {
      seen,
      store: {
        get: async (k: string) => (seen.push(k), undefined),
        set: async (k: string) => {
          seen.push(k)
        },
      },
    }
  }
  for (const [name, body] of [
    ['storeSet', `storeSet({ key: ${longKey}, value: 1 })`],
    ['storeGet', `const v = storeGet({ key: ${longKey} })`],
    ['memoize', `const v = memoize({ key: ${longKey}, steps: [] })`],
    ['cache', `const v = cache({ key: ${longKey}, steps: [] })`],
  ])
    it(`${name}: refused, and a host store never sees it`, async () => {
      const { seen, store } = hostStore()
      const r = await run(
        `try { ${body} } catch (e) { return { caught: 1 } }`,
        { store }
      )
      expect(String(r.error?.message)).toMatch(/a key is a name/)
      expect(seen.filter((k) => k.length > L)).toEqual([])
    })
  it('a name at exactly V8 hashing length is a name', async () => {
    const { seen, store } = hostStore()
    const r = await run(`storeSet({ key: 'n'.repeat(${L}), value: 1 })`, {
      store,
    })
    expect(r.error?.message).toBeUndefined()
    expect(seen[0].length).toBe(L)
  })
  it('a battery collection name: refused at the store funnel', async () => {
    const { batteryAtoms } = await import('../batteries/atoms')
    const { getStoreCapability } = await import('../batteries/store')
    const r = await new AgentVM(batteryAtoms, { coreAtoms: 'all' }).run(
      transpile(`function f() {
  storeCreateCollection({ collection: ${longKey}, dimension: 3 })
  return { ok: 1 }
}`).ast,
      {},
      { fuel: 1e5, capabilities: { store: getStoreCapability() } }
    )
    expect(String(r.error?.message)).toMatch(/a key is a name/)
  })
  // v1-only data atoms, hand-built (the transpiler emits methodCall for these in v2)
  it('omit and template (v1 ASTs): a long key or placeholder name', async () => {
    const long = 'n'.repeat(L + 1)
    for (const step of [
      { op: 'omit', obj: { a: 1 }, keys: [long], result: 'x' },
      { op: 'template', tmpl: `{{${long}}}`, vars: {}, result: 'x' },
    ]) {
      const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
        { op: 'seq', steps: [step] } as any,
        {},
        { fuel: 1e5 }
      )
      expect([step.op, String(r.error?.message)]).toEqual([
        step.op,
        expect.stringMatching(/a key is a name/),
      ])
    }
  })
})

describe('depth counts a shared subtree where it is reached (re-review 8, M-C)', () => {
  const chain = (n: number, leaf: unknown = 'end') => {
    let c: unknown = leaf
    for (let i = 0; i < n; i++) c = [c]
    return c
  }
  it('JsonMeasure: a 1,500-level subtree reused under 1,500 more levels is too deep', () => {
    const c = chain(1500)
    expect(new JsonMeasure().measure([c, chain(1500, c)])).toBe(JSON_TOO_DEEP)
    expect(new JsonMeasure().measure([c, c])).not.toBe(JSON_TOO_DEEP)
  })
  it('the result door refuses it', async () => {
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      transpile(`function f() {
  let c = []
  let i = 0
  while (i < 1500) { c = [c]; i = i + 1 }
  let w = c
  let j = 0
  while (j < 1500) { w = [w]; j = j + 1 }
  return { r: [c, w] }
}`).ast,
      {},
      { fuel: 1e6 }
    )
    expect(String(r.error?.message)).toMatch(/nests deeper/)
  }, 60_000) // building a deep chain re-measures it per bind: charged, and slow under load
})

describe('under Node, against dist/, fuel tracks time at every long-key site', () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  /** n distinct strings of length L, then `body`. */
  const program = (n: number, body: string) => `function f(L) {
  const base = 'x'.repeat(L - 5)
  const a = []
  let i = 0
  while (i < ${n}) { a.push(base + (10000 + i)); i = i + 1 }
  ${body}
  return { n: a.length }
}`
  const CASES: Record<string, string> = {
    'a guest Set built from them': program(
      2000,
      `let j = 0
  while (j < 3) { const s = Set(a); j = j + 1 }`
    ),
    'Set has, add and remove': program(
      2000,
      `const s = Set(a)
  let k = 0
  while (k < 2000) { const h = s.has(a[k]); s.remove(a[k]); s.add(a[k]); k = k + 1 }`
    ),
    'Set intersection and diff': program(
      2000,
      `const s = Set(a)
  const x = s.intersection(a)
  const y = s.diff(a)`
    ),
    // Until 0.15 this row was a regex's `$<name>` references, which were looked up in a Map
    // of group names (and so a long-key site). A string pattern has no groups: the VM's
    // template reads `$<…>` as text and keys nothing. The row stays, on the same template,
    // so that a name Map coming back here would show; the predicates' parser, which does
    // key names, has its own row (`src/lang/regex-string-methods.test.ts`).
    'replace with a template of long $<name> texts': program(
      1500,
      `const names = a.map((s) => '$<' + s + '>')
  const repl = names.join('')
  const out = 'x'.replace('x', repl)`
    ),
    'returned through the result door': program(1500, `const r = a`).replace(
      'return { n: a.length }',
      'return { a }'
    ),
  }
  let results: Record<string, any> = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const script = `
      const { transpile } = await import(${JSON.stringify(lang)})
      const { AgentVM } = await import(${JSON.stringify(dist)})
      const cases = ${JSON.stringify(CASES)}
      const out = {}
      for (const [name, src] of Object.entries(cases)) {
        const ast = transpile(src).ast
        const run = async (L) => {
          const t = performance.now()
          const r = await new AgentVM({}, { coreAtoms: 'all' }).run(ast, { L }, { fuel: 1e7, maxHeapBytes: 1024 * 1024 * 1024, timeoutMs: 120000 })
          return { ms: performance.now() - t, fuel: r.fuelUsed, error: r.error?.message }
        }
        await run(16000) // warm
        // 16,384 is the shortest string V8 hashes by length (V8_HASHED_LENGTH + 1): pins the threshold
        out[name] = { short: await run(16000), long: await run(16384) }
      }
      console.log(JSON.stringify(out))
    `
    const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 300_000,
      killSignal: 'SIGKILL',
    })
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    if (line.startsWith('{')) results = JSON.parse(line)
    else failure = err.slice(0, 800)
  }, 600_000)
  for (const name of Object.keys(CASES))
    it(name, () => {
      if (!existsSync(dist)) {
        // dist/ is built before the tests in CI; a skip there would read as a pass
        expect(process.env.CI).toBeUndefined()
        return
      }
      expect(failure).toBe('')
      const { short, long } = results[name]
      expect(short.error).toBeUndefined()
      expect(long.error).toBeUndefined()
      const perFuel = (x: any) => x.ms / x.fuel
      // a native collision chain ran 1 to 3 ms per fuel (10 to 345 times the control). Within 5x
      // of the control, or under 150 µs per fuel: pricing is an upper bound, so a control whose
      // compares the engine answers by hash can run far below its price (re-review 9)
      const ok =
        perFuel(long) < 5 * perFuel(short) || perFuel(long) * 1000 < 150
      expect({ name, usPerFuel: perFuel(long) * 1000, ok }).toMatchObject({
        ok: true,
      })
    })
})

describe('a removed long member is not kept alive (re-review 9, B1)', () => {
  it('under Node against dist/: 20 removed 8M-character members leave nothing held', async () => {
    const root = join(import.meta.dir, '..', '..')
    const dist = join(root, 'dist', 'tjs-vm-ast.js')
    const lang = join(root, 'dist', 'tjs-lang.js')
    if (!existsSync(dist)) {
      expect(process.env.CI).toBeUndefined()
      return
    }
    // each round: a distinct 16,383-character prefix p, big = p + 8M characters, then add(big),
    // add(p + 'y') (shares big's first chunk), remove(big). The probe store measures the heap
    // after gc while the Set is still live.
    const src = `function f() {
  const s = Set([])
  let big = ''
  let i = 0
  while (i < 20) {
    const p = 'p'.repeat(16378) + (10000 + i)
    big = p + 'x'.repeat(8000000)
    s.add(big)
    s.add(p + 'y')
    s.remove(big)
    i = i + 1
  }
  big = ''
  storeSet({ key: 'probe', value: s.size })
  return { n: s.size }
}`
    const script = `
      const { transpile } = await import(${JSON.stringify(lang)})
      const { AgentVM } = await import(${JSON.stringify(dist)})
      let held = -1
      const store = {
        get: async () => undefined,
        set: async () => { globalThis.gc(); held = process.memoryUsage().heapUsed },
      }
      globalThis.gc()
      const before = process.memoryUsage().heapUsed
      const r = await new AgentVM({}, { coreAtoms: 'all' }).run(transpile(${JSON.stringify(
        src
      )}).ast, {}, {
        fuel: 1e7, timeoutMs: 120000, capabilities: { store },
      })
      console.log(JSON.stringify({ error: r.error?.message, result: r.result, heldMB: (held - before) / 1e6 }))
    `
    const proc = Bun.spawn(
      ['node', '--expose-gc', '--input-type=module', '-e', script],
      {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 180_000,
        killSignal: 'SIGKILL',
      }
    )
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    expect(line.startsWith('{') ? '' : err.slice(0, 500)).toBe('')
    const r = JSON.parse(line)
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ n: 20 })
    // the 20 survivors are ~330 KB; the trie kept every 8 MB member (168 MB at re-review 9)
    expect(r.heldMB).toBeLessThan(16)
  }, 240_000)
})

describe("storeOf is the host store; the VM's own atoms check guest names (re-review 9, M1)", () => {
  it('a custom atom calls a method the VM never uses, on the very store the host passed', async () => {
    const removed: string[] = []
    const store = {
      get: async () => undefined,
      set: async () => {},
      delete: async (k: string) => (removed.push(k), true),
    }
    const storeDelete = defineAtom(
      'storeDelete',
      schema.object({ key: schema.string }),
      schema.any,
      async ({ key }: { key: string }, ctx: any) => {
        const st: any = storeOf(ctx)
        return { same: st === store, deleted: await st.delete(key) }
      }
    )
    const r = await new AgentVM({ storeDelete }, { coreAtoms: 'all' }).run(
      transpile(`function f() {
  const r = storeDelete({ key: 'k' })
  return r
}`).ast,
      {},
      { fuel: 1e4, capabilities: { store } }
    )
    expect(r.error?.message).toBeUndefined()
    expect(r.result).toEqual({ same: true, deleted: true })
    expect(removed).toEqual(['k'])
  })
  it('a 16,384-character name is refused through every store method the VM calls', async () => {
    const { batteryAtoms } = await import('../batteries/atoms')
    const seen: Array<[string, number]> = []
    const note = (m: string) => async (x: any) => {
      const name =
        typeof x === 'string' ? x : x?.collection ?? x?.predicate?.canonical
      seen.push([m, String(name ?? '').length])
      return m === 'get' ? undefined : []
    }
    const store: any = {}
    for (const m of [
      'get',
      'set',
      'createCollection',
      'vectorAdd',
      'vectorSearch',
      'queryPredicate',
    ])
      store[m] = note(m)
    const long = `'n'.repeat(${L + 1})`
    const calls = [
      `storeGet({ key: ${long} })`,
      `storeSet({ key: ${long}, value: 1 })`,
      `storeCreateCollection({ collection: ${long}, dimension: 3 })`,
      `storeVectorAdd({ collection: ${long}, doc: { embedding: [1, 2, 3] } })`,
      `storeSearch({ collection: ${long}, queryVector: [1, 2, 3] })`,
      `storeVectorSearch({ collection: ${long}, vector: [1, 2, 3] })`,
      `storeQueryWhere({ collection: ${long}, predicate: { key: 'k', canonical: 'c', ast: {}, entry: 'e' } })`,
      `storeQueryWhere({ collection: 'c', predicate: { key: 'k', canonical: ${long}, ast: {}, entry: 'e' } })`,
    ]
    for (const call of calls) {
      const r = await new AgentVM(batteryAtoms, { coreAtoms: 'all' }).run(
        transpile(`function f() {
  const v = ${call}
  return { ok: 1 }
}`).ast,
        {},
        { fuel: 1e5, capabilities: { store } }
      )
      expect([call.slice(0, 22), String(r.error?.message)]).toEqual([
        call.slice(0, 22),
        expect.stringMatching(/a key is a name/),
      ])
    }
    expect(seen.filter(([, n]) => n > L)).toEqual([])
  })
  it('a cache key is a name with its prefix: 16,377 characters is the longest', async () => {
    const seen: number[] = []
    const store = {
      get: async (k: string) => (seen.push(k.length), undefined),
      set: async () => {},
    }
    const run = (n: number) =>
      new AgentVM({}, { coreAtoms: 'all' }).run(
        transpile(`function f() {
  const v = cache({ key: 'n'.repeat(${n}), steps: [] })
  return { ok: 1 }
}`).ast,
        {},
        { fuel: 1e5, capabilities: { store } }
      )
    expect((await run(L - 6)).error?.message).toBeUndefined()
    const over = await run(L - 5)
    expect(String(over.error?.message)).toMatch(/'cache'.*"cache:" prefix/)
    expect(seen).toEqual([L])
  })
})

describe("a guest Set's index is charged (re-review 10, M2)", () => {
  it('under Node against dist/: empty Sets are refused before the heap passes twice the ceiling', async () => {
    const root = join(import.meta.dir, '..', '..')
    const dist = join(root, 'dist', 'tjs-vm-ast.js')
    const lang = join(root, 'dist', 'tjs-lang.js')
    if (!existsSync(dist)) {
      expect(process.env.CI).toBeUndefined()
      return
    }
    // every 5,000 Sets the probe store measures the heap after gc, while they are all live
    const src = `function f() {
  const xs = []
  let i = 0
  while (i < 2000000) {
    xs.push(Set([]))
    i = i + 1
    if (i % 5000 == 0) { storeSet({ key: 'probe', value: i }) }
  }
  return { n: xs.length }
}`
    const script = `
      const { transpile } = await import(${JSON.stringify(lang)})
      const { AgentVM } = await import(${JSON.stringify(dist)})
      let peak = 0, probes = 0
      globalThis.gc()
      const before = process.memoryUsage().heapUsed
      const store = {
        get: async () => undefined,
        set: async () => { globalThis.gc(); probes++; peak = Math.max(peak, process.memoryUsage().heapUsed - before) },
      }
      const r = await new AgentVM({}, { coreAtoms: 'all' }).run(transpile(${JSON.stringify(
        src
      )}).ast, {}, {
        fuel: 1e8, maxHeapBytes: 8 * 1024 * 1024, timeoutMs: 120000, capabilities: { store },
      })
      console.log(JSON.stringify({ error: r.error?.message, probes, peakMB: peak / 1e6 }))
    `
    const proc = Bun.spawn(
      ['node', '--expose-gc', '--input-type=module', '-e', script],
      {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 180_000,
        killSignal: 'SIGKILL',
      }
    )
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    expect(line.startsWith('{') ? '' : err.slice(0, 500)).toBe('')
    const r = JSON.parse(line)
    expect(String(r.error)).toMatch(/Heap limit exceeded/)
    expect(r.probes).toBeGreaterThan(0)
    // charged 24 bytes for ~450 held, the same run held 144.7 MB under 8 MB (re-review 10)
    expect(r.peakMB).toBeLessThan(2 * 8.4)
  }, 240_000)
})

describe("the VM's own atoms reach a store only through guestStoreOf (re-review 10, m2)", () => {
  // The battery atoms are host atoms since 0.15, written on the public surface: they read the
  // store with `storeOf`, as a host's atoms do, and check the names themselves. So the rule has
  // two halves: in src/vm nothing calls `storeOf` outside the funnel; in the battery atoms every
  // call of a store method takes its collection name through `collectionName`, the battery's
  // own check (the same limit, and it ends the run: `src/batteries/atoms.test.ts`).
  const BATTERY_ATOMS = 'src/batteries/atoms.ts'
  it('no call of storeOf in src/vm or src/batteries outside guestStoreOf and the battery atoms (parsed)', async () => {
    const ts = (await import('typescript')).default
    const { readFileSync, readdirSync } = await import('fs')
    const root = join(import.meta.dir, '..', '..')
    const files = ['src/vm', 'src/batteries'].flatMap((dir) =>
      (readdirSync(join(root, dir), { recursive: true }) as string[])
        .filter(
          (f) =>
            f.endsWith('.ts') &&
            !f.endsWith('.d.ts') &&
            !/\.(test|probe|bench)\.ts$/.test(f) &&
            !f.includes('ast-fixtures')
        )
        .map((f) => `${dir}/${f}`)
    )
    expect(files).toContain(BATTERY_ATOMS)
    const offenders: string[] = []
    let funnelSeen = false
    for (const file of files) {
      if (file === BATTERY_ATOMS) continue // held by the next row
      const sf = ts.createSourceFile(
        file,
        readFileSync(join(root, file), 'utf8'),
        ts.ScriptTarget.Latest,
        true
      )
      const visit = (n: any, inFunnel: boolean) => {
        const funnel =
          inFunnel ||
          (ts.isFunctionDeclaration(n) && n.name?.text === 'guestStoreOf')
        if (funnel && !inFunnel) funnelSeen = true
        if (
          ts.isCallExpression(n) &&
          n.expression.getText(sf) === 'storeOf' &&
          !funnel
        )
          offenders.push(
            `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`
          )
        ts.forEachChild(n, (c: any) => visit(c, funnel))
      }
      visit(sf, false)
    }
    expect(funnelSeen).toBe(true) // apparatus: the scan found the funnel itself
    expect(offenders).toEqual([])
  })

  it('the battery atoms hand a store no collection name they have not checked (parsed)', async () => {
    const ts = (await import('typescript')).default
    const { readFileSync } = await import('fs')
    const root = join(import.meta.dir, '..', '..')
    const sf = ts.createSourceFile(
      BATTERY_ATOMS,
      readFileSync(join(root, BATTERY_ATOMS), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    // every value read from `storeOf(…)` is bound to a name; every call of a method on such a
    // name passes `collectionName(…)` first; and the store goes nowhere else
    const stores = new Set<string>()
    const unbound: number[] = []
    const lineOf = (n: any) =>
      sf.getLineAndCharacterOfPosition(n.getStart()).line + 1
    const strip = (n: any): any =>
      ts.isAsExpression(n) || ts.isParenthesizedExpression(n)
        ? strip(n.expression)
        : n
    const find = (n: any) => {
      if (ts.isCallExpression(n) && n.expression.getText(sf) === 'storeOf') {
        let up = n.parent
        while (ts.isAsExpression(up) || ts.isParenthesizedExpression(up))
          up = up.parent
        if (ts.isVariableDeclaration(up) && ts.isIdentifier(up.name))
          stores.add(up.name.text)
        else unbound.push(lineOf(n))
      }
      ts.forEachChild(n, find)
    }
    find(sf)
    expect(unbound).toEqual([])
    expect([...stores]).toEqual(['storeCap'])
    const calls: string[] = []
    const unchecked: string[] = []
    const escapes: number[] = []
    const visit = (n: any) => {
      if (ts.isIdentifier(n) && stores.has(n.text)) {
        const up = n.parent
        const declared = ts.isVariableDeclaration(up) && up.name === n
        // `storeCap?.method` (the presence check) or `storeCap.method(…)`
        const member = ts.isPropertyAccessExpression(up) && up.expression === n
        if (!declared && !member) escapes.push(lineOf(n))
        if (
          member &&
          ts.isCallExpression(up.parent) &&
          up.parent.expression === up
        ) {
          const method = up.name.text
          calls.push(method)
          const first = strip(up.parent.arguments[0])
          if (
            !first ||
            !ts.isCallExpression(first) ||
            first.expression.getText(sf) !== 'collectionName'
          )
            unchecked.push(`${method}:${lineOf(up.parent)}`)
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
    expect(calls.sort()).toEqual([
      'createCollection',
      'vectorAdd',
      'vectorSearch',
    ])
    expect(unchecked).toEqual([])
    expect(escapes).toEqual([])
  })
})
