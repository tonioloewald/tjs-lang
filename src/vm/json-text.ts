/**
 * `JSON.parse` for text a guest or a server wrote, safe from what V8 does with short strings.
 *
 * V8's JSON parser puts every string value of at most ten characters in the engine's one table of
 * shared strings. A string that WRITES A NUMBER is placed there by the low bits of that number
 * (guest-key-map.ts), so the values "65536", "131072", "196608"… share a chain: 16,000 of them
 * took 143 ms to parse on Node 22, against 0.3 ms for as many others, and it grows with the square.
 * The table outlives the call, so many small texts cost what one large one does. Property names
 * are not affected (the parser reads those as indexes), and neither is Bun, which does the same
 * steps here so that the two cannot differ.
 *
 * So such a value is parsed behind a mark, `~`, and the mark is taken off after. Every value that is
 * marks and then one to ten digits gets ONE more, and every such value loses one, so no text can
 * be mistaken for a marked one. Digits and marks may be written as `\u` escapes.
 *
 * The text is read by hand, one string at a time as JSON has them, and not with a pattern: over a
 * run of a million and a half marks Bun's engine gives up and says nothing matches, which left later
 * values unmarked and then took a mark off them (0.14.12 review), and V8's overflows its stack.
 * Text that is not valid JSON is read the same way up to the first thing wrong with it, and a mark
 * put anywhere before or after leaves it not valid.
 */
const QUOTE = 34
const BACKSLASH = 92
const COLON = 58
const MARK = 126

const isDigit = (c: number): boolean => c >= 48 && c <= 57

/** Is `\uXXXX` at `i` an escaped mark (`~`) or, for `digit`, an escaped digit (`1`)? */
function escaped(text: string, i: number, digit: boolean): boolean {
  if (text.charCodeAt(i) !== BACKSLASH || text[i + 1] !== 'u') return false
  if (text[i + 2] !== '0' || text[i + 3] !== '0') return false
  return digit
    ? text[i + 4] === '3' && isDigit(text.charCodeAt(i + 5))
    : text[i + 4] === '7' && (text[i + 5] === 'e' || text[i + 5] === 'E')
}

/** How many pieces are joined at a time: a list of every piece would outweigh the text. */
const PIECES = 4096

/** `text` with one more mark on each value that is marks and then one to ten digits, or undefined
 * when it holds none. One pass: every character is read at most twice. */
function marked(text: string): string | undefined {
  const escapes = text.includes('\\')
  const chunks: string[] = []
  let pieces: string[] = []
  let from = 0
  let open = text.indexOf('"')
  while (open !== -1) {
    let i = open + 1
    for (;;)
      if (text.charCodeAt(i) === MARK) i++
      else if (escapes && escaped(text, i, false)) i += 6
      else break
    let digits = 0
    while (digits <= 10)
      if (isDigit(text.charCodeAt(i))) {
        i++
        digits++
      } else if (escapes && escaped(text, i, true)) {
        i += 6
        digits++
      } else break
    const number = digits > 0 && digits <= 10 && text.charCodeAt(i) === QUOTE
    // to the quote that ends this string
    if (!number)
      if (!escapes) i = text.indexOf('"', i)
      else
        for (; i < text.length; i++) {
          const c = text.charCodeAt(i)
          if (c === QUOTE) break
          if (c === BACKSLASH) i++
        }
    if (i < 0 || i >= text.length) break // it never ends: not valid
    i++
    if (number) {
      let after = i
      for (;;) {
        const c = text.charCodeAt(after)
        if (c === 32 || c === 10 || c === 13 || c === 9) after++
        else break
      }
      if (text.charCodeAt(after) !== COLON) {
        // a value, not a property name
        pieces.push(text.slice(from, open + 1))
        from = open + 1
        if (pieces.length === PIECES) {
          chunks.push(pieces.join('~'))
          pieces = []
        }
      }
    }
    open = text.indexOf('"', i)
  }
  if (from === 0) return undefined
  pieces.push(text.slice(from))
  chunks.push(pieces.join('~'))
  return chunks.length === 1 ? chunks[0] : chunks.join('~')
}

/** Marks, at least one, and then one to ten digits. */
function isMarked(v: unknown): v is string {
  if (typeof v !== 'string' || v.charCodeAt(0) !== MARK) return false
  let i = v.length
  while (i > v.length - 11 && isDigit(v.charCodeAt(i - 1))) i--
  const digits = v.length - i
  if (digits === 0 || digits > 10) return false
  while (--i > 0) if (v.charCodeAt(i) !== MARK) return false
  return true
}

/** Takes one mark off every marked value, in place. Its own stack: JSON nests deeply. */
function unmark(root: unknown): unknown {
  if (isMarked(root)) return root.slice(1)
  if (root === null || typeof root !== 'object') return root
  const stack: object[] = [root]
  while (stack.length) {
    const o = stack.pop() as any
    if (Array.isArray(o)) {
      for (let i = 0; i < o.length; i++) {
        const v = o[i]
        if (isMarked(v)) o[i] = v.slice(1)
        else if (v !== null && typeof v === 'object') stack.push(v)
      }
      continue
    }
    // an own `__proto__` (JSON.parse makes one) is a data property, so writing it is safe
    for (const k of Object.keys(o)) {
      const v = o[k]
      if (isMarked(v)) o[k] = v.slice(1)
      else if (v !== null && typeof v === 'object') stack.push(v)
    }
  }
  return root
}

/** What `JSON.parse(text)` gives. Text that is not valid throws a SyntaxError; its message, which
 * quotes the text, is the engine's own only where nothing was marked. */
export function parseJsonText(text: string): unknown {
  const safe = marked(text)
  if (safe === undefined) return JSON.parse(text)
  let value: unknown
  try {
    value = JSON.parse(safe)
  } catch {
    // never by parsing the text itself, which is what the mark is there to avoid
    throw new SyntaxError('JSON.parse: the text is not valid JSON')
  }
  return unmark(value)
}
