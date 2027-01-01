/**
 * A Map keyed by what a guest chose, safe from what V8 hashes badly: a name of up to ten digits is hashed
 * by the number's low bits, so "65536", "131072", "196608"… share one chain, and 16,000 of them take
 * 270 ms to put in a Map on Node 22, against under 1 ms for others. They need not be hostile: a user's ids
 * may well be multiples of 65,536. So such a name is kept in a second Map, behind a letter.
 *
 * V8 also hashes a string of more than 16,383 characters by its length alone. Names that long are refused
 * where they come in.
 */
/** Is `k` one to ten digits? V8 hashes those that write an array index by their low bits. */
function isNumberText(k: unknown): boolean {
  if (typeof k !== 'string' || k.length === 0 || k.length > 10) return false
  for (let i = 0; i < k.length; i++) {
    const c = k.charCodeAt(i)
    if (c < 48 || c > 57) return false
  }
  return true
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
