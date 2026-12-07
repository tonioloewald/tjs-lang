/**
 * Native collections keyed by values a guest chose, safe from V8's long-string hashing (0.14.5
 * re-review 7, M4).
 *
 * V8 hashes a string longer than V8_HASHED_LENGTH characters by its LENGTH alone
 * (String::kMaxHashCalcLength), so equal-length long strings all land in one chain of a native
 * Map or Set, and every lookup compares their contents: n keys of length L cost n x L per
 * operation, which no budget priced. Measured on Node 22 (the hosted runtime): 1,500 keys of
 * 16,400 characters take ~860 ms in a Map against ~29 ms at 16,000; Bun's JavaScriptCore is
 * unaffected. A guest Set of such strings ran at ~90x the wall time per fuel.
 *
 * So a long string is never a native key here: it is keyed by its SHA-256 (`sha256Hex`, linear,
 * collision-resistant, no seed), in a map of its own so it cannot meet a short key. Hashing costs
 * ~11 ns a character (Node and Bun), so callers charge `guestKeyWork(key)` units through the
 * method table or `chargeKeyWork` before the operation. Every other key (short strings, numbers,
 * objects) is a native key, with native SameValueZero semantics.
 *
 * Every native Map and Set in src/vm and src/batteries is listed in `native-collections.test.ts`
 * with why its keys are not long guest strings, or it is one of these.
 *
 * What this cannot reach: V8 interns every PROPERTY KEY in one process-wide string table, with the
 * same length-only hash, so a long string used as an object key (a guest's `o[k]`, a variable
 * name, a key `JSON.parse` reads) meets the same chain there. That is recorded in ASSUMPTIONS.md.
 */
import { sha256Hex } from '../sha256'

/** V8 hashes a string longer than this by its length alone. */
export const V8_HASHED_LENGTH = 16383

/** Work units (STRING_FUEL_PER_CHAR each) per character hashed: SHA-256 runs ~3x a plain scan. */
const HASH_UNITS_PER_CHAR = 5

const isLong = (k: unknown): k is string =>
  typeof k === 'string' && k.length > V8_HASHED_LENGTH

/** The work, in units, of one operation on `key`: none unless it is a long string. */
export const guestKeyWork = (key: unknown): number =>
  isLong(key) ? key.length * HASH_UNITS_PER_CHAR : 0

/** The work of one operation on each of `keys`. O(keys). */
export function guestKeysWork(keys: readonly unknown[]): number {
  let work = 0
  for (const k of keys) work += guestKeyWork(k)
  return work
}

/** A Map whose keys a guest chose. Insertion order is kept within short and within long keys. */
export class GuestKeyMap<K, V> {
  // plain fields, so the heap walk (own data properties) counts both maps
  private short = new Map<K, V>()
  private long = new Map<string, [K, V]>()

  get size(): number {
    return this.short.size + this.long.size
  }

  has(key: K): boolean {
    if (!isLong(key)) return this.short.has(key)
    const hit = this.long.get(sha256Hex(key))
    return hit !== undefined && hit[0] === key
  }

  get(key: K): V | undefined {
    if (!isLong(key)) return this.short.get(key)
    const hit = this.long.get(sha256Hex(key))
    return hit !== undefined && hit[0] === key ? hit[1] : undefined
  }

  set(key: K, value: V): this {
    if (!isLong(key)) this.short.set(key, value)
    else this.long.set(sha256Hex(key), [key, value])
    return this
  }

  delete(key: K): boolean {
    if (!isLong(key)) return this.short.delete(key)
    return this.long.delete(sha256Hex(key))
  }

  clear(): void {
    this.short.clear()
    this.long.clear()
  }

  *values(): IterableIterator<V> {
    yield* this.short.values()
    for (const [, v] of this.long.values()) yield v
  }

  *entries(): IterableIterator<[K, V]> {
    yield* this.short.entries()
    yield* this.long.values()
  }

  [Symbol.iterator](): IterableIterator<[K, V]> {
    return this.entries()
  }
}

/** A Set whose members a guest chose (the guest Set's membership index). */
export class GuestKeySet<K> {
  private map = new GuestKeyMap<K, true>()

  constructor(items?: Iterable<K>) {
    if (items) for (const x of items) this.map.set(x, true)
  }

  get size(): number {
    return this.map.size
  }
  has(item: K): boolean {
    return this.map.has(item)
  }
  add(item: K): this {
    this.map.set(item, true)
    return this
  }
  delete(item: K): boolean {
    return this.map.delete(item)
  }
  clear(): void {
    this.map.clear()
  }
}
