/**
 * The VM's `replace`, `replaceAll`, `split` and `lastIndexOf` agree with JavaScript's for a
 * STRING argument (a DIFFERENTIAL test), and charge, before building it, at least what they
 * build. (The regex half of this file went with the engine in 0.15:
 * `src/lang/regex-string-methods.test.ts`. `string-search.test.ts` holds the searches.)
 */
import { describe, it, expect } from 'bun:test'
import * as vm from './string-methods'
import { transpile } from '../lang/index'
import { AgentVM } from './ast'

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

describe('replace / replaceAll with a string pattern', () => {
  it("the pattern is literal, and the template is JavaScript's for a string pattern", () => {
    // `$1`, `$<x>` and `$0` name no group of a string pattern: they are the text they are
    for (const s of INPUTS)
      for (const p of ['a', '', '.', 'an', 'zz', '$', 'a$'])
        for (const repl of REPLACEMENTS) {
          const m = meter()
          const ours = vm.replace(s, p, repl, m)
          expect([s, p, repl, ours]).toEqual([s, p, repl, s.replace(p, repl)])
          expect(m.bytes).toBeGreaterThanOrEqual(
            ours === s ? 0 : ours.length * 2
          )
          expect([s, p, repl, vm.replaceAll(s, p, repl, meter())]).toEqual([
            s,
            p,
            repl,
            s.replaceAll(p, repl),
          ])
        }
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
      vm.replaceAll(
        s,
        'a',
        '$&'.repeat(5000), // 5000 chars per substitution, 1000 substitutions
        {
          steps: () => subsBuilt++,
          alloc,
        }
      )
    ).toThrow('refused')
    // steps are charged once per substitution plus the template parse; refused well before 1000
    expect(subsBuilt).toBeLessThan(300)
  })
})

describe('split with a string separator', () => {
  const seps: Array<string | undefined> = [
    undefined,
    '',
    ',',
    'a',
    'an',
    '.',
    '😀',
  ]
  for (const sep of seps)
    it(`split(${JSON.stringify(sep)})`, () => {
      for (const s of [...INPUTS, 'a,b,,c', ','])
        for (const limit of [undefined, 0, 1, 2, -1]) {
          const ours = vm.split(s, sep, limit, meter())
          expect({ s, limit, ours }).toEqual({
            s,
            limit,
            ours: s.split(sep as any, limit),
          })
        }
    })
})

describe('lastIndexOf is linear, charged per step, and agrees with JavaScript', () => {
  const meters = () => ({ alloc: () => {}, steps: () => {} })

  it('agrees with String.prototype.lastIndexOf on a generated corpus', () => {
    let seed = 7
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const word = (len: number) =>
      Array.from({ length: len }, () => 'ab'[rand(2)]).join('')
    const froms = [
      undefined,
      NaN,
      -1,
      -0,
      0,
      0.5,
      2.9,
      5,
      1e9,
      Infinity,
      -Infinity,
    ]
    let checked = 0
    for (let t = 0; t < 3000; t++) {
      const s = word(rand(14))
      const p = word(rand(5))
      const from = rand(3) === 0 ? rand(16) : froms[rand(froms.length)]
      expect([s, p, from, vm.lastIndexOf(s, p, from, meters())]).toEqual([
        s,
        p,
        from,
        s.lastIndexOf(p, from as any),
      ])
      checked++
    }
    expect(checked).toBe(3000)
  })

  it('the quadratic shape is linear on the VM, and paid for', async () => {
    // 'ab'.repeat(n) searched backwards for 'ab'.repeat(n/2 - 1) + 'ba': O(n²) in both engines.
    const ast = transpile(`function f(input: { n: 0 }) {
  const t = 'ab'.repeat(input.n)
  const p = 'ab'.repeat(input.n / 2 - 1) + 'ba'
  const r = t.lastIndexOf(p)
  return { r }
}`).ast
    const t0 = performance.now()
    const r = await new AgentVM().run(
      ast,
      { input: { n: 400_000 } },
      { fuel: 10_000, timeoutMs: 5000 }
    )
    expect(r.result).toEqual({ r: -1 })
    // Measured: about 1.2 s per call natively at this size; linear, a few ms.
    expect(performance.now() - t0).toBeLessThan(1000)
  })
})
