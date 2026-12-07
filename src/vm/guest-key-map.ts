/**
 * A Set whose members a guest chose, safe from V8's long-string hashing (0.14.5 re-reviews 7 and 8).
 *
 * V8 hashes a string longer than V8_HASHED_LENGTH characters by its LENGTH alone
 * (String::kMaxHashCalcLength), so equal-length long strings all land in one chain of a native
 * Map or Set, and every lookup compares their contents: n members of length L cost n x L per
 * operation, which no budget priced. Measured on Node 22 (the hosted runtime): 1,500 keys of
 * 16,400 characters take ~860 ms in a Map against ~29 ms at 16,000. Bun is unaffected.
 *
 * A long member is therefore never a native key. It is stored in a TRIE of fixed
 * V8_HASHED_LENGTH-character chunks: every native key is at most V8's hashing length, so the
 * engine hashes it by its content (with its own per-process seed), and equality is the engine's
 * exact string equality. Lossless by construction, with no hashing in JavaScript: re-review 8's
 * blocker was a SHA-256 over TextEncoder's UTF-8, which maps every lone surrogate and U+FFFD to the
 * same bytes, so distinct members shared a key. Chunks are slices (V8 and JavaScriptCore share the
 * parent's characters), so an operation allocates O(L / V8_HASHED_LENGTH) small objects and does
 * O(L) native hashing, priced at one unit a character (`guestKeyWork`) through the method table.
 *
 * Only DATA needs this (the guest Set's members, its intersection and diff). A NAME a guest uses
 * as a key (a store key, a collection name, a memoize or cache key, a template placeholder) is
 * refused past V8_HASHED_LENGTH where it enters (`admitName` in runtime.ts), so those stay native.
 * Every native Map and Set in src/vm and src/batteries is listed in `native-collections.test.ts`.
 */

/** V8 hashes a string longer than this by its length alone. */
export const V8_HASHED_LENGTH = 16383

const isLong = (k: unknown): k is string =>
  typeof k === 'string' && k.length > V8_HASHED_LENGTH

/** The work, in units (STRING_FUEL_PER_CHAR each), of one operation on `key`: its length if long. */
export const guestKeyWork = (key: unknown): number =>
  isLong(key) ? key.length : 0

/** The work of one operation on each of `keys`. O(keys). */
export function guestKeysWork(keys: readonly unknown[]): number {
  let work = 0
  for (const k of keys) work += guestKeyWork(k)
  return work
}

interface TrieNode {
  /** a member ends here */
  end: boolean
  kids: Map<string, TrieNode>
}

const chunkAt = (s: string, i: number) => s.slice(i, i + V8_HASHED_LENGTH)

/** A Set whose members a guest chose: native for everything but long strings (see above). */
export class GuestKeySet<K> {
  // plain fields, so a heap walk (own data properties) can see them
  private short = new Set<K>()
  private root: TrieNode = { end: false, kids: new Map() }
  private longCount = 0

  constructor(items?: Iterable<K>) {
    if (items) for (const x of items) this.add(x)
  }

  get size(): number {
    return this.short.size + this.longCount
  }

  /** The node a long member ends at, or undefined. */
  private find(s: string): TrieNode | undefined {
    let node: TrieNode | undefined = this.root
    for (let i = 0; node && i < s.length; i += V8_HASHED_LENGTH)
      node = node.kids.get(chunkAt(s, i))
    return node
  }

  has(item: K): boolean {
    if (!isLong(item)) return this.short.has(item)
    return this.find(item)?.end === true
  }

  add(item: K): this {
    if (!isLong(item)) {
      this.short.add(item)
      return this
    }
    let node = this.root
    for (let i = 0; i < item.length; i += V8_HASHED_LENGTH) {
      const chunk = chunkAt(item, i)
      let next = node.kids.get(chunk)
      if (!next) node.kids.set(chunk, (next = { end: false, kids: new Map() }))
      node = next
    }
    if (!node.end) {
      node.end = true
      this.longCount++
    }
    return this
  }

  delete(item: K): boolean {
    if (!isLong(item)) return this.short.delete(item)
    const path: Array<[TrieNode, string]> = []
    let node: TrieNode | undefined = this.root
    for (let i = 0; node && i < item.length; i += V8_HASHED_LENGTH) {
      const chunk = chunkAt(item, i)
      path.push([node, chunk])
      node = node.kids.get(chunk)
    }
    if (!node?.end) return false
    node.end = false
    this.longCount--
    // prune the nodes nothing passes through any more, from the leaf up
    for (let j = path.length - 1; j >= 0; j--) {
      const [parent, chunk] = path[j]
      const child = parent.kids.get(chunk)!
      if (child.end || child.kids.size > 0) break
      parent.kids.delete(chunk)
    }
    return true
  }

  clear(): void {
    this.short.clear()
    this.root = { end: false, kids: new Map() }
    this.longCount = 0
  }
}
