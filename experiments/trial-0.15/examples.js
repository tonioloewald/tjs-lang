/**
 * The run-time half of docs/tjs-0.15.md, as small as it goes: does a value fit an example? Throwaway, for
 * the trial: what `compile.ts` makes calls it.
 */

/** An example and the rule after it: `0.5 part?`. */
class Ruled {
  constructor(example, name, rule) {
    Object.assign(this, { example, name, rule })
  }
}
/** `'A Show' | null`: this, or nothing. A field that may be nothing may be left out. */
class OrNothing {
  constructor(example) {
    this.example = example
  }
}
export const ruled = (example, name, rule) => new Ruled(example, name, rule)
export const orNothing = (example) => new OrNothing(example)

/** The example itself, with the rules taken off: what the compiler calls the function with. */
export const plain = (example) =>
  example instanceof Ruled || example instanceof OrNothing
    ? plain(example.example)
    : Array.isArray(example)
    ? example.map(plain)
    : example !== null && typeof example === 'object'
    ? Object.fromEntries(
        Object.entries(example).map(([key, value]) => [key, plain(value)])
      )
    : example

const kindOf = (value) =>
  value === null ? 'null' : Array.isArray(value) ? 'list' : typeof value
const shown = (value) => {
  const text =
    kindOf(value) === 'function'
      ? 'a function'
      : JSON.stringify(value) ?? 'missing'
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

/** What is wrong with `value`, or null: the first thing found, by its place. */
export function misfit(example, value, at) {
  if (example instanceof OrNothing)
    return value == null ? null : misfit(example.example, value, at)
  if (example instanceof Ruled) {
    const wrong = misfit(example.example, value, at)
    if (wrong) return wrong
    if (example.rule(value)) return null
    const body = /return ([^\n}]*[^\s}])/.exec(String(example.rule))?.[1]
    return `${at} is ${shown(value)}, and ${example.name} says no: ${body}`
  }
  if (kindOf(value) !== kindOf(example))
    return `${at} is ${shown(value)}, and should be like ${shown(
      plain(example)
    )}`
  if (Array.isArray(example)) {
    for (const [index, item] of value.entries()) {
      const wrong = misfit(example[0], item, `${at}[${index}]`)
      if (wrong) return wrong
    }
  } else if (example !== null && typeof example === 'object')
    for (const key of Object.keys(example)) {
      const wrong = misfit(example[key], value[key], `${at}.${key}`)
      if (wrong) return wrong
    }
  return null
}

/** What an exported function does first. */
export function check(name, parameters, values) {
  for (const [parameter, example] of Object.entries(parameters)) {
    const wrong = misfit(example, values[parameter], parameter)
    if (wrong) throw new TypeError(`${name}: ${wrong}`)
  }
}

/** As JSON, a record's names in order: in which order they were written says nothing. */
const inOrder = (value) =>
  JSON.stringify(value, (_, v) =>
    kindOf(v) === 'object'
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))
        )
      : v
  )

/** What is wrong with a compiled module's own signatures: a line for each call that gives something else. */
export const untrue = (signatures) =>
  Object.entries(signatures).flatMap(([name, { takes, gives, run }]) => {
    if (gives === undefined) return []
    const got = run(...Object.values(plain(takes)))
    const [said, was] = [plain(gives), got].map(inOrder)
    return said === was ? [] : [`${name} says ${said} and gives ${was}`]
  })
