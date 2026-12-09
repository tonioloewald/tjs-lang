/**
 * The keystone, end to end: a canonical verified predicate as *pushdown payload*
 * and *cache key* at the same time.
 *
 * This is the payoff for canonicalization. One object, produced once at author time,
 * is simultaneously:
 *   - the filter the store evaluates at the data (rows never cross the wire),
 *   - the cache key that identifies that query (stable across reformatting),
 *   - safe to ship, because it was verified pure before it was given an identity.
 *
 * The architectural constraint worth preserving: **the VM never parses the predicate.**
 * It forwards it as data. That's what keeps the acorn-dependent canonicalizer out of the
 * lean `tjs-lang/vm` bundle, and it's why the same payload works for a remote store.
 */
import { describe, it, expect } from 'bun:test'
import { AgentVM } from '../vm'
import { transpile } from '../lang/core'
import { canonicalizePredicate } from '../lang/predicate-canonical'

const VM = new AgentVM({}, { coreAtoms: 'all' })

const ADULT = `function isAdult(p) { return p.age >= 18 }`
const ADULT_21 = `function isAdult(p) { return p.age >= 21 }`
const EVERYONE = `function isAnyone(p) { return p.age >= 0 }`
const TABLES: Record<string, Array<{ name: string; age: number }>> = {
  users: [
    { name: 'ada', age: 36 },
    { name: 'kid', age: 9 },
    { name: 'bob', age: 18 },
  ],
  admins: [{ name: 'root', age: 50 }],
}

/**
 * A store that understands predicates — written the way a store has to be, because what
 * `queryPredicate` receives is GUEST DATA (0.14.1 review M5). It used to cache on the
 * `predicate.key` it was handed, and that is the design these rules replace:
 *
 *   - It evaluates only predicates it RECOGNIZES by their `canonical` text: a registry the host
 *     builds with `canonicalizePredicate` from source it wrote. It never compiles or interprets
 *     the `ast` (or the `canonical`) it was sent as code, because nothing verified them.
 *   - It derives its cache key from `canonical`, never from the `key` the guest supplied, and the
 *     key covers everything that decides the result (the collection and the limit too).
 *     `canonical` itself is used here; a key recomputed from it (`predicateKey`, SHA-256 since
 *     0.14.2, #4622) would do as well. Until 0.14.2 that key was a 32-bit FNV-1a, which an
 *     offline search could collide.
 */
function makeStore() {
  const known = new Map<string, (row: { age: number }) => boolean>([
    [canonicalizePredicate(ADULT).canonical, (r) => r.age >= 18],
    [canonicalizePredicate(ADULT_21).canonical, (r) => r.age >= 21],
    [canonicalizePredicate(EVERYONE).canonical, (r) => r.age >= 0],
  ])
  const cache = new Map<string, any[]>()
  const stats = { evaluated: 0, cacheHits: 0, rowsScanned: 0 }
  return {
    stats,
    cache,
    get: async () => undefined,
    set: async () => {},
    queryPredicate: async ({ collection, predicate, limit }: any) => {
      const canonical = predicate?.canonical
      const filter =
        typeof canonical === 'string' ? known.get(canonical) : undefined
      if (!filter)
        throw new Error('queryPredicate: not a predicate this store knows')
      const cacheKey = JSON.stringify([
        collection ?? null,
        limit ?? null,
        canonical,
      ])
      if (cache.has(cacheKey)) {
        stats.cacheHits++
        return cache.get(cacheKey)!
      }
      stats.evaluated++
      const rows = TABLES[collection] ?? []
      stats.rowsScanned += rows.length
      const out = rows.filter(filter).slice(0, limit ?? rows.length)
      cache.set(cacheKey, out)
      return out
    },
  }
}

// A v1 AST built by hand: the predicate object is host data placed in the program, which the
// transpiler cannot express as a literal (the forged-payload rows below use transpile()).
const agent = (predicate: unknown, collection = 'users') => ({
  op: 'seq',
  steps: [
    {
      op: 'storeQueryWhere',
      collection,
      predicate,
      result: 'rows',
    },
    { op: 'return', value: { rows: { $expr: 'ident', name: 'rows' } } },
  ],
})

describe('predicate pushdown: canonical predicate as payload AND cache key', () => {
  it('pushes the predicate to the store and returns filtered rows', async () => {
    const store = makeStore()
    const pred = canonicalizePredicate(ADULT)
    const res = await VM.run(
      agent(pred) as any,
      {},
      { capabilities: { store } }
    )

    expect(res.error).toBeUndefined()
    expect(res.result.rows.map((r: any) => r.name)).toEqual(['ada', 'bob'])
    expect(store.stats.evaluated).toBe(1)
  })

  it('a REFORMATTED predicate hits the same cache entry', async () => {
    const store = makeStore()
    const a = canonicalizePredicate(ADULT)
    const b = canonicalizePredicate(`
      // same rule, different spelling and parameter name
      function isAdult( person )   {
        return person.age  >=  18
      }`)

    await VM.run(agent(a) as any, {}, { capabilities: { store } })
    await VM.run(agent(b) as any, {}, { capabilities: { store } })

    // Without canonicalization the second run would miss and rescan — every
    // reformat would bust the cache. This is the concrete payoff.
    expect(store.stats.evaluated).toBe(1)
    expect(store.stats.cacheHits).toBe(1)
  })

  it('a semantically DIFFERENT predicate does not collide', async () => {
    const store = makeStore()
    await VM.run(
      agent(canonicalizePredicate(ADULT)) as any,
      {},
      {
        capabilities: { store },
      }
    )
    await VM.run(
      agent(
        canonicalizePredicate(`function isAdult(p) { return p.age >= 21 }`)
      ) as any,
      {},
      { capabilities: { store } }
    )
    // Two evaluations, no cache hit — a cache that collided here would serve the
    // wrong rows, which for an auth predicate is a data-exposure bug.
    expect(store.stats.evaluated).toBe(2)
    expect(store.stats.cacheHits).toBe(0)
  })

  it('fails loudly on a store that cannot evaluate predicates', async () => {
    // Degrading to an unfiltered read would silently return rows the caller meant
    // to exclude. Better to refuse and point at storeQuery + filter.
    const plain = { get: async () => undefined, set: async () => {} }
    const res = await VM.run(
      agent(canonicalizePredicate(ADULT)) as any,
      {},
      { capabilities: { store: plain } }
    )
    expect(res.error?.message).toMatch(/queryPredicate' missing/)
  })

  // The payload is GUEST DATA. `storeQueryWhere` checks only that `canonical` is a string and
  // forwards the object as the agent built it, so `key`, `ast` and `entry` can each be forged
  // independently of `canonical`. The reference store used to cache on the guest-supplied `key`
  // (0.14.1 review M5), which let a guest read another caller's cached rows by naming their key,
  // and overwrite them.
  const FORGER = transpile(`function forge({ key, canonical, ast, entry }) {
    let rows = storeQueryWhere({ collection: 'users', predicate: { key, canonical, ast, entry } })
    return { rows }
  }`).ast

  it("a guest that forges the victim's key gets none of the victim's rows", async () => {
    const store = makeStore()
    const victim = canonicalizePredicate(ADULT)
    const mine = await VM.run(
      agent(victim) as any,
      {},
      { capabilities: { store } }
    )
    expect(mine.result.rows.map((r: any) => r.name)).toEqual(['ada', 'bob'])

    const forged = await VM.run(
      FORGER,
      {
        key: victim.key,
        canonical: 'bogus',
        ast: { evil: true },
        entry: 'x',
      },
      { capabilities: { store } }
    )
    expect(forged.result?.rows ?? []).toEqual([])
    expect(store.stats.cacheHits).toBe(0)
  })

  it("a guest that forges the victim's key cannot poison the victim's entry", async () => {
    // The forger goes FIRST, with a real predicate (everyone) under the victim's key. A store that
    // cached on `key` filed everyone's rows where the victim would look.
    const store = makeStore()
    const victim = canonicalizePredicate(ADULT)
    const everyone = canonicalizePredicate(EVERYONE)
    await VM.run(
      FORGER,
      { ...everyone, key: victim.key },
      { capabilities: { store } }
    )
    const mine = await VM.run(
      agent(victim) as any,
      {},
      { capabilities: { store } }
    )
    expect(mine.result.rows.map((r: any) => r.name)).toEqual(['ada', 'bob'])
  })

  it('the cache key covers the collection and limit, not only the predicate', async () => {
    const store = makeStore()
    const pred = canonicalizePredicate(ADULT)
    await VM.run(agent(pred) as any, {}, { capabilities: { store } })
    const other = await VM.run(
      agent(pred, 'admins') as any,
      {},
      { capabilities: { store } }
    )
    expect(other.result.rows.map((r: any) => r.name)).toEqual(['root'])
    expect(store.stats.cacheHits).toBe(0)
  })

  it('rejects anything that is not a canonical verified predicate', async () => {
    // Raw source is NOT acceptable: it hasn't been verified pure, so it has no
    // business being treated as an identity or shipped to a store.
    const res = await VM.run(
      agent(ADULT) as any,
      {},
      {
        capabilities: { store: makeStore() },
      }
    )
    expect(res.error?.message).toMatch(/canonical verified predicate/)
  })
})
