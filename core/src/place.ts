/**
 * What a message calls a value, and how it quotes one.
 */

export const cut = (text: string) =>
  text.length > 40 ? `${text.slice(0, 39)}…` : text

export const quoted = (text: string) =>
  `'${cut(text).replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n')}'`

/** Where the things in a value are. What has words for a name, such as `the value`, isn't said again. */
export const from = (place: string) => (/^\p{L}+ /u.test(place) ? '' : place)

/** A name's place in a record: `user.age`, or `user['first name']`. */
export const inside = (place: string, name: string) =>
  /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name)
    ? `${from(place)}.${name}`.replace(/^\./, '')
    : `${from(place)}[${quoted(name)}]`
