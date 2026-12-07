/**
 * No native collection is keyed by a long guest string (0.14.5 re-reviews 7 and 8, M4).
 *
 * V8 hashes a string over 16,383 characters by its length alone, so equal-length long strings
 * share one chain in a native Map or Set and each lookup compares contents. Bun does not, so a row
 * run only on Bun cannot see the hazard. Two remedies, and rows for both:
 *   - NAMES (store keys, collection names, memoize and cache keys, template placeholders, `omit`
 *     keys) are refused past V8's hashing length where they enter (`admitName`);
 *   - DATA (guest Set members) goes in `GuestKeySet`, a trie of chunks short enough for the
 *     engine to hash by content. Re-review 8's blocker was the first version's SHA-256 over UTF-8,
 *     which mapped lone surrogates and U+FFFD to the same key: the differential below has them.
 * The Node rows run the shipped bundle in ONE node process and compare time per fuel at 16,400
 * characters against 16,000, with enough keys that a collision chain (cost ~ n^2) cannot hide.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import { GuestKeySet, V8_HASHED_LENGTH, guestKeyWork } from './guest-key-map'
import { JsonMeasure, JSON_TOO_DEEP } from './runtime'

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
    expect(guestKeyWork(base)).toBe(base.length)
  })
  it('a guest Set keeps two long strings that UTF-8 would merge apart', async () => {
    const r = await new AgentVM().run(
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
    new AgentVM().run(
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
    const { batteryAtoms } = await import('./atoms')
    const { getStoreCapability } = await import('../batteries/store')
    const r = await new AgentVM(batteryAtoms).run(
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
      const r = await new AgentVM().run(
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
  it('JsonMeasure: a 6,000-level subtree reused under 6,000 more levels is too deep', () => {
    const c = chain(6000)
    expect(new JsonMeasure().measure([c, chain(6000, c)])).toBe(JSON_TOO_DEEP)
    expect(new JsonMeasure().measure([c, c])).not.toBe(JSON_TOO_DEEP)
  })
  it('the result door refuses it', async () => {
    const r = await new AgentVM().run(
      transpile(`function f() {
  let c = []
  let i = 0
  while (i < 6000) { c = [c]; i = i + 1 }
  let w = c
  let j = 0
  while (j < 6000) { w = [w]; j = j + 1 }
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
    'replace with $<name> references to no group': program(
      1500,
      `const names = a.map((s) => '$<' + s + '>')
  const repl = names.join('')
  const out = 'x'.replace(/(?<g>x)/, repl)`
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
          const r = await new AgentVM().run(ast, { L }, { fuel: 1e7, maxHeapBytes: 1024 * 1024 * 1024, timeoutMs: 120000 })
          return { ms: performance.now() - t, fuel: r.fuelUsed, error: r.error?.message }
        }
        await run(16000) // warm
        out[name] = { short: await run(16000), long: await run(16400) }
      }
      console.log(JSON.stringify(out))
    `
    const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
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
      // a native collision chain made this 10 to 345 times; content hashing keeps it near 1
      expect(perFuel(long) / perFuel(short)).toBeLessThan(5)
    })
})
