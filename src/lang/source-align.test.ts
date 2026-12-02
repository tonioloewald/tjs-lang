/**
 * `alignSources`: where in the user's file is this offset of the preprocessed source?
 *
 * The linter reports through it (#4233), so it carries two promises: a token the user wrote
 * maps back to where they wrote it, however far a transform moved it; and a token the
 * compiler GENERATED maps nowhere, even when its text also appears in the user's file.
 */
import { describe, it, expect } from 'bun:test'
import { alignSources } from './source-align'
import { preprocess } from './parser'

/** Offset of the n-th (0-based) whole-word occurrence of `word` in `text`. */
const nth = (text: string, word: string, n = 0): number => {
  const re = new RegExp(
    `(?<![\\w$])${word.replace(/\$/g, '\\$')}(?![\\w$])`,
    'g'
  )
  const hits = [...text.matchAll(re)].map((m) => m.index!)
  if (hits[n] === undefined) throw new Error(`no ${word}#${n}`)
  return hits[n]
}

describe('alignSources', () => {
  it('identical text maps every token to itself', () => {
    const src = 'const a = 1\nfunction f(b) { return a + b }\n'
    const align = alignSources(src, src)
    for (const w of ['const', 'a', 'f', 'b', 'return'])
      expect(align.userOffset(nth(src, w))).toBe(nth(src, w))
    expect(align.unmatchedUserNames.size).toBe(0)
  })

  it('maps a user token across an insertion that adds lines', () => {
    const user = 'const a = 1\nconst b = 2\n'
    const processed =
      'const a = 1\nconst __gen = 0\n;(() => {})()\nconst b = 2\n'
    const align = alignSources(user, processed)
    expect(align.userOffset(nth(processed, 'b'))).toBe(nth(user, 'b'))
    expect(align.userOffset(nth(processed, '__gen'))).toBeUndefined()
  })

  it('a generated token with the user’s text, on its own, maps nowhere', () => {
    // A lowered `given` adds a `break` after the arm's `return`; the user's only `break` is
    // in an unrelated loop further down. A diff pairs them happily — nothing corroborates it.
    const user = [
      'function g(x) {',
      "  given x { 'a' { return 1 } } else { return 2 }",
      '}',
      'function h(xs) {',
      '  for (const v of xs) { if (v) break }',
      '}',
    ].join('\n')
    const processed = preprocess(user).source
    const align = alignSources(user, processed)
    const generatedBreak = nth(processed, 'break', 0)
    const userBreak = nth(
      processed,
      'break',
      processed.split('break').length - 2
    )
    expect(align.userOffset(generatedBreak)).toBeUndefined()
    expect(align.userOffset(userBreak)).toBe(nth(user, 'break'))
  })

  it('maps through a real Type expansion', () => {
    const user = `export const NAMES = ['a']
export Type Name {
  description: 'n'
  predicate(x) { return NAMES.includes(x) }
}
export const after = 1
`
    const processed = preprocess(user).source
    const align = alignSources(user, processed)
    // The declaration the transform wrote, and the user code after it.
    expect(align.userOffset(nth(processed, 'Name'))).toBe(nth(user, 'Name'))
    expect(align.userOffset(nth(processed, 'after'))).toBe(nth(user, 'after'))
    // The predicate's parameter is the user's, though it moved to another line.
    expect(align.userOffset(nth(processed, 'x'))).toBe(nth(user, 'x'))
    // The wrapper's own machinery is not.
    expect(align.userOffset(nth(processed, 'RangeError'))).toBeUndefined()
  })

  it('looks up the first token of a range (a statement, a string key)', () => {
    const user = "place({ 'treshold': 1 })\n"
    const align = alignSources(user, user)
    const key = user.indexOf("'treshold'")
    expect(align.userOffset(key, key + "'treshold'".length)).toBe(key)
    expect(align.userOffset(0, 5)).toBe(0)
    // A range holding no token at all.
    expect(align.userOffset(user.length - 1, user.length)).toBeUndefined()
  })

  it('reports user names that preprocessing consumed — but not property names or keys', () => {
    const user = `Type Point { example: { x: 0 } }
function at(p: Point) { return p }
const name = cache.miss!.name
`
    const align = alignSources(user, preprocess(user).source)
    expect(align.unmatchedUserNames.has('Point')).toBe(true) // the annotation `p: Point`
    expect(align.unmatchedUserNames.has('name')).toBe(false) // `!.name` is a property
    expect(align.unmatchedUserNames.has('p')).toBe(false)
    expect(align.unmatchedUserNames.has('x')).toBe(false) // a key in the example
  })

  it('stays fast and bounded on a wall of repeated tokens', () => {
    // No unique anchors anywhere and an edit distance of 40,000: the gap goes to Myers,
    // which gives up at its cap rather than holding O(edits²) of trace.
    const user = 'x '.repeat(20_000) + 'y '.repeat(20_000)
    const processed = 'y '.repeat(20_000) + 'x '.repeat(20_000)
    const t = performance.now()
    const align = alignSources(user, processed)
    expect(performance.now() - t).toBeLessThan(2000)
    // Left unaligned: silence, not a guess.
    expect(align.userOffset(0)).toBeUndefined()
  })
})
