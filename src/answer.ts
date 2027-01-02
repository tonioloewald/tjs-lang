/**
 * Whether the answer of a call is the one that the function's first line shows.
 *
 * That is more than `Fits` asks: `3` in a first line is that call's answer, and not any number. A rule that stands alone
 * says which answers will do, and is asked. Where there is a `|`, what comes first is the answer.
 */
import { Kept, misfit, Names, shown, Ways } from './fits'
import { quoted, written, type Place } from './place'
import { behind, Equals } from './same'

/** Where an answer isn't what an example shows, as a sentence, or `undefined`. */
export function otherwise(
  example: unknown,
  answer: unknown,
  place: Place
): string | undefined {
  if (example instanceof Ways) return otherwise(example.ways[0], answer, place)
  if (example instanceof Kept)
    return (
      otherwise(example.example, answer, place) ??
      misfit(example.rule, answer, place)
    )
  if (example instanceof Names) return otherwise(example.example, answer, place)
  if (typeof example === 'function') return misfit(example, answer, place)
  const value = behind(answer)
  const other = () =>
    `${written(place)} is ${told(value)}, and not ${told(example)}`
  if (Array.isArray(example)) {
    if (!Array.isArray(value)) return other()
    for (let n = 0; n < Math.min(example.length, value.length); n++) {
      const wrong = otherwise(example[n], value[n], [place, n])
      if (wrong) return wrong
    }
    const [long, short] = [value.length, example.length]
    return long === short
      ? undefined
      : `${written(place)} has ${long} in it, and not ${short}`
  }
  if (example && typeof example === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return other()
    for (const [name, its] of Object.entries(example)) {
      const wrong = otherwise(its, (value as any)[name], [place, name])
      if (wrong) return wrong
    }
    // What a class made has more in it than anybody would write down.
    const { constructor } = value
    if (constructor && constructor.name !== 'Object') return
    const more = Object.keys(value).find(
      (name) =>
        !Object.hasOwn(example, name) && !Equals((value as any)[name], null)
    )
    return more && `${written(place)} has \`${more}\` too`
  }
  if (typeof example === 'string' && typeof value === 'string')
    return example === value
      ? undefined
      : `${written(place)} is ${near(value, example)}, and not ${near(
          example,
          value
        )}`
  return Equals(example, value) ? undefined : other()
}

const told = (value: unknown) =>
  typeof value === 'string'
    ? quoted(value)
    : Array.isArray(value) && !value.length
    ? 'an empty list'
    : shown(value).replace(/^undefined$/, 'nothing')

/** A text from a little before where it parts from another. */
function near(text: string, other: string) {
  if (Math.max(text.length, other.length) < 40) return quoted(text)
  let at = 0
  while (text[at] === other[at]) at++
  const start = Math.max(0, at - 12)
  return quoted((start ? '…' : '') + text.slice(start))
}
