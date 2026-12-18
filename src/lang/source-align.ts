/**
 * Where did the user write this? Mapping offsets in PREPROCESSED source back to the source
 * the user wrote.
 *
 * `parse()` does not parse what the user wrote. `preprocess` first rewrites ~30 TJS
 * constructs into JavaScript, and several of them GENERATE code: a `Type` block becomes a
 * predicate wrapper with its own temporaries (`let __sc`, `throw new RangeError(…)`), a class
 * gains a `new Proxy(…)` wrapper, `given` lowers to a `switch`, polymorphic functions gain a
 * dispatcher. Some transforms add or remove lines (94 of 564 tjs blocks in the guides
 * changed line count, measured 2026-12-02), and many shift columns.
 *
 * Anything that reports positions from that AST — the linter, above all — was therefore
 * reporting on code nobody wrote, at lines that did not match the file (#4233: an `export
 * Type` produced "Unnecessary 'new' keyword … RangeError(...)" and "'let __sc' has no
 * initializer"). There is no source map through the transforms, and building one would mean
 * touching every one of them. This builds the equivalent after the fact, from the two texts.
 *
 * HOW: both texts are cut into tokens (identifiers and keywords, plus quoted strings) and
 * the two token sequences are aligned as a diff — patience-style anchors on tokens unique to
 * both sides, Myers on the gaps between them. A processed token that aligns with a user token
 * is the user's, and gets that token's position. A token that does not align was generated,
 * and has no position in the user's file. That last part is the point: a diagnostic whose
 * anchor did not align is about compiler output, and the user cannot act on it.
 *
 * WHY NOT A NAME LIST (`__` temporaries): generated code also binds ordinary names (`x` in a
 * Type's example check, `e` in its `catch`, `t, _, a` in the class proxy) and calls ordinary
 * constructors (`RangeError`, `Proxy`). A blocklist of what the transforms emit today is a
 * second copy of the transforms that drifts the first time one changes.
 */
import { blankDocComments, maskLiterals, scanLiterals } from '../strip-comments'

interface Token {
  text: string
  at: number
}

/**
 * Beyond this many edits in a gap with no unique anchors, the gap is left unaligned rather
 * than diffed: Myers keeps O(edits²) of trace. A gap like that is a wall of repeated tokens;
 * diagnostics anchored in it are dropped, which is the safe direction (silence, not noise).
 */
const MAX_GAP_EDITS = 2000
/** Patience recursion depth before a gap is handed straight to Myers. */
const MAX_DEPTH = 64

const WORD = /[A-Za-z_$][\w$]*/g

/**
 * Identifiers and keywords outside literals and comments, plus each quoted string as one
 * token (an object key can be a string, and a diagnostic can be anchored on it).
 */
function tokenize(source: string): Token[] {
  const masked = maskLiterals(source)
  const words: Token[] = []
  for (const m of masked.matchAll(WORD)) {
    // The tail of a numeric literal (`1e5`, `0x1f`) is not an identifier.
    if (/[0-9]/.test(masked[m.index! - 1] ?? '')) continue
    words.push({ text: m[0], at: m.index! })
  }
  const strings: Token[] = []
  for (const r of scanLiterals(source)) {
    if (r.kind !== 'string') continue
    // Prefixed so a string can never equal an identifier token.
    strings.push({
      text: `\0${source.slice(r.innerStart, r.innerEnd)}`,
      at: r.start,
    })
  }
  if (!strings.length) return words
  const out: Token[] = []
  let i = 0
  let j = 0
  while (i < words.length || j < strings.length) {
    if (
      j >= strings.length ||
      (i < words.length && words[i].at < strings[j].at)
    )
      out.push(words[i++])
    else out.push(strings[j++])
  }
  return out
}

/** `strong`: a unique-in-both anchor, or an edge of the whole file — evidence on its own. */
type OnMatch = (
  userIndex: number,
  processedIndex: number,
  strong?: boolean
) => void

export interface SourceAlignment {
  /**
   * The user-source offset of the first token in [start, end) of the PROCESSED source, or
   * `undefined` when that token was generated (or the range holds no token).
   */
  userOffset(start: number, end?: number): number | undefined
  /**
   * Identifiers the user wrote that have no counterpart in the processed source: code that
   * preprocessing consumed rather than translated. A parameter's type annotation (`p: Point`)
   * and the body of a `test` block are the common cases, and both READ names, so a tool
   * reasoning about the processed AST must assume these names are used.
   */
  unmatchedUserNames: Set<string>
}

/**
 * Align `user` with `processed`.
 *
 * `user` is read with its `/# … #/` doc comments blank (offsets kept, so the offsets handed
 * back are still the user's). The linter and the emitter pass text `preprocess` blanked; a
 * raw file gets the same alignment. Read as code, every word of a doc comment is a token the
 * user "wrote" with no counterpart in the processed source, so it lands in
 * `unmatchedUserNames`, where a variable that shares a name with a word of prose counts as
 * read (0.14.7 review, M4). `processed` is the compiler's own text and has none.
 */
export function alignSources(user: string, processed: string): SourceAlignment {
  user = blankDocComments(user)
  const a = tokenize(user)
  const b = tokenize(processed)
  // A token whose text never occurs on the other side cannot align, so it is dropped before
  // the diff. That removes nearly all generated temporaries (`__f`, `__tjs_rt`) and all
  // TJS-only syntax (`Type`, `given`), which keeps the edit distance small.
  const inA = new Set(a.map((t) => t.text))
  const inB = new Set(b.map((t) => t.text))
  const A = a.filter((t) => inB.has(t.text))
  const B = b.filter((t) => inA.has(t.text))

  const matched = new Int32Array(B.length).fill(-1)
  const strong = new Uint8Array(B.length)
  matchRange(A, 0, A.length, B, 0, B.length, 0, (i, j, isStrong) => {
    matched[j] = i
    if (isStrong) strong[j] = 1
  })

  // A match counts only if something CORROBORATES it: it is a strong anchor, or its
  // neighbour matched too (it sits in a run of the user's code). A diff will happily pair a
  // lone generated `break` (from a lowered `given`) with an unrelated `break` the user wrote
  // further down, because that is as long a common subsequence as any other. Generated code
  // rarely lines up with user code for two tokens running; user code nearly always does.
  const toUser = new Map<number, number>()
  for (let j = 0; j < B.length; j++) {
    const i = matched[j]
    if (i < 0) continue
    const run =
      (j > 0 && i > 0 && matched[j - 1] === i - 1) ||
      (j + 1 < B.length && matched[j + 1] === i + 1)
    if (run || strong[j]) toUser.set(B[j].at, A[i].at)
  }

  // Only tokens that could be REFERENCES: not a property (`.name`, `!.name`) and not a key
  // or a parameter's name (`name: …`). `cache.miss!.name` loses its `.name` to the bang
  // rewrite, which must not make a variable called `name` look used.
  const matchedUser = new Set(toUser.values())
  const userMasked = maskLiterals(user)
  const unmatchedUserNames = new Set<string>()
  for (const t of a) {
    if (t.text.startsWith('\0') || matchedUser.has(t.at)) continue
    let before = t.at - 1
    while (before >= 0 && /\s/.test(userMasked[before])) before--
    if (userMasked[before] === '.') continue
    let after = t.at + t.text.length
    while (after < userMasked.length && /\s/.test(userMasked[after])) after++
    if (userMasked[after] === ':') continue
    unmatchedUserNames.add(t.text)
  }

  const starts = b.map((t) => t.at)
  return {
    unmatchedUserNames,
    userOffset(start, end = start + 1) {
      // First processed token at or after `start` (binary search), if it lies before `end`.
      let lo = 0
      let hi = starts.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (starts[mid] < start) lo = mid + 1
        else hi = mid
      }
      if (lo >= starts.length || starts[lo] >= end) return undefined
      return toUser.get(starts[lo])
    },
  }
}

/** Patience diff over A[a0,a1) × B[b0,b1): unique-in-both anchors, recursing into gaps. */
function matchRange(
  A: Token[],
  a0: number,
  a1: number,
  B: Token[],
  b0: number,
  b1: number,
  depth: number,
  onMatch: OnMatch
): void {
  // The common prefix and suffix of the WHOLE file are as strong as an anchor; inside a gap
  // they are corroborated by the anchor that bounds the gap.
  const edge = depth === 0
  while (a0 < a1 && b0 < b1 && A[a0].text === B[b0].text)
    onMatch(a0++, b0++, edge)
  while (a1 > a0 && b1 > b0 && A[a1 - 1].text === B[b1 - 1].text)
    onMatch(--a1, --b1, edge)
  if (a0 === a1 || b0 === b1) return

  const pairs = depth < MAX_DEPTH ? uniquePairs(A, a0, a1, B, b0, b1) : []
  if (!pairs.length) {
    myers(A, a0, a1, B, b0, b1, onMatch)
    return
  }
  let pa = a0
  let pb = b0
  for (const [i, j] of longestIncreasing(pairs)) {
    matchRange(A, pa, i, B, pb, j, depth + 1, onMatch)
    onMatch(i, j, true)
    pa = i + 1
    pb = j + 1
  }
  matchRange(A, pa, a1, B, pb, b1, depth + 1, onMatch)
}

/** [i, j] for every token text that occurs exactly once in each range, in A order. */
function uniquePairs(
  A: Token[],
  a0: number,
  a1: number,
  B: Token[],
  b0: number,
  b1: number
): Array<[number, number]> {
  const seen = (T: Token[], lo: number, hi: number) => {
    const at = new Map<string, number>() // index, or -1 once repeated
    for (let i = lo; i < hi; i++) at.set(T[i].text, at.has(T[i].text) ? -1 : i)
    return at
  }
  const inA = seen(A, a0, a1)
  const inB = seen(B, b0, b1)
  const pairs: Array<[number, number]> = []
  for (let i = a0; i < a1; i++) {
    const t = A[i].text
    const j = inB.get(t)
    if (inA.get(t) === i && j !== undefined && j >= 0) pairs.push([i, j])
  }
  return pairs
}

/** The longest subsequence of `pairs` (already increasing in [0]) increasing in [1]. */
function longestIncreasing(
  pairs: Array<[number, number]>
): Array<[number, number]> {
  const tails: number[] = []
  const prev = new Int32Array(pairs.length).fill(-1)
  for (let p = 0; p < pairs.length; p++) {
    const y = pairs[p][1]
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (pairs[tails[mid]][1] < y) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[p] = tails[lo - 1]
    tails[lo] = p
  }
  const out: Array<[number, number]> = []
  for (
    let p = tails.length ? tails[tails.length - 1] : -1;
    p !== -1;
    p = prev[p]
  )
    out.push(pairs[p])
  return out.reverse()
}

/** Myers' O((N+M)·D) diff over A[a0,a1) × B[b0,b1), reporting the matched pairs. */
function myers(
  A: Token[],
  a0: number,
  a1: number,
  B: Token[],
  b0: number,
  b1: number,
  onMatch: OnMatch
): void {
  const n = a1 - a0
  const m = b1 - b0
  const max = n + m
  const off = max + 1
  const v = new Int32Array(2 * max + 3)
  // trace[d] holds v for k ∈ [-d, d] (at index k + d) as it stood after round d.
  const trace: Int32Array[] = []
  const limit = Math.min(max, MAX_GAP_EDITS)
  let D = -1
  for (let d = 0; d <= limit && D < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])
          ? v[off + k + 1]
          : v[off + k - 1] + 1
      let y = x - k
      while (x < n && y < m && A[a0 + x].text === B[b0 + y].text) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) {
        D = d
        break
      }
    }
    trace.push(v.slice(off - d, off + d + 1))
  }
  if (D < 0) return // too far apart to align: leave the gap unmatched

  let x = n
  let y = m
  for (let d = D; d > 0; d--) {
    const prev = trace[d - 1]
    const k = x - y
    const down =
      k === -d || (k !== d && prev[k - 1 + d - 1] < prev[k + 1 + d - 1])
    const pk = down ? k + 1 : k - 1
    const px = prev[pk + d - 1]
    const startX = down ? px : px + 1
    while (x > startX) {
      x--
      y--
      onMatch(a0 + x, b0 + y)
    }
    x = px
    y = px - pk
  }
  while (x > 0 && y > 0) {
    x--
    y--
    onMatch(a0 + x, b0 + y)
  }
}
