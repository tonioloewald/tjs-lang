/**
 * Where the `test` and `mock` blocks in a source are: THE recognizer (#4719).
 *
 * A leaf (it imports only the literal scanner) because two very different callers need it:
 * `tests.ts`, which extracts blocks and generates the runner for `tjs()`, and the parser's
 * `extractAndRunTests`, which `parse()`, `preprocess()`, the linter and the module loader run.
 * They each had a scanner of their own, and the two disagreed about what a block was.
 */
import {
  maskLiteralsKeepComments,
  maskLiterals,
  matchingBrace,
  blankDocComments,
} from '../strip-comments'

/** A test in a comment (`/*test '…' { }*\/`), with the comment's extent. */
export interface EmbeddedTestSpan {
  description: string
  body: string
  line: number
  start: number
  end: number
}

/**
 * Comments are excluded by scanning `maskLiterals`' view, which blanks them along with the
 * literals, once per extraction (`findTestBlocks`).
 *
 * The local wrapper this replaces delegated to the shared scanner, which was itself a fix:
 * the hand-rolled version before it counted `/*` and `*\/` from the top of the file with
 * no notion of string literals, so `const OPEN = '/*'` — or the ordinary glob
 * `'**\/*.ts'` — convinced it the rest of the file was one giant comment, and every
 * `test { }` block after that point was silently dropped. For a language whose thesis is
 * that tests live in the source, reporting zero tests without a word is the worst
 * available failure.
 */

/**
 * Recover a capture group's text from the ORIGINAL source.
 *
 * The regex runs over a masked view (string contents blanked) so it cannot be fooled by
 * quoted syntax, but the text we want back is the real thing — a test body is mostly
 * string literals, and handing back the blanked version would emit a test full of spaces.
 * Since masking preserves length, the group's offset in the mask is its offset in the
 * source.
 */
function sliceGroup(
  source: string,
  scanned: string,
  match: RegExpExecArray,
  group: number
): string {
  const text = match[group]
  if (text === undefined) return ''
  // The group's OFFSETS (the regex's `d` flag), read back out of the original source: the
  // masked view blanks string contents, so searching for the masked text matched the wrong
  // place, and a one-character description (one blank) matched the space after `test`, which
  // renamed `test 'x'` to `test 1` (#4120).
  const span = (match as RegExpExecArray & { indices?: [number, number][] })
    .indices?.[group]
  if (span) return source.slice(span[0], span[1])
  const at = scanned.indexOf(text, match.index)
  return at === -1 ? text : source.slice(at, at + text.length)
}

/** The embedded tests with their extents (the whole comment), for the parser, which blanks by offset. */
export function findEmbeddedTests(source: string): EmbeddedTestSpan[] {
  const tests: EmbeddedTestSpan[] = []

  // Scan a view with STRING/TEMPLATE/REGEX contents blanked but comments intact — we are
  // reading comments, so we cannot mask them, but we must not read a `/*test` that is
  // merely quoted inside a string (documentation about this syntax does exactly that).
  // Offsets are preserved, so every index below still points into the real source.
  //
  // `/# … #/` doc comments are blanked first, as `findTestBlocks` does: one is the likeliest
  // place in a file to QUOTE this syntax, and its prose is code to the lexer (one backtick in
  // it hid every embedded test below; 0.14.7 review, M4). `extractTests` used to do this for
  // its own call and the parser relied on `preprocess`; a finder that needs it does it.
  const scanned = maskLiteralsKeepComments(blankDocComments(source))

  // Match: /*test 'description' { ... }*/  or  /*test { ... }*/
  // Each quote type gets its own alternative so the description can contain
  // the other quote types (e.g. `test 'typeof null is "null"' {`).
  const embeddedRegex =
    /\/\*test\s+'([^']*)'\s*\{([\s\S]*?)\}\s*\*\/|\/\*test\s+"([^"]*)"\s*\{([\s\S]*?)\}\s*\*\/|\/\*test\s+`([^`]*)`\s*\{([\s\S]*?)\}\s*\*\/|\/\*test\s*\{([\s\S]*?)\}\s*\*\//dg

  let match
  while ((match = embeddedRegex.exec(scanned)) !== null) {
    // Groups: 1/3/5 = description for ' " ` ; 2/4/6 = body for ' " ` ; 7 = body for anonymous
    const desc =
      match[1] || match[3] || match[5] || `embedded test ${tests.length + 1}`
    // Read the BODY back out of the original source at the matched offsets. The mask has
    // the body's string literals blanked, and a test body is mostly string literals.
    const bodyGroup = [2, 4, 6, 7].find((g) => match![g] !== undefined)
    const body = bodyGroup
      ? sliceGroup(source, scanned, match, bodyGroup).trim()
      : ''

    tests.push({
      description: desc,
      body,
      line: getLineNumber(source, match.index),
      start: match.index,
      end: match.index + match[0].length,
    })
  }

  return tests
}

/** A `test` or `mock` block in a source: where it is and what it says. Offsets index that source. */
export interface TestBlockSpan {
  kind: 'test' | 'mock'
  /** The keyword. */
  start: number
  /** One past the closing brace. */
  end: number
  /** The body, between the braces. */
  bodyStart: number
  bodyEnd: number
  /** As written, untrimmed; absent for an anonymous test and for every mock. */
  description?: string
  /** 1-based. */
  line: number
}

/**
 * Words after which `test {` / `mock {` is a NAME being declared or extended, not a block:
 * `class test { }`, `class A extends mock { }`, `Type test { … }`, `Enum test 'x' { … }`.
 */
const NAMES_A_BINDING = new Set([
  'class',
  'extends',
  'extend',
  'Type',
  'Generic',
  'Enum',
  'Union',
  'FunctionPredicate',
  'interface',
  'enum',
  'namespace',
])

/** Is the `test`/`mock` at `at` (in the masked view) the block keyword, rather than part of a name? */
function isBlockKeyword(masked: string, at: number): boolean {
  // The tail of a longer name: `class Latest {`, `class Unmock {`. With no boundary check,
  // legal JavaScript lost its class body and failed to parse (#4719).
  if (at > 0 && /[$#\\\p{ID_Continue}]/u.test(masked[at - 1]!)) return false
  let i = at - 1
  while (i >= 0 && /\s/.test(masked[i]!)) i--
  if (i < 0) return true
  // A property: `extends base.mock {`.
  if (masked[i] === '.') return false
  let w = i
  while (w >= 0 && /[$\p{ID_Continue}]/u.test(masked[w]!)) w--
  return !NAMES_A_BINDING.has(masked.slice(w + 1, i + 1))
}

/**
 * Every `test` and `mock` block in `source`, in order: THE recognizer. `extractTests` (which
 * `tjs()` runs) and the parser's `extractAndRunTests` (which `parse()`, `preprocess()`, the
 * linter and the module loader run) both use it. They used to recognize blocks separately and
 * disagreed: the parser knew no `mock` block, no `test('…') {` and no `test{`, so `tjs check`,
 * which lints through `parse()`, refused all three while `tjs test` ran them (#4719).
 *
 * Forms: `test { }`, `test 'd' { }` (any quote), `test('d') { }`, `mock { }`. Each quote has
 * its own alternative, so a description can contain the other quotes
 * (`test 'typeof null is "null"' {`).
 *
 * Scanned over ONE masked view (doc comments, literals and comments blanked, offsets kept), so
 * syntax that is merely quoted or commented is never taken for a block; descriptions and bodies
 * are sliced from the original. A block inside another block is part of it, not a second
 * block. The deliberate TS-compat spelling `/*test '…' { }*\/` lives in a comment, so it is
 * not found here: `extractEmbeddedTests` reads it.
 *
 * Known limit, ASI: in plain JavaScript `test` alone on a line followed by a block on the next
 * (`test\n{ … }`) is two statements, and this reads it as a test block.
 */
export function findTestBlocks(source: string): TestBlockSpan[] {
  const masked = maskLiterals(blankDocComments(source))
  const testRegex =
    /test\s+'([^']*)'\s*\{|test\s+"([^"]*)"\s*\{|test\s+`([^`]*)`\s*\{|test\s*\(\s*'([^']*)'\s*\)\s*\{|test\s*\(\s*"([^"]*)"\s*\)\s*\{|test\s*\(\s*`([^`]*)`\s*\)\s*\{|test\s*\{|mock\s*\{/dg
  const blocks: TestBlockSpan[] = []
  let line = 1
  let counted = 0
  let match
  while ((match = testRegex.exec(masked)) !== null) {
    const start = match.index
    if (!isBlockKeyword(masked, start)) {
      testRegex.lastIndex = start + 4
      continue
    }
    const open = start + match[0].length - 1
    const close = matchingBrace(masked, open)
    if (close === -1) continue
    const descGroup = [1, 2, 3, 4, 5, 6].find((g) => match![g] !== undefined)
    for (; counted < start; counted++) if (source[counted] === '\n') line++
    blocks.push({
      kind: masked.startsWith('mock', start) ? 'mock' : 'test',
      start,
      end: close + 1,
      bodyStart: open + 1,
      bodyEnd: close,
      description: descGroup
        ? sliceGroup(source, masked, match, descGroup)
        : undefined,
      line,
    })
    // Resume after the block: what is inside it is its body.
    testRegex.lastIndex = close + 1
  }
  return blocks
}

/** 1-based line of `pos` in `source`. */
function getLineNumber(source: string, pos: number): number {
  return source.slice(0, pos).split('\n').length
}
