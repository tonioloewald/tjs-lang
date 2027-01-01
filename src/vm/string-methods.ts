/**
 * `replace`, `replaceAll`, `match`, `search` and `split` — implemented by the VM over its own
 * regex engine (`regex.ts`), instead of handed to the host's.
 *
 * Two reasons. The host's versions run the host's backtracking engine (and compile a string
 * pattern into one), which no budget can interrupt. And their OUTPUT could only be bounded in
 * advance, from a model of what they would produce — the rc.2 reviews found that model wrong
 * three ways (one `$'` per match where there were fifty; O(n²) for `$1`; capture groups).
 * Here the output is computed by the VM, so it is charged EXACTLY: each method knows the length
 * of what it is about to build before it builds it. Semantics follow the specification
 * (GetSubstitution, AdvanceStringIndex, the RegExp split algorithm), and are held to the native
 * methods by `string-methods.test.ts`.
 *
 * The caller supplies the meters: `alloc(bytes)` before an allocation, `steps(n)` for regex work.
 * Both throw to refuse. This module imports nothing from the VM.
 */
import { NameMap } from './guest-key-map'
import {
  GROUP_NAME_MAX,
  compileCharge,
  compileRegex,
  matchCharge,
  execRegex,
  isGuestRegex,
  regexScratch,
  threadBytes,
  type GuestRegex,
  type RegexMatch,
} from './regex'

/**
 * The same text in one piece. An engine keeps `a + b` as a node that points at both, about 32 bytes, so
 * text grown a character at a time held twelve times its length. Reading a character makes it whole, if
 * the answer is used: `charCodeAt` is dropped where it isn't.
 */
const whole = (text: string): string =>
  text.charCodeAt(0) === 0xffff ? text.slice(0) : text

export interface Meters {
  alloc(bytes: number): void
  steps(n: number): void
  /**
   * Called once for each call into the regex engine, for what a call costs beyond the work
   * the engine counts (`REGEX_STEPS_PER_CALL`). The VM's meters charge it; a caller that
   * leaves it out pays for the engine's counted work only.
   */
  call?(): void
}

/** A string pattern, or a regex. A STRING passed to match/search is compiled as a pattern, as
 * JavaScript does (`'a.c'.search('.')` is 0); to replace/replaceAll/split it is literal. */
export type Pattern = string | GuestRegex

/** A regex prepared for ONE operation: its compile work charged, its worst-case thread memory
 * (including the visited-state table) charged once, and one scratch table shared by every match
 * the operation runs — so a split that matches at each position does not rebuild it each time,
 * and nothing outlives the operation (rc.2 eighth re-review B1, ninth re-review B1). */
export interface Prepared {
  re: GuestRegex
  exec(s: string, from: number, sticky?: boolean): RegexMatch | null
}

export function prepare(p: Pattern, m: Meters): Prepared {
  // a string pattern is compiled here: its program charged as it is built, like a literal's
  const re = isGuestRegex(p)
    ? p
    : compileRegex(String(p), '', compileCharge(m.steps), m.alloc)
  m.alloc(threadBytes(re))
  const scratch = regexScratch(re)
  // the engine's work, at what a unit of it costs (REGEX_MATCH_STEPS_PER_WORK)
  const matching = matchCharge(m.steps)
  return {
    re,
    exec: (s, from, sticky) => {
      m.call?.()
      return execRegex(re, s, from, matching, sticky, scratch)
    },
  }
}

/** AdvanceStringIndex: past an empty match by one code unit, or one code point with `u`. */
export function advance(s: string, i: number, unicode: boolean): number {
  if (!unicode || i + 1 >= s.length) return i + 1
  const c = s.charCodeAt(i)
  const d = s.charCodeAt(i + 1)
  return c >= 0xd800 && c <= 0xdbff && d >= 0xdc00 && d <= 0xdfff
    ? i + 2
    : i + 1
}

/** Every match from 0, as `matchAll`/global methods find them; one match for a non-global regex.
 * The ONE copy of this loop: the predicate adapter reuses it (a second copy advanced one code
 * unit past an empty `u` match and looped — rc.2 ninth re-review M1).
 *
 * One at a time: a method that writes each match as it comes keeps no list of them. A list took up to
 * 430 bytes a match, and a short pattern on a long text has a hundred thousand. */
export function* eachMatch(
  p: Prepared,
  s: string,
  m: Meters,
  all = p.re.global,
  start = 0
): Generator<RegexMatch, void, undefined> {
  let from = start
  while (from <= s.length) {
    const hit = p.exec(s, from)
    if (!hit) break
    m.alloc(64 + hit.captures.length * 24) // the match record, a slot per group
    yield hit
    if (!all) break
    // past an empty match by one character, so the scan always advances
    from = hit.end === hit.index ? advance(s, hit.end, p.re.unicode) : hit.end
  }
}

/** The same as a list, for a caller that needs them all at once. */
export const allMatches = (
  ...args: Parameters<typeof eachMatch>
): RegexMatch[] => [...eachMatch(...args)]

/** A match array with nothing in it, and what one more capture adds: its slot, and its text's header. */
const MATCH_BYTES = 256
const CAPTURE_BYTES = 48
/** A named one again, in `groups`: the pair it is made from, its place in a wide object, its text. */
const NAMED_CAPTURE_BYTES = 192

/** JavaScript's match array for one hit — `index`, `input` and `groups` — charged first. */
export function matchArray(hit: RegexMatch, s: string, m: Meters): any {
  m.alloc(
    hit.captures.reduce(
      (n, c) => n + (c ? (c[1] - c[0]) * 2 : 0) + CAPTURE_BYTES,
      0
    ) +
      hit.names.size * NAMED_CAPTURE_BYTES +
      MATCH_BYTES
  )
  const text = (c: [number, number] | undefined) =>
    c ? s.slice(c[0], c[1]) : undefined
  const out: any = hit.captures.map(text)
  out.index = hit.index
  out.input = s
  out.groups = hit.names.size
    ? Object.assign(
        Object.create(null),
        Object.fromEntries(
          [...hit.names].map(([name, g]) => [name, text(hit.captures[g])])
        )
      )
    : undefined
  return out
}

// ---------------------------------------------------------------- substitution

/** A match, as RANGES of the input: nothing is sliced until it is charged and appended. */
interface Substitution {
  start: number
  end: number
  captures: Array<[number, number] | undefined>
  names: Map<string, number> | null
}

/** Parse a replacement template once into pieces: literal text, or a reference. */
type Piece =
  | { lit: string }
  | { ref: 'match' | 'before' | 'after' }
  | { group: number }
  | { name: string }

/** A piece of a template, in the list of them; one that names a group, with its place in the count of names. */
const PIECE_BYTES = 80
const NAMED_PIECE_BYTES = 256
/** What an engine keeps for one more run of literal text, until it is put together. */
const RUN_BYTES = 64

/** Steps charged per character of a replacement template, to parse it. */
export const REPLACEMENT_STEPS_PER_CHAR = 24

function parseReplacement(
  repl: string,
  groupCount: number,
  hasNames: boolean,
  m: Meters
): Piece[] {
  // Linear in the template: a `$<` scans to its `>` and skips past it, and once a scan finds
  // no `>` there is none to find, so no later `$<` looks again. (Each one used to look, to
  // the end of the template: `'$<'.repeat(n)` was n scans of n, 15 s for 641 fuel.)
  // The loop below gathers literal text a character at a time, which costs up to 37 ns a
  // character on Node 22 (measured on 400,000-character templates, 2026-12-13); its old price
  // was one step, 2 ns. Charged for what it takes.
  m.steps(repl.length * REPLACEMENT_STEPS_PER_CHAR + 1)
  m.alloc(repl.length * 2 + 64)
  const pieces: Piece[] = []
  // Literal text is taken a run at a time, up to the next reference: gathered a character at a time, a
  // template held sixteen times its length, in the nodes the engines keep for each `+`.
  let lit = ''
  let from = 0
  const take = (to: number) => {
    lit += repl.slice(from, to)
  }
  const endLiteral = () => {
    if (!lit) return
    m.alloc(PIECE_BYTES)
    pieces.push({ lit: whole(lit) })
    lit = ''
  }
  let noClose = false
  for (let i = 0; i < repl.length; i++) {
    if (repl[i] !== '$' || i + 1 >= repl.length) continue
    const n = repl[i + 1]
    const push = (p: Piece, skip: number, bytes = PIECE_BYTES) => {
      take(i)
      endLiteral()
      m.alloc(bytes)
      pieces.push(p)
      i += skip
      from = i + 1
    }
    if (n === '$') {
      // `$$` is one `$`: the first is kept
      m.alloc(RUN_BYTES)
      take(i + 1)
      i++
      from = i + 1
    } else if (n === '&') push({ ref: 'match' }, 1)
    else if (n === '`') push({ ref: 'before' }, 1)
    else if (n === "'") push({ ref: 'after' }, 1)
    else if (n >= '0' && n <= '9') {
      // two digits if that names a group, else one (GetSubstitution)
      const two = repl[i + 2]
      const nn = two >= '0' && two <= '9' ? Number(n + two) : -1
      if (nn >= 1 && nn <= groupCount) push({ group: nn }, 2)
      else if (Number(n) >= 1 && Number(n) <= groupCount)
        push({ group: Number(n) }, 1)
    } else if (n === '<' && hasNames && !noClose) {
      const close = repl.indexOf('>', i + 2)
      if (close === -1) noClose = true
      else
        push(
          { name: repl.slice(i + 2, close) },
          close - i,
          NAMED_PIECE_BYTES + 2 * (close - i)
        )
    }
  }
  take(repl.length)
  endLiteral()
  return pieces
}

/** The input range a piece copies, or its literal text. */
function pieceSource(
  p: Piece,
  sub: Substitution,
  s: string
): string | [number, number] | undefined {
  if ('lit' in p) return p.lit
  if ('ref' in p)
    return p.ref === 'match'
      ? [sub.start, sub.end]
      : p.ref === 'before'
      ? [0, sub.start]
      : [sub.end, s.length]
  if ('group' in p) return sub.captures[p.group]
  // a name longer than any group name names no group (and is never a native key)
  const g = p.name.length <= GROUP_NAME_MAX ? sub.names?.get(p.name) : undefined
  return g === undefined ? undefined : sub.captures[g]
}

const substitutionOf = (hit: RegexMatch): Substitution => ({
  start: hit.index,
  end: hit.end,
  captures: hit.captures,
  names: hit.names.size ? hit.names : null,
})

/** A template's shape, summed once: its literal length and how often each reference occurs. */
interface TemplateShape {
  literal: number
  match: number
  before: number
  after: number
  groups: Map<number, number>
  /** `$<name>` references that can name a group (at most GROUP_NAME_MAX characters): a longer
   * one never matches, so it is never keyed (V8 hashes a long string by its length alone). A
   * NameMap, because the text is the guest's and may write a number (guest-key-map.ts) */
  names: NameMap<number>
}

function shapeOf(pieces: Piece[]): TemplateShape {
  const t: TemplateShape = {
    literal: 0,
    match: 0,
    before: 0,
    after: 0,
    groups: new Map(),
    names: new NameMap(),
  }
  for (const p of pieces)
    if ('lit' in p) t.literal += p.lit.length
    else if ('ref' in p) t[p.ref]++
    else if ('group' in p)
      t.groups.set(p.group, (t.groups.get(p.group) ?? 0) + 1)
    else if (p.name.length <= GROUP_NAME_MAX)
      t.names.set(p.name, (t.names.get(p.name) ?? 0) + 1)
  return t
}

const spanLength = (c: [number, number] | undefined) => (c ? c[1] - c[0] : 0)

/** The exact length one substitution produces, in O(distinct references), without building it. */
function substitutionLength(t: TemplateShape, sub: Substitution, n: number) {
  let length =
    t.literal +
    t.match * (sub.end - sub.start) +
    t.before * sub.start +
    t.after * (n - sub.end)
  for (const [g, k] of t.groups) length += k * spanLength(sub.captures[g])
  for (const [name, k] of t.names) {
    const g = sub.names?.get(name)
    if (g !== undefined) length += k * spanLength(sub.captures[g])
  }
  return length
}

/**
 * Text written a piece at a time. An engine keeps a node for every `+`, and a view for every slice, so short
 * pieces are put together every so many: the text itself is then nearly all that is held. A long piece stays
 * a view until the end, since its node is little beside it, and the budget may stop the writing first.
 */
class Written {
  private text = ''
  private pieces: string[] = []
  add(piece: string): void {
    if (piece.length > 256) {
      this.put()
      this.text += piece
    } else if (piece !== '' && this.pieces.push(piece) >= 1024) this.put()
  }
  private put(): void {
    if (this.pieces.length === 0) return
    this.text += this.pieces.join('')
    this.pieces.length = 0
  }
  done(): string {
    this.put()
    return whole(this.text)
  }
}

/**
 * Build `s` with each substitution applied. Each substitution is charged BEFORE it is built (M4):
 * its exact output length, computed from the template's shape, and a step per template piece, so
 * neither a huge output nor a long template of empty references runs ahead of the budget. The matches come
 * one at a time, and the template is read at the first, which says how many groups there are.
 */
function substitute(
  s: string,
  subs: Iterable<Substitution>,
  repl: string,
  m: Meters
): string {
  let template: { pieces: Piece[]; shape: TemplateShape } | undefined
  const out = new Written()
  let last = 0
  for (const sub of subs) {
    if (!template) {
      const pieces = parseReplacement(
        repl,
        sub.captures.length - 1,
        sub.names !== null,
        m
      )
      template = { pieces, shape: shapeOf(pieces) }
      // A piece appended is about 20 ns, not the 2 ns of one step: charged as a character scanned
      // is (0.14.7; 2,000 matches of a 40-piece template ran at 94 µs per fuel, at the ceiling).
      m.steps(pieces.length * SCAN_STEPS_PER_CHAR)
      m.alloc(64)
    }
    const { pieces, shape } = template
    m.steps((pieces.length + 1) * SCAN_STEPS_PER_CHAR)
    m.alloc((sub.start - last + substitutionLength(shape, sub, s.length)) * 2)
    out.add(s.slice(last, sub.start))
    for (const p of pieces) {
      const from = pieceSource(p, sub, s)
      if (from !== undefined)
        out.add(typeof from === 'string' ? from : s.slice(from[0], from[1]))
    }
    last = sub.end
  }
  if (!template) return s
  m.alloc((s.length - last) * 2)
  out.add(s.slice(last))
  return out.done()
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
 * (`REGEX_FUEL_PER_STEP`). `string-search.test.ts` holds the three numbers together.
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

export function replace(
  s: string,
  pattern: Pattern,
  repl: string,
  m: Meters
): string {
  if (!isGuestRegex(pattern)) {
    const at = indexOf(s, pattern, 0, m)
    if (at === -1) return s
    const end = at + pattern.length
    return substitute(
      s,
      [{ start: at, end, captures: [[at, end]], names: null }],
      repl,
      m
    )
  }
  return replaceHits(s, eachMatch(prepare(pattern, m), s, m), repl, m)
}

function* substitutions(hits: Iterable<RegexMatch>): Generator<Substitution> {
  for (const hit of hits) yield substitutionOf(hit)
}

/** Apply a replacement to each match: a template (`$1`, `$<name>`, …) charged
 * before it is built, or a function called per match as JavaScript calls it, each piece
 * charged before it is appended. Shared with the predicate adapter. */
export function replaceHits(
  s: string,
  hits: Iterable<RegexMatch>,
  repl: string | ((...args: any[]) => unknown),
  m: Meters
): string {
  if (typeof repl !== 'function')
    return substitute(s, substitutions(hits), repl, m)
  let out = ''
  let last = 0
  for (const hit of hits) {
    const a = matchArray(hit, s, m)
    const args = [...a, hit.index, s]
    if (a.groups) args.push(a.groups)
    const piece = String(repl(...args))
    m.alloc((hit.index - last + piece.length) * 2)
    out += s.slice(last, hit.index) + piece
    last = hit.end
  }
  m.alloc((s.length - last) * 2)
  return out + s.slice(last)
}

export function replaceAll(
  s: string,
  pattern: Pattern,
  repl: string,
  m: Meters
): string {
  if (isGuestRegex(pattern)) {
    if (!pattern.global)
      throw new TypeError('replaceAll must be called with a global RegExp')
    return replace(s, pattern, repl, m)
  }
  return substitute(s, textMatches(s, pattern, m), repl, m)
}

/** Every place `text` stands in `s`, none overlapping, one at a time. */
function* textMatches(
  s: string,
  text: string,
  m: Meters
): Generator<Substitution> {
  if (text === '') {
    // the empty string matches before every character, and at the end
    for (let at = 0; at <= s.length; at++) {
      m.alloc(64)
      yield { start: at, end: at, captures: [[at, at]], names: null }
    }
    return
  }
  const next = searcher(s, text, 0, m)
  for (let at = next(0); at !== -1; at = next(at + text.length)) {
    m.alloc(64)
    const end = at + text.length
    yield { start: at, end, captures: [[at, end]], names: null }
  }
}

export function search(s: string, pattern: Pattern, m: Meters): number {
  const hit = prepare(pattern, m).exec(s, 0)
  return hit ? hit.index : -1
}

/** JavaScript's match result: an array with `index`, `input` and `groups`, or every match. */
export function match(s: string, pattern: Pattern, m: Meters): unknown {
  const p = prepare(pattern, m)
  if (!p.re.global) {
    const hit = p.exec(s, 0)
    return hit ? matchArray(hit, s, m) : null
  }
  const found: string[] = []
  for (const h of eachMatch(p, s, m)) {
    m.alloc((h.end - h.index) * 2 + 8)
    found.push(s.slice(h.index, h.end))
  }
  if (!found.length) return null
  m.alloc(64)
  return found
}

/** A piece of a text in the list `split` gives: its slot, with the room a list is left, and its header. */
const PART_BYTES = 48

/** `split(separator, limit)` — a string separator literally, a regex by the specification's
 * algorithm (a match at each position, captures spliced in, empty matches not splitting at the
 * position they were found). Every piece is charged as it is made. */
export function split(
  s: string,
  sep: Pattern | undefined,
  limit: number | undefined,
  m: Meters
): string[] {
  const lim = limit === undefined ? 2 ** 32 - 1 : limit >>> 0
  const out: string[] = []
  const push = (piece: string | undefined) => {
    m.alloc((piece?.length ?? 0) * 2 + PART_BYTES)
    out.push(piece as string)
  }
  if (lim === 0) return out
  if (sep === undefined) {
    push(s)
    return out
  }
  if (!isGuestRegex(sep)) {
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
  const sepRe = prepare(sep, m)
  if (s.length === 0) {
    if (!sepRe.exec(s, 0, true)) push(s)
    return out
  }
  let p = 0
  let q = 0
  while (q < s.length) {
    const hit = sepRe.exec(s, q, true)
    if (!hit || hit.end === p) {
      q = advance(s, q, sepRe.re.unicode)
      continue
    }
    push(s.slice(p, q))
    if (out.length === lim) return out
    p = hit.end
    for (let g = 1; g < hit.captures.length; g++) {
      const c = hit.captures[g]
      push(c ? s.slice(c[0], c[1]) : undefined)
      if (out.length === lim) return out
    }
    q = p
  }
  push(s.slice(p))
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
