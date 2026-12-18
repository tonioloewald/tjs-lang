/**
 * replace/replaceAll/match/search/split over the linear regex engine agree with JavaScript's
 * (a DIFFERENTIAL test) and charge, before building it, at least what they build.
 *
 * These are what a compiled predicate's regex literal answers with (`predicate-regex.ts`). The
 * string-argument half of the file stayed with the VM in 0.15 (`src/vm/string-methods.test.ts`).
 */
import { describe, it, expect } from 'bun:test'
import { compileRegex, threadBytes, type GuestRegex } from './regex'
import * as vm from './regex-string-methods'

/** `s.replace(re, repl)` as the predicate adapter computes it: every match, then the template. */
const replace = (s: string, re: GuestRegex, repl: string, m: vm.Meters) =>
  vm.replaceHits(s, vm.allMatches(vm.prepare(re, m), s, m), repl, m)

const meter = () => {
  const m = {
    bytes: 0,
    steps: 0,
    alloc: (b: number) => void (m.bytes += b),
    steps_: 0,
  } as any
  m.steps = (n: number) => void (m.steps_ += n)
  return m as vm.Meters & { bytes: number }
}

const PATTERNS: Array<[string, string]> = [
  ['a', ''],
  ['a', 'g'],
  ['(a)(b)?', 'g'],
  ['(?<x>a)(?<y>b)?', 'g'],
  ['x*', 'g'],
  ['', 'g'],
  ['b+', ''],
  ['\\s*,\\s*', 'g'],
  ['(\\d+)', 'g'],
  ['😀', 'gu'],
  ['.', 'gu'],
  ['^', 'gm'],
]
const INPUTS = [
  '',
  'a',
  'ab',
  'banana',
  'a, b ,c',
  'x1y22z333',
  'a😀b😀',
  'line1\nline2\nab',
  'aaa',
]
const REPLACEMENTS = [
  '-',
  '$$',
  '$&',
  '$`',
  "$'",
  '[$1]',
  '$2$1',
  '$<x>|$<y>',
  '$0',
  '$10',
  '$',
  '$<nope>',
]

describe('replace / replaceAll', () => {
  for (const [src, flags] of PATTERNS)
    for (const repl of REPLACEMENTS)
      it(`/${src}/${flags} → ${JSON.stringify(repl)}`, () => {
        for (const s of INPUTS) {
          const m = meter()
          const ours = replace(s, compileRegex(src, flags), repl, m)
          expect({ s, ours }).toEqual({
            s,
            ours: s.replace(new RegExp(src, flags), repl),
          })
          expect(m.bytes).toBeGreaterThanOrEqual(
            ours === s ? 0 : ours.length * 2
          )
          if (flags.includes('g')) {
            const all = replace(s, compileRegex(src, flags), repl, meter())
            expect({ s, all }).toEqual({
              s,
              all: s.replaceAll(new RegExp(src, flags), repl),
            })
          }
        }
      })
})

describe('match / search', () => {
  for (const [src, flags] of PATTERNS)
    it(`/${src}/${flags}`, () => {
      for (const s of INPUTS) {
        const native = s.match(new RegExp(src, flags))
        const ours = vm.match(s, compileRegex(src, flags), meter()) as any
        expect({ s, ours: ours && [...ours] }).toEqual({
          s,
          ours: native && [...native],
        })
        if (native && !flags.includes('g')) {
          expect(ours.index).toBe(native.index)
          expect(ours.groups ? { ...ours.groups } : undefined).toEqual(
            native.groups ? { ...native.groups } : undefined
          )
        }
        expect(vm.search(s, compileRegex(src, flags), meter())).toBe(
          s.search(new RegExp(src, flags))
        )
      }
    })

  it('a STRING pattern is compiled as a regex, as JavaScript does', () => {
    for (const s of INPUTS)
      for (const p of ['a', '.', 'n+', '\\d']) {
        expect(vm.search(s, p, meter())).toBe(s.search(p))
        const ours = vm.match(s, p, meter()) as any
        const native = s.match(p)
        expect(ours && [...ours]).toEqual(native && [...native])
      }
  })
})

describe('split', () => {
  const seps: Array<[string, string]> = [
    ['', ''],
    [',', ''],
    ['\\s*,\\s*', ''],
    ['(,)', ''],
    ['(a)|(b)', ''],
    ['x*', ''],
    ['😀', 'u'],
    ['', 'u'],
  ]
  for (const sep of seps)
    it(`split(${JSON.stringify(sep)})`, () => {
      for (const s of [...INPUTS, 'a,b,,c', ','])
        for (const limit of [undefined, 0, 1, 2, -1]) {
          const ours = vm.split(s, compileRegex(sep[0], sep[1]), limit, meter())
          const native = s.split(new RegExp(sep[0], sep[1]), limit)
          expect({ s, limit, ours }).toEqual({ s, limit, ours: native })
        }
    })
})

describe('charged before built (rc.2 eighth re-review B1, M4)', () => {
  it("an operation charges the regex's worst-case thread memory once", () => {
    const re = compileRegex('(a|b|c)' + 'x?'.repeat(500), 'g')
    const m = meter()
    vm.search('abc', re, m)
    expect(m.bytes).toBeGreaterThanOrEqual(threadBytes(re))
  })

  it('each substitution is charged before it is built, so a refusal comes early', () => {
    // a meter that refuses past 1MB: a 10MB output must be refused after about a tenth of
    // its substitutions, not after building all of them
    let subsBuilt = 0
    let bytes = 0
    const alloc = (b: number) => {
      bytes += b
      if (bytes > 1_000_000) throw new Error('refused')
    }
    const s = 'a'.repeat(1000)
    expect(() =>
      replace(
        s,
        compileRegex('a', 'g'),
        '$&'.repeat(5000), // 5000 chars per substitution, 1000 substitutions
        {
          steps: () => subsBuilt++,
          alloc,
        }
      )
    ).toThrow('refused')
    // the matches are found first (a step or two each); the template is then charged per
    // substitution, and the refusal comes well before all 1000 are built
    expect(bytes).toBeLessThan(2_000_000)
  })
})

/**
 * The scan the 0.14.7 review found (B1): each `$<` in a replacement template looked for its
 * `>` to the end of the template, so `'$<'.repeat(n)` was n scans of n (15 s for 641 fuel in
 * the VM, where this code lived then). A scan that finds no `>` now ends the looking. Since
 * 0.15 only a predicate's regex reaches this parser, so the row is here: the meaning against
 * JavaScript's, the work COUNTED as linear, and the time at n and at 4n.
 */
describe('a replacement template with named references is parsed in one pass', () => {
  const re = () => compileRegex('(?<x>a)', 'g')
  const TEMPLATES: Record<string, (n: number) => string> = {
    'no closer anywhere': (n) => '$<'.repeat(n),
    'one closer, at the very end': (n) => '$<'.repeat(n) + '>',
    'every reference closed': (n) => '$<x>'.repeat(n),
    'unknown names, each closed': (n) => '$<nope>'.repeat(n),
    'a closer early, then none': (n) => '$<x>' + '$<'.repeat(n),
  }

  it('and means what JavaScript says it means', () => {
    for (const tpl of [
      '$<',
      '$<$<$<',
      '$<x>',
      '$<x$<x>',
      '$<a$<x>$<',
      '$<$<x>>$<x>',
      'p$<x>q$<nope>r$<',
      '$<>$<x>',
      '$$<x>$<x>',
    ])
      expect([tpl, replace('aza', re(), tpl, meter())]).toEqual([
        tpl,
        'aza'.replace(/(?<x>a)/g, tpl),
      ])
  })

  for (const [name, make] of Object.entries(TEMPLATES))
    it(`${name}: steps and time grow with the template, not its square`, () => {
      const measure = (n: number) => {
        const tpl = JSON.parse(JSON.stringify(make(n))) as string
        let best = Infinity
        let steps = 0
        for (let i = 0; i < 3; i++) {
          const m = meter() as any
          const t = performance.now()
          replace('a', re(), tpl, m)
          best = Math.min(best, performance.now() - t)
          steps = m.steps_
        }
        return { ms: best, steps }
      }
      const small = measure(50_000)
      const big = measure(200_000)
      // counted: four times the template is four times the steps (within the fixed part)
      expect(big.steps / small.steps).toBeGreaterThan(3.5)
      expect(big.steps / small.steps).toBeLessThan(4.5)
      // timed: quadratic would be sixteen times; one pass is four (a floor of a millisecond
      // keeps a tiny first figure from making a ratio of noise)
      expect({
        name,
        small: small.ms,
        big: big.ms,
        ok: big.ms < 8 * Math.max(small.ms, 1),
      }).toMatchObject({ ok: true })
    })
})
