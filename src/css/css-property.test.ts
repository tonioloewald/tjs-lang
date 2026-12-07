/**
 * GitHub #5: `isCssProperty` checked only the SHAPE of a name, so `align-kontent` and
 * `not-a-property` passed — and so did every typo'd key in a style object, which is the
 * headline use of a CSS validator. A validator that accepts typos is worse than none: it
 * turns a typo into a silent no-op that looks validated.
 *
 * The fix checks names against a CLOSED set (`property-names.ts`, generated from the W3C
 * property index plus mdn-data by `bun run build:css-properties`), and keeps two GRAMMARS
 * open: custom properties (`--anything`) and vendor prefixes (`-webkit-…`).
 *
 * Style-object keys come in two spellings and both must agree: the dashed CSS name and the
 * DOM's camelCase attribute name (`alignContent`, `WebkitTransform`, `msTransform`).
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  isCssProperty,
  isStyleObject,
  verifyCss,
  CSS_STYLE_SOURCE,
  CSS_PROPERTY_NAMES,
  CSS_PROPERTY_NAMES_PROVENANCE,
} from './index'
import { suggest } from '../lang/predicate'
import {
  propertyNames,
  render,
  EXCLUDED,
  W3C_URL,
} from '../../scripts/build-css-properties'

describe('#5: the three calls from the issue', () => {
  it('rejects a typo and a made-up name, accepts the real one', () => {
    expect(isCssProperty('align-kontent')).toBe(false)
    expect(isCssProperty('not-a-property')).toBe(false)
    expect(isCssProperty('align-content')).toBe(true)
  })
})

describe('standard names, both spellings', () => {
  const pairs: Array<[string, string]> = [
    ['align-content', 'alignContent'],
    ['background-color', 'backgroundColor'],
    ['border-top-left-radius', 'borderTopLeftRadius'],
    ['grid-template-columns', 'gridTemplateColumns'],
    ['color', 'color'],
  ]
  for (const [dashed, camel] of pairs) {
    it(`${dashed} / ${camel}`, () => {
      expect(isCssProperty(dashed)).toBe(true)
      expect(isCssProperty(camel)).toBe(true)
    })
  }
  it('the DOM spells float as cssFloat', () => {
    expect(isCssProperty('float')).toBe(true)
    expect(isCssProperty('cssFloat')).toBe(true)
  })
  it('a typo is rejected in either spelling', () => {
    expect(isCssProperty('alignKontent')).toBe(false)
    expect(isCssProperty('backgroundColour')).toBe(false)
    expect(isCssProperty('colour')).toBe(false)
  })
  it('a spelling that is neither form is rejected', () => {
    expect(isCssProperty('aligncontent')).toBe(false) // a dropped dash is a typo too
    expect(isCssProperty('align-Content')).toBe(false) // mixed: neither form
    expect(isCssProperty('AlignContent')).toBe(false) // camelCase starts lower-case
    expect(isCssProperty('Color')).toBe(false)
    expect(isCssProperty('align-content-')).toBe(false)
  })
})

describe('properties browsers ship from outside CSS WG specs', () => {
  // The W3C index alone rejected every one of these — mdn-data supplies them.
  for (const name of [
    'touch-action', // Pointer Events
    'cx', // SVG 2 geometry
    'stop-color', // SVG 2 paint servers
    'text-anchor',
    'paint-order',
    'vector-effect',
    'word-wrap', // legacy alias of overflow-wrap
    'grid-gap', // legacy alias of gap
    'math-depth', // MathML Core
    'zoom', // ED-only at W3C, shipped everywhere
    'field-sizing', // ED-only at W3C
  ]) {
    it(name, () => expect(isCssProperty(name)).toBe(true))
  }
  it('camelCase too: touchAction, stopColor, wordWrap', () => {
    expect(isCssProperty('touchAction')).toBe(true)
    expect(isCssProperty('stopColor')).toBe(true)
    expect(isCssProperty('wordWrap')).toBe(true)
  })
})

describe('custom properties: the --ident grammar, not a list', () => {
  for (const name of [
    '--brand',
    '--x',
    '--my_var', // `_` is an ident code point (this used to be REJECTED)
    '--Brand', // custom properties are case-sensitive, so any case is a distinct name
    '--brand-primary-500',
    '--ünïcödé', // non-ASCII is an ident code point
    '---leading-dash',
  ]) {
    it(`accepts ${name}`, () => expect(isCssProperty(name)).toBe(true))
  }
  for (const name of [
    '--', // reserved
    '--a b', // a space is not an ident code point
    '--a:b',
    '--a.b',
  ]) {
    it(`rejects ${JSON.stringify(name)}`, () =>
      expect(isCssProperty(name)).toBe(false))
  }
})

describe('vendor prefixes: -webkit- / -moz- / -ms- / -o- plus an ident', () => {
  for (const name of [
    '-webkit-transform',
    '-webkit-line-clamp',
    '-webkit-font-smoothing', // vendor-only, no standard twin
    '-moz-osx-font-smoothing',
    '-ms-grid-columns',
    '-o-transition',
  ]) {
    it(`accepts ${name}`, () => expect(isCssProperty(name)).toBe(true))
  }
  for (const name of [
    'WebkitTransform', // DOM camel-cased attribute
    'webkitTransform', // DOM webkit-cased attribute
    'MozOsxFontSmoothing',
    'msGridColumns', // React's convention for -ms-
    'MsGridColumns', // camelToKabob → -ms-grid-columns
    'OTransition',
  ]) {
    it(`accepts camelCase ${name}`, () =>
      expect(isCssProperty(name)).toBe(true))
  }
  for (const name of [
    '-webkit-', // no ident after the prefix
    '-webkit-1x', // an ident starts with a letter
    '-foo-bar', // not a vendor prefix
    '-align-content',
    'Webkit', // a prefix alone
    'webkitkit', // no hump after the prefix
  ]) {
    it(`rejects ${name}`, () => expect(isCssProperty(name)).toBe(false))
  }
})

describe('non-strings and empties', () => {
  for (const v of ['', 42, null, undefined, {}, ['color']]) {
    it(`rejects ${JSON.stringify(v)}`, () =>
      expect(isCssProperty(v)).toBe(false))
  }
  it('a huge camelCase-looking key is refused, not split until fuel runs out', () => {
    // Without the length bound, a 2M-char key reached split('').map() and threw
    // PredicateFuelExhausted out of isCssProperty / isStyleObject.
    expect(isCssProperty('aA'.repeat(1e6))).toBe(false)
    expect(isStyleObject({ ['aA'.repeat(1e6)]: 'x' })).toBe(false)
  })
})

describe('isStyleObject now catches a typo in a property key', () => {
  it('rejects a typo, in either spelling, at any depth', () => {
    expect(isStyleObject({ alignContent: 'center' })).toBe(true)
    expect(isStyleObject({ alignKontent: 'center' })).toBe(false)
    expect(isStyleObject({ 'align-kontent': 'center' })).toBe(false)
    expect(isStyleObject({ '&:hover': { colour: 'red' } })).toBe(false)
  })
  it('custom and vendor keys still pass', () => {
    expect(
      isStyleObject({
        '--gap': '4px',
        WebkitTapHighlightColor: 'transparent',
        '-webkit-font-smoothing': 'antialiased',
        msOverflowStyle: 'none',
      })
    ).toBe(true)
  })
})

describe('the cluster stays a verified predicate', () => {
  it('verifyCss() is safe with the name set embedded', () => {
    const r = verifyCss()
    if (!r.safe) console.error(r.diagnostics)
    expect(r.safe).toBe(true)
  })
  it('suggest() mines real property names for a prefix', () => {
    const s = suggest(CSS_STYLE_SOURCE, {
      entry: 'isCssProperty',
      prefix: 'align-',
    })
    const values = s.filter((x) => x.kind === 'value').map((x) => x.value)
    expect(values).toEqual(
      expect.arrayContaining(['align-content', 'align-items', 'align-self'])
    )
    for (const v of values) expect(isCssProperty(v)).toBe(true)
    // mined values are validated, so other string data in the cluster (colours,
    // units, normalized colour-property keys) never surfaces as a property
    const all = suggest(CSS_STYLE_SOURCE, { entry: 'isCssProperty' }).map(
      (x) => x.value
    )
    expect(all).not.toContain('rebeccapurple')
    expect(all).not.toContain('backgroundcolor')
  })
})

describe('the generated name set', () => {
  it('is sorted by code unit, unique, and every name round-trips camelCase', () => {
    expect([...CSS_PROPERTY_NAMES].sort()).toEqual(CSS_PROPERTY_NAMES)
    expect(new Set(CSS_PROPERTY_NAMES).size).toBe(CSS_PROPERTY_NAMES.length)
    for (const n of CSS_PROPERTY_NAMES) expect(n).toMatch(/^[a-z]+(-[a-z]+)*$/)
  })
  it('every listed name is accepted in both spellings', () => {
    const camel = (n: string) =>
      n.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
    const rejected = CSS_PROPERTY_NAMES.filter(
      (n) => !isCssProperty(n) || !isCssProperty(camel(n))
    )
    expect(rejected).toEqual([])
  })
  it('carries its provenance', () => {
    expect(CSS_PROPERTY_NAMES_PROVENANCE.retrieved).toMatch(
      /^\d{4}-\d{2}-\d{2}$/
    )
    expect(CSS_PROPERTY_NAMES_PROVENANCE.w3c.url).toBe(W3C_URL)
    expect(CSS_PROPERTY_NAMES_PROVENANCE.mdn.url).toContain(
      `mdn-data@${CSS_PROPERTY_NAMES_PROVENANCE.mdn.version}/`
    )
  })
  it('the generator applies its rules (fixture)', () => {
    const w3c = [
      { property: 'align-content' },
      { property: 'align-content' }, // one entry per spec that defines it
      { property: '--*' },
      { property: '-webkit-line-clamp' },
      { property: 'property-name' },
    ]
    const mdn = { 'touch-action': {}, '-moz-binding': {}, 'align-content': {} }
    expect(propertyNames(w3c, mdn)).toEqual({
      names: ['align-content', 'touch-action'],
      fromW3c: 1,
      fromMdnOnly: 1,
    })
    expect(Object.keys(EXCLUDED)).toEqual(['--*', 'property-name'])
    expect(() => propertyNames([{ property: 'foo-2d' }], {})).toThrow(/outside/)
  })
  it('the committed file is what render() makes of its own names', () => {
    // Freshness against the NETWORK cannot run offline; this pins the file to the script
    // instead, so a hand edit (an added name, a re-sort, a reworded header) fails here.
    const committed = readFileSync(
      join(import.meta.dir, 'property-names.ts'),
      'utf8'
    )
    const rebuilt = render(
      CSS_PROPERTY_NAMES.map((property) => ({ property })),
      {},
      CSS_PROPERTY_NAMES_PROVENANCE
    )
    // Re-rendered from one source, so only the per-source split in the header differs.
    const split = /\d+ names: \d+ from the W3C[\s\S]*?plus \d+ unprefixed/
    expect(committed).toMatch(split)
    expect(rebuilt.replace(split, '')).toBe(committed.replace(split, ''))
  })
})

describe('the CSS validators are total on untrusted input (0.14.4 security review L10)', () => {
  // The shorthand tokenizer was quadratic on 'a( a( a( ...' (11 KB exhausted the predicate's
  // fuel in 0.45 s), and an exhausted validator THREW instead of answering.
  const { isAnimation, isTransition, isColor } = require('./index')
  it('a long unclosed-paren value is judged quickly', () => {
    const t = performance.now()
    expect(isAnimation('a( '.repeat(3700))).toBe(false)
    expect(isTransition('a( '.repeat(3700))).toBe(false)
    expect(performance.now() - t).toBeLessThan(300)
  })
  it('a value too large to judge answers false, never throws', () => {
    expect(isAnimation('fade '.repeat(200_000))).toBe(false)
    expect(isColor('rgb(' + '1,'.repeat(500_000))).toBe(false)
  })
  it('ordinary values are unchanged', () => {
    expect(isAnimation('spin 1s steps(4, end) infinite')).toBe(true)
    expect(
      isTransition('opacity 200ms cubic-bezier(0.1, 0.7, 1.0, 0.1), color 1s')
    ).toBe(true)
  })
})
