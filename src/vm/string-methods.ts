/**
 * The VM's own string methods: the searches (`indexOf`, `includes`, `lastIndexOf`), `replace`,
 * `replaceAll` and `split` with a STRING argument, and `normalize` and `localeCompare`.
 *
 * Each is here because the host's version does not cost in proportion to what it is given, or
 * builds a result no bound could state in advance. A search is the engine's for a short needle
 * and the VM's own (Knuth-Morris-Pratt) past that. A replacement is computed by the VM, so it
 * is charged EXACTLY: each method knows the length of what it is about to build before it
 * builds it (a model of what the host would build was wrong three ways in the rc.2 reviews:
 * one `$'` per match where there were fifty, and more). The Unicode pair is bounded by length.
 *
 * There is no pattern here. Regular expressions left the VM in 0.15: a search argument is
 * text, searched for literally, and `match`, `matchAll` and `search` (which JavaScript defines
 * as compiling their argument) are not guest methods. The linear regex engine and the methods
 * over it live in `src/lang` (`regex.ts`, `regex-string-methods.ts`), for `compilePredicate`.
 *
 * The caller supplies the meters: `alloc(bytes)` before an allocation, `steps(n)` for work.
 * Both throw to refuse. This module imports nothing.
 */

export interface Meters {
  alloc(bytes: number): void
  steps(n: number): void
}

/**
 * Fuel per STEP of a run's meter. A step pays for 2 ns at the pace fuel is held to (100 µs a
 * unit). Every charge this module makes, and every charge the runtime makes through its step
 * meter (`stepFuel`), is a count of these.
 */
export const FUEL_PER_METER_STEP = 0.00002

// ---------------------------------------------------------------- substitution

/** A match of a string, as a RANGE of the input: nothing is sliced until it is charged. */
interface Substitution {
  start: number
  end: number
}

/**
 * A replacement template, parsed once into pieces: literal text, or a reference to the match
 * (`$&`), to what precedes it or to what follows it. With a string pattern there are no
 * groups, so `$1` and `$<name>` are the text they are written as, as in JavaScript.
 */
type Piece = { lit: string } | { ref: 'match' | 'before' | 'after' }

/** Steps charged per character of a replacement template, to parse it. */
export const REPLACEMENT_STEPS_PER_CHAR = 24

function parseReplacement(repl: string, m: Meters): Piece[] {
  // One pass. The loop gathers literal text a character at a time, which costs up to 37 ns a
  // character on Node 22 (measured on 400,000-character templates, 2026-12-13); its old price
  // was one step, 2 ns. Charged for what it takes.
  m.steps(repl.length * REPLACEMENT_STEPS_PER_CHAR + 1)
  m.alloc(repl.length * 2 + 64)
  const pieces: Piece[] = []
  let lit = ''
  for (let i = 0; i < repl.length; i++) {
    const c = repl[i]
    if (c !== '$' || i + 1 >= repl.length) {
      lit += c
      continue
    }
    const n = repl[i + 1]
    const push = (p: Piece) => {
      if (lit) pieces.push({ lit })
      lit = ''
      pieces.push(p)
      i++
    }
    if (n === '$') {
      lit += '$'
      i++
    } else if (n === '&') push({ ref: 'match' })
    else if (n === '`') push({ ref: 'before' })
    else if (n === "'") push({ ref: 'after' })
    else lit += '$'
  }
  if (lit) pieces.push({ lit })
  return pieces
}

/** The input range a piece copies, or its literal text. */
function pieceSource(
  p: Piece,
  sub: Substitution,
  s: string
): string | [number, number] {
  if ('lit' in p) return p.lit
  return p.ref === 'match'
    ? [sub.start, sub.end]
    : p.ref === 'before'
    ? [0, sub.start]
    : [sub.end, s.length]
}

/** A template's shape, summed once: its literal length and how often each reference occurs. */
interface TemplateShape {
  literal: number
  match: number
  before: number
  after: number
}

function shapeOf(pieces: Piece[]): TemplateShape {
  const t: TemplateShape = { literal: 0, match: 0, before: 0, after: 0 }
  for (const p of pieces)
    if ('lit' in p) t.literal += p.lit.length
    else t[p.ref]++
  return t
}

/** The exact length one substitution produces, without building it. */
const substitutionLength = (t: TemplateShape, sub: Substitution, n: number) =>
  t.literal +
  t.match * (sub.end - sub.start) +
  t.before * sub.start +
  t.after * (n - sub.end)

/**
 * Build `s` with each substitution applied. Each substitution is charged BEFORE it is built (M4):
 * its exact output length, computed from the template's shape, and a step per template piece, so
 * neither a huge output nor a long template of empty references runs ahead of the budget.
 */
function substitute(
  s: string,
  subs: Substitution[],
  repl: string,
  m: Meters
): string {
  if (!subs.length) return s
  const pieces = parseReplacement(repl, m)
  const shape = shapeOf(pieces)
  // A piece appended is about 20 ns, not the 2 ns of one step: charged as a character scanned
  // is (0.14.7; 2,000 matches of a 40-piece template ran at 94 µs per fuel, at the ceiling).
  m.steps(pieces.length * SCAN_STEPS_PER_CHAR)
  m.alloc(64)
  let out = ''
  let last = 0
  for (const sub of subs) {
    m.steps((pieces.length + 1) * SCAN_STEPS_PER_CHAR)
    m.alloc((sub.start - last + substitutionLength(shape, sub, s.length)) * 2)
    out += s.slice(last, sub.start)
    for (const p of pieces) {
      const from = pieceSource(p, sub, s)
      out += typeof from === 'string' ? from : s.slice(from[0], from[1])
    }
    last = sub.end
  }
  m.alloc((s.length - last) * 2)
  return out + s.slice(last)
}

// ---------------------------------------------------------------- the search

/**
 * A needle up to this long is found by the engine's own search; a longer one by the VM's.
 *
 * Both engines search for a long needle in time that can grow with |haystack| × |needle|: their
 * skip tables cover a bounded suffix of the needle, and a needle with its mismatch in the
 * middle defeats them. Up to 128 characters both stay within a few nanoseconds a haystack
 * character on every needle tried; 64 leaves a margin under that.
 */
export const NATIVE_NEEDLE_MAX = 64

/**
 * Steps charged per haystack character a search passes: the method table's price for a scan
 * (`STRING_FUEL_PER_CHAR`), in the unit this module's `steps` meter is priced in
 * (`FUEL_PER_METER_STEP`). `string-search.test.ts` holds the three numbers together.
 */
export const SCAN_STEPS_PER_CHAR = 5

/** `position` as JavaScript reads it for `indexOf` and `includes`: an integer within the string. */
function searchStart(from: number | undefined, n: number): number {
  const pos = from === undefined || Number.isNaN(from) ? 0 : Math.trunc(from)
  return Math.min(Math.max(pos, 0), n)
}

/**
 * A search for `p` in `s`, prepared ONCE per operation: `next(i)` is the first index of `p` at
 * or after `i`, or -1. Its work is linear in |s| + |p| whatever the two strings hold, and paid
 * for: a short needle pays for the rest of the haystack before the engine's search runs (which
 * is linear for it), and a long one runs the VM's own search (Knuth-Morris-Pratt), charged as
 * it goes. One searcher serves every match of a `split` or a `replaceAll`, so the haystack is
 * paid for once however many matches there are.
 *
 * `p` is not empty: each caller gives the empty needle its own meaning.
 */
export function searcher(
  s: string,
  p: string,
  from: number,
  m: Meters
): (i: number) => number {
  const n = s.length
  const k = p.length
  if (k > n - from) return () => -1
  if (k <= NATIVE_NEEDLE_MAX) {
    m.steps((n - from) * SCAN_STEPS_PER_CHAR)
    return (i) => s.indexOf(p, i)
  }
  // The failure table: fail[j] is the length of the longest proper prefix of p[0..j] that is
  // also its suffix.
  m.alloc(k * 4 + 16)
  m.steps(k * SCAN_STEPS_PER_CHAR)
  const fail = new Int32Array(k)
  for (let i = 1, j = 0; i < k; i++) {
    const c = p.charCodeAt(i)
    while (j > 0 && c !== p.charCodeAt(j)) j = fail[j - 1]
    if (c === p.charCodeAt(j)) j++
    fail[i] = j
  }
  return (start) => {
    let steps = 0
    for (let i = start, j = 0; i < n; i++) {
      // not enough haystack left for the rest of the needle
      if (n - i < k - j) break
      const c = s.charCodeAt(i)
      while (j > 0 && c !== p.charCodeAt(j)) {
        j = fail[j - 1]
        steps++
      }
      if (c === p.charCodeAt(j)) j++
      if (j === k) {
        m.steps((steps + 1) * SCAN_STEPS_PER_CHAR)
        return i - k + 1
      }
      if (++steps >= 4096) {
        m.steps(steps * SCAN_STEPS_PER_CHAR)
        steps = 0
      }
    }
    m.steps(steps * SCAN_STEPS_PER_CHAR)
    return -1
  }
}

/**
 * A search with no needle searches for the text "undefined", as JavaScript does:
 * `'abc'.indexOf()` is -1 and `'undefined x'.includes()` is true. (For one build these threw an
 * engine's TypeError text instead; 0.14.7 review, m4.)
 */
const needleOf = (p: string | undefined): string =>
  p === undefined ? 'undefined' : p

/** `s.indexOf(p, from)` as JavaScript computes it, in time linear in |s| + |p|, charged. */
export function indexOf(
  s: string,
  p: string | undefined,
  from: number | undefined,
  m: Meters
): number {
  p = needleOf(p)
  const start = searchStart(from, s.length)
  if (p.length === 0) return start
  return searcher(s, p, start, m)(start)
}

// ---------------------------------------------------------------- the Unicode library

/**
 * `normalize` and `localeCompare` are the host's Unicode library (ICU, in both engines), and
 * the VM does not know what that library costs.
 *
 * It tried to. It priced the two by length (0.14.5), then by the square of each run of
 * combining marks (0.14.7's first attempt: collation is cubic where a mark starts a
 * contraction), then stopped pricing and REFUSED long runs of marks instead (its second: the
 * library also composes across characters that are not marks, a Hangul jamo or U+16D67, so
 * text with no long run of marks was still quadratic). A formula and a character class are the
 * same mistake: both are a guess about the insides of code the VM does not own.
 *
 * So no guess decides the cost any more. What bounds a call is the LENGTH of what it is
 * given, and what is charged is the worst the engines do to ANY text of that length:
 *
 *   - neither method takes text longer than `UNICODE_TEXT_MAX` characters. At that length
 *     the worst `normalize` call found is 4 ms on Bun and 1 ms on Node, and the worst
 *     `localeCompare` 1 ms, over every code point the host has, in six arrangements each
 *     (measured 2026-12-13; `string-reorder.test.ts` measures it again on every run);
 *   - `normalize` is charged the SQUARE of the length, because quadratic is what the library
 *     can do; `localeCompare` a flat rate per character, its worst;
 *   - text that is entirely ASCII never reaches the library through `normalize`: every
 *     normalization form leaves ASCII as it is, which is a fact about Unicode and not about a
 *     library, so the VM answers it. That is the only thing content decides.
 *
 * `localeCompare` also still refuses a run of more than `MARK_RUN_MAX` combining marks. That
 * is one more refusal (the cubic case sits there), never a lower price.
 */
export const UNICODE_TEXT_MAX = 1024

/** The longest run of combining marks `localeCompare` takes: the stream-safe limit, UAX #15. */
export const MARK_RUN_MAX = 30

/**
 * Characters that are not combining marks themselves but turn into one under compatibility
 * normalization (the halfwidth voiced sound marks become U+3099 and U+309A). Part of the
 * class of marks `localeCompare`'s run limit counts; `string-reorder.test.ts` derives the set
 * from the host and fails if the host knows another.
 */
export const COMPAT_NONSTARTERS = '\uFF9E\uFF9F'

/**
 * A run of marks one past the limit, at most: a run of a million is one short match and a
 * refusal, never a million-character match.
 */
const NONSTARTER_RUN = /[\p{M}\uFF9E\uFF9F]{31}/u

/** One pass, to the first character that is not ASCII (a UTF-16 unit of 0x80 or more). */
const NON_ASCII = /[\u0080-\uffff]/
const asciiOnly = (s: string): boolean => !NON_ASCII.test(s)

/** Units charged per character for looking at a string before the library sees it. */
export const UNICODE_SCAN_UNITS_PER_CHAR = 8

/**
 * Units charged per character SQUARED to normalize text that is not ASCII. The worst found at
 * the limit is 3.9 ns per character squared on Bun and 1.1 on Node (the Tibetan vowel signs
 * that decompose in two, after a run of accents); a unit is paid for at 10 ns, so this leaves
 * a factor of two on the slower engine.
 */
export const NORMALIZE_UNITS_PER_CHAR_SQUARED = 0.8

/**
 * Units charged per character to compare text that is not ASCII. The worst found inside the
 * limits is 467 ns a character on Bun and 370 on Node (U+0F71, which also starts collation
 * contractions), linear in the length; a unit is paid for at 10 ns.
 */
export const COLLATE_UNITS_PER_CHAR = 120

/**
 * `s.normalize(form)`. ASCII is returned as it is, without the library; anything else is
 * limited to `UNICODE_TEXT_MAX` characters and charged the square of its length before the
 * library runs. NFKD expands one code point to as many as 18 (U+FDFA), which is what the
 * allocation covers.
 */
export function normalize(
  s: string,
  form: string | undefined,
  m: Meters
): string {
  // an invalid form is the engine's own RangeError, whatever the text is
  ''.normalize(form)
  m.steps(s.length * SCAN_STEPS_PER_CHAR)
  if (asciiOnly(s)) return s
  if (s.length > UNICODE_TEXT_MAX)
    throw new TypeError(
      `normalize takes at most ${UNICODE_TEXT_MAX} characters of text that is not plain ASCII (got ${s.length})`
    )
  m.steps(
    Math.ceil(
      s.length * s.length * NORMALIZE_UNITS_PER_CHAR_SQUARED +
        s.length * UNICODE_SCAN_UNITS_PER_CHAR
    ) * SCAN_STEPS_PER_CHAR
  )
  m.alloc(18 * s.length * 2 + 64)
  return s.normalize(form)
}

/** How many code points a short string holds (a surrogate pair is one). */
function codePoints(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    // skip the low half of a pair
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) i++
    n++
  }
  return n
}

/**
 * `s.localeCompare(other)`. Each string is limited to `UNICODE_TEXT_MAX` characters (that also
 * bounds what the library allocates as it compares, up to 355 bytes a character, which no
 * budget sees: two strings of 400,000 U+FDFA took 300 MB), neither may hold a run of more
 * than `MARK_RUN_MAX` marks, and the comparison is charged at its worst rate before it runs.
 */
export function localeCompare(
  s: string,
  other: string | undefined,
  m: Meters
): number {
  other = needleOf(other)
  for (const [text, which] of [
    [s, 'a string'],
    [other, 'an argument'],
  ] as const)
    if (text.length > UNICODE_TEXT_MAX)
      throw new TypeError(
        `localeCompare takes ${which} of at most ${UNICODE_TEXT_MAX} characters (got ${text.length}); compare long strings with < and ===`
      )
  const length = s.length + other.length
  m.steps(length * SCAN_STEPS_PER_CHAR)
  if (asciiOnly(s) && asciiOnly(other)) {
    // no marks and no long contractions: the library's plain path
    m.steps(length * UNICODE_SCAN_UNITS_PER_CHAR * SCAN_STEPS_PER_CHAR)
    return s.localeCompare(other)
  }
  for (const text of [s, other]) {
    const run = NONSTARTER_RUN.exec(text)
    // The limit is in MARKS. One outside the basic plane is two UTF-16 units, and the
    // pattern counts code points, so a match is always one mark too many.
    if (run && codePoints(run[0]) > MARK_RUN_MAX)
      throw new TypeError(
        `localeCompare refuses text with more than ${MARK_RUN_MAX} combining marks in a row (at index ${run.index})`
      )
  }
  m.steps(length * COLLATE_UNITS_PER_CHAR * SCAN_STEPS_PER_CHAR)
  return s.localeCompare(other)
}

// ---------------------------------------------------------------- the methods

/** `s.replace(pattern, repl)` for a string pattern: the first occurrence, literally. */
export function replace(
  s: string,
  pattern: string,
  repl: string,
  m: Meters
): string {
  const at = indexOf(s, pattern, 0, m)
  if (at === -1) return s
  return substitute(s, [{ start: at, end: at + pattern.length }], repl, m)
}

/** `s.replaceAll(pattern, repl)` for a string pattern: every occurrence, none overlapping. */
export function replaceAll(
  s: string,
  pattern: string,
  repl: string,
  m: Meters
): string {
  const subs: Substitution[] = []
  if (pattern === '') {
    // the empty string matches before every character, and at the end
    for (let at = 0; at <= s.length; at++) {
      m.alloc(64)
      subs.push({ start: at, end: at })
    }
    return substitute(s, subs, repl, m)
  }
  const next = searcher(s, pattern, 0, m)
  for (let at = next(0); at !== -1; at = next(at + pattern.length)) {
    m.alloc(64)
    subs.push({ start: at, end: at + pattern.length })
  }
  return substitute(s, subs, repl, m)
}

/** `split(separator, limit)` with a string separator, literally. Every piece is charged as it
 * is made. */
export function split(
  s: string,
  sep: string | undefined,
  limit: number | undefined,
  m: Meters
): string[] {
  const lim = limit === undefined ? 2 ** 32 - 1 : limit >>> 0
  const out: string[] = []
  const push = (piece: string) => {
    m.alloc(piece.length * 2 + 32)
    out.push(piece)
  }
  if (lim === 0) return out
  if (sep === undefined) {
    push(s)
    return out
  }
  if (sep === '') {
    // by code UNIT, as JavaScript splits a string on ''
    for (let i = 0; i < s.length && out.length < lim; i++) push(s[i])
    return out
  }
  let p = 0
  const next = searcher(s, sep, 0, m)
  for (let at = next(0); at !== -1 && out.length < lim; at = next(p)) {
    push(s.slice(p, at))
    p = at + sep.length
  }
  if (out.length < lim) push(s.slice(p))
  return out
}

/**
 * `s.lastIndexOf(p, from)` as JavaScript computes it, in O(|s| + |p|): a KMP search over the
 * reversed pattern, scanning backwards from the last start `from` allows. Both engines search
 * backwards naively, O(|s|·|p|), and the VM priced the call as a constant, so one call ran for
 * tens of seconds past the run's deadline (0.14.4 security review). Every step is charged as
 * the scan goes, in slices, so a call is refused before it runs long.
 */
export function lastIndexOf(
  s: string,
  p: string | undefined,
  from: number | undefined,
  m: Meters
): number {
  p = needleOf(p)
  const n = s.length
  const k = p.length
  // ToIntegerOrInfinity, with NaN (and an absent position) as +Infinity
  const pos =
    from === undefined || Number.isNaN(from) ? Infinity : Math.trunc(from)
  const start = Math.min(Math.max(pos, 0), n)
  if (k === 0) return start
  const last = Math.min(start, n - k)
  if (last < 0) return -1
  // The failure table of the reversed pattern: rp[j] = p[k - 1 - j].
  // Charged at the forward search's rate. It was a fifth of that, which ran the scan at up to
  // 260 microseconds a unit of fuel (0.14.7 review, m1).
  m.alloc(k * 4 + 16)
  m.steps(k * SCAN_STEPS_PER_CHAR)
  const fail = new Int32Array(k)
  for (let i = 1, j = 0; i < k; i++) {
    const c = p.charCodeAt(k - 1 - i)
    while (j > 0 && c !== p.charCodeAt(k - 1 - j)) j = fail[j - 1]
    if (c === p.charCodeAt(k - 1 - j)) j++
    fail[i] = j
  }
  let steps = 0
  for (let i = last + k - 1, j = 0; i >= 0; i--) {
    const c = s.charCodeAt(i)
    while (j > 0 && c !== p.charCodeAt(k - 1 - j)) {
      j = fail[j - 1]
      steps++
    }
    if (c === p.charCodeAt(k - 1 - j)) j++
    if (j === k) {
      m.steps((steps + 1) * SCAN_STEPS_PER_CHAR)
      return i
    }
    if (++steps >= 4096) {
      m.steps(steps * SCAN_STEPS_PER_CHAR)
      steps = 0
    }
  }
  m.steps(steps * SCAN_STEPS_PER_CHAR)
  return -1
}
