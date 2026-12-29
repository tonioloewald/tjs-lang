/**
 * An object's own entries, values and copies, listed through `Object.keys`.
 *
 * On V8 every other way to list an object's keys (`Object.values`, `Object.entries`,
 * `Object.getOwnPropertyNames`, `Reflect.ownKeys`, `{ ...o }`, `{ a, ...rest }`, `Object.assign`)
 * collects them in a native Set, and it looks a key that is a NUMBER up there by a fixed public
 * function (guest-key-map.ts). A guest who chooses such keys makes them share one chain: 16,000
 * take 180 ms where others take 2, and it grows with the square. `Object.keys`, `for … in`,
 * `JSON.stringify` and `Object.fromEntries` are not affected, nor is Bun.
 *
 * So the VM lists and copies an object whose keys a guest or a server chose with these.
 * `own-keys.test.ts` parses for every other use, and each is listed with why its keys are not.
 *
 * They read enumerable names, as the native ones do for data; a symbol is not copied.
 */

/** `Object.entries(o)`. */
export function entriesOf<T = any>(o: object): Array<[string, T]> {
  const out: Array<[string, T]> = []
  for (const k of Object.keys(o)) out.push([k, (o as any)[k]])
  return out
}

/** `Object.values(o)`. */
export function valuesOf<T = any>(o: object): T[] {
  const out: T[] = []
  for (const k of Object.keys(o)) out.push((o as any)[k])
  return out
}

const NONE: readonly string[] = []

/**
 * Puts each own property of `source` on `target`, as `{ ...source }` does: an own `__proto__` stays
 * a property and never sets the prototype. Nothing for null or undefined. With `except`, all but
 * those names, as `{ a, b, ...rest } = source` leaves them out.
 */
export function copyOwn<T extends object>(
  target: T,
  source: unknown,
  except: readonly string[] = NONE
): T {
  if (source === null || source === undefined) return target
  for (const k of Object.keys(source as object)) {
    if (except.length > 0 && except.includes(k)) continue
    putOwn(target, k, (source as any)[k])
  }
  return target
}

/** `target[k] = value`, where `__proto__` is a property like any other. */
function putOwn(target: object, k: string, value: unknown): void {
  if (k === '__proto__')
    Object.defineProperty(target, k, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    })
  else (target as any)[k] = value
}

/**
 * A copy of the arrays, plain objects and Dates in `value`; anything else in it is the same one. What is
 * shared, or holds itself, stays so, and `copies` carries that over several values, so the work is what
 * they hold and not what they would print as. It keeps its own list instead of recursing: a program
 * may be nested deeper than the host's stack. A getter is not run; its value is undefined.
 */
export function copyData(value: unknown, copies: Map<object, object>): any {
  const todo: Array<[from: object, to: object]> = []
  const copyOf = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v
    const known = copies.get(v)
    if (known) return known
    const proto = Object.getPrototypeOf(v)
    const list = Array.isArray(v)
    const date = v instanceof Date
    if (!list && !date && proto !== Object.prototype && proto !== null) return v
    const copy = list
      ? new Array(v.length)
      : date
      ? new Date(v.getTime())
      : Object.create(proto)
    copies.set(v, copy)
    if (!date) todo.push([v, copy])
    return copy
  }
  const copied = copyOf(value)
  for (let next = todo.pop(); next; next = todo.pop()) {
    const [from, to] = next
    for (const k of Object.keys(from))
      putOwn(to, k, copyOf(Object.getOwnPropertyDescriptor(from, k)?.value))
  }
  return copied
}
