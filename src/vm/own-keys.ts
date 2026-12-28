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
    const value = (source as any)[k]
    if (k === '__proto__')
      Object.defineProperty(target, k, {
        value,
        configurable: true,
        enumerable: true,
        writable: true,
      })
    else (target as any)[k] = value
  }
  return target
}
