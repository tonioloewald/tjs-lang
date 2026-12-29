/**
 * Comment stripping that understands strings and regex literals.
 *
 * Lives in its own dependency-free module (same reason as `src/redos.ts` and
 * `src/forbidden-keys.ts`): `emitters/from-ts.ts` needs it, and importing it from
 * `lang/parser.ts` dragged the entire parser into the `tjs-browser-from-ts` bundle —
 * caught by `browser-bundle.test.ts` as a 23% size regression. Zero imports here, so any
 * consumer can use it without pulling a graph behind it.
 */

/**
 * Is the character at `index` escaped by a preceding backslash?
 *
 * **Count the run; do not look at one character.** `source[i - 1] !== '\\'` is the naive
 * form, and it is wrong for exactly the input that matters: in `'\\'` the character before
 * the closing quote IS a backslash, but that backslash is itself escaped, so the quote
 * closes the string. The naive check reads it as escaped, the scanner runs on past the end
 * of the literal, and everything downstream desynchronises — usually surfacing as a
 * baffling "Unexpected token" tens of characters later, and sometimes as a SILENT
 * mis-transpile with no error at all.
 *
 * This idiom was hand-rolled in fifteen scanners across five files. It was fixed in one of
 * them (bdfb847), whose own commit message noted the pattern recurs "in several scanners" —
 * so the remaining fourteen kept the bug. It lives here now, once.
 */
export function isEscapedAt(source: string, index: number): boolean {
  let backslashes = 0
  let k = index - 1
  while (k >= 0 && source[k] === '\\') {
    backslashes++
    k--
  }
  return backslashes % 2 === 1
}

/**
 * Is a `/` at this point the start of a REGEX rather than a division operator?
 *
 * Decided by the last significant character emitted so far: after a value (identifier,
 * number, `)`, `]`) a slash is division; otherwise it opens a regex. This is the standard
 * heuristic and is sufficient here — we only need to know how far to skip, so the rare
 * ambiguous case costs us nothing worse than today's behavior.
 */
export function isRegexStart(emitted: string): boolean {
  let j = emitted.length - 1
  while (j >= 0 && isSpace(emitted[j])) j--
  literalScanWork.steps += emitted.length - 1 - j
  if (j < 0) return true // start of input
  const c = emitted[j]
  // A closing quote means a string literal just ended — strings are consumed whole, so a
  // trailing quote is always a VALUE, and `'a' // b` is a comment, not a regex.
  if (/[)\]'"`]/.test(c)) return false // (expr) / x, arr[0] / x, 'str' // comment
  if (isWordChar(c)) {
    // An identifier or number ends a value — UNLESS it is a keyword that expects an operand.
    //
    // The word is read BACKWARD from `j`. It was `emitted.slice(0, j + 1).match(/…$/)`, which
    // the regex engine answers by trying every start position from the front: linear in the
    // whole prefix per call (`transformBangAccess` passes everything emitted so far, so 64KB of
    // `a/` took a second), and quadratic in ONE call when the prefix holds a long identifier
    // that does not end it (`'x'.repeat(80000) + ' return'`: 2.7s). Same answer: the longest
    // run of word characters ending at `j`, minus any leading digits.
    let k = j
    while (k > 0 && isWordChar(emitted[k - 1])) k--
    literalScanWork.steps += j - k + 1
    // A property's name is a value whatever word it is: `o.typeof / 2`, `this.#in / 2` (#4625). The dot
    // of a spread is not a property's: `[...await / re /]`.
    const before = emitted[k - 1]
    if (before === '#' || (before === '.' && emitted[k - 2] !== '.'))
      return false
    while (k <= j && emitted[k] >= '0' && emitted[k] <= '9') k++
    return REGEX_PRECEDING_KEYWORDS.has(emitted.slice(k, j + 1))
  }
  return true // after ( , = : [ ! & | ? { } ; and friends
}

/** `[A-Za-z0-9_$]`: a character an identifier or a number can end in. */
function isWordChar(ch: string): boolean {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    (ch >= '0' && ch <= '9') ||
    ch === '_' ||
    ch === '$'
  )
}

/** Keywords after which a `/` opens a regex rather than dividing. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
])

/**
 * Work the literal scan has done, for the linearity tests (`strip-comments.test.ts`): one step
 * per character `scanLiterals` visits, plus one per character `isRegexStart` or a regex-literal
 * probe reads (from any caller). Counted, not timed. Cheap enough to leave on, like
 * `docScanWork`.
 */
export const literalScanWork = { steps: 0 }

/**
 * Index of the closing `/` of the regex literal starting at `start`, or -1.
 * Honours escapes and character classes, inside which `/` is a literal character.
 */
export function findRegexEnd(
  source: string,
  start: number,
  /**
   * The (position, state) pairs that scans for THIS source have already proven lead to
   * failure. A scan's future is fully determined by where it is and whether it is inside a
   * character class — every scan reads a backslash run from its start, so escapes align — so
   * a later scan that reaches a pair a failed scan passed through fails too, and stops there.
   * Each pair is then visited at most once over all scans: linear. Without it, one long line
   * of `/[/[…` (class never closes) or `/\\/\\…` (escaped slashes never close) made every
   * candidate `/` scan to the end of the line — quadratic in the lexical layer, before any
   * budget (0.14.0 final re-review 8's pairwise grid: ~2-4s at 60KB). Held equal to the plain
   * scan at every `/` of a corpus by strip-comments.test.ts.
   */
  memo?: RegexScanMemo
): number {
  let k = start + 1
  let inClass = false
  const failed = memo
    ? (memo.failed ??= new Uint8Array(source.length + 1))
    : null
  const visited: number[] = []
  const fail = () => {
    if (failed) for (const v of visited) failed[v >> 1] |= (v & 1) + 1
    return -1
  }
  while (k < source.length) {
    literalScanWork.steps++
    if (failed) {
      const state = inClass ? 2 : 1
      if (failed[k] & state) return fail()
      visited.push(k * 2 + (inClass ? 1 : 0))
    }
    const c = source[k]
    if (c === '\\') {
      k += 2
      continue
    }
    if (c === '\n') return fail() // regex literals cannot span lines
    if (inClass) {
      if (c === ']') inClass = false
    } else if (c === '[') {
      inClass = true
    } else if (c === '/') {
      return k
    }
    k++
  }
  return fail()
}

/** Per-source memo for {@link findRegexEnd}: bit 1 = failed outside a class, bit 2 = inside. */
export interface RegexScanMemo {
  failed?: Uint8Array
}

export function stripLineComments(source: string): string {
  // LENGTH-PRESERVING: a line comment is blanked to spaces, not removed.
  //
  // That is load-bearing and was nearly lost. `preprocess` runs this early and then works
  // in OFFSETS — doc-comment adjacency, brace matching, marker positions — so deleting the
  // text shifts everything after it. A first rewrite of this function removed the comments
  // instead, and the output looked right in isolation while a doc block stopped attaching
  // to the function below it, 200 lines away. The failing probe for that was itself wrong:
  // a hand-written "old implementation" that deleted rather than blanked, so it reported
  // agreement.
  //
  // Built on `blankRegions`, like the other views, because this was a fourth hand-rolled
  // literal walker living INSIDE the module written to end them — with no regex branch, so
  // a `//` inside `/[/]/` would have blanked the rest of the line.
  return blankRegions(source, (r) =>
    r.kind === 'line-comment' ? [r.start, r.end] : null
  )
}

/** The regions that lie in any of the ranges. */
function covers(
  regions: LiteralRegion[],
  ranges: number[][]
): Set<LiteralRegion> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0])
  const found = new Set<LiteralRegion>()
  let k = 0
  let reach = -1
  for (const r of regions) {
    for (; k < sorted.length && sorted[k][0] <= r.start; k++)
      reach = Math.max(reach, sorted[k][1])
    if (r.end <= reach) found.add(r)
  }
  return found
}

/** Is what stands before this place a rest parameter's name, `...xs`? */
function afterRestName(masked: string, at: number): boolean {
  let i = at - 1
  while (i >= 0 && /\s/.test(masked[i])) i--
  while (i >= 0 && /[\w$]/.test(masked[i])) i--
  return masked.slice(i - 2, i + 1) === '...'
}

/** Comments with a meaning of their own, which later passes read: `/* unsafe *\/`, `/* @tjs … *\/`. */
const MEANING = /^\/\*(?:\s*(?:unsafe\b|@tjs)|!tjs-|#)/
/** What may stand before `(` and is not the name of a function being declared. */
const NOT_A_NAME = new Set(['if', 'while', 'for', 'switch', 'catch', 'with'])

/**
 * Block comments in a TYPED signature, blanked: before its `(`, inside it, and before its return
 * example. The passes that read a signature look for `name(`, `a:` and `) :`, and read their way
 * through quotes and brackets, so a comment was taken for code. One between the parts, or with an
 * apostrophe, a colon or a `)` in it, and the file did not parse (#1843, #2877). Any other beside a
 * parameter hid the mark that says it is required: `(a: 0 /* why *\/)` had a default of 0, and nothing
 * said so. Blanked as line comments are, so every position stays.
 *
 * Only where there is a colon: a plain JavaScript signature keeps its comments. (A `( … )` that is no
 * signature but looks like one, `(a ? b : c) => d` say, loses a comment and nothing else.) One pass
 * over the text, because AJS source is read here too, and may be hostile.
 */
export function blankSignatureComments(source: string): string {
  if (!source.includes('/*')) return source
  const comments = scanLiterals(source).filter(
    (r) =>
      r.kind === 'block-comment' &&
      !MEANING.test(source.slice(r.start, r.start + 40))
  )
  if (comments.length === 0) return source
  // its own view, and not `maskLiterals`, which remembers its last few: a server that compiles large
  // agents would hold them
  const masked = blankRegions(source, (r) => [r.start, r.end])
  const space = (i: number) => /\s/.test(masked[i] ?? '')
  const word = (i: number) => /[\w$]/.test(masked[i] ?? '')

  /** Where a signature begins whose `(` is at `open`: at `function`, or at the name. */
  const begins = (open: number): number => {
    let i = open - 1
    while (space(i)) i--
    const end = i + 1
    while (word(i)) i--
    const name = masked.slice(i + 1, end)
    if (NOT_A_NAME.has(name)) return -1
    // only between a name and its `(` is a comment part of the signature
    return name ? end : open
  }

  const signatures: Array<{ start: number; end: number }> = []
  const open: Array<{ at: number; colons: number }> = []
  let colons = 0
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === ':') colons++
    else if (c === '(') open.push({ at: i, colons })
    else if (c === ')') {
      const from = open.pop()
      if (!from) continue
      let after = i + 1
      while (space(after)) after++
      const returns = masked[after] === ':'
      if (returns) {
        after++
        while (space(after)) after++
      } else if (
        masked[after] !== '{' &&
        !(masked[after] === '=' && masked[after + 1] === '>')
      )
        continue
      if (!returns && colons === from.colons) continue
      const start = begins(from.at)
      if (start >= 0) signatures.push({ start, end: after })
    }
  }
  if (signatures.length === 0) return source

  const inSignature = covers(
    comments,
    signatures.map(({ start, end }) => [start, end])
  )
  // `...xs /* note: all of them */: [0]` is read as it is, and stays in the output
  const blank = new Set(
    [...inSignature].filter(
      (r) =>
        !afterRestName(masked, r.start) ||
        /['"`()[\]{}]/.test(source.slice(r.innerStart, r.innerEnd))
    )
  )
  return blankRegions(source, (r) => (blank.has(r) ? [r.start, r.end] : null))
}

/** A [start, end) range in the source, and what kind of region it is. */
export interface LiteralRegion {
  kind: 'string' | 'template' | 'regex' | 'line-comment' | 'block-comment'
  /** Offset of the opening delimiter. */
  start: number
  /** Offset just past the closing delimiter. */
  end: number
  /** Offset of the first character INSIDE the delimiters. */
  innerStart: number
  /** Offset just past the last character inside the delimiters. */
  innerEnd: number
}

/**
 * THE scanner. Every source-rewriting pass in this codebase should consume this rather
 * than hand-rolling its own literal tracking.
 *
 * One left-to-right pass classifying strings, templates, regex literals and comments. It
 * has to be one pass, not four, because the states are mutually exclusive and mutually
 * disambiguating: whether `/*` opens a comment depends on not being in a string, and
 * whether `'` opens a string depends on not being in a comment. Every scanner that tracked
 * only SOME of these got the others wrong.
 *
 * The bug class this exists to end, all of it shipped and all of it found in one release:
 *   - a `'/*'` in a string silently disabled every `test { }` block in the file — no error,
 *     no warning, no recorder entry, just zero tests where there were three
 *   - `'**\/*.ts'`, an ordinary glob, did the same
 *   - `const q = /['"]/` above a doc comment dropped an embedded test, and a `/'/` above a
 *     JSDoc promoted a documentation example into a real emitted test
 *   - `sep == '\\'` failed to transpile with "Unexpected token" 40 characters later
 *
 * None of these are exotic. They are what ordinary code looks like when it happens to
 * mention the syntax the scanner is scanning for — which source-processing code does
 * constantly, because it is code about code.
 */
/**
 * Bounded memo, keyed by the exact source string.
 *
 * Consolidating fifteen hand-rolled literal scanners onto this one was the right
 * correctness call and nothing memoized the result: one transpile calls it 175 times over
 * ~35 distinct strings — 91% redundant, ~745KB rescanned, 17% of total transpile time.
 * Callers legitimately ask repeatedly (each transform masks the source it was handed), and
 * telling every caller to hoist is the coordination problem this module exists to remove.
 *
 * There is NO staleness surface: the function is pure, so the same string always has the
 * same regions. The only cost is memory, which is why the cache is bounded and evicts in
 * insertion order rather than growing with every string a long-lived process ever sees.
 */
const SCAN_CACHE_MAX = 24
const scanCache = new Map<string, LiteralRegion[]>()

/** Drop the memo. Exposed for benchmarks and for hosts that want the memory back. */
export function clearLiteralCache(): void {
  scanCache.clear()
}

export function scanLiterals(source: string): LiteralRegion[] {
  const hit = scanCache.get(source)
  if (hit) {
    // Refresh recency so a string used throughout a transpile is not evicted by a burst
    // of one-off scans.
    scanCache.delete(source)
    scanCache.set(source, hit)
    return hit
  }
  // FROZEN, because the array is now shared between every caller for a given string.
  // Two exported wrappers hand it straight back, so a caller that sorted or spliced it
  // would silently corrupt the answer every later caller receives — a cache-poisoning
  // bug with no symptom at the mutation site. Frozen, that becomes an immediate throw.
  const computed = Object.freeze(
    scanLiteralsUncached(source)
  ) as LiteralRegion[]
  if (scanCache.size >= SCAN_CACHE_MAX) {
    const oldest = scanCache.keys().next().value
    if (oldest !== undefined) scanCache.delete(oldest)
  }
  scanCache.set(source, computed)
  return computed
}

/**
 * A template literal the scan is inside. Templates nest — a substitution can hold another
 * template — so these form a stack, innermost last.
 */
interface OpenTemplate {
  /** Offset of the opening backtick. */
  start: number
  /** Inside one of this template's `${ … }` (code), rather than its text? */
  inSubstitution: boolean
  /** The code context this template interrupted, restored when it closes. */
  outerTail: string
  outerBraces: number
}

/** `tail` plus `text`, kept to the last 24 characters: enough for any keyword. */
function extendTail(tail: string, text: string): string {
  return (tail + text).slice(-24)
}

/** `/\s/.test(ch)`, without the regex for ASCII (the scan asks once per character). */
function isSpace(ch: string): boolean {
  const c = ch.charCodeAt(0)
  if (c < 128) return c === 32 || (c >= 9 && c <= 13)
  return /\s/.test(ch)
}

/**
 * ONE code path, for the top level AND for the interior of every `${ … }`.
 *
 * A substitution is ordinary code: it can hold strings, comments, regex literals and further
 * templates, and each of those can hide a quote, a brace or a backtick. Templates used to be
 * found by a second, private scanner (`templateEnd`) that knew strings, comments and nested
 * templates but not regex literals, because deciding regex-versus-division needs the trailing
 * context it did not carry. So `` `${/'/}` `` read the `'` as opening a string, and everything
 * after it in the file came out masked: every pass built on this module then mis-read the rest
 * of the file, silently. It broke the self-hosting canary on `linter.ts` and the dogfood
 * conversion of `linter.test.ts`, whose authors had to move a regex out of a template.
 *
 * A second scanner for "the same thing, inside a template" is how one drifts from the other,
 * so there is no second scanner. The template stack replaces the recursion, and each code
 * context (the top level, or one substitution) carries its own `sigTail`, so `isRegexStart`
 * gets the same input inside `${ … }` as outside it.
 *
 * Only top-level regions are reported. A template region still spans the whole literal,
 * substitutions included, so a substitution's interior stays masked: making it visible would
 * be a different decision with a much wider blast radius (every transform would start acting
 * inside `${ … }`), and is not this.
 */
function scanLiteralsUncached(
  source: string,
  /**
   * TJS only: asked at each `/#` met in top-level CODE whether a doc comment starts there,
   * and where it ends. A doc comment is skipped whole, as the comment it is: its text is
   * never lexed, so an apostrophe or a `/*` in its prose cannot open a literal that runs on
   * into the code after it (#5190).
   */
  docCommentAt?: (opener: number) => number | undefined
): LiteralRegion[] {
  const regions: LiteralRegion[] = []
  /** (position, state) pairs proven to fail (see findRegexEnd). */
  const regexMemo: RegexScanMemo = {}
  const templates: OpenTemplate[] = []
  // The current CODE context: the trailing significant text `isRegexStart` reads, and inside a
  // substitution, how many of its own `{` are open (the `}` that closes it is at depth 0).
  //
  // Whitespace and comments leave ONE space in the tail rather than nothing. Dropping them
  // fused adjacent words, so `else return /'/` and `x\nreturn /'/` (no semicolons) reached
  // `isRegexStart` as `elsereturn` and `xreturn`, which are not keywords: the regex was read as
  // a division and its quote opened a string that ran on through the file.
  let sigTail = ''
  let braces = 0
  let i = 0
  while (i < source.length) {
    literalScanWork.steps++
    const ch = source[i]!
    const template = templates[templates.length - 1]

    if (template !== undefined && !template.inSubstitution) {
      // Template TEXT: only an escape, the closing backtick or a `${` means anything here.
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '`') {
        templates.pop()
        if (templates.length === 0)
          regions.push({
            kind: 'template',
            start: template.start,
            end: i + 1,
            innerStart: template.start + 1,
            innerEnd: i,
          })
        // A template is a value, so a `/` after it divides.
        sigTail = extendTail(template.outerTail, '`')
        braces = template.outerBraces
        i++
        continue
      }
      if (ch === '$' && source[i + 1] === '{') {
        template.inSubstitution = true
        // The start of an expression: a `/` here opens a regex, as at the start of input.
        sigTail = ''
        braces = 0
        i += 2
        continue
      }
      i++
      continue
    }

    // CODE: the top level, or a substitution's interior.
    const report = templates.length === 0
    if (ch === '`') {
      // A template does NOT end at the next backtick — it ends at the next backtick that is
      // not inside one of its own `${ … }` substitutions. Scanning for a bare backtick ended
      // `` `${ x === "`" ? a : b }` `` at the quoted one, and the desync then propagated: the
      // code after it was masked and the literals after THAT were exposed as code.
      templates.push({
        start: i,
        inSubstitution: false,
        outerTail: sigTail,
        outerBraces: braces,
      })
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1
      while (j < source.length) {
        literalScanWork.steps++
        if (source[j] === '\\') {
          j += 2
          continue
        }
        if (source[j] === ch) break
        j++
      }
      if (report)
        regions.push({
          kind: 'string',
          start: i,
          end: Math.min(j + 1, source.length),
          innerStart: i + 1,
          innerEnd: j,
        })
      i = j + 1
      sigTail = extendTail(sigTail, ch)
      continue
    }
    // ORDER MATTERS: `//` and `/*` are ALWAYS comments in JavaScript — an empty regex has
    // to be written `/(?:)/` — so the comment checks must precede the regex check.
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i)
      const end = nl === -1 ? source.length : nl
      if (report)
        regions.push({
          kind: 'line-comment',
          start: i,
          end,
          innerStart: i + 2,
          innerEnd: end,
        })
      literalScanWork.steps += end - i
      i = end
      if (!sigTail.endsWith(' ')) sigTail = extendTail(sigTail, ' ')
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      const end = close === -1 ? source.length : close + 2
      if (report)
        regions.push({
          kind: 'block-comment',
          start: i,
          end,
          innerStart: i + 2,
          innerEnd: close === -1 ? source.length : close,
        })
      literalScanWork.steps += end - i
      i = end
      if (!sigTail.endsWith(' ')) sigTail = extendTail(sigTail, ' ')
      continue
    }
    if (ch === '/' && isRegexStart(sigTail)) {
      const close = findRegexEnd(source, i, regexMemo)
      if (close !== -1) {
        if (report)
          regions.push({
            kind: 'regex',
            start: i,
            end: close + 1,
            innerStart: i + 1,
            innerEnd: close,
          })
        i = close + 1
        sigTail = '/'
        continue
      }
    }
    // AFTER the regex check, so a regex keeps its reading: `/#.*$/` is a regex however many
    // `#/` the rest of the file holds. A doc comment's opener line ends at once (the newline
    // after `/#` is required), and no regex spans a newline, so the two do not compete there.
    if (docCommentAt && report && ch === '/' && source[i + 1] === '#') {
      const end = docCommentAt(i)
      if (end !== undefined) {
        i = end
        if (!sigTail.endsWith(' ')) sigTail = extendTail(sigTail, ' ')
        continue
      }
    }
    if (template !== undefined) {
      if (ch === '{') braces++
      else if (ch === '}') {
        if (braces === 0) {
          // Back to the template's text; the next `${` starts a fresh code context.
          template.inSubstitution = false
          i++
          continue
        }
        braces--
      }
    }
    if (!isSpace(ch)) sigTail = extendTail(sigTail, ch)
    else if (!sigTail.endsWith(' ')) sigTail = extendTail(sigTail, ' ')
    i++
  }
  if (templates.length > 0) {
    // Unterminated: the outermost template runs to the end of the source.
    const outer = templates[0]!
    regions.push({
      kind: 'template',
      start: outer.start,
      end: source.length,
      innerStart: outer.start + 1,
      innerEnd: source.length,
    })
  }
  return regions
}

/**
 * Split on top-level `,` — over the masked view, so a comma inside a literal is data.
 *
 * THE parameter splitter. There were three: `parser-params.ts` `splitParameters`,
 * `js-tests.ts` `splitParams`, and `dts.ts` `splitParams`. The first two were migrated onto
 * `maskLiterals` earlier in the 0.13.0 cycle, and the comment on the second names the first
 * as *the* sibling — so the third was never counted, and stayed literal-blind.
 *
 * What that cost is worse than the usual garbled output, because it reaches consumers as
 * BROKEN SYNTAX. `constructor(sep: ',', pad: 0)` emitted
 *
 *     constructor(sep: string, ': any, pad: number);
 *
 * — an unterminated string literal in the `.d.ts`. `tsc --noEmit` on it gives TS1002 twice
 * plus TS1003/TS1005/TS1138: a hard failure for every TypeScript consumer of the package,
 * from a single comma in an example value. Methods were corrupted the same way, not only
 * constructors.
 *
 * Returns raw slices, UNTRIMMED — callers that want trimmed elements say so, which is what
 * the three copies already disagreed about. A whitespace-only tail (from a trailing comma)
 * is dropped, since that is not a parameter.
 */
export function splitTopLevel(source: string, sep = ','): string[] {
  const masked = maskLiterals(source)
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === sep && depth === 0) {
      out.push(source.slice(start, i))
      start = i + 1
    }
  }
  const tail = source.slice(start)
  if (tail.trim()) out.push(tail)
  return out
}

/**
 * `splitTopLevel`, trimmed, with empties dropped — which is how nearly every caller wants it.
 *
 * The splitter was extracted to stop a fourth copy of the depth-aware scan appearing, and
 * then two callers immediately wrote the SAME four-line wrapper around it
 * (`splitTopLevelTrimmed` in `dts.ts`, `splitParams` in `js-tests.ts`) — byte-equivalent
 * apart from the name and the parameter name. A consolidation that goes three-to-one and
 * grows two wrappers has gone three-to-three; the shared thing has to be the shape people
 * actually reach for.
 *
 * `splitTopLevel` stays exported for the one caller that genuinely wants the raw spans:
 * `parser-params.ts` splits a parameter list whose whitespace it later re-emits.
 */
export function splitTopLevelTrimmed(source: string, sep = ','): string[] {
  return splitTopLevel(source, sep)
    .map((p) => p.trim())
    .filter(Boolean)
}

/**
 * Index of the `}` matching the `{` at `open`, or -1.
 *
 * THE balanced-brace matcher. There were three, in `tests.ts`, `docs.ts` and
 * `parser-transforms.ts`, and they had already drifted in the two ways copies always do:
 *
 *   - **Return convention.** Two returned the index OF the closing brace; the third
 *     returned the index PAST it. Reading one and calling the other is an off-by-one that
 *     lands in the middle of the next construct.
 *   - **Who masks.** Two took a hoisted masked view as an argument, with docstrings citing
 *     the measurements that forced it (31% of transpile time for a 13KB file with 35
 *     tests; `generateDocs` on a 133KB file going 37.6ms → 538ms at 4× input, scaling as
 *     the square). The third re-masked internally at all six of its call sites, two of
 *     them inside loops — the exact quadratic the other two had already been fixed for.
 *
 * The masked view is a REQUIRED argument here, deliberately. Making it optional is what
 * let the third copy keep re-masking while looking like it had been migrated: a default
 * that silently does the expensive thing reads as convenience and behaves as a trap.
 * Masking preserves offsets, so the caller slices the ORIGINAL source with what this
 * returns.
 */
export function matchingBrace(masked: string, open: number): number {
  // The CLOSER comes from the OPENER, so this handles `{`, `[` and `(` alike.
  //
  // It was `{`-only, which is why a FOURTH private bracket scanner appeared in
  // `emitters/js-tests.ts` — in the same window that hoisted `splitTopLevelTrimmed`
  // specifically to stop that, and right next to the one CLAUDE.md and llms.txt both call
  // "the one balanced-brace matcher". Worse, the copy with no tests was the one the
  // headline nested-literal-unions feature depended on.
  //
  // Nesting is counted across ALL bracket kinds, so a `}` inside `[...]` cannot close an
  // outer `{`; a depth-zero closer of the wrong kind means the source is unbalanced, which
  // is -1 rather than a confident wrong answer.
  const CLOSERS: Record<string, string> = { '{': '}', '[': ']', '(': ')' }
  const want = CLOSERS[masked[open]]
  if (!want) return -1
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    const c = masked[i]
    if (c === '{' || c === '[' || c === '(') depth++
    else if (c === '}' || c === ']' || c === ')') {
      depth--
      if (depth === 0) return c === want ? i : -1
    }
  }
  return -1
}

/**
 * The [start, end) ranges of every comment, string/regex-aware.
 *
 * `tests.ts` used to answer this by counting `/*` and `*\/` from the top of the file with
 * no notion of string literals, so a single `const OPEN = '/*'` convinced it that the rest
 * of the file was one enormous comment — and every `test { }` block after it vanished
 * silently. For a language whose thesis is that tests live in the source, reporting zero
 * tests instead of failing is the worst mode available.
 */
export function commentRanges(source: string): Array<[number, number]> {
  return scanLiterals(source)
    .filter((r) => r.kind === 'line-comment' || r.kind === 'block-comment')
    .map((r) => [r.start, r.end] as [number, number])
}

/**
 * Bounded memo per mask FLAVOUR, keyed by the source string.
 *
 * The scanner memo (`scanCache`) removed the re-SCANNING, but every caller still paid the
 * split -> blank -> join, which is the larger half for a big file: 200 masks of the same
 * 13KB source cost 21ms with the scan already cached. Transforms legitimately ask
 * repeatedly — each one masks the source it was handed — so the coordination problem is
 * the same one `scanLiterals` was memoized to remove, one layer up.
 *
 * Strings are immutable, so unlike the region arrays there is nothing a caller can corrupt
 * and no need to freeze. Pure function of the input; the only cost is memory, hence the
 * bound.
 */
const MASK_CACHE_MAX = 16
const maskCaches = new Map<string, Map<string, string>>()

function memoizedMask(flavour: string, source: string, compute: () => string) {
  let cache = maskCaches.get(flavour)
  if (!cache) {
    cache = new Map()
    maskCaches.set(flavour, cache)
  }
  const hit = cache.get(source)
  if (hit !== undefined) {
    cache.delete(source)
    cache.set(source, hit)
    return hit
  }
  const computed = compute()
  if (cache.size >= MASK_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(source, computed)
  return computed
}

/** Drop every mask memo. Exposed alongside `clearLiteralCache` for benchmarks/hosts. */
export function clearMaskCache(): void {
  maskCaches.clear()
}

function blankRegions(
  source: string,
  pick: (r: LiteralRegion) => [number, number] | null
): string {
  const out = source.split('')
  for (const r of scanLiterals(source)) {
    const range = pick(r)
    if (!range) continue
    for (let k = range[0]; k < range[1] && k < out.length; k++) {
      if (out[k] !== '\n') out[k] = ' '
    }
  }
  return out.join('')
}

/**
 * Remove COMMENTS, keeping literal contents exactly as written.
 *
 * The third view, and the one that was missing. `maskLiterals` blanks literals AND
 * comments; `maskLiteralsKeepComments` blanks literals and keeps comments. Neither serves
 * a caller that wants comments GONE and literals INTACT — and one exists: the inline-test
 * harness matches `expect(...)` patterns outside comments, where the strings are the test
 * DESCRIPTIONS and blanking them erases the thing being extracted.
 *
 * Lacking the primitive, that caller hand-rolled it with two raw regexes, and carried a
 * comment saying so. Hand-rolled comment scanning is what cost 90 seconds of a 116-second
 * transpile — the module-directive detectors matched a leading comment run with an
 * alternation whose block-comment arm used a LAZY `[\s\S]*?`, which could stretch a
 * "comment" to any later close-marker in the file.
 *
 * (This doc comment originally quoted that pattern verbatim and terminated itself early,
 * which is the joke writing itself: a comment about comment-parsing, broken by
 * comment-parsing.)
 * A regex cannot decide whether `//` opens a comment — that depends on not being inside a
 * string, template or regex, which is exactly the state `scanLiterals` already tracks.
 *
 * Block comments become the same number of NEWLINES so line numbers survive; line comments
 * become nothing (their newline is not part of the region). Offsets therefore shift, unlike
 * the masking views — this returns a shorter string on purpose, for callers that only need
 * to pattern-match, not to index back.
 */
export function stripComments(source: string): string {
  const regions = scanLiterals(source).filter(
    (r) => r.kind === 'line-comment' || r.kind === 'block-comment'
  )
  if (regions.length === 0) return source
  let out = ''
  let at = 0
  for (const r of regions) {
    out += source.slice(at, r.start)
    if (r.kind === 'block-comment') {
      const text = source.slice(r.start, r.end)
      out += '\n'.repeat(text.split('\n').length - 1)
    }
    at = r.end
  }
  return out + source.slice(at)
}

/**
 * Blank the CONTENTS of strings, templates, regexes and comments, preserving length.
 *
 * Delimiters are kept so the result still tokenizes; only the insides become spaces. Since
 * every offset is unchanged, a regex scan over the mask yields indices that index straight
 * back into the original source.
 *
 * This exists because scanners that look for declarations with a plain regex find them
 * inside string literals too — `src/cli/create-app.ts` holds project-scaffolding templates
 * containing `function greet(...)`, and the polymorphic-dispatch detector treated two
 * unrelated scaffold examples as ambiguous variants of one function.
 *
 * Template interpolations are blanked along with the rest: a `function` DECLARATION inside
 * `${...}` is vanishingly rare, and treating one as a dispatch variant would be wrong
 * anyway.
 */
/**
 * Find TJS doc-comment spans: `/# … #/`, multi-line, nestable.
 *
 * ## Why TJS has its own doc comment at all
 *
 * `/*# … *\/` is an ordinary JavaScript block comment, which means it inherits JavaScript's
 * rule that block comments **do not nest** — so it terminates at the first `*\/` inside it.
 * A doc comment that cannot contain `*\/` cannot document comment syntax, which is precisely
 * what a language's own documentation needs to do. Escaping (`*\\/`) works and is what this
 * repo did, but an escape you must remember is a trap, and the failure is a parse error some
 * distance from the cause.
 *
 * ## Why `/# … #/` is safe to claim
 *
 * Single-line `/# x #/` is **valid JavaScript today** — a regex literal matching `#x#` — so
 * claiming it outright would make legal JS illegal and violate `PRINCIPLES.md` invariant 1.
 *
 * A regex literal cannot contain a raw newline. So a `/# … #/` span **containing a newline**
 * is already `Unterminated regular expression` — not legal JavaScript by any reading — and
 * claiming it takes nothing away from anyone. Measured, not estimated:
 *
 *     const re = /# comment #/          -> parses (regex)
 *     const re = /# one\n two #/         -> SyntaxError: Unterminated regular expression
 *
 * Hence the newline requirement below. It is not a style rule; it is the entire
 * subset-preservation argument, and a single-line `/#…#/` stays a regex forever.
 *
 * ONE HOLE IN THAT ARGUMENT, measured and still open (0.14.7 review, M4): it holds where the
 * lexer KNOWS a regex may start. After a `)` it guesses division (`isRegexStart`), so in
 *
 *     if (x) /#b/.test(s)       // valid JavaScript: a regex, as a statement
 *     const route = '#/'
 *
 * the regex check never runs, the `/#` is taken for an opener, and the `#/` in the string
 * closes a "doc comment" over the code between. `tjs()` refuses that file in both dialects.
 * It is why the lexer below does not apply this rule to everything it reads (see
 * `blankDocComments`), and it is pinned as a fact in doc-comment-readers.test.ts.
 *
 * ## Why the opener is checked against the lexer, and nothing else is
 *
 * Naively scanning raw text walks straight into this project's dominant defect class:
 *
 *     const a = /#/        // a legitimate single-line regex
 *     const s = "#/"       // a string that happens to contain #/
 *
 * A raw scan spans from the regex into the string and calls the result a doc comment. So an
 * opener counts only where the lexer is in CODE: not in a string, a template, a comment or a
 * regex. The comment's own text is never lexed (see `findDocCommentSpans` for why masking the
 * whole file first, which this once did, destroys a doc comment's terminator).
 *
 * Nesting is depth-counted because we own the delimiter and nothing inside competes for it —
 * which is the whole point: a TJS doc comment can quote `/*`, `*\/`, `/*# … *\/`, and other
 * doc comments, with no escaping at all.
 */
/**
 * Characters the doc-comment scan has visited, for the linearity test
 * (`doc-comment-scan.test.ts`): work counted, not timed. Cheap enough to leave on.
 */
export const docScanWork = { steps: 0 }

/** The last source scanned and its spans: one transpile asks several times for the same file. */
let docSpanCache: { source: string; spans: Array<[number, number]> } | undefined

/**
 * For every offset `p`: what a scan for a doc comment's close finds, starting at `p` (just past
 * an opener). Nested openers are matched with their own closes on the way.
 *
 *   - `end[p]`: the offset just past the `#/` that closes it, or 0 when the text runs out.
 *   - `newlineFirst[p]`: 1 when a newline comes before the FIRST `#/` the scan meets (its own
 *     or a nested one's). Without one, the text up to that `#/` is on the opener's line, which
 *     is the single-line form JavaScript reads as a regex, and no doc comment.
 *
 * ONE pass, right to left, because the answer at `p` is the answer one token further on: at a
 * `#/` the scan ends; at a `/#` it is whatever follows the nested comment's end; anywhere else
 * it is the answer at `p + 1`. So every offset is computed once, whoever asks.
 *
 * It replaced a left-to-right scan memoized by where a scan STARTED (0.14.0-rc.10), which was
 * linear only while every opener the lexer asked about had also been a nested opener of an
 * earlier scan. In `#/#` it had not: the earlier scan read `#/` as a close and never saw the
 * `/#` the lexer then asked about, so that scan started fresh and ran to the end of the text,
 * once per line. `'a/# #/#\n'` repeated took 2.5s at 160KB, before any fuel on the AJS path
 * (0.14.7 review). Remembering failed scans would not have been enough either: with one `#/`
 * at the end of the file every one of those scans succeeds. Held to a plain
 * find-blank-and-lex-again reference, and to counted work on both shapes, in
 * doc-comment-scan.test.ts.
 */
function docCloses(source: string): {
  end: Int32Array
  newlineFirst: Uint8Array
} {
  const n = source.length
  // Two past the end: a scan may start there (`/#` as the last two characters).
  const end = new Int32Array(n + 2)
  const newlineFirst = new Uint8Array(n + 2)
  // A token is two characters, so the last offset one can start at is n - 2.
  for (let p = n - 2; p >= 0; p--) {
    docScanWork.steps++
    const c = source.charCodeAt(p)
    const next = source.charCodeAt(p + 1)
    if (c === 35 /* # */ && next === 47 /* / */) {
      end[p] = p + 2
    } else if (c === 47 /* / */ && next === 35 /* # */) {
      const nestedEnd = end[p + 2]
      end[p] = nestedEnd === 0 ? 0 : end[nestedEnd]
      newlineFirst[p] = newlineFirst[p + 2]
    } else {
      end[p] = end[p + 1]
      newlineFirst[p] = c === 10 /* \n */ ? 1 : newlineFirst[p + 1]
    }
  }
  return { end, newlineFirst }
}

export function findDocCommentSpans(source: string): Array<[number, number]> {
  if (docSpanCache?.source === source)
    return docSpanCache.spans.map(([start, end]) => [start, end])
  // No `/#`, no opener. Most text a reader hands over is already blank (the compiler's own
  // passes, and every file with no doc comment), and this is what makes asking again free.
  if (!source.includes('/#')) return []
  // Scanned on RAW text, with only the OPENING position validated against the lexer.
  //
  // A doc comment is lexically outermost — it is a comment — so its CONTENT must not be
  // lexed. Masking first looks right and is not: in
  //
  //     /# docs
  //     write */ here #/
  //
  // the masker reads the `/` of that stray `*/` as a regex start and blanks ` here #`,
  // destroying the doc comment's own terminator. To know the `*/` is inside a doc comment you
  // must already know where the doc comment is, which is the thing being computed. So the
  // only lexing that happens here is on the OPENER: a `/#` that sits inside a string,
  // template, comment or regex is not an opener. And the lexer that answers that skips each
  // doc comment as it is found (the callback below), so it never reads one as code.
  //
  // The lexer and this scan advance TOGETHER (#5190). Openers used to be validated against a
  // lex of the whole raw source, so the text of an EARLIER doc comment was lexed as code: one
  // apostrophe in its prose opened a string that ran to the next apostrophe in the file, and
  // every doc comment in between was "inside a literal" and left in place for the parser to
  // trip over. Now the lexer asks, at each `/#` it meets in code, whether a doc comment starts
  // there, and skips it whole if so. One pass; where each scan ends is `docCloses`, computed
  // once and only if the lexer asks.
  let closes: ReturnType<typeof docCloses> | undefined
  const spans: Array<[number, number]> = []
  scanLiteralsUncached(source, (opener) => {
    docScanWork.steps++
    closes ??= docCloses(source)
    const end = closes.end[opener + 2]
    if (end === 0 || closes.newlineFirst[opener + 2] === 0) return undefined
    spans.push([opener, end])
    return end
  })
  docSpanCache = { source, spans }
  return spans.map(([start, end]) => [start, end])
}

/**
 * The markdown inside each TJS doc comment, delimiters removed.
 *
 * This is what makes a `.tjs` file a literate program on its own terms: the documentation is
 * IN the language, so a doc system renders documentation it does not define. Nothing about
 * publishing a `.tjs` file's docs requires a particular build tool.
 *
 * Nested doc comments are returned as part of their parent's text rather than separately —
 * a `/# … #/` inside another is being QUOTED (that is the entire reason nesting exists), so
 * lifting it out would publish an example as though it were a document.
 */
export function extractDocComments(source: string): string[] {
  return findDocCommentSpans(source).map((span) =>
    source.slice(span[0] + 2, span[1] - 2).trim()
  )
}

/**
 * Drop trailing spaces and tabs from every line, EXCEPT inside a string or template literal.
 *
 * The passes that blank a region (doc comments, test blocks, the hashbang) replace it with
 * spaces so offsets hold while the source is being rewritten. In the OUTPUT that padding is
 * dead weight: 100 blanked comment lines took a 3.5KB module to ~10KB (0.14.0-rc.4 pre-tag
 * review m1). Only TRAILING whitespace goes, so every line and every column that has code on
 * it is unchanged; a blanked span followed by code on its last line keeps the spaces in
 * front of that code, because they are leading, not trailing.
 *
 * Literal-aware because a template literal's trailing spaces are its value — a global
 * `/[ \t]+$/gm` would change what the program prints.
 */
export function trimTrailingWhitespace(code: string): string {
  const keep = scanLiterals(code).filter(
    (r) => r.kind === 'template' || r.kind === 'string'
  )
  // A linear scan, not `/[ \t]+(?=\n|$)/g`: that regex restarts at every space of a long run
  // that ends in code, which is quadratic on exactly the blanked lines this exists for.
  const parts: string[] = []
  let last = 0
  let k = 0
  let runStart = -1
  for (let i = 0; i <= code.length; i++) {
    const ch = i < code.length ? code[i] : '\n'
    if (ch === ' ' || ch === '\t') {
      if (runStart < 0) runStart = i
      continue
    }
    if (ch === '\n' && runStart >= 0) {
      while (k < keep.length && keep[k].innerEnd <= runStart) k++
      const inLiteral = k < keep.length && keep[k].innerStart <= runStart
      if (!inLiteral) {
        parts.push(code.slice(last, runStart))
        last = i
      }
    }
    runStart = -1
  }
  if (last === 0) return code
  parts.push(code.slice(last))
  return parts.join('')
}

/**
 * Replace every TJS doc comment with equivalent whitespace, preserving offsets.
 *
 * THE FIRST THING A READER OF A TJS OR AJS FILE DOES (0.14.7 review, M4). Everything else in
 * this module is a JAVASCRIPT lexer: `scanLiterals` and every view built on it read a doc
 * comment's text as code, as acorn does and as any regex over the text does. An apostrophe in
 * the prose opens a string that runs to the next apostrophe in the file; a backtick, a block
 * comment opener or a `//` does the same in its own way; and the syntax a doc comment QUOTES
 * (that is what it is for) is found as if it were written. So a function that is handed a
 * file's text calls this before anything else looks, and everything after it reads whitespace.
 * `tjs()` did that from the start; the readers beside it (`generateDocs`, `generateDTS`,
 * `tjs run`'s warnings, `graduate`, `Eval`, …) did not, and each was wrong in its own way.
 * src/doc-comment-readers.test.ts holds every one of them to it, and lists who imports the
 * lexer and where their text was blanked.
 *
 * Why the lexer does not simply skip doc comments itself: it also reads text that is NOT TJS,
 * and there the rule claims valid JavaScript. In `if (x) /#b/.test(s)` the `/` follows a `)`,
 * so `isRegexStart` takes it for a division and the regex check never runs; a `#/` on a later
 * line (in a string, say) then closes a "doc comment" that swallows the code between. That is
 * TypeScript in `fromTS`, somebody else's JavaScript in the import resolver, and the
 * compiler's own rewritten text, where the rule would be applied again to text it was never
 * written for. And acorn and the regexes do not ask the lexer anyway.
 *
 * AJS has doc comments too (`preprocessAgentSource` calls this, as its first step after the
 * `#!` line), so AJS text is read the same way. Plain JavaScript has none: a caller that
 * knows its file is `.js` does not call this (`transpileToJS`, `applySuppressions`).
 *
 * Remembered per source, so a reader that asks once per function pays once per file. A text
 * with no doc comment comes back as the same string.
 */
export function blankDocComments(source: string): string {
  return memoizedMask('doc-comments', source, () => {
    const spans = findDocCommentSpans(source)
    if (!spans.length) return source
    // One pass (rc.10 review): rebuilding the string once per span was quadratic in the number
    // of doc comments.
    const parts: string[] = []
    let at = 0
    for (const [start, end] of spans) {
      docScanWork.steps += end - at
      parts.push(
        source.slice(at, start),
        source.slice(start, end).replace(/[^\n]/g, ' ')
      )
      at = end
    }
    parts.push(source.slice(at))
    return parts.join('')
  })
}

export function maskLiterals(source: string): string {
  return memoizedMask('literals', source, () =>
    blankRegions(source, (r) =>
      r.kind === 'line-comment' || r.kind === 'block-comment'
        ? [r.start, r.end] // comments vanish entirely, delimiters included
        : [r.innerStart, r.innerEnd]
    )
  )
}

/**
 * Blank string, template and regex contents but LEAVE COMMENTS INTACT.
 *
 * The view for anything that extracts FROM comments — embedded `/*test … *\/` blocks, doc
 * comments, `@tjs` annotations. Those passes cannot use `maskLiterals` (it erases the very
 * thing they are reading) and so each hand-rolled its own partial scanner and got regex
 * literals wrong: `const q = /['"]/` above a test comment dropped the test, and `const q =
 * /'/` above a JSDoc promoted a documentation example into a real emitted test — a false
 * negative and a false positive from the same blind spot.
 */
export function maskLiteralsKeepComments(source: string): string {
  return memoizedMask('keep-comments', source, () =>
    blankRegions(source, (r) =>
      r.kind === 'line-comment' || r.kind === 'block-comment'
        ? null
        : [r.innerStart, r.innerEnd]
    )
  )
}

/**
 * Find `unsafe <expression>` spans.
 *
 * `unsafe` is the language's per-construct escape: it says "this construct, deliberately"
 * at the site where the exception lives, so the rules themselves stay unconditional and the
 * file extension remains the only gate. It replaces per-file mode dialing, which had to
 * disable a rule for a whole file and therefore also silenced the NEXT, accidental use.
 *
 * Recognised only as `unsafe` + whitespace + the start of an identifier, so a variable
 * named `unsafe`, a call `unsafe(x)`, and `unsafe.foo` are all left alone.
 *
 * Returns [start, end) spans covering the keyword AND its expression.
 */
export function findUnsafeSpans(source: string): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  const masked = maskLiterals(source)
  // SAME LINE only — `[ \t]`, not `\s`. `unsafe foo()` on one line is not valid
  // JavaScript (two juxtaposed expressions), so it can only be the marker. Across a
  // newline it IS valid — ASI makes `let r = unsafe` / `foo()` two statements — so a
  // variable named `unsafe` at end of line must not be swallowed. Same ASI hazard every
  // JS developer already knows from `return`.
  //
  // The negative lookahead is the other half of that argument, and it is load-bearing:
  // `unsafe` followed by a WORD-SHAPED INFIX OPERATOR is an ordinary variable being
  // operated on, not a marker. `unsafe instanceof Function` and `unsafe in obj` are both
  // legal JavaScript, and without this they were swallowed as `unsafe <expr>` and the file
  // failed to parse — legal JS made uncompilable, which is a TJS ⊇ JS violation
  // (PRINCIPLES.md), and it fired in `dialect: 'js'` too, where there is no escape hatch.
  const re = /\bunsafe[ \t]+(?!(?:instanceof|in|of)\b)(?=[A-Za-z_$])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) {
    // Member position is never a marker: `obj.unsafe`, `obj?.unsafe`. `isRegexStart` alone
    // does NOT cover this — after a `.` it falls through to its permissive default and
    // returns true, so `o.unsafe instanceof Function` was read as a marker.
    if (lastSignificantChar(masked, m.index) === '.') continue
    // Expression-prefix position only. Reserving the word outright would be simpler but
    // would make legal JavaScript illegal, breaking TJS ⊇ JS (PRINCIPLES.md).
    if (!isRegexStart(masked.slice(0, m.index))) continue
    const exprStart = m.index + m[0].length
    spans.push([m.index, unsafeExpressionEnd(masked, exprStart)])
  }
  return spans
}

/**
 * The last non-whitespace character before `index`, or `''` at the start of input.
 *
 * Safe to run on a literal-masked source only: `maskLiterals` blanks comments entirely
 * (delimiters included), so skipping whitespace also skips comments.
 */
function lastSignificantChar(masked: string, index: number): string {
  let j = index - 1
  while (j >= 0 && /\s/.test(masked[j]!)) j--
  return j >= 0 ? masked[j]! : ''
}

/**
 * End of the expression guarded by `unsafe`, starting at `at`.
 *
 * Consumes a normal expression — identifiers, member access, calls, `new` — tracking
 * bracket depth, and stops at the first top-level `,` `;` or closing bracket, or at a
 * newline that is not inside brackets. That covers both `const d = unsafe new Date(ts)` and
 * `f(unsafe Date.now(), x)`.
 */
function unsafeExpressionEnd(masked: string, at: number): number {
  let i = at
  let depth = 0
  while (i < masked.length) {
    const c = masked[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) break
      depth--
    } else if (depth === 0 && (c === ',' || c === ';')) break
    else if (depth === 0 && c === '\n') break
    i++
  }
  return i
}

/**
 * Blank `unsafe <expression>` spans, preserving offsets — the view the rule checks see.
 * A construct the author has explicitly taken responsibility for is not a violation.
 *
 * **The mask stops at a nested function body.** `unsafe` exempts ONE CONSTRUCT, not a
 * region — that is the whole reason it replaced per-file mode dialing, which silenced the
 * next, accidental use as well. But a bracketed expression can contain an arbitrary amount
 * of unrelated authored code:
 *
 *     unsafe makeHandler({ onClick: () => { eval(src); var leaked = 1; new Date() } })
 *
 * Masking that whole span exempts three violations the author never took responsibility
 * for, and the marker on the OUTER call is not a statement about the inside of a callback.
 * So the mask covers the construct up to the point where a new function body begins, and
 * everything inside that body is checked normally. Code that genuinely needs an exemption
 * in there can carry its own `unsafe`, which is exactly the intended ergonomics.
 */
export function maskUnsafe(source: string): string {
  const out = source.split('')
  for (const [a, b] of unsafeRuleSpans(source)) {
    for (let k = a; k < b && k < out.length; k++) {
      if (out[k] !== '\n') out[k] = ' '
    }
  }
  return out.join('')
}

/**
 * The [start, end) ranges a rule check should treat as exempt — `findUnsafeSpans` narrowed
 * to stop at any nested function body.
 *
 * Exported because the LINTER needs the same answer as the compiler and previously did not
 * have it: `lint('const d = unsafe new Date(0)')` reported `no-explicit-new` on source that
 * `tjs()` compiled without complaint. The linter drives playground and editor diagnostics,
 * so that disagreement is what a user sees FIRST — the compiler's own documented remedy,
 * underlined as a mistake. One function, two consumers, no chance to drift.
 */
export function unsafeRuleSpans(source: string): Array<[number, number]> {
  const masked = maskLiterals(source)
  return findUnsafeSpans(source).map(([a, b]) => [
    a,
    Math.min(b, nestedFunctionBodyStart(masked, a, b)),
  ])
}

/**
 * Offset of the `{` opening the first nested function body within [a, b), else `b`.
 *
 * Recognises the two ways a body can open: after `=>`, and after the parameter list of a
 * `function` expression. Anything else (an object literal, a block) is part of the guarded
 * construct itself and stays masked.
 */
function nestedFunctionBodyStart(masked: string, a: number, b: number): number {
  for (let i = a; i < b; i++) {
    if (masked[i] !== '{') continue
    const before = masked.slice(a, i)
    // Arrow body: `… => {`
    if (/=>\s*$/.test(before)) return i
    // Function expression body: `function [name] (params) {`, allowing for the params
    // spanning lines. The `[\s\S]` is deliberate — a formatted parameter list wraps.
    if (/\bfunction\b[\s\S]*\)\s*$/.test(before)) return i
  }
  return b
}

/**
 * Remove the `unsafe` keyword, leaving the expression. Zero runtime cost: the marker is
 * a compile-time assertion of intent, not a wrapper.
 */
export function stripUnsafeMarkers(source: string): string {
  const spans = findUnsafeSpans(source)
  if (!spans.length) return source
  const out = source.split('')
  for (const [a] of spans) {
    // Blank just the keyword and its trailing whitespace; offsets are preserved so every
    // position reported by later stages still lines up with the author's source.
    // A line break after the keyword stays one (#4564).
    const kw = /^unsafe\s+/.exec(source.slice(a))
    if (kw)
      for (let k = a; k < a + kw[0].length; k++)
        if (out[k] !== '\n') out[k] = ' '
  }
  return out.join('')
}

/**
 * The `#!` line a source begins with, WITHOUT its newline — or `''` if there is none.
 *
 * ONE scanner. There were three: `parser.ts` (which blanks it), `emitters/js.ts` (which
 * reports it), and `cli/commands/convert.ts` (which captures it from the original
 * TypeScript, because the TS→TJS→JS chain loses it at the first step). Two were
 * byte-identical and the third differed only in what it did with the answer.
 *
 * Three copies of "where does the hashbang end" is three chances to disagree about a
 * one-line question, in a release whose recurring defect is a rule applied at one site and
 * not its siblings.
 */
export function hashbangOf(source: string): string {
  if (!source.startsWith('#!')) return ''
  const nl = source.indexOf('\n')
  return source.slice(0, nl === -1 ? source.length : nl)
}

/**
 * Make arbitrary text safe to embed inside a generated block comment.
 *
 * JavaScript block comments do not nest: the first terminator ends the comment, whatever was
 * intended. So interpolating source text into a diagnostic comment is only safe if that text
 * cannot itself contain a terminator — and TypeScript type text routinely does, because a
 * member can carry its own doc comment:
 *
 *     params: Omit<Extract<Part, { type: Type }>, ...> & {
 *       [doc comment here]
 *       readonly options?: ...
 *     }
 *
 * Embedded verbatim, that inner terminator closed the diagnostic early and the remainder of
 * the type became stray code. effect's Prompt.ts and Response.ts both failed to parse on it,
 * and the irony is the point: a comment whose purpose is to EXPLAIN a degraded conversion is
 * what broke the file.
 *
 * Same family as the literal-blindness defects this module exists for, one level out — there a
 * pass misreads code that mentions its syntax, here a pass emits code that terminates its own.
 * (Writing this docstring hit it a third way: spelling the terminator out to illustrate it
 * would have ended this comment, and spelling it with a zero-width space tripped ESLint's
 * no-irregular-whitespace. Hence the placeholder above.)
 *
 * The replacement inserts a space rather than an escape or an invisible character, because the
 * result is read by humans and must stay legible.
 */
export function commentSafe(text: string): string {
  return text.replace(/\*\//g, '* /')
}

/**
 * The line-preserving primitives: what a source-rewriting pass emits in place of text it
 * removes or reshapes, so that everything AFTER the rewrite stays on its own line (#4564).
 *
 * Every line number a user reads (a lint warning, the `file:LINE:fn.param` in a runtime type
 * error, a compile error) is acorn's `loc` in the PREPROCESSED source, so a pass that drops a
 * newline moves every later line up by one. The parameter rewrite joined a typed parameter list
 * onto one line, so a signature over N lines (Prettier wraps long ones that way) made every
 * diagnostic below it name a line N-1 too early. Guarded construct by construct in
 * `src/lang/source-lines.test.ts`.
 */

/** `text` with every character except `\n` replaced by a space: same length, same lines. */
export function blankKeepingNewlines(text: string): string {
  return text.replace(/[^\n]/g, ' ')
}

/** How many `\n` are in `text`. */
export function countNewlines(text: string): number {
  let n = 0
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) === 10) n++
  return n
}

/**
 * `rewritten`, followed by the newlines `original` had and the rewrite lost, so whatever
 * follows lands on the line it had in `original`. A rewrite that kept (or added) newlines is
 * returned unchanged: this pads, it never removes.
 */
export function keepLineCount(original: string, rewritten: string): string {
  const lost = countNewlines(original) - countNewlines(rewritten)
  return lost > 0 ? rewritten + '\n'.repeat(lost) : rewritten
}

/**
 * `rewritten` in place of `original`, starting on the line `original`'s text started on: the
 * leading whitespace is kept verbatim, then the rest is replaced as by `keepLineCount`.
 */
export function replaceKeepingLines(
  original: string,
  rewritten: string
): string {
  const text = original.trimStart()
  return (
    original.slice(0, original.length - text.length) +
    keepLineCount(text, rewritten)
  )
}
