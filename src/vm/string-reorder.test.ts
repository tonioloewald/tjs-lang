/**
 * `normalize` and `localeCompare` are bounded by LENGTH, and charged the worst the host's
 * Unicode library does to any text of that length (0.14.7).
 *
 * Both methods are the engines' Unicode library (ICU, in both), and the VM has been wrong
 * about what that library costs four times:
 *
 *   1. by length (0.14.5): 40,000 acute accents then 40,000 graves-below took 2.5 s on Node
 *      and 9 s on Bun, in ONE call nothing can interrupt, because the library sorts a run of
 *      combining marks by insertion;
 *   2. by the square of each run of marks: collation is CUBIC where a mark also starts a
 *      contraction (1,370 acutes and 1,370 U+0F71: 4 to 5 s on default fuel);
 *   3. by refusing a run of more than 30 marks: the library composes across characters that
 *      are not marks at all. 100,000 U+16D67 (a letter), or marks in runs of three joined by a
 *      Hangul jamo, were still quadratic: 3.3 s for 541 fuel under a 100 ms timeout;
 *   4. (the same mistake at another door: the URL parser, `string-natives.test.ts`).
 *
 * A formula for the library's algorithm and a class of "the slow characters" are one mistake:
 * a guess about the insides of code the VM does not own. So nothing here depends on such a
 * guess now:
 *
 *   - neither method takes text longer than `UNICODE_TEXT_MAX` characters, whatever it holds;
 *   - `normalize` is charged the SQUARE of the length (what the library can do), and
 *     `localeCompare` its worst rate per character;
 *   - text that is entirely ASCII is not handed to the library by `normalize` at all: every
 *     normalization form leaves ASCII alone, by the definition of the forms, so the VM answers.
 *
 * What is checked:
 *   - the bounds, to the character, and that a refusal is an ordinary error;
 *   - results inside the bounds are the engine's, unchanged, in every form;
 *   - the charge, counted, and that content does not lower it;
 *   - THE STANDING SWEEP: every code point the host has (1.1 million), as a run of itself, after
 *     a run of accents and as a JOINER between marks, on Bun and in a real `node`. Whatever is
 *     slow is then measured at the limit in every arrangement and form, and the time must be
 *     covered by the charge. A host whose library is slow on some character nobody thought of
 *     fails here, by name;
 *   - through the VM, marginal time per fuel on Bun and on Node against dist/, for the worst
 *     cases found and for each shape a review measured;
 *   - what the reviews measured is refused at once; a call the fuel cannot pay for never
 *     reaches the library; the library's transient memory is bounded with the length.
 *
 * What the sweep cannot see: an arrangement of TWO OR MORE unusual characters that is slow
 * where each alone is not (it pairs every code point with two accents only), and a host
 * locale other than this machine's. The length limit is what bounds those: the worst any
 * call can be is the worst the library does to 1,024 characters.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import { REGEX_FUEL_PER_STEP } from './regex'
import * as sm from './string-methods'
import { alone } from './own-process.probe'
import { PACE_TAG, withinPace } from './pace-verdict.probe'

const CAP = sm.UNICODE_TEXT_MAX
const RUN_MAX = sm.MARK_RUN_MAX
const ch = (...codes: number[]) => String.fromCodePoint(...codes)
const ACUTE = ch(0x301)
const BELOW = ch(0x316)
const E_ACUTE = ch(0xe9)
const TIBETAN_II = ch(0xf75) // a vowel sign that decomposes in two: the worst for normalize
const TIBETAN_AA = ch(0xf71) // a mark that starts collation contractions: the worst to compare
const KIRAT_RAI = ch(0x16d67) // a LETTER the library composes with its neighbour
const JAMO_V = ch(0x1161)
const JAMO_T = ch(0x11a8)
const HALFWIDTH_VOICED = ch(0xff9e)
const TILDE_OVERLAY = ch(0x334)
const LIGATURE = ch(0xfdfa) // one character, eighteen under NFKD

/** As many whole copies of `unit` as fit in `cap` UTF-16 units. */
const fill = (unit: string, cap = CAP) =>
  unit.repeat(Math.floor(cap / unit.length))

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
const outcome = (f: () => unknown): string => {
  try {
    f()
    return 'accepted'
  } catch (e: any) {
    return `${e?.constructor?.name}: ${e?.message}`
  }
}

/** Units the VM charges (a unit is what one character of a plain scan costs). */
const normalizeUnitsFor = (length: number) =>
  length +
  Math.ceil(
    length * length * sm.NORMALIZE_UNITS_PER_CHAR_SQUARED +
      length * sm.UNICODE_SCAN_UNITS_PER_CHAR
  )
const compareUnitsFor = (length: number, ascii: boolean) =>
  length *
  (1 + (ascii ? sm.UNICODE_SCAN_UNITS_PER_CHAR : sm.COLLATE_UNITS_PER_CHAR))

/** Runs `f` and reports the longest string the engine's own method was called on. */
function longestSeenBy<T>(
  method: 'normalize' | 'localeCompare',
  f: () => T
): { result: T; longest: number } {
  const proto = String.prototype as any
  const original = proto[method]
  let longest = 0
  proto[method] = function (this: string, ...args: unknown[]) {
    longest = Math.max(longest, String(this).length)
    return original.apply(this, args)
  }
  try {
    return { result: f(), longest }
  } finally {
    proto[method] = original
  }
}

describe('the bound: length, whatever the text holds', () => {
  it(`normalize takes ${CAP} characters that are not plain ASCII, and not one more`, () => {
    for (const unit of [E_ACUTE, ACUTE, KIRAT_RAI, JAMO_V, ch(0x4e00)]) {
      const most = fill(unit)
      expect(sm.normalize(most, 'NFC', free)).toBe(most.normalize('NFC'))
      expect(outcome(() => sm.normalize(most + unit, 'NFC', free))).toBe(
        `TypeError: normalize takes at most ${CAP} characters of text that is not plain ASCII (got ${
          most.length + unit.length
        })`
      )
    }
  })

  it('one character that is not ASCII, anywhere, brings the limit', () => {
    for (const s of [
      E_ACUTE + 'a'.repeat(CAP),
      'a'.repeat(CAP) + E_ACUTE,
      'a'.repeat(CAP >> 1) + ch(0x80) + 'a'.repeat(CAP >> 1),
      // a line break in the text does not end the look
      'a\n'.repeat(CAP) + E_ACUTE,
    ])
      expect(outcome(() => sm.normalize(s, 'NFC', free))).toContain(
        'normalize takes at most'
      )
  })

  it('plain ASCII of any length is answered without the library', () => {
    const s = 'The quick brown fox\n\t\x00\x7f'.repeat(40_000)
    for (const form of [undefined, 'NFC', 'NFD', 'NFKC', 'NFKD']) {
      const seen = longestSeenBy('normalize', () => sm.normalize(s, form, free))
      // the VM's answer is the string itself, which is what the library would have said
      expect(seen.result).toBe(s)
      expect(seen.longest).toBe(0)
    }
    expect(s.normalize('NFKD')).toBe(s)
  })

  it('that ASCII is its own normal form is true of every ASCII character, in every form', () => {
    let all = ''
    for (let c = 0; c < 128; c++) all += String.fromCharCode(c)
    for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD'])
      for (const s of [all, all + all, [...all].reverse().join('')])
        expect(s.normalize(form)).toBe(s)
    // and 0x80 is where that stops being a fact the VM can use: U+00A0 changes under NFKC
    expect(ch(0xa0).normalize('NFKC')).not.toBe(ch(0xa0))
  })

  it('a form that is not one is the engine own RangeError, whatever the text', () => {
    for (const s of ['abc', E_ACUTE, '', 'a'.repeat(5_000)]) {
      expect(outcome(() => sm.normalize(s, 'nope', free))).toStartWith(
        'RangeError'
      )
      expect(outcome(() => s.normalize('nope'))).toStartWith('RangeError')
    }
  })

  it(`localeCompare takes ${CAP} characters and not one more, either side, ASCII or not`, () => {
    for (const unit of ['a', E_ACUTE]) {
      const most = fill(unit)
      expect(sm.localeCompare(most, most, free)).toBe(0)
      expect(sm.localeCompare(most, 'b', free)).toBe(most.localeCompare('b'))
      expect(outcome(() => sm.localeCompare(most + unit, 'b', free))).toBe(
        `TypeError: localeCompare takes a string of at most ${CAP} characters (got ${
          CAP + 1
        }); compare long strings with < and ===`
      )
      expect(outcome(() => sm.localeCompare('b', most + unit, free))).toBe(
        `TypeError: localeCompare takes an argument of at most ${CAP} characters (got ${
          CAP + 1
        }); compare long strings with < and ===`
      )
    }
  })

  it(`localeCompare also refuses a run of more than ${RUN_MAX} marks, in either string`, () => {
    const taken = 'a' + ACUTE.repeat(RUN_MAX)
    const refused = 'a' + ACUTE.repeat(RUN_MAX + 1)
    const message = `TypeError: localeCompare refuses text with more than ${RUN_MAX} combining marks in a row (at index 1)`
    expect(sm.localeCompare(taken, 'b', free)).toBe(taken.localeCompare('b'))
    expect(outcome(() => sm.localeCompare(refused, 'b', free))).toBe(message)
    expect(outcome(() => sm.localeCompare('b', refused, free))).toBe(message)
    // counted across different marks, and the halfwidth ones that become marks
    const mixed =
      'a' + (ACUTE + BELOW + TIBETAN_AA).repeat(RUN_MAX / 3) + HALFWIDTH_VOICED
    expect(outcome(() => sm.localeCompare(mixed, 'b', free))).toContain(
      'refuses text'
    )
    // and in MARKS, not UTF-16 units: one outside the basic plane is one mark
    const astral = ch(0x1d167) // MUSICAL SYMBOL COMBINING TREMOLO-1
    expect(astral.length).toBe(2)
    expect(
      outcome(() => sm.localeCompare('a' + astral.repeat(RUN_MAX), 'b', free))
    ).toBe('accepted')
    expect(
      outcome(() =>
        sm.localeCompare('a' + astral.repeat(RUN_MAX + 1), 'b', free)
      )
    ).toContain('refuses text')
  })

  it('a missing argument is the text "undefined", as in JavaScript', () => {
    expect(sm.localeCompare('undefined', undefined, free)).toBe(0)
    expect(sm.localeCompare('a', undefined, free)).toBe(
      ('a' as any).localeCompare(undefined)
    )
  })

  const guest = (call: string) =>
    transpile(`function f({ s }) {
  let out = 'none'
  try { out = ${call} } catch (e) { out = 'caught' }
  return { out }
}`).ast

  it('a refusal is an ordinary error: a guest can catch it, and the run goes on', async () => {
    for (const call of ["s.normalize('NFC')", "s.localeCompare('b')"]) {
      const refused = await new AgentVM().run(guest(call), {
        s: fill(E_ACUTE) + E_ACUTE,
      })
      expect([call, refused.error, refused.result]).toEqual([
        call,
        undefined,
        { out: 'caught' },
      ])
      const taken = await new AgentVM().run(guest(call), { s: fill(E_ACUTE) })
      expect([call, taken.error, taken.result?.out === 'caught']).toEqual([
        call,
        undefined,
        false,
      ])
    }
  })

  it("uncaught, the refusal is the run's error, in our words", async () => {
    const ast = transpile(
      `function f({ s }) { return { r: s.normalize('NFD').length } }`
    ).ast
    const r = await new AgentVM().run(ast, { s: fill(E_ACUTE) + E_ACUTE })
    expect(r.error?.message).toBe(
      `normalize takes at most ${CAP} characters of text that is not plain ASCII (got ${
        CAP + 1
      })`
    )
  })
})

describe('the marks localeCompare counts are the ones the host reorders', () => {
  // A character is a NON-STARTER if normalization will move it past a mark of higher class.
  // U+0345 has the highest class there is (240), so anything that moves in front of it, written
  // after it, is one. Asked of the host for every code point, in the form that decomposes most.
  const inClass = new RegExp(`^[\\p{M}${sm.COMPAT_NONSTARTERS}]$`, 'u')
  const isMark = /^\p{M}$/u
  const high = 'a' + ch(0x345)
  let reordered = 0
  const missed: string[] = []
  const unbounded: string[] = []
  const compat: string[] = []
  beforeAll(() => {
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue
      const c = String.fromCodePoint(cp)
      const own = c.normalize('NFKD')
      if ((high + c).normalize('NFKD') === high + own) continue
      reordered++
      const name = 'U+' + cp.toString(16).toUpperCase().padStart(4, '0')
      if (!inClass.test(c)) missed.push(name)
      if (
        !outcome(() =>
          sm.localeCompare('a' + c.repeat(RUN_MAX + 1), 'b', free)
        ).includes('refuses text')
      )
        unbounded.push(name)
      if (!isMark.test(c)) compat.push(c)
    }
  })

  it('no character the host reorders is outside the class, or escapes the run limit', () => {
    expect(missed).toEqual([])
    expect(unbounded).toEqual([])
    // Apparatus: the probe finds the marks (hundreds of them have a class below 240)
    expect(reordered).toBeGreaterThan(500)
  })

  it('the compatibility members are exactly the ones the host has', () => {
    expect(compat.join('')).toBe(sm.COMPAT_NONSTARTERS)
  })
})

describe('results inside the bounds are the engine own', () => {
  const CORPUS = [
    '',
    'plain ascii',
    'caf' + E_ACUTE,
    'cafe' + ACUTE,
    'a' + BELOW + ACUTE,
    'a' + ACUTE + BELOW,
    ch(0x1100) + JAMO_V + JAMO_T,
    ch(0xac01),
    LIGATURE,
    HALFWIDTH_VOICED + TILDE_OVERLAY,
    TIBETAN_II + ACUTE,
    KIRAT_RAI + KIRAT_RAI,
    ch(0xd800) + 'a' + ch(0xdc00),
    fill('a' + ACUTE + BELOW, 300),
  ]

  it('normalize, every form', () => {
    for (const s of CORPUS)
      for (const form of [undefined, 'NFC', 'NFD', 'NFKC', 'NFKD'])
        expect(sm.normalize(s, form, free)).toBe(s.normalize(form))
  })

  it('localeCompare, every pair', () => {
    for (const a of CORPUS)
      for (const b of CORPUS)
        expect(sm.localeCompare(a, b, free)).toBe(a.localeCompare(b))
  })
})

describe('the charge, counted', () => {
  const normalizeCharge = (s: string) => {
    const c = counting()
    sm.normalize(s, 'NFC', c.meters)
    return { units: c.m.steps / sm.SCAN_STEPS_PER_CHAR, bytes: c.m.bytes }
  }
  const compareCharge = (a: string, b: string) => {
    const c = counting()
    sm.localeCompare(a, b, c.meters)
    return c.m.steps / sm.SCAN_STEPS_PER_CHAR
  }

  it('normalize: ASCII pays for the look and nothing else', () => {
    expect(normalizeCharge('a'.repeat(5_000))).toEqual({
      units: 5_000,
      bytes: 0,
    })
  })

  it('normalize: anything else pays the square of its length, and for its output', () => {
    for (const length of [1, 8, 100, CAP]) {
      const s = E_ACUTE.repeat(length)
      expect(normalizeCharge(s)).toEqual({
        units: normalizeUnitsFor(length),
        bytes: 18 * length * 2 + 64,
      })
    }
    // the square: twice the text is four times the charge, near enough
    expect(normalizeUnitsFor(CAP) / normalizeUnitsFor(CAP / 2)).toBeGreaterThan(
      3.9
    )
  })

  it('normalize: what the text holds does not lower the charge', () => {
    const charges = [
      E_ACUTE,
      ACUTE,
      ch(0x4e00),
      JAMO_V,
      'a'.repeat(9) + E_ACUTE,
      KIRAT_RAI,
    ].map((unit) => normalizeCharge(fill(unit, 500)).units)
    expect(new Set(charges).size).toBe(1)
  })

  it('localeCompare: both strings, at the plain rate for ASCII and the worst rate otherwise', () => {
    expect(compareCharge('a'.repeat(700), 'b'.repeat(300))).toBe(
      compareUnitsFor(1_000, true)
    )
    expect(compareCharge('a'.repeat(700), E_ACUTE.repeat(300))).toBe(
      compareUnitsFor(1_000, false)
    )
    expect(compareCharge(ch(0x4e00).repeat(700), 'b'.repeat(300))).toBe(
      compareUnitsFor(1_000, false)
    )
  })

  it('the charge comes before the library runs', () => {
    for (const [method, call] of [
      ['normalize', (m: any) => sm.normalize(fill(TIBETAN_II), 'NFC', m)],
      [
        'localeCompare',
        (m: any) => sm.localeCompare(fill(E_ACUTE), fill(E_ACUTE), m),
      ],
    ] as const) {
      const broke = {
        alloc: () => {},
        steps: (n: number) => {
          if (n > CAP * sm.SCAN_STEPS_PER_CHAR * 2) throw new Error('no fuel')
        },
      }
      const seen = longestSeenBy(method, () => outcome(() => call(broke)))
      expect([method, seen.result, seen.longest]).toEqual([
        method,
        'Error: no fuel',
        0,
      ])
    }
  })
})

// ---------------------------------------------------------------- the standing sweep

const CEILING_US = 100
/** Nanoseconds one charged unit may take at that pace. */
const NS_PER_UNIT =
  CEILING_US * 1000 * sm.SCAN_STEPS_PER_CHAR * REGEX_FUEL_PER_STEP

/**
 * The sweep, as source text, so the SAME code runs here and in a real `node`.
 *
 * First pass: every code point, in short strings (128 characters), three arrangements for
 * each method. Anything that costs more per character than linear work does is kept. Second
 * pass: what was kept is timed again (a timer blip keeps hundreds), then measured at the
 * limit and at half of it, in every arrangement and form, best of five. It returns the worst
 * nanoseconds per CHARGED unit for each method, and what it was.
 */
const SWEEP = `
  const CAP = ${CAP}, RUN = ${RUN_MAX}
  const N_SQ = ${sm.NORMALIZE_UNITS_PER_CHAR_SQUARED}, SCAN = ${
  sm.UNICODE_SCAN_UNITS_PER_CHAR
}, COLLATE = ${sm.COLLATE_UNITS_PER_CHAR}
  const COMPAT = ${JSON.stringify(sm.COMPAT_NONSTARTERS)}
  const now = () => performance.now() * 1e6
  const best = (f, reps) => { let b = Infinity; for (let i = 0; i < reps; i++) { const t = now(); f(); b = Math.min(b, now() - t) } return b }
  const fill = (unit, cap) => unit.repeat(Math.floor(cap / unit.length))
  const A = String.fromCharCode(0x301), B = String.fromCharCode(0x316)
  const MARK = /^\\p{M}$/u
  const isMark = (c) => MARK.test(c) || COMPAT.includes(c)
  const hex = (cp) => 'U+' + cp.toString(16).toUpperCase().padStart(4, '0')
  const normalizeUnits = (n) => n + Math.ceil(n * n * N_SQ + n * SCAN)
  const compareUnits = (n, ascii) => n * (1 + (ascii ? SCAN : COLLATE))
  const FORMS = ['NFC', 'NFD', 'NFKC', 'NFKD']
  // one code point c, in a string of at most cap UTF-16 units
  const N_SHAPES = {
    'a run of itself': (c, cap) => fill(c, cap),
    'after a run of accents': (c, cap) => { const h = fill(A, cap >> 1); return h + fill(c, cap - h.length) },
    'joining single marks': (c, cap) => fill(A + c + B + c, cap),
    'before a run of lower marks': (c, cap) => { const h = fill(c, cap >> 1); return h + fill(B, cap - h.length) },
    'joining runs of three marks': (c, cap) => fill(A + A + A + c + B + B + B + c, cap),
    'alternating with an accent': (c, cap) => 'a' + fill(c + A, cap - 1),
  }
  // two strings to compare, each at most cap units, neither with a run over the mark limit
  const some = (c, m, k) => c.repeat(m ? k : 1)
  const C_SHAPES = {
    'runs of itself': (c, m, cap) => m ? [fill('a' + c.repeat(RUN), cap), fill('A' + c.repeat(RUN), cap)] : [fill(c, cap), fill(c, cap - c.length)],
    'after accents | after lower marks': (c, m, cap) => [fill('a' + A.repeat(15) + some(c, m, 15), cap), fill('A' + B.repeat(15) + some(c, m, 15), cap)],
    'joining single marks, both orders': (c, m, cap) => m ? [fill('a' + (A + c).repeat(15), cap), fill('a' + (c + A).repeat(15), cap)] : [fill(A + c + B + c, cap), fill(B + c + A + c, cap)],
    'before accents | alone': (c, m, cap) => [fill('a' + some(c, m, 15) + A.repeat(15), cap), fill('A' + some(c, m, 30), cap)],
    'identical': (c, m, cap) => { const s = fill('a' + A.repeat(15) + some(c, m, 15), cap); return [s, s] },
    'equal until the last character': (c, m, cap) => { const s = fill((m ? 'a' : '') + some(c, m, RUN), cap - 1); return [s + 'x', s + 'y'] },
  }
  const SMALL = 128, LINEAR_NS_PER_CHAR = 40
  const keptN = new Set(), keptC = new Set()
  let scanned = 0
  for (let cp = 1; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue
    scanned++
    const c = String.fromCodePoint(cp), m = isMark(c)
    for (const shape of ['a run of itself', 'after a run of accents', 'joining single marks']) {
      const s = N_SHAPES[shape](c, SMALL)
      for (const form of ['NFKC', 'NFKD']) {
        const t = now(); s.normalize(form)
        if ((now() - t) / s.length > LINEAR_NS_PER_CHAR) keptN.add(cp)
      }
    }
    for (const shape of ['runs of itself', 'after accents | after lower marks', 'joining single marks, both orders']) {
      const [s, o] = C_SHAPES[shape](c, m, SMALL)
      const t = now(); s.localeCompare(o)
      if ((now() - t) / (s.length + o.length) > LINEAR_NS_PER_CHAR) keptC.add(cp)
    }
  }
  const worst = { normalize: { nsPerUnit: 0 }, compare: { nsPerUnit: 0 }, asciiCompare: { nsPerUnit: 0 } }
  const note = (key, nsPerUnit, ms, what) => { if (nsPerUnit > worst[key].nsPerUnit) worst[key] = { nsPerUnit, ms, what } }
  let slowN = 0, slowC = 0, nsPerCharSquared = 0, nsPerChar = 0
  // How many of the slow code points get the full treatment. All of them get one look at the
  // limit, in the arrangement that cost each most when short; the costliest get every
  // arrangement and form (about a thousand marks are "slow", and all of them at once is a minute).
  const TOP = 40
  const sawN = (cp, shape, form, s, ns) => {
    nsPerCharSquared = Math.max(nsPerCharSquared, ns / (s.length * s.length))
    note('normalize', ns / normalizeUnits(s.length), ns / 1e6, hex(cp) + ' ' + form + ' ' + shape + ' at ' + s.length)
  }
  const sawC = (cp, shape, s, o, ns) => {
    nsPerChar = Math.max(nsPerChar, ns / (s.length + o.length))
    note('compare', ns / compareUnits(s.length + o.length, false), ns / 1e6, hex(cp) + ' ' + shape + ' at ' + s.length)
  }
  const rankedN = []
  for (const cp of keptN) {
    const c = String.fromCodePoint(cp)
    let again = 0, at = null
    for (const [shape, make] of Object.entries(N_SHAPES)) { const s = make(c, SMALL); for (const form of FORMS) { const v = best(() => s.normalize(form), 3) / s.length; if (v > again) { again = v; at = [shape, form] } } }
    if (again <= LINEAR_NS_PER_CHAR) continue
    slowN++
    const s = N_SHAPES[at[0]](c, CAP)
    const ns = best(() => s.normalize(at[1]), 2)
    sawN(cp, at[0], at[1], s, ns)
    rankedN.push([ns, cp])
  }
  rankedN.sort((x, y) => y[0] - x[0]).slice(0, TOP).forEach(([, cp], i) => {
    const c = String.fromCodePoint(cp)
    for (const [shape, make] of Object.entries(N_SHAPES)) for (const form of FORMS) for (const cap of i < 5 ? [CAP, CAP >> 1] : [CAP]) {
      const s = make(c, cap)
      sawN(cp, shape, form, s, best(() => s.normalize(form), 3))
    }
  })
  const rankedC = []
  for (const cp of keptC) {
    const c = String.fromCodePoint(cp), m = isMark(c)
    let again = 0, at = null
    for (const [shape, make] of Object.entries(C_SHAPES)) { const [s, o] = make(c, m, SMALL); const v = best(() => s.localeCompare(o), 3) / (s.length + o.length); if (v > again) { again = v; at = shape } }
    if (again <= LINEAR_NS_PER_CHAR) continue
    slowC++
    const [s, o] = C_SHAPES[at](c, m, CAP)
    const ns = best(() => s.localeCompare(o), 2)
    sawC(cp, at, s, o, ns)
    rankedC.push([ns, cp])
  }
  rankedC.sort((x, y) => y[0] - x[0]).slice(0, TOP).forEach(([, cp], i) => {
    const c = String.fromCodePoint(cp), m = isMark(c)
    for (const [shape, make] of Object.entries(C_SHAPES)) for (const cap of i < 5 ? [CAP, CAP >> 1] : [CAP]) {
      const [s, o] = make(c, m, cap)
      sawC(cp, shape, s, o, best(() => s.localeCompare(o), 3))
    }
  })
  // the plain rate: every ASCII character against a few partners, three ways
  for (let cp = 0; cp < 128; cp++) for (const d of ['a', 'A', '0', ' ', '-', String.fromCharCode(1), 'h', 'z']) {
    const c = String.fromCharCode(cp)
    for (const [s, o] of [
      [fill(c + d, CAP), fill(d + c, CAP)],
      [fill(c + d, CAP - 1) + 'x', fill(c + d, CAP - 1) + 'y'],
      [fill(c + d, CAP), fill(c + d, CAP)],
      [fill(c, CAP), fill(c.toUpperCase() === c ? c.toLowerCase() : c.toUpperCase(), CAP)],
    ]) {
      const ns = best(() => s.localeCompare(o), 2)
      note('asciiCompare', ns / compareUnits(s.length + o.length, true), ns / 1e6, hex(cp) + ' with ' + hex(d.charCodeAt(0)))
    }
  }
  const result = { scanned, kept: [keptN.size, keptC.size], slow: [slowN, slowC], nsPerCharSquared, nsPerChar, worst }
`

type Worst = { nsPerUnit: number; ms?: number; what?: string }
type Sweep = {
  scanned: number
  kept: [number, number]
  slow: [number, number]
  nsPerCharSquared: number
  nsPerChar: number
  worst: { normalize: Worst; compare: Worst; asciiCompare: Worst }
}
function judgeSweep(engine: string, r: Sweep) {
  // Apparatus: every code point was tried,
  expect(r.scanned).toBe(0x10ffff - 0x800)
  // and the sweep can SEE slow text: it found the quadratic normalize and the slow compare
  // (the Tibetan vowel signs, on both engines). A sweep that timed nothing would pass below.
  expect({
    engine,
    slow: r.slow,
    found: r.slow[0] > 0 && r.slow[1] > 0,
  }).toMatchObject({ found: true })
  expect(r.nsPerCharSquared).toBeGreaterThan(0.2)
  expect(r.nsPerChar).toBeGreaterThan(100)
  // every code point, in every arrangement tried: what it takes is covered by what is charged
  for (const op of ['normalize', 'compare', 'asciiCompare'] as const)
    expect({
      engine,
      op,
      ...r.worst[op],
      covered: withinPace(r.worst[op].nsPerUnit, NS_PER_UNIT),
    }).toMatchObject({ covered: true })
  // and no call at the limit is long: milliseconds, where the unbounded ones took seconds
  for (const op of ['normalize', 'compare'] as const)
    expect({
      engine,
      op,
      ...r.worst[op],
      short: (r.worst[op].ms ?? 0) < 40,
    }).toMatchObject({ short: true })
}

describe(`every code point the host has is covered by the charge, at the limit${PACE_TAG}`, () => {
  let node: Promise<{ line: string; err: string }> | undefined
  beforeAll(() => {
    // started first, so it runs beside the in-process sweep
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
    node = (async () => {
      const out = await new Response(proc.stdout).text()
      const err = await new Response(proc.stderr).text()
      await proc.exited
      return { line: out.trim().split('\n').pop() ?? '', err }
    })()
  })

  it('on Bun', () => {
    const r: Sweep = new Function(`${SWEEP}\nreturn result`)()
    judgeSweep('bun', r)
  }, 300_000)

  it('in a real node', async () => {
    const { line, err } = await node!
    expect([line.startsWith('{'), err.slice(0, 400)]).toEqual([true, ''])
    judgeSweep('node', JSON.parse(line))
  }, 300_000)
})

// ---------------------------------------------------------------- through the VM

const program = (step: string, k: number) =>
  `function f({ s, o }) {
  let t = 0
  let j = 0
  while (j < ${k}) { ${step}; j = j + 1 }
  return { t }
}`

const half = CAP >> 1
/** name -> [s, o, step, the least fuel one call must cost] */
const CASES: Record<string, [string, string, string, number]> = {
  'normalize NFC: Tibetan vowel signs after accents (the worst found)': [
    ACUTE.repeat(half) + TIBETAN_II.repeat(half),
    '',
    "t = t + s.normalize('NFC').length",
    normalizeUnitsFor(CAP),
  ],
  'normalize NFKC: the same': [
    ACUTE.repeat(half) + TIBETAN_II.repeat(half),
    '',
    "t = t + s.normalize('NFKC').length",
    normalizeUnitsFor(CAP),
  ],
  'normalize NFC: a run of U+16D67, a letter (re-review R2-B1)': [
    fill(KIRAT_RAI),
    '',
    "t = t + s.normalize('NFC').length",
    normalizeUnitsFor(CAP),
  ],
  'normalize NFC: marks joined by Hangul jamo (re-review R2-B1)': [
    fill(ACUTE + JAMO_V + BELOW + JAMO_T),
    '',
    "t = t + s.normalize('NFC').length",
    normalizeUnitsFor(CAP),
  ],
  'normalize NFC: runs of three marks joined by a jamo': [
    fill(ACUTE.repeat(3) + JAMO_V + BELOW.repeat(3) + JAMO_T),
    '',
    "t = t + s.normalize('NFC').length",
    normalizeUnitsFor(CAP),
  ],
  'normalize NFD: marks out of order': [
    ACUTE.repeat(half) + BELOW.repeat(half),
    '',
    "t = t + s.normalize('NFD').length",
    normalizeUnitsFor(CAP),
  ],
  'normalize NFKD: halfwidth marks, then a lower class': [
    HALFWIDTH_VOICED.repeat(half) + TILDE_OVERLAY.repeat(half),
    '',
    "t = t + s.normalize('NFKD').length",
    normalizeUnitsFor(CAP),
  ],
  'normalize NFKD: the character that becomes eighteen': [
    fill(LIGATURE),
    '',
    "t = t + s.normalize('NFKD').length",
    normalizeUnitsFor(CAP),
  ],
  'normalize NFC: eight characters': [
    E_ACUTE.repeat(8),
    '',
    "t = t + s.normalize('NFC').length",
    normalizeUnitsFor(8),
  ],
  'normalize: 100,000 characters of ASCII, answered by the VM': [
    'a'.repeat(100_000),
    '',
    't = t + s.normalize().length',
    100_000,
  ],
  'localeCompare: U+0F71 after accents, against it after lower marks (the worst found)':
    [
      fill('a' + ACUTE.repeat(15) + TIBETAN_AA.repeat(15)),
      fill('A' + BELOW.repeat(15) + TIBETAN_AA.repeat(15)),
      't = t + s.localeCompare(o)',
      compareUnitsFor(2 * fill('a'.repeat(31)).length, false),
    ],
  'localeCompare: U+0F71 joining accents, both orders': [
    fill('a' + (ACUTE + TIBETAN_AA).repeat(15)),
    fill('a' + (TIBETAN_AA + ACUTE).repeat(15)),
    't = t + s.localeCompare(o)',
    compareUnitsFor(2 * fill('a'.repeat(31)).length, false),
  ],
  'localeCompare: the character that becomes eighteen, equal to the end': [
    fill(LIGATURE, CAP - 1) + 'x',
    fill(LIGATURE, CAP - 1) + 'y',
    't = t + s.localeCompare(o)',
    compareUnitsFor(2 * CAP, false),
  ],
  'localeCompare: ASCII, equal until the last character': [
    'a'.repeat(CAP - 1) + 'x',
    'a'.repeat(CAP - 1) + 'y',
    't = t + s.localeCompare(o)',
    compareUnitsFor(2 * CAP, true),
  ],
  'localeCompare: eight characters': [
    E_ACUTE.repeat(8),
    E_ACUTE.repeat(7) + 'e',
    't = t + s.localeCompare(o)',
    compareUnitsFor(16, false),
  ],
}
const RUN = { fuel: 1e9, maxHeapBytes: 512 * 1024 * 1024, timeoutMs: 120_000 }
const [K1, K2] = [20, 220]
/** Fuel per charged unit: a unit is `SCAN_STEPS_PER_CHAR` steps of the regex meter. */
const FUEL_PER_UNIT = sm.SCAN_STEPS_PER_CHAR * REGEX_FUEL_PER_STEP

function judge(name: string, units: number, r1: any, r2: any) {
  expect([name, r1.error, r2.error]).toEqual([name, undefined, undefined])
  const usPerFuel = ((r2.ms - r1.ms) * 1000) / (r2.fuel - r1.fuel)
  expect({
    name,
    usPerFuel,
    ok: withinPace(usPerFuel, CEILING_US),
  }).toMatchObject({
    ok: true,
  })
  // and it is paid for: at least the charge for the text, each call
  const fuelPerCall = (r2.fuel - r1.fuel) / (K2 - K1)
  expect({
    name,
    fuelPerCall,
    paid: fuelPerCall >= units * FUEL_PER_UNIT,
  }).toMatchObject({ paid: true })
}

describe(`bounded text is paid for at the pace of fuel (Bun)${PACE_TAG}`, () => {
  for (const [name, [s, o, step, units]] of Object.entries(CASES))
    it(
      name,
      async () => {
        const run = async (k: number) => {
          const ast = transpile(program(step, k)).ast
          const t = performance.now()
          const r = await new AgentVM().run(ast, { s, o }, RUN)
          return {
            ms: performance.now() - t,
            fuel: r.fuelUsed,
            error: r.error?.message,
          }
        }
        await run(K1) // warm
        // the quickest of three: one garbage collection or a busy machine is not the price
        const best = async (k: number) => {
          let b = await run(k)
          for (let i = 0; i < 2; i++) {
            const r = await run(k)
            if (r.ms < b.ms) b = r
          }
          return b
        }
        judge(name, units, await best(K1), await best(K2))
      },
      300_000
    )
})

describe(`bounded text is paid for at the pace of fuel (Node, against dist/)${PACE_TAG}`, () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  let results: Record<string, any> = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const cases = Object.fromEntries(
      Object.entries(CASES).map(([name, [s, o, step]]) => [
        name,
        { s, o, k1: program(step, K1), k2: program(step, K2) },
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
          const r = await new AgentVM().run(ast, { s: c.s, o: c.o }, ${JSON.stringify(
            RUN
          )})
          return { ms: performance.now() - t, fuel: r.fuelUsed, error: r.error?.message }
        }
        await run(c.k1)
        const best = async (src) => { let b = await run(src); for (let i = 0; i < 2; i++) { const r = await run(src); if (r.ms < b.ms) b = r } return b }
        out[name] = { r1: await best(c.k1), r2: await best(c.k2) }
      }
      console.log(JSON.stringify(out))
    `
    // The script goes in on stdin: Linux refuses a single argument over 128 KB (E2BIG), which
    // macOS does not, so with `-e` these rows never started on a Linux machine.
    const proc = Bun.spawn(['node', '--input-type=module', '-'], {
      stdin: new Blob([script]),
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
  for (const [name, [, , , units]] of Object.entries(CASES))
    it(name, () => {
      if (!existsSync(dist)) {
        // dist/ is built before the tests in CI; a skip there would read as a pass
        expect(process.env.CI).toBeUndefined()
        return
      }
      expect(failure).toBe('')
      judge(name, units, results[name].r1, results[name].r2)
    })
})

describe('what the reviews measured is refused, at once', () => {
  const NORMALIZE = transpile(
    `function f({ s }) { return { n: s.normalize('NFC').length } }`
  ).ast
  const COMPARE = transpile(
    `function f({ s, o }) { return { r: s.localeCompare(o) } }`
  ).ast
  const tooLong = `at most ${CAP} characters`
  /** name -> [ast, args, what the refusal says] */
  const MEASURED: Record<string, [any, Record<string, string>, string]> = {
    // 3.3 s for 541 fuel under a 100 ms timeout (re-review R2-B1, shape a)
    '100,000 U+16D67, which is a letter and not a mark': [
      NORMALIZE,
      { s: KIRAT_RAI.repeat(100_000) },
      tooLong,
    ],
    // re-review R2-B1, shape b: no run of marks is longer than three
    'runs of three marks joined by a Hangul jamo, 100,000 characters': [
      NORMALIZE,
      {
        s: (ACUTE.repeat(3) + JAMO_V + BELOW.repeat(3) + JAMO_T).repeat(12_500),
      },
      tooLong,
    ],
    // 2.5 s on Node, 9 s on Bun (the first finding)
    '40,000 accents then 40,000 lower marks': [
      NORMALIZE,
      { s: ACUTE.repeat(40_000) + BELOW.repeat(40_000) },
      tooLong,
    ],
    // 4 to 5 s for 943 fuel (review 1, B2)
    'the cubic compare: 1,370 accents and 1,370 U+0F71 against 1,370 U+0F71': [
      COMPARE,
      {
        s: 'a' + ACUTE.repeat(1370) + TIBETAN_AA.repeat(1370),
        o: 'A' + TIBETAN_AA.repeat(1370),
      },
      tooLong,
    ],
    // 300 MB that no budget saw (review 1, M1)
    'two strings of 400,000 U+FDFA': [
      COMPARE,
      { s: LIGATURE.repeat(400_000), o: LIGATURE.repeat(400_000) + 'x' },
      tooLong,
    ],
    'inside the length, a run of 31 marks to compare': [
      COMPARE,
      { s: 'a' + TIBETAN_AA.repeat(31), o: 'b' },
      `more than ${RUN_MAX} combining marks in a row`,
    ],
  }
  for (const [name, [ast, args, says]] of Object.entries(MEASURED))
    it(name, async () => {
      await new AgentVM().run(ast, { s: 'warm', o: 'warm' })
      const t = performance.now()
      // default fuel, and the timeout the reviews used
      const r = await new AgentVM().run(ast, args, { timeoutMs: 100 })
      const ms = performance.now() - t
      expect(r.error?.message).toContain(says)
      expect({ name, ms, prompt: ms < 250 }).toMatchObject({ prompt: true })
    })

  it('at the length limit, the library holds a few megabytes at most', async () => {
    const r = await alone(
      `for (let i = 0; i < 50; i++) both()
      return { result: 'done' }`,
      {
        setup: `
          const sm = await import(${JSON.stringify(
            join(import.meta.dir, 'string-methods.ts')
          )})
          const free = { alloc: () => {}, steps: () => {} }
          const s = ${JSON.stringify(fill(LIGATURE))}
          const o = ${JSON.stringify(fill(LIGATURE, CAP - 1) + 'x')}
          const both = () => {
            sm.localeCompare(s, o, free)
            sm.normalize(s, 'NFKD', free)
          }
          both() // the library's own tables`,
      }
    )
    expect(r.result).toBe('done')
    expect(r.grewMB).toBeLessThan(32)
  }, 20_000)
})

describe('a call that cannot be paid for does not run', () => {
  for (const [name, [s, o, step, units]] of Object.entries(CASES)) {
    const fuelPerCall = units * FUEL_PER_UNIT
    // only the calls that cost real fuel can be starved of it
    if (fuelPerCall < 5) continue
    it(`${name}: out of fuel before the library sees the text`, async () => {
      const ast = transpile(program(step, 100_000)).ast
      const method = step.includes('normalize') ? 'normalize' : 'localeCompare'
      const t = performance.now()
      const seen = await longestSeenByAsync(method, () =>
        new AgentVM().run(
          ast,
          { s, o },
          // less than one call costs, more than the arguments cost to bring in
          { fuel: fuelPerCall * 0.6 + 2, timeoutMs: 120_000 }
        )
      )
      expect(seen.result.error?.message).toBe('Out of Fuel')
      expect(seen.longest).toBe(0)
      expect(performance.now() - t).toBeLessThan(5_000)
    })
  }
})

async function longestSeenByAsync<T>(
  method: 'normalize' | 'localeCompare',
  f: () => Promise<T>
): Promise<{ result: T; longest: number }> {
  const proto = String.prototype as any
  const original = proto[method]
  let longest = 0
  proto[method] = function (this: string, ...args: unknown[]) {
    longest = Math.max(longest, String(this).length)
    return original.apply(this, args)
  }
  try {
    return { result: await f(), longest }
  } finally {
    proto[method] = original
  }
}
