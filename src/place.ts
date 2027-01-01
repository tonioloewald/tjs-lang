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

/** The names in a record. */
export const named = (name: string) => (NAME.test(name) ? name : quoted(name))

/** Where the things in a value are. What has words for a name, such as `the value`, isn't said again. */
export const from = (place: string) => (/^\p{L}+ /u.test(place) ? '' : place)

/** A name's place in a record: `user.age`, or `user['first name']`. */
export const inside = (place: string, name: string) =>
  NAME.test(name)
    ? `${from(place)}.${name}`.replace(/^\./, '')
    : `${from(place)}[${quoted(name)}]`
