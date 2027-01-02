/**
 * Whether two values are the same: TJS's `==`, which never looks inside, and `SameContents`, which does.
 */
// What a tosijs proxy answers with the value it stands for, and with its path, which is how one is known.
const VALUE = Symbol.for('xin-value')
const PATH = Symbol.for('xin-path')

/** The value that a tosijs proxy stands for, and any other value as it is. */
export function behind(value: any): unknown {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  )
    return value
  try {
    const its = value[VALUE]
    return its !== undefined || typeof value[PATH] === 'string' ? its : value
  } catch {
    // It can't be asked, so it isn't one.
    return value
  }
}

/** The text, number or truth in a box, such as `new String('Ada')`, and the value that a tosijs proxy stands for. */
function unboxed(given: unknown): unknown {
  const value = behind(given)
  if (value === null || typeof value !== 'object') return value
  try {
    // What the box holds, and not what its `valueOf` may have been made to say.
    for (const Box of [String, Number, Boolean])
      if (value instanceof Box)
        return (Box.prototype.valueOf as () => unknown).call(value)
  } catch {
    // It only said it was one.
  }
  return value
}

/** TJS's `==`. It never converts and never looks inside; nothing is nothing, and `NaN` is `NaN`. */
export function Equals(a: unknown, b: unknown): boolean {
  if (a === b) return true
  const [x, y] = [unboxed(a), unboxed(b)]
  return x === y || (x ?? null) === (y ?? null) || (x !== x && y !== y)
}

const tagOf = (value: unknown) => Object.prototype.toString.call(value)

/** `SameContents`, with the pairs it has come to: each object of the first, and what of the second it stood beside. */
function same(
  a: unknown,
  b: unknown,
  met: Map<unknown, Set<unknown>>
): boolean {
  // A field that holds nothing may as well not be there.
  if (Equals(a, b)) return true
  a = unboxed(a)
  b = unboxed(b)
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false
  const tag = tagOf(a)
  if (tag !== tagOf(b)) return false
  // Two that were met before, in a ring or beside each other, are the same unless it turns out there that they aren't,
  // and then nobody asks any more.
  const beside = met.get(a) ?? new Set()
  if (beside.has(b)) return true
  met.set(a, beside.add(b))
  // (A `DataView` has no items to look at.)
  if (Array.isArray(a) || (ArrayBuffer.isView(a) && 'length' in a)) {
    const [x, y] = [a, b] as unknown as unknown[][]
    if (x.length !== y.length) return false
    for (let n = 0; n < x.length; n++) if (!same(x[n], y[n], met)) return false
    return true
  }
  switch (tag) {
    case '[object Object]': {
      for (const name of new Set([...Object.keys(a), ...Object.keys(b)]))
        if (!same(own(a, name), own(b, name), met)) return false
      return true
    }
    case '[object Date]':
      return Object.is(Number(a), Number(b))
    case '[object RegExp]':
      return String(a) === String(b)
    case '[object Map]': {
      const [x, y] = [a as Map<unknown, unknown>, b as Map<unknown, unknown>]
      if (x.size !== y.size) return false
      for (const [key, value] of x)
        if (!y.has(key) || !same(value, y.get(key), met)) return false
      return true
    }
    case '[object Set]': {
      const [x, y] = [a as Set<unknown>, b as Set<unknown>]
      if (x.size !== y.size) return false
      for (const value of x) if (!y.has(value)) return false
      return true
    }
  }
  // A promise, an element: nobody can look inside, and they aren't the same one.
  return false
}

const own = (record: object, name: string) =>
  Object.hasOwn(record, name) ? (record as any)[name] : undefined

/** Whether two values have the same in them. `==` never looks inside; this does. */
export const SameContents = (a: unknown, b: unknown): boolean =>
  same(a, b, new Map())
