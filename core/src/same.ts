/**
 * Whether two values are the same: TJS's `==`, which never looks inside, and `SameContents`, which does.
 */
import { inside } from './place'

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

/** Where two values part, as `place` and what each has there; `undefined` if their contents are the same. */
export function parting(
  a: unknown,
  b: unknown,
  place = 'it',
  seen: [unknown, unknown][] = []
): { place: string; a: unknown; b: unknown } | undefined {
  // A field that holds nothing may as well not be there.
  if (Equals(a, b)) return
  a = unboxed(a)
  b = unboxed(b)
  const here = { place, a, b }
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return here
  const tag = tagOf(a)
  if (tag !== tagOf(b)) return here
  // In a ring, what is being compared already is the same unless it turns out not to be.
  if (seen.some(([x, y]) => x === a && y === b)) return
  const inRing: [unknown, unknown][] = [...seen, [a, b]]
  const each = (x: unknown, y: unknown, at: string) => parting(x, y, at, inRing)
  if (Array.isArray(a) || ArrayBuffer.isView(a)) {
    const [x, y] = [a, b] as unknown as unknown[][]
    for (let n = 0; n < Math.max(x.length ?? 0, y.length ?? 0); n++) {
      if (n >= x.length || n >= y.length)
        return { place: `${place}.length`, a: x.length, b: y.length }
      const found = each(x[n], y[n], `${place}[${n}]`)
      if (found) return found
    }
    return
  }
  switch (tag) {
    case '[object Object]': {
      const names = new Set([...Object.keys(a), ...Object.keys(b)])
      for (const name of names) {
        const found = each(
          own(a, name),
          own(b, name),
          place === 'it' ? name : inside(place, name)
        )
        if (found) return found
      }
      return
    }
    case '[object Date]':
      return Object.is(Number(a), Number(b)) ? undefined : here
    case '[object RegExp]':
      return String(a) === String(b) ? undefined : here
    case '[object Map]': {
      const [x, y] = [a as Map<unknown, unknown>, b as Map<unknown, unknown>]
      if (x.size !== y.size) return here
      for (const [key, value] of x)
        if (!y.has(key) || each(value, y.get(key), place)) return here
      return
    }
    case '[object Set]': {
      const [x, y] = [a as Set<unknown>, b as Set<unknown>]
      if (x.size !== y.size) return here
      for (const value of x) if (!y.has(value)) return here
      return
    }
  }
  // A promise, an element: nobody can look inside, and they aren't the same one.
  return here
}

const own = (record: object, name: string) =>
  Object.hasOwn(record, name) ? (record as any)[name] : undefined

/** Whether two values have the same in them. `==` never looks inside; this does. */
export const SameContents = (a: unknown, b: unknown): boolean =>
  parting(a, b) === undefined
