/**
 * A comment may stand anywhere in a signature, and may hold anything (#1843, #2877).
 *
 * The passes that read a typed signature look for `name(`, `a:` and `) :` and find their way through
 * quotes and brackets, and a block comment there was read as code: `f /* why *\/ (a: 0)` was no
 * function, and an apostrophe, a colon or a `)` in one ended the parameter early. The file did not
 * parse. TJS and AJS read signatures with the same code, so each place is tried in both.
 */
import { describe, expect, it } from 'bun:test'
import { blankSignatureComments } from '../strip-comments'
import { transpile } from './core'
import { tjs } from './index'

/** Texts that were read as something: a quote, a bracket, a colon, a comma, an arrow. */
const TEXTS = [
  'why',
  "it's",
  'a: note',
  ':)',
  '(',
  'one, two',
  '{ "',
  '`',
  '=> {',
  ') : 0 {',
]
/** On two lines only inside the list: TJS takes no line break before it, or before a return's colon. */
const LINES = "two\nlines, it's"
const textsFor = (place: string) =>
  /^(first|after an? (name|colon|example|comma)|last|in )/.test(place)
    ? [...TEXTS, LINES]
    : TEXTS
/** Where one may stand, as `#`. */
const PLACES: Record<string, string> = {
  'before the list': 'function f # (a: 1, b: 2): 3 { return a + b }',
  'first in it': 'function f(# a: 1, b: 2): 3 { return a + b }',
  'after a name': 'function f(a #: 1, b: 2): 3 { return a + b }',
  'after a colon': 'function f(a: # 1, b: 2): 3 { return a + b }',
  'after an example': 'function f(a: 1 #, b: 2): 3 { return a + b }',
  'after a comma': 'function f(a: 1, # b: 2): 3 { return a + b }',
  'last in it': 'function f(a: 1, b: 2 #): 3 { return a + b }',
  'before the return colon': 'function f(a: 1, b: 2) # : 3 { return a + b }',
  'after the return colon': 'function f(a: 1, b: 2): # 3 { return a + b }',
  everywhere:
    'function f # (# a #: # 1 #, # b #: # 2 #) # : # 3 { return a + b }',
}
/** Only in TJS. */
const TJS_PLACES: Record<string, string> = {
  'an arrow': 'const f = (# a: 1 #, b: 2 #) # : # 3 => a + b',
  'an exported function': 'export function f # (a: 1 #, b: 2) { return a + b }',
  'no return example': 'function f(a: 1 #, b: 2) # { return a + b }',
  'in an object example':
    'function f(a: 1, b: 2, o: { x: 0 # } = { x: 0 }) { return a + b + o.x }',
}
const filled = (source: string, text: string) =>
  source.replaceAll('#', () => `/* ${text} */`)

describe('TJS', () => {
  for (const [place, source] of Object.entries({ ...PLACES, ...TJS_PLACES }))
    it(place, () => {
      const contract = (f: any) =>
        Object.entries(f.__tjs.params).map(([name, p]: any) => [
          name,
          p.required,
          p.type,
        ])
      const plain = contract(
        new Function(
          `${tjs(source.replaceAll('#', '')).code.replace(
            /^export /gm,
            ''
          )}\nreturn f`
        )()
      )
      for (const text of textsFor(place)) {
        const { code } = tjs(filled(source, text))
        const f = new Function(`${code.replace(/^export /gm, '')}\nreturn f`)()
        expect([f(3, 4), f('x', 4).expected], text).toEqual([7, 'integer'])
        // the same contract: each parameter still required
        expect(contract(f), text).toEqual(plain)
      }
    })

  it('a method and a constructor', () => {
    for (const text of TEXTS) {
      const source = filled(
        `class C { constructor # (# n: 1 #) { this.n = n }
  add # (# a: 1 #, b: 2) # { return this.n + a + b } }`,
        text
      )
      const C = new Function(`${tjs(source).code}\nreturn C`)()
      expect(
        [C(1).add(2, 3), C('x').expected, C(1).add('x', 1).expected],
        text
      ).toEqual([6, 'integer', 'integer'])
    }
  })
})

describe('AJS', () => {
  for (const [place, source] of Object.entries(PLACES))
    it(place, () => {
      // an agent returns an object
      const agent = source
        .replace(/3 \{/, '{ r: 3 } {')
        .replace('return a + b', 'return { r: a + b }')
      const plain = transpile(agent.replaceAll('#', ''))
      for (const text of textsFor(place))
        expect(transpile(filled(agent, text)).ast, text).toEqual(plain.ast)
    })
})

describe('what is blanked, and what is not', () => {
  const kept = (source: string) =>
    expect(blankSignatureComments(source)).toBe(source)

  it('every position stays', () => {
    const source =
      'const x = 1\nfunction f /* a\nb */ (a /* : */: 0) { return a }'
    const out = blankSignatureComments(source)
    expect(out).toBe(
      'const x = 1\nfunction f     \n     (a        : 0) { return a }'
    )
  })
  it('a plain JavaScript signature keeps its comments, and so does everything else', () => {
    kept('function f /* why */ (a /* the a */, b = 1 /* it */) { return a }')
    kept('/* one */ const a = 1 /* two */\nfoo(/* three */ a) /* four */')
    kept('if (a /* why */ ? b : c) { d() }')
    kept('function f(a: 0) { return a /* why */ }')
    kept('/** Says what f is for: a sum. */\nfunction f(a: 0) { return a }')
    kept(`const s = 'function f(a /* c */: 0) {}'`)
  })
  it("one after a rest parameter's name is read as it is, and stays", () => {
    kept('function f(...xs /* note: all of them */: [0]) { return xs }')
  })
  it('one that a later pass reads stays', () => {
    kept('function f(/* unsafe */ a: 0) { return a }')
    kept('function f(a: /* @tjs-unsafe */ 0) { return a }')
  })
  it('its work grows with the text', () => {
    // the shapes that make a scan look back, or ahead, again and again
    const time = (source: string) => {
      let best = Infinity
      for (let i = 0; i < 5; i++) {
        const t = performance.now()
        blankSignatureComments(`${source} /* ${i} */`)
        best = Math.min(best, performance.now() - t)
      }
      return best
    }
    for (const unit of [
      '(',
      '(a: 0 /* */) {',
      ') ',
      'a /* */ (',
      '( /* */',
      '(((): 0) => ',
      ' ',
    ])
      expect(
        time(unit.repeat(80_000)) / Math.max(time(unit.repeat(20_000)), 0.5),
        unit
      ).toBeLessThan(10)
  })
})
