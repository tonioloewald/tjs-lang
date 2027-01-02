/**
 * What an example accepts, and what it says of a value that it doesn't.
 *
 * Compiled TJS calls these, and so can JavaScript. An example is a value: text, a number, `true`, a list or a record of
 * examples. What TJS writes with a sign is made with a function here: `3 | null` is `Either(3, null)`, and `3 whole?` is
 * `Ruled(3, whole)`, and `{ ['Ada']: 36 }` is `Each({ Ada: 36 })`. A function in an example's place is a rule that stands
 * alone.
 *
 * It and what it imports depend on nothing else, since every program made with TJS carries them.
 */
import { cut, from, inside, named, quoted } from './place'
import { behind } from './same'

/** Takes a value, and answers `true` if it will do. `says` is what it asks, for the message. */
export type Rule = ((value: any) => unknown) & { says?: string }

export class Ways {
  constructor(readonly ways: unknown[]) {}
}
export class Kept {
  constructor(readonly example: unknown, readonly rule: Rule) {}
}
export class Names {
  constructor(readonly example: object) {}
}

/** One or the other: `Either('Ada', null)` is text or nothing. */
export const Either = (...ways: unknown[]): unknown =>
  new Ways(ways.flatMap((way) => (way instanceof Ways ? way.ways : [way])))

/** An example, and the rule that a value of its kind has to keep. */
export const Ruled = (example: unknown, rule: Rule): unknown =>
  new Kept(example, rule)

/** A record whose names are examples too: any will do, and each has something like one of these. */
export const Each = (example: object): unknown => new Names(example)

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

const listed = (all: string[]) =>
  all.length < 2
    ? all.join()
    : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`

/** A value, as a message has it. It never runs the value's own code to print it. */
export function shown(value: unknown): string {
  const kind = kindOf(value)
  if (kind === 'text') return `${quoted(value as string)}, which is text`
  if (kind === 'list') return `a list of ${(value as unknown[]).length}`
  if (value instanceof Promise) return 'a promise'
  if (kind === 'record') {
    const names = Object.keys(value as object)
    return names.length
      ? `a record with ${cut(listed(names.slice(0, 20).map(named)))}`
      : 'a record with nothing in it'
  }
  return kind === 'function' ? 'a function' : String(value)
}

/** What an example asks for. */
function wanted(example: unknown): string {
  if (example instanceof Ways) {
    const last = (way: unknown) => Number(kindOf(way) === 'nothing')
    const ways = [...example.ways].sort((a, b) => last(a) - last(b))
    return [...new Set(ways.map(wanted))].join(' or ')
  }
  if (example instanceof Kept)
    return `${wanted(example.example)} that ${nameOf(example.rule)} accepts`
  if (example instanceof Names)
    return `a record with any names, such as ${listed(
      Object.keys(example.example).map(named)
    )},`
  switch (kindOf(example)) {
    case 'text':
      return `text such as ${quoted(example as string)}`
    case 'number':
      return `a number such as ${example}`
    case 'record':
      return `a record with ${
        listed(Object.keys(example as object).map(named)) || 'any names'
      }`
    case 'function':
      return `what ${nameOf(example as Rule)} accepts`
    default:
      return CALLED[kindOf(example)] ?? kindOf(example)
  }
}

const nameOf = (rule: Rule) => rule.name || 'its rule'

/** What is wrong with a value, as a sentence that starts with its place, or `undefined` if it fits. */
export function misfit(
  example: unknown,
  given: unknown,
  place = 'it'
): string | undefined {
  const value = behind(given)
  if (example instanceof Ways) return misfitAll(example.ways, value, place)
  if (example instanceof Kept)
    return (
      misfit(example.example, value, place) ??
      broken(example.rule, value, place)
    )
  if (example instanceof Names) return misfitEach(example, value, place)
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
      const wrong = misfitAll(ways, behind(items[n]), `${from(place)}[${n}]`)
      if (wrong) return wrong
    }
  } else if (kind === 'record')
    for (const name of Object.keys(example as object)) {
      const wrong = misfit(
        (example as any)[name],
        (value as any)[name],
        inside(place, name)
      )
      if (!wrong) continue
      // Somebody forgot an `await`, and what it lacks says less than that.
      return value instanceof Promise
        ? `${place} is a promise, and ${wanted(example)} is wanted`
        : wrong
    }
}

/** What is wrong with a record whose names are the caller's own. */
function misfitEach(
  example: Names,
  value: unknown,
  place: string
): string | undefined {
  const is =
    value === undefined
      ? 'missing'
      : kindOf(value) !== 'record' || value instanceof Promise
      ? shown(value)
      : // What a `Map` or `Headers` holds isn't in fields, so it would pass for a record with nothing in it.
      Symbol.iterator in (value as object)
      ? `${value instanceof Map ? 'a Map' : 'something for `for … of`'}`
      : undefined
  if (is) return `${place} is ${is}, and ${wanted(example)} is wanted`
  const ways = Object.values(example.example)
  if (!ways.length) return
  for (const name of Object.keys(value as object)) {
    const its = behind((value as any)[name])
    const wrong = misfitAll(ways, its, inside(place, name))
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
