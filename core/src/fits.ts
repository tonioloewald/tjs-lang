/**
 * What an example accepts, and what it says of a value that it doesn't.
 *
 * Compiled TJS calls these, and so can JavaScript. An example is a value: text, a number, `true`, a list or a record of
 * examples. What TJS writes with a sign is made with a function here: `3 | null` is `Either(3, null)`, and `3 whole?` is
 * `Ruled(3, whole)`. A function in an example's place is a rule that stands alone.
 *
 * It depends on nothing, since every program made with TJS carries it.
 */

/** Takes a value, and answers `true` if it will do. `says` is what it asks, for the message. */
export type Rule = ((value: any) => unknown) & { says?: string }

class Ways {
  constructor(readonly ways: unknown[]) {}
}
class Kept {
  constructor(readonly example: unknown, readonly rule: Rule) {}
}

/** One or the other: `Either('Ada', null)` is text or nothing. */
export const Either = (...ways: unknown[]): unknown =>
  new Ways(ways.flatMap((way) => (way instanceof Ways ? way.ways : [way])))

/** An example, and the rule that a value of its kind has to keep. */
export const Ruled = (example: unknown, rule: Rule): unknown =>
  new Kept(example, rule)

type Kind =
  | 'text'
  | 'number'
  | 'true or false'
  | 'nothing'
  | 'list'
  | 'record'
  | 'function'
  | 'other'

/** What kind of thing a value is. `NaN` says that it isn't a number, and is taken at its word. */
function kindOf(value: unknown): Kind {
  if (value === null || value === undefined) return 'nothing'
  switch (typeof value) {
    case 'string':
      return 'text'
    case 'number':
      return value === value ? 'number' : 'other'
    case 'boolean':
      return 'true or false'
    case 'function':
      return 'function'
    case 'object':
      return Array.isArray(value) ? 'list' : 'record'
    default:
      return 'other'
  }
}

const CALLED: Partial<Record<Kind, string>> = {
  text: 'text',
  number: 'a number',
  list: 'a list',
  record: 'a record',
}

const cut = (text: string) =>
  text.length > 40 ? `${text.slice(0, 39)}…` : text

const listed = (all: string[]) =>
  all.length < 2
    ? all.join()
    : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`

/** A value, as a message has it. It never runs the value's own code to print it. */
function shown(value: unknown): string {
  const kind = kindOf(value)
  if (kind === 'text') return `${quoted(value as string)}, which is text`
  if (kind === 'list') return `a list of ${(value as unknown[]).length}`
  if (kind === 'record') {
    const names = Object.keys(value as object)
    return names.length
      ? `a record with ${cut(listed(names))}`
      : 'a record with nothing in it'
  }
  return kind === 'function' ? 'a function' : String(value)
}

const quoted = (text: string) =>
  `'${cut(text).replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n')}'`

/** What an example asks for. */
function wanted(example: unknown): string {
  if (example instanceof Ways) {
    const last = (way: unknown) => Number(kindOf(way) === 'nothing')
    const ways = [...example.ways].sort((a, b) => last(a) - last(b))
    return [...new Set(ways.map(wanted))].join(' or ')
  }
  if (example instanceof Kept)
    return `${wanted(example.example)} that ${nameOf(example.rule)} accepts`
  switch (kindOf(example)) {
    case 'text':
      return `text such as ${quoted(example as string)}`
    case 'number':
      return `a number such as ${example}`
    case 'record':
      return `a record with ${
        listed(Object.keys(example as object)) || 'any names'
      }`
    case 'function':
      return `what ${nameOf(example as Rule)} accepts`
    default:
      return CALLED[kindOf(example)] ?? kindOf(example)
  }
}

const nameOf = (rule: Rule) => rule.name || 'its rule'

/** A name's place in a record: `user.age`, or `user['first name']`. */
const inside = (place: string, name: string) =>
  /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name)
    ? `${place}.${name}`
    : `${place}[${quoted(name)}]`

/** What is wrong with a value, as a sentence that starts with its place, or `undefined` if it fits. */
export function misfit(
  example: unknown,
  value: unknown,
  place = 'it'
): string | undefined {
  if (example instanceof Ways) return misfitAll(example.ways, value, place)
  if (example instanceof Kept)
    return (
      misfit(example.example, value, place) ??
      broken(example.rule, value, place)
    )
  const kind = kindOf(example)
  if (kind === 'function') return broken(example as Rule, value, place)
  // Alone, and not one of two: it shows nothing, and asks for nothing.
  if (kind === 'nothing') return
  if (kindOf(value) !== kind)
    return value === undefined
      ? `${place} is missing, and ${wanted(example)} is wanted`
      : `${place} is ${shown(value)}, and ${wanted(example)} is wanted`
  if (kind === 'list') {
    const ways = example as unknown[]
    // `[]!!` is a list of anything.
    if (!ways.length) return
    const items = value as unknown[]
    for (let n = 0; n < items.length; n++) {
      const wrong = misfitAll(ways, items[n], `${place}[${n}]`)
      if (wrong) return wrong
    }
  } else if (kind === 'record')
    for (const name of Object.keys(example as object)) {
      const wrong = misfit(
        (example as any)[name],
        (value as any)[name],
        inside(place, name)
      )
      if (wrong) return wrong
    }
}

/** What is wrong with a value that may be any of several things. */
function misfitAll(
  ways: unknown[],
  value: unknown,
  place: string
): string | undefined {
  if (ways.length === 1) return misfit(ways[0], value, place)
  let closest: string | undefined
  for (const way of ways) {
    if (way === null || way === undefined) {
      if (value === null || value === undefined) return
      continue
    }
    const wrong = misfit(way, value, place)
    if (!wrong) return
    // Of a record that was meant to be one of these, what is wrong inside it says the most.
    if (!closest && kindOf(value) === kindOf(bare(way))) closest = wrong
  }
  return (
    closest ??
    `${place} is ${
      value === undefined ? 'missing' : shown(value)
    }, and ${wanted(new Ways(ways))} is wanted`
  )
}

const bare = (example: unknown): unknown =>
  example instanceof Kept ? bare(example.example) : example

function broken(rule: Rule, value: unknown, place: string) {
  if (rule(value) === true) return
  const says = rule.says ? `: ${rule.says}` : ''
  return `${place} is ${shown(value)}, and ${nameOf(rule)} says no${says}`
}

/** Whether a value is what an example shows. */
export const Fits = (example: unknown, value: unknown): boolean =>
  misfit(example, value) === undefined

/**
 * The value, if it is what an example shows, and a `TypeError` that says what is wrong if it isn't. `place` is what
 * the message calls the value, and `more` comes after it.
 */
export function Check<T>(
  example: unknown,
  value: T,
  place?: string,
  more = ''
): T {
  const wrong = misfit(example, value, place)
  if (wrong) throw new TypeError(`${wrong}.${more}`)
  return value
}

// --- Comparing what is inside ---------------------------------------------------------------------------------------

const tagOf = (value: unknown) => Object.prototype.toString.call(value)

const nothing = (value: unknown) => value === null || value === undefined

/** Where two values part, as `place` and what each has there; `undefined` if their contents are the same. */
export function parting(
  a: unknown,
  b: unknown,
  place = 'it',
  seen: [unknown, unknown][] = []
): { place: string; a: unknown; b: unknown } | undefined {
  // `null == undefined` in TJS, and a field that holds nothing may as well not be there.
  if (Object.is(a, b) || a === b || (nothing(a) && nothing(b))) return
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
