/**
 * Native Maps and Sets keyed by what a guest chose, safe from what V8 hashes badly.
 *
 * V8 has three kinds of key whose hash anyone can predict: a LONG string (below), a string that
 * WRITES A NUMBER, and a NUMBER.
 *   - A string of up to ten digits is hashed by the number's low bits, so "65536", "131072",
 *     "196608"… share one chain: 16,000 of them take 270 ms to put in a Set on Node 22, against
 *     under 1 ms for others, and it grows with the square. They need not be hostile: a user's ids
 *     may well be multiples of 65,536.
 *   - A number is hashed by a fixed public function, so numbers that share a chain can be listed.
 * Bun is unaffected. An object finds its own keys well, but most ways to LIST them do not
 * (own-keys.ts). Any other string of at most V8_HASHED_LENGTH characters is hashed with a secret the
 * process picks.
 *
 * So neither kind is ever a native key. Each goes in a SECOND native collection, as text behind a
 * letter: a NAME through a `NameMap` or a `NameSet`, DATA through a `GuestKeySet`. No other key is
 * altered. Two designs were wrong before this one: keeping number text by its NUMBER trades one
 * predictable hash for the other, and a prefix on every key that starts with it makes a name of
 * V8_HASHED_LENGTH characters too long to hash.
 *
 * Long strings (0.14.5 re-reviews 7 to 9):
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
 * refused past V8_HASHED_LENGTH where it enters (`admitName` in runtime.ts), so those need no digest.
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

/** Is `k` one to ten digits? V8 hashes those that write an array index by their low bits. */
export function isNumberText(k: unknown): boolean {
  if (typeof k !== 'string' || k.length === 0 || k.length > 10) return false
  for (let i = 0; i < k.length; i++) {
    const c = k.charCodeAt(i)
    if (c < 48 || c > 57) return false
  }
  return true
}

/** What a member kept behind a letter holds beyond the ordinary entry: its own text. Measured at
 * 50 bytes a member on Node and 101 on Bun, entry included, so the larger, with margin. */
export const NUMBER_ENTRY_BYTES = 64

/** What one member's index entry holds, for the heap walk and the bounds. */
export const memberIndexBytes = (k: unknown): number =>
  SET_MEMBER_BYTES +
  (typeof k === 'number' || isNumberText(k)
    ? NUMBER_ENTRY_BYTES
    : isLongKey(k)
    ? LONG_ENTRY_BYTES
    : 0)

/** The same, for each of `items`. O(items). */
export function membersIndexBytes(items: readonly unknown[]): number {
  let bytes = 0
  for (const x of items) bytes += memberIndexBytes(x)
  return bytes
}

/**
 * A Map keyed by names a guest chose. It is a Map in every way but its order: names that write
 * numbers come last. The Map it extends holds every other name, as it is.
 */
export class NameMap<V> extends Map<string, V> {
  private numbers: Map<string, V> | undefined

  constructor(entries?: Iterable<readonly [string, V]>) {
    super() // not super(entries): it would call `set` before `numbers` is made
    if (entries) for (const [k, v] of entries) this.set(k, v)
  }

  get(name: string): V | undefined {
    return isNumberText(name) ? this.numbers?.get('s' + name) : super.get(name)
  }
  has(name: string): boolean {
    return isNumberText(name)
      ? this.numbers?.has('s' + name) ?? false
      : super.has(name)
  }
  set(name: string, value: V): this {
    if (isNumberText(name)) (this.numbers ??= new Map()).set('s' + name, value)
    else super.set(name, value)
    return this
  }
  delete(name: string): boolean {
    return isNumberText(name)
      ? this.numbers?.delete('s' + name) ?? false
      : super.delete(name)
  }
  clear(): void {
    this.numbers = undefined
    super.clear()
  }
  get size(): number {
    return super.size + (this.numbers?.size ?? 0)
  }
  *entries(): MapIterator<[string, V]> {
    yield* super.entries()
    if (this.numbers) for (const [k, v] of this.numbers) yield [k.slice(1), v]
  }
  *keys(): MapIterator<string> {
    for (const [k] of this.entries()) yield k
  }
  *values(): MapIterator<V> {
    for (const [, v] of this.entries()) yield v
  }
  [Symbol.iterator](): MapIterator<[string, V]> {
    return this.entries()
  }
  forEach(
    fn: (value: V, key: string, map: Map<string, V>) => void,
    thisArg?: unknown
  ): void {
    const call = fn.bind(thisArg)
    for (const [k, v] of this.entries()) call(v, k, this)
  }
}

/** A Set of names a guest chose, a Set in every way but its order (see {@link NameMap}). */
export class NameSet extends Set<string> {
  private numbers: Set<string> | undefined

  constructor(names?: Iterable<string>) {
    super() // not super(names): it would call `add` before `numbers` is made
    if (names) for (const n of names) this.add(n)
  }
  has(name: string): boolean {
    return isNumberText(name)
      ? this.numbers?.has('s' + name) ?? false
      : super.has(name)
  }
  add(name: string): this {
    if (isNumberText(name)) (this.numbers ??= new Set()).add('s' + name)
    else super.add(name)
    return this
  }
  delete(name: string): boolean {
    return isNumberText(name)
      ? this.numbers?.delete('s' + name) ?? false
      : super.delete(name)
  }
  clear(): void {
    this.numbers = undefined
    super.clear()
  }
  get size(): number {
    return super.size + (this.numbers?.size ?? 0)
  }
  *values(): SetIterator<string> {
    yield* super.values()
    if (this.numbers) for (const k of this.numbers) yield k.slice(1)
  }
  keys(): SetIterator<string> {
    return this.values()
  }
  *entries(): SetIterator<[string, string]> {
    for (const k of this.values()) yield [k, k]
  }
  [Symbol.iterator](): SetIterator<string> {
    return this.values()
  }
  forEach(
    fn: (value: string, key: string, set: Set<string>) => void,
    thisArg?: unknown
  ): void {
    const call = fn.bind(thisArg)
    for (const k of this.values()) call(k, k, this)
  }
}

/** A Set whose members a guest chose: native for everything but long strings, numbers and strings
 * that write one (see above). Its native collections are created when first needed, so an empty
 * guest Set holds only this object (re-review 10, M2: every guest Set carried ~400 bytes the heap
 * walk never saw). */
export class GuestKeySet<K> {
  // plain fields, so a heap walk (own data properties) can see them
  private short: Set<K> | undefined
  private long: Map<string, string> | undefined
  private numbers: Set<string> | undefined

  constructor(items?: Iterable<K>) {
    if (items) for (const x of items) this.add(x)
  }

  /** A number's key, or a number text's, or undefined. `String(-0)` is '0' and `String(NaN)` is
   * 'NaN', which is what a Set takes them for. */
  private numberKey(item: unknown): string | undefined {
    return typeof item === 'number'
      ? 'n' + item
      : isNumberText(item)
      ? 's' + (item as string)
      : undefined
  }

  get size(): number {
    return (
      (this.short?.size ?? 0) +
      (this.long?.size ?? 0) +
      (this.numbers?.size ?? 0)
    )
  }

  has(item: K): boolean {
    const number = this.numberKey(item)
    if (number !== undefined) return this.numbers?.has(number) ?? false
    if (!isLongKey(item)) return this.short?.has(item) ?? false
    return this.long?.get(sha256Utf16Hex(item)) === item
  }

  add(item: K): this {
    const number = this.numberKey(item)
    if (number !== undefined) (this.numbers ??= new Set()).add(number)
    else if (!isLongKey(item)) (this.short ??= new Set()).add(item)
    else (this.long ??= new Map()).set(sha256Utf16Hex(item), item)
    return this
  }

  delete(item: K): boolean {
    const number = this.numberKey(item)
    if (number !== undefined) return this.numbers?.delete(number) ?? false
    if (!isLongKey(item)) return this.short?.delete(item) ?? false
    if (!this.long) return false
    const key = sha256Utf16Hex(item)
    if (this.long.get(key) !== item) return false
    return this.long.delete(key)
  }

  clear(): void {
    this.short = undefined
    this.long = undefined
    this.numbers = undefined
  }
}
