/**
 * What a message calls a value, and how it quotes one.
 */

export const cut = (text: string) =>
  text.length > 40 ? `${text.slice(0, 39)}…` : text

const NAME = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u

/** Text from outside may hold what a terminal or a log takes for an order, so that is written out. */
export const quoted = (text: string) =>
  `'${cut(text)
    .replace(/[\\']/g, '\\$&')
    .replace(/\n/g, '\\n')
    .replace(
      /[\p{Cc}\u2028\u2029]/gu,
      (one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, '0')}`
    )}'`

/** The names in a record. One that is very long is somebody's idea of a joke, and is cut like any text. */
export const named = (name: string) =>
  name.length <= 80 && NAME.test(name) ? name : quoted(name)

/**
 * Where something is: a name or words for the whole, and a name or a number for each step into it. It is only written
 * out when there is something to say, since the names may be a caller's, and as long as they like.
 */
export type Place = string | readonly [whole: Place, step: string | number]

/** `user.age`, `user.sizes[2]` or `user['first name']`. */
export function written(place: Place): string {
  const steps: (string | number)[] = []
  for (; typeof place !== 'string'; place = place[0]) steps.push(place[1])
  // What has words for a name, such as `the value`, isn't said again before what is in it.
  let text = steps.length && /^\p{L}+ /u.test(place) ? '' : place
  for (const step of steps.reverse()) {
    const name = typeof step === 'number' ? String(step) : named(step)
    text += name === step ? (text && '.') + name : `[${name}]`
  }
  return text
}
