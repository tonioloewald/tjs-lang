/**
 * `normalize` and `localeCompare` take only text the Unicode library is quick on (0.14.7).
 *
 * The engines' library (ICU, in both) works on the stretch between two base characters, and
 * what it does to a stretch of L combining marks is not linear. Normalization sorts it by
 * insertion: 40,000 acute accents followed by 40,000 graves-below took 2.5 s on Node 22 and
 * 9 s on Bun 1.4, in ONE call nothing can interrupt. Collation is worse where a mark also
 * starts a contraction: 1,370 acutes and 1,370 U+0F71 against 1,370 U+0F71 took 4 to 5 s on
 * the default fuel, past a 100 ms timeout.
 *
 * The VM priced these from a formula for the library's algorithm three times, and each
 * formula was wrong (by length; by the square of a run; and the cube was waiting). So it does
 * not model the library any more. It BOUNDS THE INPUT: a run of more than 30 marks (the
 * Unicode stream-safe limit) is refused, and `localeCompare` takes no string over 4,096
 * characters. With every stretch at most 31 characters the work on one is bounded whatever
 * its exponent, so the whole string costs in proportion to its length, and the charge is the
 * worst the HOST does inside the bound, measured.
 *
 * What is checked:
 *   - the class of characters that count as marks covers every one the host reorders, asked of
 *     the host for all 1.1M code points;
 *   - the bound: 30 taken, 31 refused, in either string; 4,096 taken, 4,097 refused; a refusal
 *     is an ordinary error a guest can catch; a million marks are refused at once;
 *   - results inside the bound are the engine's, unchanged;
 *   - THE STANDING SWEEP: every mark the host knows, in a full run, in the arrangement that
 *     costs most, on Bun and in a real `node`: the time each takes is covered by what is
 *     charged. A host whose library does worse on some mark fails here, by name;
 *   - the worst case costs the same per character at twice the length;
 *   - through the VM, marginal time per fuel on Bun and on Node against dist/;
 *   - the library's transient memory is bounded with the length.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import { REGEX_FUEL_PER_STEP } from './regex'
import * as sm from './string-methods'

const counting = () => {
  const m = { steps: 0, bytes: 0 }
  return {
    m,
    meters: {
      alloc: (b: number) => void (m.bytes += b),
      steps: (n: number) => void (m.steps += n),
    },
  }
}
const free = { alloc: () => {}, steps: () => {} }
/** Units charged to normalize `s` (a unit is what one character of a plain scan costs). */
const normalizeUnits = (s: string) => {
  const c = counting()
  sm.normalize(s, 'NFC', c.meters)
  return c.m.steps / sm.SCAN_STEPS_PER_CHAR
}
const compareUnits = (a: string, b: string) => {
  const c = counting()
  sm.localeCompare(a, b, c.meters)
  return c.m.steps / sm.SCAN_STEPS_PER_CHAR
}
const refusal = (f: () => unknown): string => {
  try {
    f()
    return 'accepted'
  } catch (e: any) {
    return e instanceof TypeError ? e.message : `threw ${e?.constructor?.name}`
  }
}

const ACUTE = '\u0301'
const BELOW = '\u0316'
const MAX = sm.MARK_RUN_MAX

describe('the class covers every character the host reorders', () => {
  // A character is a NON-STARTER if normalization will move it past a mark of higher class.
  // U+0345 has the highest class there is (240), so anything that moves in front of it, written
  // after it, is one. Asked of the host for every code point, in the form that decomposes most.
  const inClass = new RegExp(`^[\\p{M}${sm.COMPAT_NONSTARTERS}]$`, 'u')
  const isMark = /^\p{M}$/u
  let reordered = 0
  const missed: string[] = []
  const uncounted: string[] = []
  const unbounded: string[] = []
  const compat: string[] = []
  beforeAll(() => {
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue
      const ch = String.fromCodePoint(cp)
      const own = ch.normalize('NFKD')
      const after = ('a\u0345' + ch).normalize('NFKD')
      if (after === 'a\u0345' + own) continue
      reordered++
      const name = 'U+' + cp.toString(16).toUpperCase().padStart(4, '0')
      if (!inClass.test(ch)) missed.push(name)
      // ...and the scan that charges and refuses sees a run of them: the class above is built
      // from the exported constant, and the scan's own pattern is written out beside it
      const four = ch.repeat(4)
      if (
        normalizeUnits(four) !==
        four.length * sm.REORDER_UNITS_PER_CHAR +
          four.length * sm.NORMALIZE_UNITS_PER_RUN_MARK
      )
        uncounted.push(name)
      if (
        !refusal(() => sm.normalize(ch.repeat(MAX + 1), 'NFC', free)).includes(
          'refuses'
        )
      )
        unbounded.push(name)
      if (!isMark.test(ch)) compat.push(ch)
    }
  })

  it('no character the host reorders is outside it', () => {
    expect(missed).toEqual([])
    expect(uncounted).toEqual([])
    expect(unbounded).toEqual([])
    // Apparatus: the probe finds the marks (hundreds of them have a class below 240)
    expect(reordered).toBeGreaterThan(500)
  })

  it('the compatibility members are exactly the ones the host has', () => {
    expect(compat.join('')).toBe(sm.COMPAT_NONSTARTERS)
  })
})

describe('the bound', () => {
  const run = (n: number, mark = ACUTE) => 'a' + mark.repeat(n)

  it(`a run of ${MAX} marks is taken and ${
    MAX + 1
  } is refused, by both methods`, () => {
    expect(refusal(() => sm.normalize(run(MAX), 'NFC', free))).toBe('accepted')
    expect(refusal(() => sm.normalize(run(MAX + 1), 'NFC', free))).toBe(
      `normalize refuses text with more than ${MAX} combining marks in a row (at index 1)`
    )
    expect(refusal(() => sm.localeCompare(run(MAX), run(MAX), free))).toBe(
      'accepted'
    )
    // in the string it is called on, and in its argument
    for (const [a, b] of [
      [run(MAX + 1), 'x'],
      ['x', run(MAX + 1)],
    ])
      expect(refusal(() => sm.localeCompare(a, b, free))).toBe(
        `localeCompare refuses text with more than ${MAX} combining marks in a row (at index 1)`
      )
  })

  it('the run is counted across different marks, and the halfwidth ones', () => {
    const mixed = ACUTE.repeat(10) + BELOW.repeat(10) + '\uFF9E'.repeat(10)
    expect(refusal(() => sm.normalize('a' + mixed, 'NFKD', free))).toBe(
      'accepted'
    )
    expect(
      refusal(() => sm.normalize('a' + mixed + '\u0334', 'NFKD', free))
    ).toContain('refuses')
    // a base character ends a run: any number of full runs is fine
    expect(
      refusal(() => sm.normalize(run(MAX).repeat(2_000), 'NFD', free))
    ).toBe('accepted')
    // the refusal says where
    expect(
      refusal(() =>
        sm.normalize('plain ' + run(MAX) + run(MAX + 5), 'NFC', free)
      )
    ).toContain(`(at index ${6 + MAX + 2})`)
  })

  it('the limit counts marks, not UTF-16 units: one outside the basic plane is one mark', () => {
    // U+1D165, a combining mark that takes two units
    const astral = String.fromCodePoint(0x1d165)
    expect(/^\p{M}$/u.test(astral)).toBe(true)
    expect(astral.length).toBe(2)
    for (const call of [
      (text: string) => sm.normalize(text, 'NFC', free),
      (text: string) => sm.localeCompare(text, 'x', free),
      (text: string) => sm.localeCompare('x', text, free),
    ]) {
      expect(refusal(() => call('a' + astral.repeat(MAX)))).toBe('accepted')
      expect(refusal(() => call('a' + astral.repeat(MAX + 1)))).toContain(
        'refuses'
      )
      // mixed with ordinary marks: thirty marks in all, forty-five units
      expect(
        refusal(() => call('a' + ACUTE.repeat(15) + astral.repeat(15)))
      ).toBe('accepted')
      expect(
        refusal(() => call('a' + ACUTE.repeat(16) + astral.repeat(15)))
      ).toContain('refuses')
    }
  })

  it(`localeCompare takes ${sm.LOCALE_COMPARE_MAX} characters and not one more, either side`, () => {
    const at = 'x'.repeat(sm.LOCALE_COMPARE_MAX)
    const over = at + 'x'
    expect(refusal(() => sm.localeCompare(at, at, free))).toBe('accepted')
    expect(refusal(() => sm.localeCompare(over, 'x', free))).toBe(
      `localeCompare refuses a string longer than ${sm.LOCALE_COMPARE_MAX} characters (${over.length}); compare long strings with < and ===`
    )
    expect(refusal(() => sm.localeCompare('x', over, free))).toBe(
      `localeCompare refuses an argument longer than ${sm.LOCALE_COMPARE_MAX} characters (${over.length}); compare long strings with < and ===`
    )
    // normalize has no length limit: it is linear inside the run limit, and its output is paid
    expect(
      refusal(() => sm.normalize('x'.repeat(1_000_000), 'NFC', free))
    ).toBe('accepted')
  })

  it('a million marks are refused at once, for the price of looking', () => {
    const huge = run(1_000_000)
    const c = counting()
    const t = performance.now()
    expect(refusal(() => sm.normalize(huge, 'NFD', c.meters))).toContain(
      'refuses'
    )
    expect(refusal(() => sm.localeCompare('x', run(4_000), free))).toContain(
      'refuses'
    )
    // unbounded, that normalize is minutes
    expect(performance.now() - t).toBeLessThan(1_000)
    expect(c.m.steps).toBe(
      huge.length * sm.REORDER_UNITS_PER_CHAR * sm.SCAN_STEPS_PER_CHAR
    )
    expect(c.m.bytes).toBe(0) // refused before the output was allocated for
  })

  it('a refusal is an ordinary error: a guest can catch it, and the run goes on', async () => {
    const source = (call: string) => `function f({ n }) {
  const s = 'a' + '\\u0301'.repeat(n)
  let out = 'none'
  try { out = ${call} } catch (e) { out = 'caught' }
  return { out }
}`
    for (const call of ['s.normalize()', "s.localeCompare('b')"]) {
      const ast = transpile(source(call)).ast
      const refused = await new AgentVM().run(ast, { n: MAX + 1 })
      expect([call, refused.error, refused.result]).toEqual([
        call,
        undefined,
        { out: 'caught' },
      ])
      const taken = await new AgentVM().run(ast, { n: MAX })
      expect([call, taken.error, taken.result?.out === 'caught']).toEqual([
        call,
        undefined,
        false,
      ])
    }
  })

  it("uncaught, the refusal is the run's error, in our words", async () => {
    const ast = transpile(
      `function f() { return { r: ('a' + '\\u0301'.repeat(40)).localeCompare('b') } }`
    ).ast
    const r = await new AgentVM().run(ast, {})
    expect(r.error?.message).toContain(
      `localeCompare refuses text with more than ${MAX} combining marks in a row`
    )
  })
})

describe('results inside the bound are the engine own', () => {
  const TEXTS = [
    '',
    'plain ascii',
    '\u00E9',
    'e\u0301',
    'a\u0301\u0316\u0316\u0316\u0301',
    'a' + ACUTE.repeat(15) + BELOW.repeat(15),
    ('a' + ACUTE.repeat(15) + '\u0F71'.repeat(15)).repeat(20),
    '\uFF76\uFF9E\uFF9F\u0334',
    '\uFDFA \u1EA5 \uAC00 \u1100\u1161\u11A8',
    '\u{1F44D}\u{1F3FD} z\u0335\u0321\u0353',
  ]
  it('normalize, every form', () => {
    for (const s of TEXTS)
      for (const form of [undefined, 'NFC', 'NFD', 'NFKC', 'NFKD'])
        expect([s, form, sm.normalize(s, form, free)]).toEqual([
          s,
          form,
          s.normalize(form),
        ])
  })
  it('localeCompare, every pair', () => {
    for (const a of TEXTS)
      for (const b of TEXTS)
        expect([a, b, sm.localeCompare(a, b, free)]).toEqual([
          a,
          b,
          a.localeCompare(b),
        ])
  })
})

describe('the charge, counted', () => {
  it('a flat rate for text with no run of four', () => {
    for (const s of [
      'the quick brown fox '.repeat(50),
      '\u0431\u044B\u0441\u0442\u0440\u0430\u044F \u043B\u0438\u0441\u0430 '.repeat(
        50
      ),
      'a\u0301\u0316\u0301'.repeat(200), // runs of three
    ])
      expect(normalizeUnits(s)).toBe(s.length * sm.REORDER_UNITS_PER_CHAR)
  })

  it('and a rate for each mark in a run of four or more, on top', () => {
    const run = (n: number) => 'a' + ACUTE.repeat(n)
    for (const n of [4, 5, MAX])
      expect(normalizeUnits(run(n))).toBe(
        (n + 1) * sm.REORDER_UNITS_PER_CHAR +
          n * sm.NORMALIZE_UNITS_PER_RUN_MARK
      )
    // two runs: their marks, added
    expect(normalizeUnits(run(10) + run(20))).toBe(
      32 * sm.REORDER_UNITS_PER_CHAR + 30 * sm.NORMALIZE_UNITS_PER_RUN_MARK
    )
    // the compatibility members count as part of a run
    expect(normalizeUnits('a' + '\uFF9E'.repeat(5) + '\u0334'.repeat(5))).toBe(
      11 * sm.REORDER_UNITS_PER_CHAR + 10 * sm.NORMALIZE_UNITS_PER_RUN_MARK
    )
  })

  it('localeCompare pays for both strings at its own rate; normalize for its output too', () => {
    const a = 'a' + ACUTE.repeat(20)
    const b = 'b' + BELOW.repeat(30)
    expect(compareUnits(a, b)).toBe(
      (21 + 31) * sm.REORDER_UNITS_PER_CHAR +
        (20 + 30) * sm.COLLATE_UNITS_PER_RUN_MARK
    )
    const d = counting()
    sm.normalize(a, 'NFKD', d.meters)
    expect(d.m.bytes).toBe(18 * a.length * 2 + 64)
  })
})

// ---------------------------------------------------------------- the standing sweep

/** The pace the budgets hold a unit of fuel to, in microseconds. */
const CEILING_US = 100
/** Nanoseconds one charged unit may take at that pace. */
const NS_PER_UNIT =
  CEILING_US * 1000 * sm.SCAN_STEPS_PER_CHAR * REGEX_FUEL_PER_STEP

/**
 * The sweep, as source text, so the SAME code runs here and in a real `node`: for every mark
 * the host knows, a string of full runs (half acute accents, half the mark: out of order for
 * most, and for a contraction-starting mark the arrangement that was cubic), compared and
 * normalized, best of three. It returns each operation's worst nanoseconds per charged unit
 * and the marks that cost most, and the same for the costliest marks in six more arrangements.
 */
const SWEEP = `
  const RUN = ${MAX}, CAP = ${sm.LOCALE_COMPARE_MAX}
  const PER_CHAR = ${sm.REORDER_UNITS_PER_CHAR}
  const RATE = { compare: ${sm.COLLATE_UNITS_PER_RUN_MARK}, normalize: ${sm.NORMALIZE_UNITS_PER_RUN_MARK} }
  const now = () => performance.now() * 1e6
  const best = (f) => { let b = Infinity; for (let i = 0; i < 3; i++) { const t = now(); f(); b = Math.min(b, now() - t) } return b }
  const fill = (seg, cap) => { let s = ''; while (s.length + seg.length <= cap) s += seg; return s }
  const marksIn = (s) => { let n = 0; for (const r of s.matchAll(/[\\p{M}\\uFF9E\\uFF9F]{4,}/gu)) n += r[0].length; return n }
  const units = (s, rate) => s.length * PER_CHAR + marksIn(s) * rate
  const L = '\\u0301', L2 = '\\u0316', half = RUN >> 1
  const SHAPES = [
    (m) => [fill('a' + L.repeat(half) + m.repeat(RUN - half), CAP), fill('A' + L2.repeat(half) + m.repeat(RUN - half), CAP)],
    (m) => [fill('a' + m.repeat(half) + L.repeat(RUN - half), CAP), fill('A' + m.repeat(RUN), CAP)],
    (m) => [fill('a' + (L + m).repeat(half), CAP), fill('a' + (m + L).repeat(half), CAP)],
    (m) => [fill('a' + m.repeat(RUN), CAP), fill('a' + m.repeat(RUN - 1) + L, CAP)],
    (m) => [fill('a' + L.repeat(half) + m.repeat(RUN - half), CAP), fill('a' + L.repeat(half) + m.repeat(RUN - half), CAP)],
    (m) => [fill('a' + L.repeat(half) + m.repeat(RUN - half), CAP), fill('A' + m.repeat(RUN), CAP)],
    (m) => [fill(L.repeat(half) + m.repeat(RUN - half) + 'a', CAP), fill(m.repeat(half) + L.repeat(RUN - half) + 'b', CAP)],
  ]
  const FORMS = ['NFC', 'NFD', 'NFKC', 'NFKD']
  const cost = (m, shape) => {
    const [s, o] = shape(m)
    let n = 0
    for (const form of FORMS) n = Math.max(n, best(() => s.normalize(form)) / units(s, RATE.normalize))
    return { compare: best(() => s.localeCompare(o)) / (units(s, RATE.compare) + units(o, RATE.compare)), normalize: n }
  }
  const marks = []
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue
    const ch = String.fromCodePoint(cp)
    if (/^[\\p{M}\\uFF9E\\uFF9F]$/u.test(ch)) marks.push(ch)
  }
  const hex = (ch) => 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
  const first = marks.map((m) => ({ m, ...cost(m, SHAPES[0]) }))
  const top = (key) => [...first].sort((a, b) => b[key] - a[key]).slice(0, 12).map((r) => r.m)
  const worst = { compare: [0, ''], normalize: [0, ''] }
  const note = (key, ns, what) => { if (ns > worst[key][0]) worst[key] = [ns, what] }
  for (const r of first) { note('compare', r.compare, hex(r.m) + ' shape 0'); note('normalize', r.normalize, hex(r.m) + ' shape 0') }
  for (const m of new Set([...top('compare'), ...top('normalize')]))
    SHAPES.forEach((shape, i) => { const c = cost(m, shape); note('compare', c.compare, hex(m) + ' shape ' + i); note('normalize', c.normalize, hex(m) + ' shape ' + i) })
  // the worst mark, at twice the length: the same per character, or the bound is not doing its job
  const wm = String.fromCodePoint(parseInt(worst.compare[1].slice(2), 16))
  const perChar = (cap) => { const s = fill('a' + L.repeat(half) + wm.repeat(RUN - half), cap), o = fill('A' + L2.repeat(half) + wm.repeat(RUN - half), cap); return best(() => s.localeCompare(o)) / (s.length + o.length) }
  const perCharN = (cap) => { const s = fill('a' + L.repeat(half) + wm.repeat(RUN - half), cap); return best(() => s.normalize('NFD')) / s.length }
  const result = { marks: marks.length, worst, growth: { compare: perChar(8 * CAP) / perChar(CAP), normalize: perCharN(16 * CAP) / perCharN(2 * CAP) } }
`

type Sweep = {
  marks: number
  worst: { compare: [number, string]; normalize: [number, string] }
  growth: { compare: number; normalize: number }
}
function judgeSweep(engine: string, r: Sweep) {
  // Apparatus: the host's marks were found (Unicode 15 has about 2,500)
  expect(r.marks).toBeGreaterThan(2_000)
  // every mark, in every arrangement tried: what it takes is covered by what is charged
  for (const op of ['compare', 'normalize'] as const)
    expect({
      engine,
      op,
      nsPerUnit: r.worst[op][0],
      worstCase: r.worst[op][1],
      covered: r.worst[op][0] < NS_PER_UNIT,
    }).toMatchObject({ covered: true })
  // and the worst case does not grow with the length (unbounded, eight times the length was
  // 64 times the time per character for the compare, and eight for the normalize)
  expect(r.growth.compare).toBeLessThan(2)
  expect(r.growth.normalize).toBeLessThan(2)
}

describe('every mark the host knows, in a full run, is covered by the charge', () => {
  it('on Bun', () => {
    const r: Sweep = new Function(`${SWEEP}\nreturn result`)()
    judgeSweep('bun', r)
  }, 300_000)

  it('in a real node', async () => {
    const proc = Bun.spawn(
      [
        'node',
        '--input-type=module',
        '-e',
        `${SWEEP}\nconsole.log(JSON.stringify(result))`,
      ],
      {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 240_000,
        killSignal: 'SIGKILL',
      }
    )
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    expect([line.startsWith('{'), err.slice(0, 400)]).toEqual([true, ''])
    judgeSweep('node', JSON.parse(line))
  }, 300_000)
})

// ---------------------------------------------------------------- through the VM

/** `step` k times on `n` full runs: `first` then `second`, the second sorting first. */
const program = (first: string, second: string, step: string, k: number) =>
  `function f({ n }) {
  const s = ('a' + '${first}'.repeat(15) + '${second}'.repeat(15)).repeat(n)
  const other = ('A' + '${second}'.repeat(15) + '${first}'.repeat(15)).repeat(n)
  let t = 0
  let j = 0
  while (j < ${k}) { ${step}; j = j + 1 }
  return { t }
}`

/** name -> [first mark, second mark, step, full runs] */
const N_COMPARE = Math.floor(sm.LOCALE_COMPARE_MAX / 31)
const N_NORMALIZE = 3_000
const CASES: Record<string, [string, string, string, number]> = {
  'normalize: marks out of order': [
    '\\u0301',
    '\\u0316',
    't = t + s.normalize().length',
    N_NORMALIZE,
  ],
  'normalize NFD: the vowel signs that decompose in two': [
    '\\u0301',
    '\\u0F73',
    "t = t + s.normalize('NFD').length",
    N_NORMALIZE,
  ],
  'normalize NFKD: halfwidth marks, then a lower class': [
    '\\uFF9E',
    '\\u0334',
    "t = t + s.normalize('NFKD').length",
    N_NORMALIZE,
  ],
  'normalize NFKC: halfwidth marks, then a lower class': [
    '\\uFF9E',
    '\\u0334',
    "t = t + s.normalize('NFKC').length",
    N_NORMALIZE,
  ],
  'localeCompare: marks out of order': [
    '\\u0301',
    '\\u0316',
    't = t + s.localeCompare(other)',
    N_COMPARE,
  ],
  'localeCompare: a mark that starts contractions (U+0F71)': [
    '\\u0301',
    '\\u0F71',
    't = t + s.localeCompare(other)',
    N_COMPARE,
  ],
}
const RUN = { fuel: 1e9, maxHeapBytes: 512 * 1024 * 1024, timeoutMs: 120_000 }
const [K1, K2] = [20, 220]

function judge(name: string, n: number, r1: any, r2: any) {
  expect([r1.error, r2.error]).toEqual([undefined, undefined])
  const usPerFuel = ((r2.ms - r1.ms) * 1000) / (r2.fuel - r1.fuel)
  expect({ name, usPerFuel, ok: usPerFuel < CEILING_US }).toMatchObject({
    ok: true,
  })
  // and it is paid for at all: at least the flat rate for the string, each call
  const fuelPerCall = (r2.fuel - r1.fuel) / (K2 - K1)
  const flat = n * 31 * sm.REORDER_UNITS_PER_CHAR * 0.0001
  expect({ name, fuelPerCall, paid: fuelPerCall >= flat }).toMatchObject({
    paid: true,
  })
}

describe('bounded text is paid for at the pace of fuel (Bun)', () => {
  for (const [name, [first, second, step, n]] of Object.entries(CASES))
    it(
      name,
      async () => {
        const run = async (k: number) => {
          const ast = transpile(program(first, second, step, k)).ast
          const t = performance.now()
          const r = await new AgentVM().run(ast, { n }, RUN)
          return {
            ms: performance.now() - t,
            fuel: r.fuelUsed,
            error: r.error?.message,
          }
        }
        await run(K1) // warm
        judge(name, n, await run(K1), await run(K2))
      },
      300_000
    )
})

describe('bounded text is paid for at the pace of fuel (Node, against dist/)', () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  let results: Record<string, any> = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const cases = Object.fromEntries(
      Object.entries(CASES).map(([name, [first, second, step, n]]) => [
        name,
        {
          n,
          k1: program(first, second, step, K1),
          k2: program(first, second, step, K2),
        },
      ])
    )
    const script = `
      const { transpile } = await import(${JSON.stringify(lang)})
      const { AgentVM } = await import(${JSON.stringify(dist)})
      const cases = ${JSON.stringify(cases)}
      const out = {}
      for (const [name, c] of Object.entries(cases)) {
        const run = async (src) => {
          const ast = transpile(src).ast
          const t = performance.now()
          const r = await new AgentVM().run(ast, { n: c.n }, ${JSON.stringify(
            RUN
          )})
          return { ms: performance.now() - t, fuel: r.fuelUsed, error: r.error?.message }
        }
        await run(c.k1)
        out[name] = { r1: await run(c.k1), r2: await run(c.k2) }
      }
      console.log(JSON.stringify(out))
    `
    const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 300_000,
      killSignal: 'SIGKILL',
    })
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    if (line.startsWith('{')) results = JSON.parse(line)
    else failure = err.slice(0, 800)
  }, 600_000)
  for (const [name, [, , , n]] of Object.entries(CASES))
    it(name, () => {
      if (!existsSync(dist)) {
        // dist/ is built before the tests in CI; a skip there would read as a pass
        expect(process.env.CI).toBeUndefined()
        return
      }
      expect(failure).toBe('')
      judge(name, n, results[name].r1, results[name].r2)
    })
})

describe('what the review measured is refused, at once', () => {
  // 1,370 acute accents and 1,370 U+0F71, against 1,370 U+0F71: 4 to 5 s for 943 fuel
  it('the cubic compare, on default fuel and a 100 ms timeout', async () => {
    const ast = transpile(
      `function f() {
  const s = 'a' + '\\u0301'.repeat(1370) + '\\u0F71'.repeat(1370)
  const other = 'A' + '\\u0F71'.repeat(1370)
  return { r: s.localeCompare(other) }
}`
    ).ast
    const t = performance.now()
    const r = await new AgentVM().run(ast, {}, { timeoutMs: 100 })
    expect(r.error?.message).toContain('localeCompare refuses text')
    expect(performance.now() - t).toBeLessThan(1_000)
  })

  // two strings of 400,000 U+FDFA made the library allocate 300 MB that no budget saw
  it('the compare whose memory nothing counted', async () => {
    const ast = transpile(
      `function f() {
  const s = '\\uFDFA'.repeat(400000)
  return { r: s.localeCompare(s + 'x') }
}`
    ).ast
    const r = await new AgentVM().run(ast, {}, { fuel: 100_000 })
    expect(r.error?.message).toContain(
      `localeCompare refuses a string longer than ${sm.LOCALE_COMPARE_MAX} characters`
    )
  })

  it('at the length limit, the library holds a few megabytes at most', () => {
    const s = '\uFDFA'.repeat(sm.LOCALE_COMPARE_MAX)
    const o = '\uFDFA'.repeat(sm.LOCALE_COMPARE_MAX - 1) + 'x'
    sm.localeCompare(s, o, free) // warm: the library's tables
    const before = process.memoryUsage().rss
    let peak = before
    for (let i = 0; i < 50; i++) {
      sm.localeCompare(s, o, free)
      peak = Math.max(peak, process.memoryUsage().rss)
    }
    expect(peak - before).toBeLessThan(32 * 1024 * 1024)
  })
})

describe('a call that cannot be paid for does not run', () => {
  for (const [name, [first, second, step, n]] of Object.entries(CASES))
    it(`${name}: out of fuel, at once`, async () => {
      const ast = transpile(program(first, second, step, 100_000)).ast
      const t = performance.now()
      const r = await new AgentVM().run(
        ast,
        { n },
        { fuel: 50, maxHeapBytes: 512 * 1024 * 1024, timeoutMs: 120_000 }
      )
      expect(r.error?.message).toBe('Out of Fuel')
      expect(performance.now() - t).toBeLessThan(5_000)
    })
})
