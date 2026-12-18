/**
 * The doc-comment scan is LINEAR (0.14.0-rc.10 review, major 1). `findDocCommentSpans` runs in
 * `parseAgentSource` before any fuel applies, and is a public export since #3604. It was
 * quadratic: a failed opener scanned toward EOF and the outer loop then advanced by ONE, and
 * every opener ran `regions.some` over all literal regions. `'/#'.repeat(k)` took 28s at 128KB.
 * `blankDocComments` was quadratic on its own, rebuilding the string once per span.
 *
 * Three checks:
 *   - the scan returns EXACTLY what the reference below returns, over a hand corpus and a
 *     seeded random one built from the characters the scan cares about;
 *   - its work, counted (not timed), grows linearly on the adversarial shapes;
 *   - a doc comment's TEXT is never read as code (#5190): whatever it holds, the doc comments
 *     after it are still found.
 *
 * THE REFERENCE states the rule in the slowest, plainest way: a doc comment is a comment, so
 * find the first one, replace it with whitespace, and lex the file again. Until 0.14.7 the
 * reference (and the scan) lexed the whole RAW source once, doc comments included, so one
 * apostrophe in a doc comment's prose opened a string that ran to the next apostrophe in the
 * file, and every doc comment in between was "inside a literal" and left for the parser to
 * trip over. An even number of apostrophes hid it, so it came and went as comments were edited.
 */
import { describe, it, expect } from 'bun:test'
import {
  findDocCommentSpans,
  blankDocComments,
  docScanWork,
  literalScanWork,
  scanLiterals,
} from './strip-comments'
import { tjs } from './lang/index'

/** Is there a doc comment opening at `i` (depth-counted, as the scan before rc.10 did it)? */
function docCommentFrom(source: string, i: number): number | undefined {
  let depth = 1
  let j = i + 2
  let sawNewline = false
  let firstCloseWasSingleLine = false
  while (j < source.length - 1 && depth > 0) {
    if (source[j] === '\n') sawNewline = true
    if (source[j] === '/' && source[j + 1] === '#') {
      depth++
      j += 2
      continue
    }
    if (source[j] === '#' && source[j + 1] === '/') {
      if (!sawNewline) firstCloseWasSingleLine = true
      depth--
      j += 2
      continue
    }
    j++
  }
  return depth !== 0 || !sawNewline || firstCloseWasSingleLine ? undefined : j
}

/** The oracle: find the first doc comment, blank it, lex again. Quadratic, and plain. */
function referenceSpans(source: string): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  let text = source
  let from = 0
  for (;;) {
    // every doc comment before `from` is whitespace by now, so this lex never reads one
    const regions = scanLiterals(text)
    const insideLiteral = (offset: number): boolean =>
      regions.some((r) => offset >= r.start && offset < r.end)
    let found: [number, number] | undefined
    for (let i = from; i < text.length - 1 && !found; i++) {
      if (text[i] !== '/' || text[i + 1] !== '#' || insideLiteral(i)) continue
      const end = docCommentFrom(text, i)
      if (end !== undefined) found = [i, end]
    }
    if (!found) return spans
    spans.push(found)
    text =
      text.slice(0, found[0]) +
      text.slice(found[0], found[1]).replace(/[^\n]/g, ' ') +
      text.slice(found[1])
    from = found[1]
  }
}

const referenceBlank = (source: string): string => {
  let out = source
  for (const [s, e] of referenceSpans(source).reverse())
    out =
      out.slice(0, s) + source.slice(s, e).replace(/[^\n]/g, ' ') + out.slice(e)
  return out
}

const HAND = [
  '',
  '/#',
  '#/',
  '/# x\n#/',
  '/# x #/',
  '/#/',
  '/#/#\n#/#/',
  '#/#\n/# a\n#/',
  '/# outer\n /# inner\n #/\n#/ tail',
  '/# a\n /# b #/\n#/',
  "const s = '/# not\\n#/'\n/# real\n#/",
  '`/# t\n#/` /# d\n#/',
  '// /# c\n/# d\n#/',
  '/* /# */ /# e\n#/',
  'x = /#a#/\n/# f\n#/',
  '/# unterminated\n',
  '/#\n#/#\n/#\n#/',
  '/# a\n#/ /# b\n#/ /# c\n#/',
  // #5190: what a doc comment holds is prose, and the doc comments after it are still found
  "/#\nit's\n#/\nconst a = 1\n\n/#\nb\n#/\nconst c = 2",
  "/#\nsay \"hi\n#/\nconst s = 'x'\n/#\ntwo\n#/",
  '/#\nuse ` here\n#/\nconst s = `a${1}`\n/#\ntwo\n#/',
  '/#\na block comment opens with /* and\n#/\nlet s = 1\n/#\ntwo\n#/',
  '/#\na line comment opens with // and\n#/\nlet s = 1\n/#\ntwo\n#/',
  "/#\nit's\n#/\nlet a = b\n/ 2 /#\nnot a regex start\n#/ 1",
  // a doc comment separates words, as any comment does: `x` then `return`, not `xreturn`
  "x/#\n\n#/return /'/\n/#\nb\n#/",
  // a regex keeps its reading whatever follows it: these are NOT openers
  "const h = s.replace(/#.*$/, '')\nconst t = 'a#/b'\n/#\ndocs\n#/",
  'const h = s.split(/#/)\nconst t = /x#/\n',
  // an opener inside a template (text or substitution) or an unterminated one is data
  'const t = `${ 1 /#\n x\n#/ }`\n',
  '` /#\n x\n#/',
  // A nested opener on the opener's own line, its first close below: the newline that makes
  // the OUTER one a doc comment is inside the nested one. Neither the corpus above nor the
  // 20,000 generated sources held this shape (a mutant that dropped it passed both), and a
  // scan that gets it wrong claims the inner comment and leaves the outer's ends as code.
  'a/#/#\n#/#/',
  'a /# /#\n x #/ #/',
  'a /# /# x #/\n #/',
]

/** Seeded generator over the scan's alphabet, so every overlap shape is reached. */
function corpus(n: number, seed = 1): string[] {
  let x = seed
  const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  // Weighted toward the delimiters and newlines, which is where the decisions are.
  const parts = [
    ...['/#', '/#', '/#', '#/', '#/', '#/', '\n', '\n', '\n', ' ', 'a'],
    ...['/', '#', "'", '"', '`', '//', '/*', '*/'],
  ]
  const out: string[] = []
  for (let k = 0; k < n; k++) {
    let s = ''
    const len = 1 + Math.floor(rnd() * 24)
    for (let m = 0; m < len; m++) s += parts[Math.floor(rnd() * parts.length)]
    out.push(s)
  }
  return out
}

describe('the scan agrees with the reference', () => {
  it('on the hand corpus', () => {
    for (const s of HAND) {
      expect(findDocCommentSpans(s)).toEqual(referenceSpans(s))
      expect(blankDocComments(s)).toBe(referenceBlank(s))
    }
  })
  it('on 20,000 generated sources', () => {
    let disagreements = 0
    let withSpans = 0
    for (const s of corpus(20_000)) {
      const ref = referenceSpans(s)
      if (ref.length) withSpans++
      if (JSON.stringify(findDocCommentSpans(s)) !== JSON.stringify(ref)) {
        disagreements++
        if (disagreements === 1)
          expect({ source: s, got: findDocCommentSpans(s) }).toEqual({
            source: s,
            got: ref,
          })
      }
    }
    expect(disagreements).toBe(0)
    // Apparatus: the corpus must actually produce doc comments, or agreement proves little.
    expect(withSpans).toBeGreaterThan(500)
  })
})

describe('its work grows linearly', () => {
  const shapes: [string, (n: number) => string][] = [
    ['unterminated openers', (n) => '/#'.repeat(n)],
    ['unterminated openers with newlines', (n) => '/#\n'.repeat(n)],
    ['openers after string literals', (n) => "'a'/#".repeat(n)],
    ['single-line closes', (n) => '/# #/'.repeat(n)],
    ['many real doc comments', (n) => '/# d\n#/ '.repeat(n)],
    ['doc comments holding a quote', (n) => "/#\nit's\n#/ ".repeat(n)],
    ['a regex opening with a hash', (n) => 'x = /#a/\n'.repeat(n)],
    // 0.14.7 review: in `#/#` the lexer's opener shares its `/` with a close, so no scan that
    // started earlier ever began one there, and each ran to the end of the file on its own:
    // 160KB took 2.5s. The second shape is the same with every one of those scans SUCCEEDING
    // (and being refused for closing on its own line), so remembering failures is not enough.
    ['a close that is also an opener', (n) => 'a/# #/#\n'.repeat(n)],
    [
      'the same, every scan reaching one far close',
      (n) => 'a/# #/#[ /# #/\n'.repeat(n) + '#/',
    ],
  ]
  for (const [what, make] of shapes)
    it(what, () => {
      const work = (n: number) => {
        const src = make(n)
        docScanWork.steps = 0
        literalScanWork.steps = 0
        findDocCommentSpans(src)
        blankDocComments(src)
        // the lexer's work too: the scan drives it, so a quadratic there is a quadratic here
        return (docScanWork.steps + literalScanWork.steps) / src.length
      }
      // Per-character work at 1k and 16k copies: linear means it does not grow with n.
      const small = work(1_000)
      const large = work(16_000)
      expect(large).toBeLessThan(small * 1.5 + 1)
    })
})

describe("a doc comment's text is never read as code (#5190)", () => {
  // Each of these, in a doc comment's prose, used to open a literal or a comment that ran on
  // into the code below. One of each, an odd number of times.
  const PROSE = [
    "what it's for",
    'an inch is 1"',
    'a backtick is `',
    'a block comment opens with /*',
    'a line comment opens with //',
    'a template hole opens with ${',
    'it\'s a "mix` of /* all // of ${ them',
  ]
  for (const prose of PROSE)
    it(`${JSON.stringify(
      prose
    )}: the next doc comment is found, and the module runs`, () => {
      const source = [
        '/#',
        prose,
        '#/',
        'const a = 1',
        '',
        '/#',
        'second',
        '#/',
        'export function zz(x: 1): 1 { return x + a - a }',
        '',
        '/#',
        prose,
        '#/',
        "export const s = 'kept'",
      ].join('\n')
      const found = findDocCommentSpans(source).map(([start, end]) =>
        source.slice(start, end)
      )
      expect(found).toEqual([
        `/#\n${prose}\n#/`,
        '/#\nsecond\n#/',
        `/#\n${prose}\n#/`,
      ])
      // blanked, the code is where it was, on the line it was on
      const blank = blankDocComments(source)
      expect(blank.length).toBe(source.length)
      expect(blank.split('\n').length).toBe(source.split('\n').length)
      expect(blank).toContain("export const s = 'kept'")
      expect(blank).not.toContain('second')
      // and the whole pipeline agrees: it compiles (this threw a parse error)
      const out = tjs(source)
      expect(out.code).toContain("'kept'")
    })

  it('the report from the card, verbatim', () => {
    const source = `/#
it's
#/
const a = 1

/#
b
#/
export function zz(x: 1): 1 { return x + a - a }
`
    expect(() => tjs(source)).not.toThrow()
    expect(findDocCommentSpans(source).length).toBe(2)
  })

  it('a caller cannot change what the next caller is given', () => {
    const source = '/#\na\n#/\nlet x = 1'
    // twice: the first answer is computed and the second is remembered, and both are copies
    for (let call = 0; call < 2; call++) {
      const mine = findDocCommentSpans(source)
      expect(mine).toEqual([[0, 7]])
      mine[0][0] = 99
      mine.push([1, 2])
    }
    expect(findDocCommentSpans(source)).toEqual([[0, 7]])
  })

  // Stated as offsets, not against the reference: the reference lexes with the same lexer,
  // so a change to what the lexer calls a regex moves both and they still agree.
  it('a regex that opens with a hash keeps its reading, whatever follows it', () => {
    const stray =
      "const h = s.replace(/#.*$/, '')\nconst t = 'a#/b'\n/#\ndocs\n#/"
    expect(findDocCommentSpans(stray)).toEqual([[49, 59]])
    expect(stray.slice(49, 59)).toBe('/#\ndocs\n#/')
    expect(
      findDocCommentSpans('const h = s.split(/#/)\nconst t = /x#/\n')
    ).toEqual([])
    const out = tjs(
      "export function tail(s: 'a#b'): 'a#/' { return s.replace(/#.*$/, '') + '#/' }\n/#\ndocs\n#/\n"
    )
    expect(out.code).toContain('/#.*$/')
  })
})
