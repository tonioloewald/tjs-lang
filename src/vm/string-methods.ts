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
import {
  GROUP_NAME_MAX,
  compileRegex,
  execRegex,
  isGuestRegex,
  regexScratch,
  threadBytes,
  type GuestRegex,
  type RegexMatch,
} from './regex'

export interface Meters {
  alloc(bytes: number): void
  steps(n: number): void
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
  const re = isGuestRegex(p) ? p : compileRegex(String(p), '', m.steps, m.alloc)
  m.alloc(threadBytes(re))
  const scratch = regexScratch(re)
  return {
    re,
    exec: (s, from, sticky) => execRegex(re, s, from, m.steps, sticky, scratch),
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
 * unit past an empty `u` match and looped — rc.2 ninth re-review M1). */
export function allMatches(
  p: Prepared,
  s: string,
  m: Meters,
  all = p.re.global,
  start = 0
): RegexMatch[] {
  const out: RegexMatch[] = []
  let from = start
  while (from <= s.length) {
    const hit = p.exec(s, from)
    if (!hit) break
    m.alloc(64 + hit.captures.length * 24) // the match record, a slot per group
    out.push(hit)
    if (!all) break
    // past an empty match by one character, so the scan always advances
    from = hit.end === hit.index ? advance(s, hit.end, p.re.unicode) : hit.end
  }
  return out
}

/** JavaScript's match array for one hit — `index`, `input` and `groups` — charged first. */
export function matchArray(hit: RegexMatch, s: string, m: Meters): any {
  m.alloc(
    hit.captures.reduce((n, c) => n + (c ? (c[1] - c[0]) * 2 : 0) + 16, 0) +
      hit.names.size * 48 +
      128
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
  let lit = ''
  let noClose = false
  for (let i = 0; i < repl.length; i++) {
    const c = repl[i]
    if (c !== '$' || i + 1 >= repl.length) {
      lit += c
      continue
    }
    const n = repl[i + 1]
    const push = (p: Piece, skip: number) => {
      if (lit) pieces.push({ lit })
      lit = ''
      pieces.push(p)
      i += skip
    }
    if (n === '$') {
      lit += '$'
      i++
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
      else lit += '$'
    } else if (n === '<' && hasNames && !noClose) {
      const close = repl.indexOf('>', i + 2)
      if (close === -1) {
        noClose = true
        lit += '$'
      } else push({ name: repl.slice(i + 2, close) }, close - i)
    } else lit += '$'
  }
  if (lit) pieces.push({ lit })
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
   * one never matches, so it is never keyed (V8 hashes a long string by its length alone) */
  names: Map<string, number>
}

function shapeOf(pieces: Piece[]): TemplateShape {
  const t: TemplateShape = {
    literal: 0,
    match: 0,
    before: 0,
    after: 0,
    groups: new Map(),
    names: new Map(),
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
 * Build `s` with each substitution applied. Each substitution is charged BEFORE it is built (M4):
 * its exact output length, computed from the template's shape, and a step per template piece, so
 * neither a huge output nor a long template of empty references runs ahead of the budget.
 */
function substitute(
  s: string,
  subs: Substitution[],
  repl: string,
  groupCount: number,
  hasNames: boolean,
  m: Meters
): string {
  if (!subs.length) return s
  const pieces = parseReplacement(repl, groupCount, hasNames, m)
  const shape = shapeOf(pieces)
  m.steps(pieces.length)
  m.alloc(64)
  let out = ''
  let last = 0
  for (const sub of subs) {
    m.steps(pieces.length + 1)
    m.alloc((sub.start - last + substitutionLength(shape, sub, s.length)) * 2)
    out += s.slice(last, sub.start)
    for (const p of pieces) {
      const from = pieceSource(p, sub, s)
      if (from !== undefined)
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

// ---------------------------------------------------------------- reordering

/**
 * Characters that are not combining marks themselves but turn into one under compatibility
 * normalization (the halfwidth voiced sound marks become U+3099 and U+309A), so they take part
 * in the same reordering. `string-reorder.test.ts` derives this set from the host and fails if
 * the host knows another.
 */
export const COMPAT_NONSTARTERS = '\uFF9E\uFF9F'

/**
 * The longest run of combining marks `normalize` and `localeCompare` take: the Unicode
 * stream-safe limit (UAX #15). Real text stays far under it; decorated ("Zalgo") text does not.
 */
export const MARK_RUN_MAX = 30

/** The longest string `localeCompare` takes, either side. */
export const LOCALE_COMPARE_MAX = 4096

/**
 * A run of four or more characters that normalization may have to reorder. It stops at one
 * past the limit, so a run of a million marks is one short match and a refusal, never a
 * million-character match.
 */
const NONSTARTER_RUN = /[\p{M}\uFF9E\uFF9F]{4,31}/gu

/**
 * Units charged per character before anything looks at the string: the scan below (up to 30 ns
 * a character on Node, for text that is all short runs), and whatever the library does with a
 * run shorter than the four the scan reports.
 */
export const REORDER_UNITS_PER_CHAR = 8

/**
 * Units charged for each mark in a run of four or more, on top of the flat charge. Set from
 * the worst the engines do INSIDE the limit, measured over every mark the host knows and seven
 * arrangements of a full run (2026-12-13): `normalize` 116 ns a character on Bun and 42 on
 * Node (the Tibetan vowel signs that decompose in two), `localeCompare` 550 and 390 (U+0F71,
 * which also starts collation contractions; every other mark is under 115). A unit is paid for
 * at 10 ns, so these leave a factor of two.
 */
export const NORMALIZE_UNITS_PER_RUN_MARK = 30
export const COLLATE_UNITS_PER_RUN_MARK = 120

/**
 * Refuse text the Unicode library cannot be trusted with, and pay for the rest, before it runs.
 *
 * The engines' library (ICU, in both) works on the stretch between two base characters, and
 * what it does to a stretch of L marks is not linear: normalization sorts it by insertion (L²),
 * and collation is cubic when the marks include one that starts a contraction. 80,000 marks
 * took 2.5 to 9 s to normalize; 2,740 holding U+0F71 took 4 to 5 s to compare, on default fuel.
 *
 * The VM priced those from a formula for the library's algorithm three times (0.14.5, 0.14.7's
 * first attempt, and the review of it) and the formula was wrong each time. So it no longer
 * tries. It BOUNDS THE INPUT instead: a run longer than `MARK_RUN_MAX` is refused. With every
 * stretch at most 31 characters, the work on one is bounded whatever its exponent, and the
 * whole string costs in proportion to its length: measured at 1 K to 64 K characters, the
 * worst case is the same nanoseconds per character. The charge is that measured worst case.
 * The run is whatever the HOST calls a mark, and `string-reorder.test.ts` times every one of
 * them, so a host whose library does worse says so.
 */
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

function boundedMarks(
  s: string,
  what: string,
  unitsPerRunMark: number,
  m: Meters
): void {
  m.steps(s.length * REORDER_UNITS_PER_CHAR * SCAN_STEPS_PER_CHAR)
  let inRuns = 0
  for (const run of s.matchAll(NONSTARTER_RUN)) {
    const units = run[0].length
    // The limit is in MARKS. One outside the basic plane (U+1D165) is two UTF-16 units, so
    // the length alone refused sixteen of them as if they were thirty-two.
    if (units > MARK_RUN_MAX && codePoints(run[0]) > MARK_RUN_MAX)
      throw new TypeError(
        `${what} refuses text with more than ${MARK_RUN_MAX} combining marks in a row (at index ${run.index})`
      )
    inRuns += units
  }
  if (inRuns) m.steps(inRuns * unitsPerRunMark * SCAN_STEPS_PER_CHAR)
}

/** `s.normalize(form)`, bounded and paid for first. NFKD expands one code point to as many
 * as 18 (U+FDFA), which is what the allocation covers. */
export function normalize(
  s: string,
  form: string | undefined,
  m: Meters
): string {
  boundedMarks(s, 'normalize', NORMALIZE_UNITS_PER_RUN_MARK, m)
  m.alloc(18 * s.length * 2 + 64)
  return s.normalize(form)
}

/**
 * `s.localeCompare(other)`: collation normalizes both strings as it goes, so both are bounded
 * and paid for. Each is also held to `LOCALE_COMPARE_MAX` characters: comparing allocates up
 * to 355 bytes a character inside the library, which no budget sees (two strings of 400,000
 * U+FDFA took 300 MB), and a length limit bounds that without a model of the library's buffers.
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
    if (text.length > LOCALE_COMPARE_MAX)
      throw new TypeError(
        `localeCompare refuses ${which} longer than ${LOCALE_COMPARE_MAX} characters (${text.length}); compare long strings with < and ===`
      )
  boundedMarks(s, 'localeCompare', COLLATE_UNITS_PER_RUN_MARK, m)
  boundedMarks(other, 'localeCompare', COLLATE_UNITS_PER_RUN_MARK, m)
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
      0,
      false,
      m
    )
  }
  return replaceHits(s, allMatches(prepare(pattern, m), s, m), repl, m)
}

/** Apply a replacement to matches already found: a template (`$1`, `$<name>`, …) charged
 * before it is built, or a function called per match as JavaScript calls it, each piece
 * charged before it is appended. Shared with the predicate adapter. */
export function replaceHits(
  s: string,
  hits: RegexMatch[],
  repl: string | ((...args: any[]) => unknown),
  m: Meters
): string {
  if (typeof repl !== 'function') {
    const groups = hits[0] ? hits[0].captures.length - 1 : 0
    return substitute(
      s,
      hits.map(substitutionOf),
      repl,
      groups,
      !!hits[0]?.names.size,
      m
    )
  }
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
  const subs: Substitution[] = []
  if (pattern === '') {
    // the empty string matches before every character, and at the end
    for (let at = 0; at <= s.length; at++) {
      m.alloc(64)
      subs.push({ start: at, end: at, captures: [[at, at]], names: null })
    }
    return substitute(s, subs, repl, 0, false, m)
  }
  const next = searcher(s, pattern, 0, m)
  for (let at = next(0); at !== -1; at = next(at + pattern.length)) {
    m.alloc(64)
    const end = at + pattern.length
    subs.push({ start: at, end, captures: [[at, end]], names: null })
  }
  return substitute(s, subs, repl, 0, false, m)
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
  const hits = allMatches(p, s, m)
  if (!hits.length) return null
  m.alloc(hits.reduce((n, h) => n + (h.end - h.index) * 2 + 8, 0) + 64)
  return hits.map((h) => s.slice(h.index, h.end))
}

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
    m.alloc((piece?.length ?? 0) * 2 + 32)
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
