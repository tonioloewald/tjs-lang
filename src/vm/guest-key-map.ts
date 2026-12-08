/**
 * A Set whose members a guest chose, safe from V8's long-string hashing (0.14.5 re-reviews 7 to 9).
 *
 * V8 hashes a string longer than V8_HASHED_LENGTH characters by its LENGTH alone
 * (String::kMaxHashCalcLength), so equal-length long strings all land in one chain of a native
 * Map or Set, and every lookup compares their contents: n members of length L cost n x L per
 * operation, which no budget priced. Measured on Node 22 (the hosted runtime): 1,500 keys of
 * 16,400 characters take ~860 ms in a Map against ~29 ms at 16,000. Bun is unaffected.
 *
 * So a long member is never a native key: it is keyed by `sha256Utf16Hex`, a SHA-256 over its
 * UTF-16 code units. The index for long members must meet four rules, one per review that found
 * it broken:
 *   - LOSSLESS over the string itself (re-review 8: a SHA-256 over TextEncoder's UTF-8 mapped every
 *     lone surrogate and U+FFFD to the same bytes, so distinct members shared a key);
 *   - no allocation proportional to the key (re-review 8: the UTF-8 and padded copies were 6 bytes
 *     a character, uncharged): the hash streams the code units through one fixed block;
 *   - nothing retained after delete (re-review 9: a trie keyed by SLICES kept a removed member
 *     alive through a node another member used, outside the heap measure): an entry is a fresh
 *     64-character digest and the member itself, which the Set's own array holds while it is a
 *     member, and delete removes both;
 *   - what it holds is charged: each long member's entry is `LONG_ENTRY_BYTES` in the heap walk.
 * Hashing costs ~20 ns a character on Node and Bun, priced at `HASH_UNITS_PER_CHAR` units
 * (STRING_FUEL_PER_CHAR each) through the method table.
 *
 * Only DATA needs this (the guest Set's members, its intersection and diff). A NAME a guest uses
 * as a key (a store key, a collection name, a memoize or cache key, a template placeholder) is
 * refused past V8_HASHED_LENGTH where it enters (`admitName` in runtime.ts), so those stay native.
 * Every native Map and Set in src/vm and src/batteries is listed in `native-collections.test.ts`.
 */
import { sha256Utf16Hex } from '../sha256'

/** V8 hashes a string longer than this by its length alone. */
export const V8_HASHED_LENGTH = 16383

/** Units a character hashed costs: ~20 ns each, against ~3.4 ns a unit at the fuel's pace. */
const HASH_UNITS_PER_CHAR = 7

/** What a long member's index entry holds beyond the member: a map entry and its digest. */
export const LONG_ENTRY_BYTES = 256

/**
 * What a guest Set's index holds, which the heap walk cannot see (re-review 10, M2: it charged 24
 * bytes, and every Set carried ~450). Measured with the lazy Set and Map below: an empty Set's
 * index (this object and its WeakMap entry) ~71 bytes on Node, and each member's entry ~20 bytes on
 * Node and ~54 on Bun, so the larger, with margin.
 */
export const SET_INDEX_BYTES = 128
export const SET_MEMBER_BYTES = 64

export const isLongKey = (k: unknown): k is string =>
  typeof k === 'string' && k.length > V8_HASHED_LENGTH

/** The work, in units, of one index operation on `key`: hashing it, if it is long. */
export const guestKeyWork = (key: unknown): number =>
  isLongKey(key) ? key.length * HASH_UNITS_PER_CHAR : 0

/** The work of one operation on each of `keys`. O(keys). */
export function guestKeysWork(keys: readonly unknown[]): number {
  let work = 0
  for (const k of keys) work += guestKeyWork(k)
  return work
}

/** A Set whose members a guest chose: native for everything but long strings (see above). Its
 * native Set and Map are created when first needed, so an empty guest Set holds only this object
 * (re-review 10, M2: every guest Set carried ~400 bytes the heap walk never saw). */
export class GuestKeySet<K> {
  // plain fields, so a heap walk (own data properties) can see them
  private short: Set<K> | undefined
  private long: Map<string, string> | undefined

  constructor(items?: Iterable<K>) {
    if (items) for (const x of items) this.add(x)
  }

  get size(): number {
    return (this.short?.size ?? 0) + (this.long?.size ?? 0)
  }

  has(item: K): boolean {
    if (!isLongKey(item)) return this.short?.has(item) ?? false
    return this.long?.get(sha256Utf16Hex(item)) === item
  }

  add(item: K): this {
    if (!isLongKey(item)) (this.short ??= new Set()).add(item)
    else (this.long ??= new Map()).set(sha256Utf16Hex(item), item)
    return this
  }

  delete(item: K): boolean {
    if (!isLongKey(item)) return this.short?.delete(item) ?? false
    if (!this.long) return false
    const key = sha256Utf16Hex(item)
    if (this.long.get(key) !== item) return false
    return this.long.delete(key)
  }

  clear(): void {
    this.short = undefined
    this.long = undefined
  }
}
