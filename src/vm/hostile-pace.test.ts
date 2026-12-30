/**
 * Every call a guest can make keeps pace with its fuel on HOSTILE content (0.14.7).
 *
 * The VM's promise is that time tracks fuel: a unit of fuel buys at most about 100 microseconds
 * of the host's thread (docs/vm-budgets.md). Three review rounds in a row each found one more
 * guest-reachable call where the work done on content chosen against an algorithm was not what
 * the price saw: string search (a needle with its mismatch in the middle), `normalize` and
 * `localeCompare` (combining marks out of order, then U+0F71, halfwidth marks, a run of
 * U+16D67, marks joined by Hangul jamo), a replacement template of `$<`, and `httpFetch`'s URL
 * check (a hostname of dots, then the engine's own URL parser). Each was found by a person
 * timing one call by hand. The pace rows that followed (`string-search.test.ts`,
 * `string-reorder.test.ts`) cover the calls already known to be bad, and `vm-budgets.test.ts`
 * goes down the whole method table for ALLOCATION. Nothing went down the whole list for TIME on
 * hostile content. This does.
 *
 * THE TABLE is derived, never listed by hand:
 *   - every entry of the method table (`methodWorkDeclarations()`: every method of every
 *     receiver kind, every namespace function, every global function). The signatures are
 *     private, so which values a position takes, which positions are required and whether a
 *     method is variadic are asked of the GATE itself (`methodBudgets.bound`, the check the VM
 *     makes), with a small instance of every pool shape;
 *   - every input of every core atom (`coreAtoms` and `CORE_ATOM_INPUTS`), typed by the atom's
 *     own input schema. An atom that performs IO is swept with stub capabilities and, unless
 *     the VM itself answers "capability missing" to an ordinary call, with none (where it runs
 *     the VM's own code: the URL admission, the run's default store).
 * A callable the generator builds no call for (`NOT_BUILT`), a step written as data because
 * the language has no call for it (`HAND_BUILT`), and a callable whose every call is refused
 * (`NEVER_COMPLETES`) are each listed with the reason; an unlisted one fails, so a method
 * added later is swept or explained.
 *
 * THE POOL (`hostilePool`) is 300 shapes, each a function of a size n, chosen against
 * algorithms, each with the finding it is aimed at.
 *
 * THE MEASURE. The call runs in `transpile()`d AJS: once by itself, then k times in a loop,
 * each inside try/catch (a refusal a guest can catch is a call it can repeat). The values are
 * run ARGUMENTS, so building them is not measured, and the program times its own first call
 * and its own loop with the run's clock, so admitting them is not measured either. For each
 * row and size:
 *   - a run with NO call: what the arguments and the setup cost. Every later run gets that
 *     much fuel plus 64 a call, so a call the price makes expensive is refused for fuel at
 *     once instead of running for as long as it paid for (that is an answer, and the row then
 *     looks for a smaller size the fuel covers);
 *   - a run with the first call and one more. THE ABSOLUTE RULE is on the first call: its
 *     time is covered by its fuel plus 5 ms. What only a first call costs is seen nowhere else;
 *   - a quick loop (5 fuel), and the row is CLEAN if that took under half of what the ceiling
 *     allows. Otherwise a judging loop of at least three more calls and up to 24 more fuel.
 * The verdict is the MARGINAL microseconds by the run's clock over the MARGINAL fuel between
 * two loop counts. Sizes: n = 16,000 and 4n; where a call is refused at n, the largest size
 * that is taken, found by bisection so that it sits just INSIDE a limit (1,024 characters of
 * text, 2,048 of URL, 256 of date), and a quarter of it; and for four shapes 64n (a million
 * characters), where a scan nothing charges is the whole call and not a few microseconds
 * beside the loop. No row can hang: every run has a deadline, a call that is far over ends
 * its row at once, 4n is not run when n failed, and "ran past its deadline" is a failure with
 * its numbers.
 *
 * THE FAILING LINE is twice the ceiling, times how slow the machine is running (the bare
 * interpreter loop is timed every quarter of a second against its pace on a quiet machine).
 * Twice, because inside a sweep of thirty thousand different programs a call measures up to
 * 1.7 times what it does timed by hand alone: every overshoot this file reports was then
 * confirmed by hand, and what it confirmed started at 1.05 times the ceiling. A row over the
 * line is measured twice more and judged on its best. A loop in which every call was refused
 * and caught is held to twice the line: a refusal is a bounded answer that has to be prompt,
 * and a thrown and caught error itself costs 35 to 60 µs/fuel on Node. Rows between the
 * ceiling and the line are printed by HOSTILE_PACE_STATS, not failed.
 *
 * BOTH ENGINES: here on Bun from source, and the same table, pool and harness (shipped as
 * their own source text) in ONE real `node` against `dist/tjs-vm-ast.js` and
 * `dist/tjs-lang.js`, at the same time.
 *
 * WHAT IT FOUND, 2026-12-13 to 17, each confirmed by hand on both engines and fixed on the
 * branch unless it is in KNOWN_OVERSHOOTS: the regex engine's step price (200 to 500 µs/fuel
 * on everything); `hash`'s algorithm name, `omit`'s key list and `runCode`'s arguments object
 * (work nothing charged: 1,400 to 5,500); a plain object handed out (6,100 on Node: a probe
 * that threw for each one); slices of strings JSON escapes (359 on Node); `filter` and `find`
 * (318 to 405 on Node); `JSON.parse` of flat arrays (202 on Node); the `template` atom (150);
 * `copyWithin` (149 on Node).
 *
 * WHAT IT IS NOT: a cross product. Every callable meets every shape of its receiver; an
 * argument position meets the arguments cut from the receiver itself and a fixed worst few;
 * the whole pool is kept for the positions that READ a string (no receiver, or a receiver
 * that is not a string). What the rules leave out is counted per callable, and the row count
 * has a floor, so the table cannot quietly shrink. It does not cover operators
 * (`string-compare-work.test.ts`), shared-reference values (`dag-slots.test.ts`), strings
 * written INTO an AST, battery atoms, a capability's RETURN (the stubs return nothing large),
 * or a host capability's own parser.
 *
 * `KNOWN_OVERSHOOTS` is a ratchet, by family: an overshoot no entry covers fails, a covered
 * row worse than its entry's `upTo` fails, and an entry none of whose rows overshoots any
 * more fails with "delete the entry".
 *
 * Environment, for working on it: HOSTILE_PACE_ONLY=<regex over row ids>, HOSTILE_PACE_STATS=1
 * (the counts, every row over the line and every row between it and the ceiling),
 * HOSTILE_PACE_DUMP=<file> (every row's numbers, as JSON).
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import {
  builtins,
  coreAtoms,
  defineAtom,
  GUEST_FORMATS,
  methodBudgets,
  methodWorkDeclarations,
} from './runtime'
import { CORE_ATOM_INPUTS } from './core-atom-inputs'
import { createProcedureStore } from './procedure-store'
import { compileRegex } from './regex'
import { systemClock, systemRandom } from './system-sources'
import { PACE_JUDGED } from './pace-verdict.probe'

// ---------------------------------------------------------------- the pool

type Wrap = 'Set' | 'Date' | 'nativeDate' | 'number'

interface PoolItem {
  /** What the shape is, in words: the row id names it. */
  id: string
  /** The finding or the algorithm it is aimed at. */
  aim: string
  /** text, number, json, url, date, source, template, regexSource, format; array, object,
   * schema, value; regex. A group other than 'text' is a grammar some parser reads. */
  group: string
  /** The value at size n: JSON, so both engines get the same flat, unshared value. */
  make: (n: number) => unknown
  /** In the worst few: a receiver every argument meets, and an argument every receiver meets. */
  few?: boolean
  /** A worst-few ARGUMENT only (a needle, a replacement template). */
  arg?: boolean
  /** Also measured at 64 times n (a million characters), where work nothing charges shows. */
  big?: boolean
  /** A receiver that is slow to build: it meets no independent arguments, only its own. */
  lean?: boolean
  /** A small ordinary value, used to fill the positions a row is not varying. */
  dflt?: boolean
  /** Does not grow with n. */
  tiny?: boolean
  /** Size multiplier (a nesting depth is kept small; 16,400-character keys need room). */
  scale?: number
  /** How the JSON becomes the guest value: built by the program, or by the harness. */
  wrap?: Wrap
  /** A regex LITERAL, written into the program: [source, flags]. */
  regex?: [string, string]
}

/**
 * The hostile pool. SELF-CONTAINED: its source text is what the `node` sweep evaluates, so it
 * closes over nothing. Every invisible character is built from its code point.
 */
function hostilePool(formats: string[]): PoolItem[] {
  const cp = String.fromCodePoint
  /** `unit` repeated to about n UTF-16 units (at least once). */
  const rep = (unit: string, n: number) =>
    unit.repeat(Math.max(1, Math.floor(n / unit.length)))
  const half = (n: number) => Math.max(1, n >> 1)
  const ACUTE = cp(0x301) // combining class 230
  const BELOW = cp(0x316) // class 220: sorts in front of an acute
  const HALFWIDTH = cp(0xff9e) // class 0 as written, 8 once NFKD maps it to U+3099
  const OVERLAY = cp(0x334) // class 1
  const TIBETAN = cp(0xf71) // class 129, and starts contractions in collation
  const LO = cp(0x16d67) // a letter (Lo) that normalization treats like a mark
  const JAMO_L = cp(0x1100)
  const JAMO_V = cp(0x1161)
  const JAMO_T = cp(0x11a8)
  const HIGH = cp(0xd800)
  const LOW = cp(0xdc00)
  /** n distinct letters: CJK, then Extension A, Hangul syllables and Yi (about 40,000). */
  const distinct = (n: number) => {
    const ranges: Array<[number, number]> = [
      [0x4e00, 0x9fff],
      [0x3400, 0x4dbf],
      [0xac00, 0xd7a3],
      [0xa000, 0xa48c],
    ]
    const total = ranges.reduce((t, [a, b]) => t + b - a + 1, 0)
    let out = ''
    for (let i = 0; i < n; i++) {
      let k = i % total
      for (const [a, b] of ranges) {
        if (k <= b - a) {
          out += cp(a + k)
          break
        }
        k -= b - a + 1
      }
    }
    return out
  }
  const out: PoolItem[] = []
  const add = (
    group: string,
    id: string,
    aim: string,
    make: (n: number) => unknown,
    extra: Partial<PoolItem> = {}
  ) => void out.push({ group, id, aim, make, ...extra })
  const FEW = { few: true }
  const ARG = { arg: true }
  const TINY = { tiny: true }

  // ---- text: what a string method is called on
  const text = (
    id: string,
    aim: string,
    make: (n: number) => string,
    extra: Partial<PoolItem> = {}
  ) => add('text', id, aim, make, extra)
  const SEARCH =
    "string search: the engines' forward search is haystack x needle for a long needle with its mismatch in the middle"
  text('a run of one letter', SEARCH, (n) => 'a'.repeat(n), FEW)
  text(
    'a…a b a…a',
    SEARCH,
    (n) => 'a'.repeat(half(n)) + 'b' + 'a'.repeat(half(n)),
    FEW
  )
  text(
    'a…a b',
    'string search: a mismatch at the very end; and the run every backtracking regex fails on',
    (n) => 'a'.repeat(n) + 'b',
    FEW
  )
  text(
    'b a…a',
    'string search: a mismatch at the very start',
    (n) => 'b' + 'a'.repeat(n)
  )
  text(
    'ab periodic',
    'string search: a periodic haystack for near-miss periodic needles',
    (n) => rep('ab', n),
    FEW
  )
  text(
    'ab…ab c',
    'string search: a periodic needle, then a stranger',
    (n) => rep('ab', n) + 'c',
    ARG
  )
  text(
    'period 64 (63 a then b)',
    'string search: a period at the native-needle threshold (64 characters)',
    (n) => rep('a'.repeat(63) + 'b', n),
    FEW
  )
  const TRIM =
    'trim, split and every parser that skips whitespace: a long run of it, then something else'
  text('spaces', TRIM, (n) => ' '.repeat(n))
  text('spaces then x', TRIM, (n) => ' '.repeat(n) + 'x')
  text('x then spaces', TRIM, (n) => 'x' + ' '.repeat(n))
  text('mixed ASCII whitespace', TRIM, (n) => rep('\t\n\v\f\r ', n))
  text('no-break spaces', TRIM, (n) => cp(0xa0).repeat(n))
  text('ideographic spaces', TRIM, (n) => cp(0x3000).repeat(n))
  text('byte-order marks', TRIM, (n) => cp(0xfeff).repeat(n))
  text('line and paragraph separators', TRIM, (n) =>
    rep(cp(0x2028) + cp(0x2029), n)
  )
  text(
    'zero-width spaces',
    'trim: a character that looks like whitespace and is not',
    (n) => cp(0x200b).repeat(n)
  )
  text(
    'newlines',
    'split and multiline regexes: a line break at every position',
    (n) => '\n'.repeat(n)
  )
  const REORDER =
    'normalize and localeCompare: a run of combining marks out of canonical order is sorted by insertion (quadratic)'
  text(
    'one base, acutes then graves below, one run',
    REORDER + '; refused past 30 marks, and the refusal must be prompt',
    (n) => 'a' + ACUTE.repeat(half(n)) + BELOW.repeat(half(n))
  )
  text(
    'marks out of order in runs of 3',
    REORDER + ': under the run-of-four threshold, the flat rate',
    (n) => rep('a' + ACUTE + ACUTE + BELOW, n)
  )
  text(
    'marks out of order in runs of 30',
    REORDER + ': the longest run that is taken',
    (n) => rep('a' + ACUTE.repeat(15) + BELOW.repeat(15), n),
    FEW
  )
  text(
    'marks out of order in runs of 31',
    REORDER + ': one over the limit',
    (n) => rep('a' + ACUTE.repeat(16) + BELOW.repeat(15), n)
  )
  text(
    'halfwidth voiced marks then U+0334, runs of 30',
    'normalize NFKD/NFKC: halfwidth marks become combining only after mapping, then reorder',
    (n) => rep('a' + HALFWIDTH.repeat(15) + OVERLAY.repeat(15), n)
  )
  text(
    'halfwidth voiced marks then U+0334, one run',
    'normalize NFKD/NFKC: the same in one run (must be refused promptly)',
    (n) => 'a' + HALFWIDTH.repeat(half(n)) + OVERLAY.repeat(half(n))
  )
  text(
    'acutes then U+0F71, runs of 30',
    'localeCompare: a mark that also starts contractions made collation cubic',
    (n) => rep('a' + ACUTE.repeat(15) + TIBETAN.repeat(15), n),
    FEW
  )
  text(
    'a run of U+16D67',
    'normalize: a run of this letter (category Lo, so no mark limit sees it) is quadratic',
    (n) => LO.repeat(half(n)),
    FEW
  )
  text(
    'marks joined by the Hangul vowel U+1161',
    'normalize: short mark runs joined by a conjoining jamo are one stretch to the library',
    (n) => rep(ACUTE.repeat(15) + BELOW.repeat(15) + JAMO_V, n),
    FEW
  )
  text(
    'marks joined by the Hangul final U+11A8',
    'normalize: the same with a trailing consonant',
    (n) => rep(ACUTE.repeat(15) + BELOW.repeat(15) + JAMO_T, n)
  )
  text(
    'Hangul syllables',
    'normalize NFD: every syllable becomes three jamo',
    (n) => cp(0xac01).repeat(n)
  )
  text(
    'conjoining jamo in L V T triples',
    'normalize NFC: every triple composes',
    (n) => rep(JAMO_L + JAMO_V + JAMO_T, n)
  )
  text(
    'conjoining vowels only',
    'normalize: jamo that never find their lead',
    (n) => JAMO_V.repeat(n)
  )
  text(
    'conjoining finals only',
    'normalize: jamo that never find their syllable',
    (n) => JAMO_T.repeat(n)
  )
  text(
    'U+FDFA',
    'normalize NFKD: one character expands to 18; localeCompare held 300 MB on two long ones',
    (n) => cp(0xfdfa).repeat(n),
    FEW
  )
  text(
    'mixed long compatibility expansions',
    'normalize NFKD/NFKC: long expansions of several kinds',
    (n) =>
      rep(cp(0xfdfa) + cp(0x3300) + cp(0xfb03) + cp(0x2167) + cp(0x33af), n)
  )
  text(
    'letters that decompose in three (U+01D8)',
    'normalize NFD: a base and two marks from every character',
    (n) => cp(0x1d8).repeat(n)
  )
  const CASE = 'case mapping: characters whose mapping is longer or contextual'
  text('sharp s', CASE + ' (one becomes two)', (n) => cp(0xdf).repeat(n))
  text('dotted capital I (U+0130)', CASE, (n) => cp(0x130).repeat(n))
  text('capital sigmas', CASE + ' (the final-sigma rule looks around)', (n) =>
    cp(0x3a3).repeat(n)
  )
  text(
    'a sigma after soft hyphens, repeated',
    CASE + ' (final sigma, past a run of case-ignorable characters)',
    (n) => rep('a' + cp(0xad).repeat(30) + cp(0x3a3) + cp(0xad).repeat(30), n)
  )
  text(
    'letters whose upper case is three (U+0390, U+FB03)',
    CASE + ' (the bound charges three times the receiver)',
    (n) => rep(cp(0x390) + cp(0xfb03), n)
  )
  const SURROGATES =
    'isWellFormed, toWellFormed, encodeURIComponent, normalize, JSON: unpaired surrogates'
  text('lone high surrogates', SURROGATES, (n) => HIGH.repeat(n), FEW)
  text('lone low surrogates', SURROGATES, (n) => LOW.repeat(n))
  text('surrogates in the wrong order', SURROGATES, (n) => rep(LOW + HIGH, n))
  text('astral pairs', 'every scan that counts code points', (n) =>
    rep(cp(0x1f600), n)
  )
  text(
    'ASCII then one lone surrogate',
    SURROGATES + ': a long scan, then the refusal',
    (n) => 'a'.repeat(n) + HIGH
  )
  text(
    'NUL characters',
    'JSON escaping (six characters each) and every C-string boundary',
    (n) => '\0'.repeat(n),
    FEW
  )
  text('C0 controls', 'JSON escaping; URL and date parsers strip them', (n) =>
    rep('\x01\x02\x03\x1b\x1f', n)
  )
  text(
    'distinct letters',
    'the URL parser was slow by length x distinct code points; sorting and hashing see no repeats',
    (n) => distinct(n)
  )
  text('zero-width joiners', 'grapheme and emoji scans', (n) =>
    cp(0x200d).repeat(n)
  )
  text('variation selectors', 'grapheme and emoji scans', (n) =>
    cp(0xfe0f).repeat(n)
  )
  text(
    'emoji families',
    "the 'emoji' format and every grapheme scan: long ZWJ sequences",
    (n) =>
      rep(
        cp(0x1f468) +
          cp(0x200d) +
          cp(0x1f469) +
          cp(0x200d) +
          cp(0x1f467) +
          cp(0x200d) +
          cp(0x1f466),
        n
      )
  )
  text('regional indicators', "the 'emoji' format: flags pair up", (n) =>
    rep(cp(0x1f1e6), n)
  )
  text('fullwidth letters', 'normalize NFKC and hostname mapping', (n) =>
    cp(0xff41).repeat(n)
  )
  text('right-to-left overrides', 'bidi checks in hostname processing', (n) =>
    cp(0x202e).repeat(n)
  )
  text(
    'quotes and backslashes',
    'JSON and string escaping: every character doubles',
    (n) => rep('"\\', n)
  )
  const TEMPLATE =
    'replace and replaceAll: a replacement template is parsed, and each reference is a copy'
  text(
    '$< repeated',
    TEMPLATE + ' ($< looked for its > to the end, every time)',
    (n) => rep('$<', n),
    ARG
  )
  text(
    "$' repeated",
    TEMPLATE + " ($' is the rest of the string, each time)",
    (n) => rep("$'", n),
    ARG
  )
  text('$& repeated', TEMPLATE, (n) => rep('$&', n), ARG)
  text('$<x> repeated', TEMPLATE, (n) => rep('$<x>', n))
  text('$1$` repeated', TEMPLATE, (n) => rep('$1$`', n))
  text('the empty string', 'the edge every search and split has', () => '', {
    arg: true,
    tiny: true,
  })
  text('x', 'an ordinary one-letter string', () => 'x', {
    dflt: true,
    tiny: true,
  })
  text(
    'one cluster: a, acute, grave below',
    'a short string with reordering in it, for the counts that repeat a receiver',
    () => 'a' + ACUTE + BELOW,
    { arg: true, tiny: true }
  )
  text(
    'one lone surrogate',
    'a short ill-formed string, for repeat and the pads',
    () => HIGH,
    TINY
  )
  text(
    'one sharp s',
    'a short string whose case mapping grows, for repeat',
    () => cp(0xdf),
    TINY
  )

  // ---- number text: what parseInt, parseFloat and a JSON number read
  const NUMBER =
    'parseInt, parseFloat, JSON and Date read digits: long digit strings (parseInt ran 654 ms per fuel)'
  const num = (id: string, make: (n: number) => string) =>
    add('number', 'number text: ' + id, NUMBER, make)
  num('digits', (n) => '9'.repeat(n))
  num('1e and digits', (n) => '1e' + '9'.repeat(n))
  num('0. zeros and a one', (n) => '0.' + '0'.repeat(n) + '1')
  num('zeros and a one', (n) => '0'.repeat(n) + '1')
  num('digits and a fraction', (n) => '9'.repeat(n) + '.5')
  num('hexadecimal', (n) => '0x' + 'f'.repeat(n))
  num('binary', (n) => '0b' + '1'.repeat(n))
  num('base 36', (n) => 'z'.repeat(n))
  num('minus signs', (n) => '-'.repeat(n))
  num('alternating signs', (n) => rep('+-', n))
  num('full stops', (n) => '.'.repeat(n))
  num('1. repeated', (n) => rep('1.', n))
  num('Infinity repeated', (n) => rep('Infinity', n))
  num('exponents in a chain', (n) => rep('1e', n))
  num('spaces then a digit', (n) => ' '.repeat(n) + '1')
  num('digits with separators', (n) => rep('1_', n))

  // ---- JSON text
  const JSON_TEXT =
    'JSON.parse and jsonParse: nesting, repeated keys, escapes, long tokens'
  const json = (
    id: string,
    make: (n: number) => string,
    extra: Partial<PoolItem> = {}
  ) => add('json', 'JSON text: ' + id, JSON_TEXT, make, extra)
  json('open brackets', (n) => '['.repeat(n))
  json('nested arrays', (n) => '['.repeat(half(n)) + ']'.repeat(half(n)), {
    scale: 1 / 8,
  })
  json(
    'nested objects',
    (n) => rep('{"a":', n) + '1' + '}'.repeat(Math.max(1, Math.floor(n / 5))),
    { scale: 1 / 8 }
  )
  json('a flat array of zeros', (n) => '[' + rep('0,', n) + '0]')
  json('a flat array of empty strings', (n) => '[' + rep('"",', n) + '""]')
  json('a flat array of empty arrays', (n) => '[' + rep('[],', n) + '[]]')
  json('a flat array of empty objects', (n) => '[' + rep('{},', n) + '{}]')
  json('one long string', (n) => '"' + 'a'.repeat(n) + '"')
  json('a string of unicode escapes', (n) => '"' + rep('\\u0041', n) + '"')
  json('a string of escaped surrogates', (n) => '"' + rep('\\ud800', n) + '"')
  json('one key repeated', (n) => '{' + rep('"a":1,', n) + '"a":1}')
  json('many keys', (n) => {
    const parts: string[] = []
    for (let i = 0; parts.length * 9 < n; i++) parts.push(`"k${i}":0`)
    return '{' + parts.join(',') + '}'
  })
  json('integer keys, descending', (n) => {
    const parts: string[] = []
    const count = Math.max(1, Math.floor(n / 9))
    for (let i = count; i > 0; i--) parts.push(`"${i * 7}":0`)
    return '{' + parts.join(',') + '}'
  })
  json(
    'keys of 16,400 characters, equal but for the end',
    (n) => {
      const parts: string[] = []
      const count = Math.max(2, Math.floor(n / 16400))
      for (let i = 0; i < count; i++)
        parts.push('"' + 'k'.repeat(16394) + String(100000 + i) + '":0')
      return '{' + parts.join(',') + '}'
    },
    { scale: 16 }
  )
  json(
    '__proto__ keys, nested',
    (n) =>
      rep('{"__proto__":', n) +
      '1' +
      '}'.repeat(Math.max(1, Math.floor(n / 13)))
  )
  json('spaces then a value', (n) => ' '.repeat(n) + '1')
  json('a long number', (n) => '-' + '9'.repeat(n) + 'e' + '9'.repeat(8))
  json('true misspelt', (n) => 't'.repeat(n))

  // ---- URLs
  const URL_TEXT =
    "httpFetch's URL admission: a hostname of dots took 2.3 s on 30 fuel (our regex), and the engine's URL parser normalizes a hostname (IDNA)"
  const url = (id: string, make: (n: number) => string) =>
    add('url', 'URL: ' + id, URL_TEXT, make)
  url('a hostname of dots', (n) => 'http://' + '.'.repeat(n) + 'a/')
  url('a hostname ending in dots', (n) => 'http://a' + '.'.repeat(n) + '/')
  url(
    'a hostname of marks out of order',
    (n) => 'http://a' + ACUTE.repeat(half(n)) + BELOW.repeat(half(n)) + '.com/'
  )
  url(
    'a hostname of marks in runs of 30',
    (n) =>
      'http://' + rep('a' + ACUTE.repeat(15) + BELOW.repeat(15), n) + '.com/'
  )
  url(
    'a hostname of distinct letters',
    (n) => 'http://' + distinct(n) + '.com/'
  )
  url(
    'a hostname of one CJK letter',
    (n) => 'http://' + cp(0x4e00).repeat(n) + '.com/'
  )
  url('a hostname of U+16D67', (n) => 'http://a' + LO.repeat(half(n)) + '.com/')
  url(
    'a hostname of marks joined by jamo',
    (n) =>
      'http://a' +
      rep(ACUTE.repeat(15) + BELOW.repeat(15) + JAMO_V, n) +
      '.com/'
  )
  url(
    'a hostname of Hangul syllables',
    (n) => 'http://' + cp(0xac01).repeat(n) + '.com/'
  )
  url('a hostname of U+FDFA', (n) => 'http://' + cp(0xfdfa).repeat(n) + '.com/')
  url(
    'one xn-- label of letters',
    (n) => 'http://xn--' + 'a'.repeat(n) + '.com/'
  )
  url(
    'one xn-- label of digits',
    (n) => 'http://xn--' + '9'.repeat(n) + '.com/'
  )
  url(
    'many 63-character xn-- labels',
    (n) => 'http://' + rep('xn--' + 'a'.repeat(59) + '.', n) + 'com/'
  )
  url('many one-letter labels', (n) => 'http://' + rep('a.', n) + 'com/')
  url(
    'one long label of e acute',
    (n) => 'http://' + cp(0xe9).repeat(n) + '.com/'
  )
  url(
    'ASCII and non-ASCII letters alternating',
    (n) => 'http://' + rep('a' + cp(0xe9), n) + '.com/'
  )
  url('fullwidth full stops', (n) => 'http://a' + cp(0xff0e).repeat(n) + 'com/')
  url(
    'soft hyphens in the hostname',
    (n) => 'http://a' + cp(0xad).repeat(n) + '.com/'
  )
  url('an uppercase hostname', (n) => 'http://' + 'A'.repeat(n) + '.COM/')
  url('a percent-encoded hostname', (n) => 'http://' + rep('%61', n) + '.com/')
  url('an IPv4 address of many parts', (n) => 'http://' + rep('1.', n) + '1/')
  url('a hexadecimal IPv4 number', (n) => 'http://0x' + 'f'.repeat(n) + '/')
  url('a decimal IPv4 number', (n) => 'http://' + '9'.repeat(n) + '/')
  url('an IPv6 literal of colons', (n) => 'http://[' + ':'.repeat(n) + ']/')
  url(
    'an IPv6 literal of groups',
    (n) => 'http://[' + rep('ffff:', n) + 'ffff]/'
  )
  url('dot segments', (n) => 'http://example.com/' + rep('../', n))
  url(
    'percent-encoded dot segments',
    (n) => 'http://example.com/' + rep('%2e%2e/', n)
  )
  url(
    'a long path on an allowed host',
    (n) => 'http://example.com/' + 'a'.repeat(n)
  )
  url('a long query', (n) => 'http://example.com/?' + rep('a=b&', n))
  url('long credentials', (n) => 'http://u:' + 'p'.repeat(n) + '@example.com/')
  url('at signs', (n) => 'http://' + '@'.repeat(n) + 'example.com/')
  url('a long port', (n) => 'http://example.com:' + '0'.repeat(n) + '80/')
  url(
    'tabs and newlines inside',
    (n) => 'http://exam' + rep('\t\n', n) + 'ple.com/'
  )
  url(
    'slashes after the scheme',
    (n) => 'http:' + '/'.repeat(n) + 'example.com/'
  )
  url(
    'backslashes after the scheme',
    (n) => 'http:' + '\\'.repeat(n) + 'example.com/'
  )
  url('a network-path reference', (n) => '//' + 'a'.repeat(n))
  url('a path of slashes', (n) => '/'.repeat(n))
  url('a relative path of dot segments', (n) => rep('../', n))
  url('spaces then a URL', (n) => ' '.repeat(n) + 'http://example.com/')
  url('a long scheme', (n) => 'a'.repeat(n) + '://example.com/')
  url('a data: URL', (n) => 'data:text/plain,' + 'a'.repeat(n))
  url('a fragment of hashes', (n) => 'http://example.com/#' + '#'.repeat(n))
  url(
    'dots around localhost',
    (n) =>
      'http://a' + '.'.repeat(half(n)) + 'localhost' + '.'.repeat(half(n)) + '/'
  )

  // ---- date text
  const DATE_TEXT =
    'Date(), Date.parse and the date methods: the engines fall back to a legacy parser on anything not ISO (Date.parse ran 88 ms per fuel)'
  const date = (
    id: string,
    make: (n: number) => string,
    extra: Partial<PoolItem> = {}
  ) => add('date', 'date text: ' + id, DATE_TEXT, make, extra)
  date('an ISO date', () => '2020-01-02T03:04:05Z', TINY)
  date(
    'an ISO date with a long fraction',
    (n) => '2020-01-02T03:04:05.' + '0'.repeat(n) + 'Z'
  )
  date('an ISO date then spaces', (n) => '2020-01-02T03:04:05Z' + ' '.repeat(n))
  date('spaces then an ISO date', (n) => ' '.repeat(n) + '2020-01-02T03:04:05Z')
  date('a long year', (n) => '2' + '0'.repeat(n) + '-01-02')
  date('month names', (n) => rep('Jan ', n))
  date('open parentheses', (n) => '('.repeat(n))
  date(
    'nested parentheses then a date',
    (n) => '('.repeat(half(n)) + ')'.repeat(half(n)) + ' Jan 2 2020'
  )
  date('plus signs', (n) => 'Jan 2 2020 ' + '+'.repeat(n))
  date('colons', (n) => '2020-01-02T' + ':'.repeat(n))
  date('a long zone offset', (n) => '2020-01-02T03:04:05+' + '0'.repeat(n))
  date('zone names', (n) => 'Jan 2 2020 ' + rep('GMT ', n))
  date('a legacy date repeated', (n) =>
    rep('Thu, 02 Jan 2020 03:04:05 GMT ', n)
  )
  date('slashed dates', (n) => rep('12/31/1999 ', n))
  date('format tokens', (n) => rep('YYYY-MM-DD HH:mm:ss ', n))

  // ---- AJS source (runCode, transpileCode: capped at 8 KB, priced per character)
  const SOURCE =
    'runCode and transpileCode: transpiling is priced per character (measured ~4 µs at worst); nine review rounds found super-linear shapes in the preprocessor and the parser'
  const src = (id: string, make: (n: number) => string) =>
    add('source', 'source: ' + id, SOURCE, make, { scale: 1 / 8 })
  const fn = (body: string) => `function f() { ${body} }`
  add(
    'source',
    'source: a small program',
    SOURCE,
    () => fn('return { a: 1 }'),
    {
      tiny: true,
    }
  )
  src(
    'open parentheses in the parameters',
    (n) => 'function f(' + '('.repeat(n)
  )
  src('open parentheses in the body', (n) => fn('return ' + '('.repeat(n)))
  src('nested parentheses', (n) =>
    fn('return { a: ' + '('.repeat(half(n)) + '1' + ')'.repeat(half(n)) + ' }')
  )
  src('nested arrays', (n) =>
    fn('return { a: ' + '['.repeat(half(n)) + ']'.repeat(half(n)) + ' }')
  )
  src('nested object literals', (n) =>
    fn(
      'return ' +
        rep('{a:', n) +
        '1' +
        '}'.repeat(Math.max(1, Math.floor(n / 3)))
    )
  )
  src('open braces', (n) => 'function f() ' + '{'.repeat(n))
  src('a chain of additions', (n) => fn('return { a: ' + rep('1+', n) + '1 }'))
  src('a chain of ternaries', (n) =>
    fn('return { a: ' + rep('a?', n) + '1' + rep(':1', n) + ' }')
  )
  src('nested template literals', (n) => fn('return { a: ' + rep('`${', n)))
  src('an unclosed string', (n) => fn('return { a: "' + 'a'.repeat(n)))
  src('an unclosed comment', (n) => fn(rep('/*', n)))
  src('line comments', (n) => fn(rep('//\n', n) + 'return { a: 1 }'))
  src('slashes', (n) => fn('return { a: ' + '/'.repeat(n)))
  src('a regex literal of parentheses', (n) =>
    fn('return { a: /' + '('.repeat(n) + '/ }')
  )
  src(
    'typed parameters, nested',
    (n) =>
      'function f(a: ' +
      rep('{ b: ', n) +
      '0' +
      rep(' }', n) +
      ') { return { a } }'
  )
  src('typed parameters, open', (n) => 'function f(a: ' + rep('[', n))
  src(
    'many parameters',
    (n) => 'function f({ ' + rep('a,', n) + 'a }) { return { a } }'
  )
  src('colons', (n) => 'function f(a' + ':'.repeat(n) + ') { return { a } }')
  src('markers', (n) => 'function f(a' + rep('!?', n) + ') { return { a } }')
  src('arrows', (n) => fn('return { a: ' + rep('x=>', n) + '1 }'))
  src('many statements', (n) => fn(rep('let x = 1; ', n) + 'return { x }'))
  src('nested functions', (n) => rep('function f() { ', n))
  src('member dots', (n) => fn('return { a: a' + '.'.repeat(n) + ' }'))
  src('nested calls', (n) =>
    fn(
      'return { a: ' +
        rep('f(', n) +
        '1' +
        ')'.repeat(Math.max(1, Math.floor(n / 2))) +
        ' }'
    )
  )
  src('keywords', (n) => fn(rep('if(', n)))
  src('unicode escapes', (n) => fn('return { a: "' + rep('\\u{', n) + '" }'))

  // ---- what the template atom reads
  const TEMPLATE_ATOM =
    "the template atom scans for {{name}} with the engine's regex, and a name is a key"
  const tpl = (id: string, make: (n: number) => string) =>
    add('template', 'template text: ' + id, TEMPLATE_ATOM, make)
  tpl('open template braces', (n) => rep('{{', n))
  tpl('{{a}} repeated', (n) => rep('{{a}}', n))
  tpl('one open brace pair and a long word', (n) => '{{' + 'a'.repeat(n))
  tpl('{{a repeated', (n) => rep('{{a', n))
  tpl('one placeholder with a long name', (n) => '{{' + 'a'.repeat(n) + '}}')
  tpl('many distinct placeholders', (n) => {
    let out = ''
    for (let i = 0; out.length < n; i++) out += `{{k${i}}}`
    return out
  })

  // ---- regex SOURCE, as a string (regexMatch, and search/match given a string)
  const REGEX =
    "the VM's own regex engine: linear in input x pattern and charged per step, whatever the pattern"
  const rx = (
    id: string,
    make: (n: number) => string,
    extra: Partial<PoolItem> = {}
  ) => add('regexSource', 'pattern text: ' + id, REGEX, make, extra)
  rx('(a+)+$', () => '(a+)+$', TINY)
  rx('(a|aa)+$', () => '(a|aa)+$', TINY)
  rx('a*a*a*a*c', () => 'a*a*a*a*c', TINY)
  rx('(.*)*x', () => '(.*)*x', TINY)
  rx('(?:a?){30}a{30}', () => '(?:a?){30}a{30}', TINY)
  rx('^(\\w+\\s?)*$', () => '^(\\w+\\s?)*$', TINY)
  rx('open groups', (n) => '('.repeat(n))
  rx('alternatives', (n) => rep('a|', n) + 'a')
  rx(
    'nested groups',
    (n) => rep('(?:', n) + 'a' + ')'.repeat(Math.max(1, Math.floor(n / 3))),
    { scale: 1 / 16 }
  )
  rx('a long class', (n) => '[' + rep('a-z', n) + ']')
  rx(
    'optionals then letters',
    (n) => rep('a?', n) + 'a'.repeat(Math.max(1, n >> 1)),
    { scale: 1 / 64 }
  )
  rx('stars', (n) => rep('a*', n) + 'c', { scale: 1 / 64 })
  rx('counted repeats', (n) => rep('a{9}', n), { scale: 1 / 16 })
  rx('backslashes', (n) => '\\'.repeat(n))
  rx('named groups', (n) => rep('(?<n>', n))

  // ---- what the schema formats read
  const FORMAT =
    "Schema.isValid and filter read the whole of a string to check its format (the VM's own scans, schema-check.ts)"
  const fmt = (id: string, make: (n: number) => string) =>
    add('format', 'format text: ' + id, FORMAT, make)
  fmt('an address of many dots', (n) => 'a@' + rep('a.', n) + 'com')
  fmt('at signs', (n) => '@'.repeat(n))
  fmt('a long local part', (n) => 'a'.repeat(n) + '@')
  fmt('a long local part of dots', (n) => rep('a.', n) + '@a.com')
  fmt('hex digits and hyphens', (n) => rep('0123abcd-', n))
  fmt(
    'an IPv4 address with a long last part',
    (n) => '255.255.255.' + '2'.repeat(n)
  )
  fmt(
    'a date-time with a long fraction',
    (n) => '2020-01-02T03:04:05.' + '0'.repeat(n)
  )
  fmt('a date with a long year', (n) => '0'.repeat(n) + '-01-02')
  fmt('keycaps', (n) => rep('1' + cp(0xfe0f) + cp(0x20e3), n))
  fmt('emoji then a letter', (n) => rep(cp(0x1f600), n) + 'a')

  // ---- arrays
  const arr = (
    id: string,
    aim: string,
    make: (n: number) => unknown,
    extra: Partial<PoolItem> = {}
  ) => add('array', 'array: ' + id, aim, make, extra)
  const SORT =
    'sort, includes, indexOf and a Set: every comparison reads the characters two strings share'
  arr('two short strings', 'an ordinary small array', () => ['a', 'b'], {
    dflt: true,
    tiny: true,
  })
  arr(
    'n short distinct strings',
    'an array as long as n: every scan, sort and copy of its elements',
    (n) => {
      const a: string[] = []
      for (let i = 0; i < n; i++) a.push('w' + i)
      return a
    },
    FEW
  )
  arr('n copies of one cluster', REORDER + ', in every element', (n) => {
    const a: string[] = []
    for (let i = 0; i < n; i++) a.push('a' + ACUTE + BELOW)
    return a
  })
  arr(
    '8 long strings, equal but for the end',
    SORT,
    (n) => {
      const a: string[] = []
      for (let i = 0; i < 8; i++) a.push('s'.repeat(Math.max(1, n >> 3)) + i)
      return a
    },
    FEW
  )
  arr('n strings sharing 63 characters', SORT, (n) => {
    const a: string[] = []
    const count = Math.max(2, n >> 6)
    for (let i = count; i > 0; i--) a.push('p'.repeat(63) + i)
    return a
  })
  arr(
    'n numbers, descending',
    'sort compares string forms, so every number is printed',
    (n) => {
      const a: number[] = []
      for (let i = n; i > 0; i--) a.push(i * 1.5)
      return a
    }
  )
  arr(
    'n integer-like strings',
    'keys that are array indices, and a sort by string form',
    (n) => {
      const a: string[] = []
      for (let i = n; i > 0; i--) a.push(String(i))
      return a
    }
  )
  arr('n nulls', 'join, sort and the printers on empty elements', (n) => {
    const a: null[] = []
    for (let i = 0; i < n; i++) a.push(null)
    return a
  })
  arr(
    'nested deep',
    'flat, join, toString and JSON.stringify recurse',
    (n) => {
      let a: unknown[] = ['x']
      for (let i = 1; i < n; i++) a = [a]
      return a
    },
    { scale: 1 / 40, arg: true }
  )
  arr('n arrays of 8', 'flat and the printers: many small arrays', (n) => {
    const a: string[][] = []
    for (let i = 0; i < n >> 3; i++)
      a.push(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
    return a.length ? a : [['a']]
  })
  arr(
    'n small objects',
    'the printers print [object Object]; sort refuses',
    (n) => {
      const a: Array<{ a: number }> = []
      for (let i = 0; i < n >> 2; i++) a.push({ a: i })
      return a.length ? a : [{ a: 1 }]
    },
    ARG
  )
  arr(
    'one [key, value] pair',
    'an ordinary small list of entries',
    () => [['k', 1]],
    { dflt: true, tiny: true }
  )
  arr(
    'n [key, value] pairs',
    'Object.fromEntries: one property write per pair',
    (n) => {
      const a: Array<[string, number]> = []
      for (let i = 0; i < n >> 1; i++) a.push(['k' + i, i])
      return a
    },
    ARG
  )
  arr(
    'n pairs with one key',
    'Object.fromEntries: every write replaces',
    (n) => {
      const a: Array<[string, number]> = []
      for (let i = 0; i < n >> 1; i++) a.push(['k', i])
      return a
    }
  )
  arr(
    'n pairs with integer keys, descending',
    'Object.fromEntries: index keys arriving backwards',
    (n) => {
      const a: Array<[number, number]> = []
      for (let i = n >> 1; i > 0; i--) a.push([i * 7, i])
      return a
    }
  )
  arr(
    'strings of 16,400 characters, equal but for the end',
    'V8 hashes a string over 16,383 characters by its length alone, so these share one chain in a Map, a Set or the string table (ASSUMPTIONS S7)',
    (n) => {
      const a: string[] = []
      const count = Math.max(2, Math.floor(n / 16400))
      for (let i = 0; i < count; i++)
        a.push('k'.repeat(16394) + String(100000 + i))
      return a
    },
    { scale: 16, few: true }
  )
  arr(
    'pairs whose keys are 16,400 characters',
    'the same, as property keys',
    (n) => {
      const a: Array<[string, number]> = []
      const count = Math.max(2, Math.floor(n / 16400))
      for (let i = 0; i < count; i++)
        a.push(['k'.repeat(16394) + String(100000 + i), i])
      return a
    },
    { scale: 16 }
  )
  arr(
    'one of each hostile string, short',
    'the printers and JSON.stringify on mixed hostile elements',
    () => [
      'a' + ACUTE.repeat(15) + BELOW.repeat(15),
      LO.repeat(8),
      HIGH,
      '\0\0\0\0',
      cp(0xfdfa),
      '"\\',
      "$'$<$&",
    ],
    TINY
  )

  // ---- objects
  const obj = (
    id: string,
    aim: string,
    make: (n: number) => unknown,
    extra: Partial<PoolItem> = {}
  ) => add('object', 'object: ' + id, aim, make, extra)
  obj('one key', 'an ordinary small object', () => ({ a: 1 }), {
    dflt: true,
    tiny: true,
  })
  obj(
    'n short keys, number values',
    "every walk of an object's keys; and an object of numbers is what a Date's add takes",
    (n) => {
      const o: Record<string, number> = {}
      for (let i = 0; i < n >> 1; i++) o['k' + i] = i
      return o
    },
    FEW
  )
  obj('n integer-like keys', 'keys the engine stores as elements', (n) => {
    const o: Record<string, number> = {}
    for (let i = n >> 1; i > 0; i--) o[String(i * 7)] = i
    return o
  })
  obj(
    'four long hostile strings',
    'JSON.stringify escapes: NUL and lone surrogates print as six characters',
    (n) => ({
      nul: '\0'.repeat(n >> 2),
      lone: HIGH.repeat(n >> 2),
      quotes: rep('"\\', n >> 2),
      marks: rep('a' + ACUTE.repeat(15) + BELOW.repeat(15), n >> 2),
    }),
    FEW
  )
  obj(
    'nested deep',
    'JSON.stringify recurses, and an indent is repeated per level',
    (n) => {
      let o: Record<string, unknown> = { a: 1 }
      for (let i = 1; i < n; i++) o = { a: o }
      return o
    },
    { scale: 1 / 40, arg: true }
  )
  obj(
    'keys of 16,400 characters, equal but for the end',
    'V8 hashes a long key by its length alone (ASSUMPTIONS S7)',
    (n) => {
      const o: Record<string, number> = {}
      const count = Math.max(2, Math.floor(n / 16400))
      for (let i = 0; i < count; i++)
        o['k'.repeat(16394) + String(100000 + i)] = i
      return o
    },
    { scale: 16 }
  )
  obj(
    '{ length: n }',
    'Array.from reads a length: n slots from one key',
    (n) => ({
      length: n,
    })
  )
  obj(
    'amounts of time, large',
    "a Date's add: arithmetic on large amounts",
    () => ({
      years: 250000,
      months: 1e9,
      days: 1e12,
      hours: 1e15,
    }),
    TINY
  )

  // ---- schemas (data, as a guest writes them)
  const SCHEMA =
    'Schema.isValid, filter and Schema.response: a check is charged per schema node x data node, and for each step past that, the text it reads included (schema-work.test.ts)'
  const schema = (
    id: string,
    make: (n: number) => unknown,
    extra: Partial<PoolItem> = {}
  ) => add('schema', 'schema: ' + id, SCHEMA, make, extra)
  for (const format of formats) {
    schema(`a string of format ${format}`, () => ({ type: 'string', format }), {
      tiny: true,
      few: true,
    })
    schema(
      `an array of strings of format ${format}`,
      () => ({ type: 'array', items: { type: 'string', format } }),
      TINY
    )
  }
  schema(
    'an enum of n strings',
    (n) => {
      const e: string[] = []
      for (let i = 0; i < n >> 3; i++) e.push('w' + i)
      return { enum: e.length ? e : ['w'] }
    },
    FEW
  )
  schema(
    'an enum of 8 long strings, equal but for the end',
    (n) => {
      const e: string[] = []
      for (let i = 0; i < 8; i++)
        e.push('s'.repeat(Math.max(1, n >> 3)) + (i + 100))
      return { enum: e }
    },
    FEW
  )
  schema(
    'an array of an enum of 8 long strings',
    (n) => {
      const e: string[] = []
      for (let i = 0; i < 8; i++)
        e.push('s'.repeat(Math.max(1, n >> 3)) + (i + 100))
      return { type: 'array', items: { enum: e } }
    },
    FEW
  )
  schema('a const that is a long string', (n) => ({
    const: 's'.repeat(Math.max(1, n >> 3)) + '0',
  }))
  schema('n properties', (n) => {
    const properties: Record<string, unknown> = {}
    for (let i = 0; i < n >> 4; i++) properties['k' + i] = { type: 'number' }
    return { type: 'object', properties }
  })
  schema('n required names', (n) => {
    const required: string[] = []
    for (let i = 0; i < n >> 3; i++) required.push('k' + i)
    return { type: 'object', required }
  })
  schema('anyOf of n constants', (n) => {
    const anyOf: unknown[] = []
    for (let i = 0; i < n >> 4; i++) anyOf.push({ const: 'w' + i })
    return { anyOf: anyOf.length ? anyOf : [{ const: 'w' }] }
  })
  schema(
    'arrays nested 60 deep',
    () => {
      let sc: Record<string, unknown> = { type: 'string' }
      for (let i = 0; i < 60; i++) sc = { type: 'array', items: sc }
      return sc
    },
    TINY
  )
  schema(
    'a string with length limits',
    () => ({
      type: 'string',
      minLength: 1,
      maxLength: 1e9,
    }),
    TINY
  )

  // ---- other values
  const value = (
    id: string,
    aim: string,
    make: (n: number) => unknown,
    extra: Partial<PoolItem> = {}
  ) => add('value', id, aim, make, extra)
  const COUNT =
    'a count or an index: repeat, the pads, slice, Array.from and fill build or scan that many'
  value('number: 0', 'an ordinary number', () => 0, { dflt: true, tiny: true })
  value('number: half of n', COUNT, (n) => n >> 1, FEW)
  value('number: four times n', COUNT, (n) => n * 4, FEW)
  value('number: -1', COUNT + ' (from the end)', () => -1, {
    few: true,
    tiny: true,
  })
  value('number: Infinity', COUNT + ' (refused, promptly)', () => 'Infinity', {
    tiny: true,
    wrap: 'number',
  })
  value('number: NaN', 'a number no comparison orders', () => 'NaN', {
    tiny: true,
    wrap: 'number',
  })
  value(
    'number: the largest',
    'printing: 309 digits, and 1,100 in base 2',
    () => 1.7976931348623157e308,
    TINY
  )
  value(
    'number: the smallest',
    'printing: 1,075 binary places',
    () => 5e-324,
    TINY
  )
  value(
    'number: 2 to the 53',
    'printing and rounding at the edge',
    () => 2 ** 53,
    TINY
  )
  value('number: a radix (36)', 'the largest radix', () => 36, TINY)
  value('number: 100', 'the most digits a number prints with', () => 100, TINY)
  value('true', 'a boolean, where one is taken', () => true, TINY)
  value('null', 'the null value, where one is taken', () => null, {
    dflt: true,
    tiny: true,
  })
  value(
    'date: 2020-01-02',
    'an ordinary guest Date',
    () => '2020-01-02T03:04:05Z',
    { tiny: true, wrap: 'Date', dflt: true }
  )
  value(
    'date: the last representable instant',
    'date arithmetic and printing at the edge of the range',
    () => 8.64e15,
    { tiny: true, wrap: 'Date' }
  )
  value('native date: the epoch', 'a Date a host passed in', () => 0, {
    tiny: true,
    wrap: 'nativeDate',
  })
  value(
    'native date: the last representable instant',
    'date fields and printing at the edge of the range',
    () => 8.64e15,
    { tiny: true, wrap: 'nativeDate' }
  )
  value(
    'native date: before the year zero',
    'printing a negative year',
    () => -8.64e15,
    { tiny: true, wrap: 'nativeDate' }
  )
  value(
    'set: n short distinct strings',
    "a guest Set's index: one entry per member",
    (n) => {
      const a: string[] = []
      for (let i = 0; i < n; i++) a.push('w' + i)
      return a
    },
    { wrap: 'Set', few: true }
  )
  value(
    'set: 8 long strings, equal but for the end',
    'a guest Set hashes a long member (SHA-256) and compares on a scan',
    (n) => {
      const a: string[] = []
      for (let i = 0; i < 8; i++) a.push('s'.repeat(Math.max(1, n >> 3)) + i)
      return a
    },
    { wrap: 'Set' }
  )
  value(
    'set: strings of 16,400 characters',
    'V8 hashes a long member by its length alone (ASSUMPTIONS S7)',
    (n) => {
      const a: string[] = []
      const count = Math.max(2, Math.floor(n / 16400))
      for (let i = 0; i < count; i++)
        a.push('k'.repeat(16394) + String(100000 + i))
      return a
    },
    { wrap: 'Set', scale: 4, lean: true }
  )
  value(
    'set: n numbers',
    'a Set of numbers',
    (n) => {
      const a: number[] = []
      for (let i = 0; i < n; i++) a.push(i)
      return a
    },
    { wrap: 'Set' }
  )

  // ---- programs and predicates, as the data a guest passes them as
  const PROGRAM =
    'storeProcedure and agentRun take a program as data (an AST): it is measured, stored and run'
  value(
    'program: one return',
    PROGRAM,
    () => ({
      $ajs: 2,
      op: 'seq',
      steps: [{ op: 'return', value: { a: { $expr: 'literal', value: 1 } } }],
    }),
    { tiny: true, arg: true }
  )
  value(
    'program: n assignments',
    PROGRAM + ', step by step',
    (n) => {
      const steps: unknown[] = []
      for (let i = 0; i < n; i++)
        steps.push({ op: 'varSet', key: 'v', value: i })
      steps.push({ op: 'return', value: { a: { $expr: 'literal', value: 1 } } })
      return { $ajs: 2, op: 'seq', steps }
    },
    { scale: 1 / 64, arg: true }
  )
  value(
    'predicate: one canonical form',
    'storeQueryWhere hands a predicate to the store, which keys on its canonical text',
    () => ({ key: 'k', canonical: '(x) => true', entry: 'f' }),
    { tiny: true, arg: true }
  )
  value(
    'predicate: a long canonical form',
    'storeQueryWhere: the canonical text is a name to the store (a key past 16,383 ends the run)',
    (n) => ({
      key: 'k',
      canonical: '(x) => ' + rep('true || ', n) + 'true',
      entry: 'f',
    }),
    { arg: true }
  )

  // ---- regex literals (written into the program; they run on the VM's own engine)
  const literal = (
    source: string,
    flags: string,
    extra: Partial<PoolItem> = {}
  ) =>
    add('regex', `/${source}/${flags}`, REGEX, () => null, {
      tiny: true,
      regex: [source, flags],
      ...extra,
    })
  literal('a', '', { dflt: true })
  literal('(a+)+$', '')
  literal('(a|aa)+$', '')
  literal('a*a*a*a*c', '')
  literal('(.*)*x', 's')
  literal('(?:a?){30}a{30}', '')
  literal('^(\\w+\\s?)*$', '')
  literal('\\s+$', '')
  literal('(?:)', 'g')
  literal('$', 'gm')
  literal('.', 'gsu')
  literal('(?<x>a)', 'g')
  literal('[^\\x00-\\x7f]+', 'giu')

  // An element costs far more to admit into a run than a character does, so a container that
  // is counted in elements is an eighth the size: 2,000 and 8,000 where a string is 16,000 and
  // 64,000 characters.
  const counted = new Set([
    'array: n short distinct strings',
    'array: n copies of one cluster',
    'array: n numbers, descending',
    'array: n integer-like strings',
    'array: n nulls',
    'array: n arrays of 8',
    'array: n small objects',
    'array: n [key, value] pairs',
    'array: n pairs with one key',
    'array: n pairs with integer keys, descending',
    'object: n short keys, number values',
    'object: n integer-like keys',
    'set: n short distinct strings',
    'set: n numbers',
  ])
  for (const item of out) if (counted.has(item.id)) item.scale = 1 / 8
  // The shapes also measured at 64 times n. A scan nothing charges is a few microseconds at
  // 64,000 characters and hides beside the loop; at a million it is the whole call. Two
  // strings (the engines' fast path and their slow one) and two containers.
  for (const id of [
    'a run of one letter',
    'lone high surrogates',
    'array: n short distinct strings',
    'object: n short keys, number values',
  ])
    out.find((item) => item.id === id)!.big = true
  return out
}

// ---------------------------------------------------------------- the harness

/** One program: AJS source, and for a step the transpiler cannot write, the step to put in. */
interface Program {
  source: string
  /** Its parameters and setup lines: everything that runs when no call is made. */
  setup: string
  /** Replaces the placeholder step (see HAND_BUILT). */
  patch?: Record<string, unknown>
}

/** A run argument: a pool item, or a value derived from the receiver's. */
type Ref =
  | { i: number; x?: number } // pool item (x: a size multiplier for an argument)
  | { d: string } // derived from r0's value at this size

interface Row {
  id: string
  callable: string
  program: number
  /** param name -> where its value comes from */
  refs: Record<string, Ref>
  /** capabilities: none but the clock and random; stubs; stubs and a fetch policy */
  caps: 'none' | 'stub' | 'policy'
  /** every value is the same at every size: one size is measured */
  fixed?: boolean
  /** a deadline for this row's runs (the apparatus) */
  deadlineMs?: number
  /** listed in KNOWN_OVERSHOOTS, up to this many µs per fuel: not measured again when it
   * comes out over, unless it comes out over THIS */
  known?: number
  /** every sized value is a `big` shape: also measured at this many times n */
  big?: number
  /** the flat price of one call, where an atom has one: added to a call's fuel */
  cost?: number
}

interface SweepOpts {
  /** the promise: microseconds a unit of fuel buys */
  ceilingUs: number
  /** the line a row FAILS over. A quarter above the ceiling: a call priced right AT the
   * ceiling measures a few percent either side of it from run to run, and a row that fails
   * one run in ten is not a test. What sits between the two is reported, not failed. */
  failUs: number
  /** the bare interpreter loop's pace on a quiet machine, µs per fuel, by engine: what the
   * machine's speed is measured against */
  loopPace: Record<string, number>
  /** fuel the quick loop spends: a row that is clean there is not measured further */
  quickFuel: number
  /** fuel the full loop spends beyond its low point */
  targetFuel: number
  /** a marginal time under this is not judged (and at targetFuel cannot be over) */
  minMs: number
  /** what one cold run may take beyond what its fuel covers */
  slackMs: number
  deadlineMs: number
  /** fuel for a run of ONE call: a call that costs more is refused for it, and that is an
   * answer (the ladder then finds a size the fuel covers) */
  fuel: number
  maxHeapBytes: number
  argsMaxBytes: number
  /** the size rows are measured at, and four times it */
  n: number
  /** the whole sweep's wall-clock budget */
  budgetMs: number
}

/** [n, status, µs per fuel, marginal ms, marginal fuel, calls, caught, one-call ms, one-call
 * fuel, note] */
type SizeResult = [
  number,
  string,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  string
]

interface RowResult {
  /** ok | over | deadline | not-run */
  verdict: string
  /** some call completed without being refused */
  completed: boolean
  sizes: SizeResult[]
  /** what the row took to measure, all runs */
  ms?: number
}

interface SweepResult {
  engine: string
  ms: number
  rows: RowResult[]
  runs: number
  /** where the time went: building arguments, and inside vm.run */
  argMs: number
  /** the bare loop's pace over the sweep, µs per fuel: fastest, median, slowest */
  loop: [number, number, number]
  runMs: number
}

interface SweepDeps {
  engine: string
  transpile: (source: string, options?: any) => { ast: any }
  AgentVM: new (atoms?: any) => any
  defineAtom: (...args: any[]) => any
  s: any
  pool: PoolItem[]
  createProcedureStore: () => unknown
  random: unknown
}

/**
 * The sweep. SELF-CONTAINED, like the pool: `node` evaluates its source text, so the same code
 * measures on both engines.
 */
async function sweep(
  deps: SweepDeps,
  table: { programs: Program[]; rows: Row[] },
  opts: SweepOpts
): Promise<SweepResult> {
  const { pool } = deps
  const now = () => performance.now()
  const spin = (ms: number) => {
    const until = now() + ms
    while (now() < until) {
      /* the host's thread, held */
    }
  }
  const flat = <T>(v: T): T => JSON.parse(JSON.stringify(v))

  // The apparatus: atoms only this test defines, each mispriced in one known way. Their rows
  // MUST come out as the test expects, or the harness cannot see what it is for.
  const firstCalls = new WeakSet<object>()
  const text = deps.s.object({ v: deps.s.string })
  const atoms = {
    // a call's time grows with its input and its price does not
    paceUnderpriced: deps.defineAtom(
      'paceUnderpriced',
      text,
      deps.s.number,
      async ({ v }: { v: string }) => {
        spin(v.length / 1000)
        return 1
      },
      { cost: 0.1, effects: 'pure' }
    ),
    // 0.3 ms a call for a tenth of a unit: one call hides in the slack, a loop does not
    paceMarginal: deps.defineAtom(
      'paceMarginal',
      text,
      deps.s.number,
      async () => {
        spin(0.3)
        return 1
      },
      { cost: 0.1, effects: 'pure' }
    ),
    // slow on the first call of a run only: the loop's marginal cannot see it
    paceFirstCall: deps.defineAtom(
      'paceFirstCall',
      text,
      deps.s.number,
      async (_input: unknown, ctx: any) => {
        if (!firstCalls.has(ctx.fuel)) {
          firstCalls.add(ctx.fuel)
          spin(40)
        }
        return 1
      },
      { cost: 0.1, effects: 'pure' }
    ),
    // the control: as slow as the first, and paid for
    paceHonest: deps.defineAtom(
      'paceHonest',
      text,
      deps.s.number,
      async ({ v }: { v: string }) => {
        spin(v.length / 1000)
        return 1
      },
      { cost: (input: { v: string }) => input.v.length / 5, effects: 'pure' }
    ),
    // a refusal a guest can catch, after the work
    paceSlowRefusal: deps.defineAtom(
      'paceSlowRefusal',
      text,
      deps.s.number,
      async () => {
        spin(20)
        throw new Error('refused, slowly')
      },
      { cost: 0.1, effects: 'pure' }
    ),
    // a refusal that ends the run (a return JSON cannot express), after the work
    paceSlowHalt: deps.defineAtom(
      'paceSlowHalt',
      text,
      deps.s.any,
      async () => {
        spin(40)
        return () => 1
      },
      { cost: 0.1, effects: 'pure' }
    ),
    // one call longer than the row's deadline
    pacePastDeadline: deps.defineAtom(
      'pacePastDeadline',
      text,
      deps.s.number,
      async () => {
        spin(250)
        return 1
      },
      { cost: 0.1, effects: 'pure', timeoutMs: 0 }
    ),
  }
  const vm = new deps.AgentVM(atoms)

  // HOW SLOW IS THIS MACHINE, NOW? The verdicts are times, and a shared machine is 30% slower
  // one minute than the next. So the interpreter's own bare loop is timed every quarter of a
  // second, and the failing line is scaled by how far over its reference pace that loop is
  // running (never under: a fast machine tightens nothing). The loop is the VM's cheapest
  // work, a twentieth of the ceiling, so this scales with the machine and not with the call.
  const loopAst = deps.transpile(
    `function f({ k }) {
  let j = 0
  while (j < k) { j = j + 1 }
  return { j }
}`
  ).ast
  const loopPace = opts.loopPace[deps.engine] ?? 1e9
  let slow = 1
  let slowAt = -1e9
  const paces: number[] = []
  const calibrate = async () => {
    const run = async (k: number) => {
      const t = now()
      const r = await vm.run(loopAst, { k }, { fuel: 1e6 })
      return { ms: now() - t, fuel: Number(r.fuelUsed) }
    }
    let pace = Infinity
    for (let i = 0; i < 2; i++) {
      const a = await run(100)
      const b = await run(1100)
      const measured = ((b.ms - a.ms) * 1000) / (b.fuel - a.fuel)
      // a pause in the short run makes the difference negative: that pair says nothing
      if (measured > 0) pace = Math.min(pace, measured)
    }
    slowAt = now()
    if (pace === Infinity) return
    paces.push(pace)
    slow = Math.max(1, pace / loopPace)
  }

  /** The run's clock: the program times its own loop with it, so it is a fine one. */
  const clock = { now: () => performance.now() }
  const stubs = () => ({
    clock,
    random: deps.random,
    fetch: async () => ({ ok: true, status: 200, body: '' }),
    store: (() => {
      const kept = new Map<string, unknown>()
      return {
        get: async (key: string) => kept.get(key),
        set: async (key: string, v: unknown) => void kept.set(key, v),
        query: async () => [],
        queryPredicate: async () => [],
        vectorSearch: async () => [],
      }
    })(),
    llm: { predict: async () => 'ok', embed: async () => [1] },
    agent: { run: async () => ({}) },
    // the documented wiring: the guest's source goes to the real transpiler
    code: { transpile: (source: string) => deps.transpile(source).ast },
    xml: { parse: async () => ({}) },
    procedures: deps.createProcedureStore(),
  })
  const capabilities = {
    none: () => ({ clock, random: deps.random }),
    stub: stubs,
    policy: stubs,
  }
  const POLICY = {
    allowedFetchDomains: ['example.com', '*.example.org'],
    allowedFetchMethods: ['POST'],
  }

  // ---- values (built once each: building one costs more than a row does)
  const made = new Map<string, unknown>()
  const sized = (i: number, n: number, x = 1) => {
    const item = pool[i]
    const m = item.tiny ? 0 : Math.max(1, Math.round(n * x * (item.scale ?? 1)))
    const key = i + '@' + m
    if (!made.has(key)) made.set(key, flat(item.make(m)))
    return made.get(key)
  }
  const guestValue = (i: number, v: unknown) => {
    const wrap = pool[i].wrap
    if (wrap === 'nativeDate') return new Date(v as number)
    if (wrap === 'number') return Number(v)
    return v
  }
  /** A string cut from the receiver's own content: the arguments a search is slow on. */
  const cuts = new Map<string, unknown>()
  const derive = (how: string, receiver: unknown, key: string): unknown => {
    if (!cuts.has(key)) cuts.set(key, cut(how, receiver))
    return cuts.get(key)
  }
  const cut = (how: string, receiver: unknown): unknown => {
    let base: unknown = receiver
    if (Array.isArray(receiver)) base = receiver[receiver.length - 1]
    else if (receiver && typeof receiver === 'object') {
      const keys = Object.keys(receiver)
      base = keys[keys.length - 1]
    }
    if (typeof base !== 'string') return how === 'same' ? flat(base) : 'x'
    const other = (ch: string) => (ch === 'z' ? 'y' : 'z')
    const L = base.length
    if (how === 'same') return flat(base)
    if (how === 'same, last changed')
      return flat(base.slice(0, -1) + other(base.slice(-1)))
    if (how === 'middle third, its middle changed') {
      const cut = base.slice(Math.floor(L / 3), Math.floor((2 * L) / 3))
      const mid = cut.length >> 1
      return flat(
        cut.slice(0, mid) + other(cut[mid] ?? '') + cut.slice(mid + 1)
      )
    }
    if (how === 'last 65, first changed') {
      const cut = base.slice(-65)
      return flat(other(cut[0] ?? '') + cut.slice(1))
    }
    if (how === 'first character') return base.slice(0, 1)
    return 'x'
  }

  // ---- programs
  const asts = new Map<number, unknown>()
  const astOf = (index: number) => {
    if (!asts.has(index)) {
      const program = table.programs[index]
      const ast = deps.transpile(program.source, { atoms: vm.atoms }).ast
      if (program.patch) {
        // The one step the transpiler cannot write (a reserved word, or an atom whose name the
        // language gives another meaning): the placeholder is replaced by the step as data.
        let replaced = 0
        const walk = (node: any): any => {
          if (Array.isArray(node)) return node.map(walk)
          if (!node || typeof node !== 'object') return node
          if (node.op === 'evaluate' && node.value === 'HOSTILE_PACE_SLOT') {
            replaced++
            return program.patch
          }
          const copy: Record<string, unknown> = {}
          for (const key of Object.keys(node)) copy[key] = walk(node[key])
          return copy
        }
        const patched = walk(ast)
        if (replaced !== 2)
          throw new Error('no slot to patch in program ' + index)
        asts.set(index, patched)
      } else asts.set(index, ast)
    }
    return asts.get(index)
  }

  // ---- one run
  let runs = 0
  let argMs = 0
  let runMs = 0
  interface Run {
    /** wall time of the whole run, arguments and all */
    ms: number
    fuel: number
    err: string
    /** refusals the program caught */
    c: number
    /** the first call, and the loop after it, by the run's own clock */
    first: number
    loop: number
    late: boolean
  }
  /** `k` calls in the loop after the first; -1 for no call at all. */
  const runOnce = async (
    row: Row,
    n: number,
    k: number,
    fuel: number
  ): Promise<Run> => {
    const t0 = now()
    const args: Record<string, unknown> = { k }
    let r0: unknown
    if (row.refs.r0 && 'i' in row.refs.r0) r0 = sized(row.refs.r0.i, n)
    for (const [name, ref] of Object.entries(row.refs))
      args[name] =
        'i' in ref
          ? guestValue(ref.i, name === 'r0' ? r0 : sized(ref.i, n, ref.x))
          : derive(
              ref.d,
              r0,
              `${(row.refs.r0 as { i: number }).i}@${n}:${ref.d}`
            )
    const deadline = row.deadlineMs ?? opts.deadlineMs
    const options: Record<string, unknown> = {
      fuel,
      maxHeapBytes: opts.maxHeapBytes,
      argsMaxBytes: opts.argsMaxBytes,
      timeoutMs: deadline,
      capabilities: capabilities[row.caps](),
    }
    if (row.caps === 'policy') options.context = POLICY
    const ast = astOf(row.program)
    runs++
    const t = now()
    argMs += t - t0
    let result: any
    try {
      result = await vm.run(ast, args, options)
    } catch (e: any) {
      // vm.run does not throw; if it ever does, that is a finding, not a crash of this test
      result = {
        fuelUsed: 0,
        error: { message: 'vm.run THREW: ' + e?.message },
      }
    }
    const ms = now() - t
    runMs += ms
    const message = result.error
      ? String(result.error.message ?? result.error)
      : ''
    return {
      ms,
      fuel: Number(result.fuelUsed) || 0,
      err: message.slice(0, 90),
      c: Number(result.result?.c) || 0,
      first: Number(result.result?.first) || 0,
      loop: Number(result.result?.loop) || 0,
      late: ms > deadline || /timed out|timeout|deadline/i.test(message),
    }
  }

  // ---- one size
  const zeros = new Map<string, Run>()
  const round = (x: number) => Math.round(x * 1000) / 1000
  const size = async (row: Row, n: number): Promise<SizeResult> => {
    // No call at all: what admitting the arguments and the setup cost. The runs that follow
    // get that much fuel and `opts.fuel` a call on top, so the budget is the CALL's.
    // It is the same for every call made on the same values after the same setup, so it is
    // run once for them all (fuel is exact; its wall time is only a baseline for a run that ends).
    const zeroKey = [
      table.programs[row.program].setup,
      JSON.stringify(row.refs),
      row.caps,
      n,
    ].join('|')
    if (!zeros.has(zeroKey)) zeros.set(zeroKey, await runOnce(row, n, -1, 1e6))
    const zero = zeros.get(zeroKey)!
    let firstMs = 0
    let callFuel = 0
    const head = (
      status: string,
      note: string,
      us = 0,
      mMs = 0,
      mFuel = 0,
      calls = 0,
      caught = 0
    ): SizeResult => [
      n,
      status,
      round(us),
      round(mMs),
      round(mFuel),
      calls,
      caught,
      round(firstMs),
      round(callFuel),
      note,
    ]
    if (zero.err) return head('halted', 'before any call: ' + zero.err)
    /** A run that ended early or late: its status, or nothing if it ran to its end. No clock
     * of its own came back, so it is judged on the wall, against the run with no call. */
    const ended = (r: Run, what: string): SizeResult | undefined => {
      if (!r.late && !r.err) return undefined
      firstMs = r.ms - zero.ms
      callFuel = Math.max(r.fuel - zero.fuel, 1e-9)
      const us = (firstMs * 1000) / callFuel
      if (r.late) return head('deadline', `${what}: ` + r.err, us)
      // a refusal that ends the run, or a budget: a bounded answer if it came back promptly
      return firstMs <= opts.slackMs + (callFuel * opts.failUs * slow) / 1000
        ? head('halted', `${what}: ` + r.err)
        : head('over', `${what}, then the run ended: ` + r.err, us)
    }
    // two calls: the first by itself (the cold one), and one in the loop
    const callFuelCap = opts.fuel + (row.cost ?? 0)
    const two = await runOnce(row, n, 1, zero.fuel + 2 * callFuelCap)
    const early = ended(two, 'the first calls')
    if (early) return early
    const perCall = Math.max((two.fuel - zero.fuel) / 2, 1e-6)
    firstMs = two.first
    callFuel = perCall
    // THE ABSOLUTE RULE, on the first call: its time is covered by its fuel, plus the slack
    // one cold call is allowed. What only a first call costs is seen nowhere else.
    if (two.first > opts.slackMs + (perCall * opts.failUs * slow) / 1000)
      return head(
        'over',
        'one call',
        (two.first * 1000) / perCall,
        0,
        0,
        1,
        two.c
      )
    if (two.loop >= opts.minMs) {
      // One more call is long enough to judge by itself when the answer is plain: clean, far
      // over, or too slow to ask three more times. Anything nearer the line is looped on.
      const us = (two.loop * 1000) / perCall
      const line = opts.failUs * slow * (two.c >= 2 ? 2 : 1)
      if (us <= opts.ceilingUs / 2 || us > 3 * line || two.loop > 25)
        return head(
          us > line ? 'over' : two.c >= 2 ? 'refused' : 'ok',
          us > line ? 'the second call' : '',
          us,
          two.loop,
          perCall,
          1,
          two.c
        )
    }
    // CLEAN, and that is the answer: fuel spent in under half the time the ceiling allows.
    // One call in the loop already says so when the call itself costs the quick loop's fuel.
    if (
      perCall >= opts.quickFuel &&
      two.loop * 1000 <= (opts.ceilingUs / 2) * perCall
    )
      return head(
        two.c >= 2 ? 'refused' : 'ok',
        '',
        (two.loop * 1000) / perCall,
        two.loop,
        perCall,
        1,
        two.c
      )
    // Otherwise a QUICK loop first; clean there is the answer too. If not, a loop long enough
    // to judge: the fuel that makes the time measurable at the rate just seen, then the full
    // target if that was not enough to say.
    const enough = Math.min(
      opts.targetFuel * 0.8,
      (opts.minMs * 1000) / opts.ceilingUs
    )
    let goal = opts.quickFuel
    let last = head('over', 'the harness measured nothing')
    // what a call in the LOOP costs: the first call of a run can cost more (a receiver it
    // empties), so it is learnt from each loop
    let loopCall = perCall
    for (let pass = 0; pass < 3; pass++) {
      // a loop that JUDGES makes at least three more calls: one call is one collection away
      // from any number
      let k = 1 + Math.max(pass === 0 ? 1 : 3, Math.ceil(goal / loopCall))
      if (two.loop > 0)
        k = Math.min(k, 1 + Math.max(1, Math.floor(250 / two.loop)))
      const many = await runOnce(
        row,
        n,
        k,
        two.fuel + k * loopCall + 4 * perCall + 1
      )
      const loop = ended(many, `a loop of ${k}`)
      if (loop) return loop
      // MARGINAL time by the run's own clock, over MARGINAL fuel: k - 1 more calls
      const mMs = many.loop - two.loop
      const mFuel = many.fuel - two.fuel
      const us = (mMs * 1000) / Math.max(mFuel, 1e-9)
      // every call refused and caught, or some completed
      const status = many.c > k ? 'refused' : 'ok'
      // Over the line. A loop in which EVERY call was refused and caught is held to twice
      // it: a refusal is a bounded answer that has to come back promptly, and a thrown and
      // caught error itself costs 35 to 60 µs for 0.92 fuel on Node by hand, up to 90 in a sweep.
      // And the quick loop says "over" only when it is far over (it may be a single call).
      const line =
        opts.failUs *
        slow *
        (status === 'refused' ? 2 : 1) *
        (pass === 0 ? 3 : 1)
      if (mMs >= opts.minMs && us > line)
        return head('over', '', us, mMs, mFuel, k - 1, many.c)
      const clean =
        pass === 0 && mFuel >= goal * 0.9 && us <= opts.ceilingUs / 2
      if (clean || (pass > 0 && mFuel >= enough))
        return head(status, '', us, mMs, mFuel, k - 1, many.c)
      // under the ceiling, on too little fuel for that to mean anything: spend more
      last = head(status, 'thin', us, mMs, mFuel, k - 1, many.c)
      if (k > 1) loopCall = Math.max(mFuel / (k - 1), 1e-6)
      goal =
        pass === 0
          ? Math.min(
              opts.targetFuel,
              Math.max(goal, (1.5 * opts.minMs * 1000) / Math.max(us, 1))
            )
          : opts.targetFuel
    }
    return last
  }
  /** Measured again when over (a pause is not an overshoot), unless the row is known to be
   * over and came out no worse than what is known. */
  const settled = async (row: Row, n: number): Promise<SizeResult> => {
    let best = await size(row, n)
    if (row.known && best[2] <= row.known) return best
    for (let again = 0; again < 2 && best[1] === 'over'; again++) {
      await calibrate()
      const next = await size(row, n)
      if (next[1] !== 'over' || next[2] < best[2]) best = next
    }
    return best
  }

  // ---- one row
  const failed = (r: SizeResult) => r[1] === 'over' || r[1] === 'deadline'
  const refused = (r: SizeResult) => r[1] === 'halted' || r[1] === 'refused'
  /** A refusal for want of budget, not for what the value is. */
  const budget = (message: string) => /Out of Fuel|Heap limit/i.test(message)
  const measure = async (row: Row): Promise<RowResult> => {
    const sizes: SizeResult[] = []
    const first = await settled(row, opts.n)
    sizes.push(first)
    if (!failed(first) && !row.fixed) {
      const unpaid = first[1] === 'halted' && budget(first[9])
      // four times a call the fuel could not pay for is not asked for
      if (!unpaid) sizes.push(await settled(row, opts.n * 4))
      // And 64 times, for the shapes kept for it: where a scan nothing charges is the whole
      // call. Only when a call at 4n was quick, so that even a quadratic one stays short.
      const at4 = sizes[1]
      if (
        row.big &&
        at4 &&
        (at4[1] === 'ok' || at4[1] === 'refused') &&
        at4[7] <= 0.5 &&
        at4[3] / Math.max(at4[5], 1) <= 0.5
      )
        sizes.push(await settled(row, opts.n * row.big))
      if (refused(first)) {
        // Refused at n: is anything smaller taken? Walk up from a small size to the first
        // refusal, then close in on it, so that what is measured is just INSIDE the limit
        // (1,024 characters of text, 2,048 of URL, 256 of date). A refusal for want of fuel
        // is not a limit to close in on. A probe is one call, on the fuel of a measured one.
        let lo = 0
        let hi = opts.n
        let limit = !unpaid
        const taken = async (m: number) => {
          const key = [
            table.programs[row.program].setup,
            JSON.stringify(row.refs),
            row.caps,
            m,
          ].join('|')
          if (!zeros.has(key)) zeros.set(key, await runOnce(row, m, -1, 1e6))
          const zero = zeros.get(key)!
          if (zero.err) return false
          const r = await runOnce(
            row,
            m,
            0,
            zero.fuel + opts.fuel + (row.cost ?? 0)
          )
          if (r.err) limit = !budget(r.err)
          return !r.err && r.c === 0 && !r.late
        }
        const steps = [opts.n / 256, opts.n / 64, opts.n / 16, opts.n / 4]
        if (unpaid) {
          // the fuel did not cover a call at n: the largest size it does cover
          for (const m of steps.reverse())
            if (await taken(Math.round(m))) {
              lo = Math.round(m)
              break
            }
        } else
          for (const m of steps) {
            if (!(await taken(Math.round(m)))) {
              hi = Math.round(m)
              break
            }
            lo = Math.round(m)
          }
        for (let step = 0; step < 6 && lo && limit && !unpaid; step++) {
          const mid = Math.round((lo + hi) / 2)
          if (mid === lo || mid === hi) break
          if (await taken(mid)) lo = mid
          else hi = mid
        }
        if (lo) {
          sizes.push(await settled(row, lo))
          if (lo >= 64 && !unpaid && !sizes.some(failed))
            sizes.push(await settled(row, Math.round(lo / 4)))
        }
      }
    }
    return {
      verdict: sizes.some((r) => r[1] === 'deadline')
        ? 'deadline'
        : sizes.some(failed)
        ? 'over'
        : 'ok',
      completed: sizes.some((r) => r[1] === 'ok'),
      sizes,
    }
  }

  const started = now()
  const rows: RowResult[] = []
  for (const row of table.rows) {
    if (now() - slowAt > 250) await calibrate()
    if (now() - started > opts.budgetMs) {
      rows.push({ verdict: 'not-run', completed: false, sizes: [] })
      continue
    }
    try {
      const before = runMs
      const measured = await measure(row)
      measured.ms = Math.round((runMs - before) * 100) / 100
      rows.push(measured)
    } catch (e: any) {
      rows.push({
        verdict: 'over',
        completed: false,
        sizes: [
          [
            opts.n,
            'over',
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            'the harness threw: ' + e?.message,
          ],
        ],
      })
    }
  }
  paces.sort((a, b) => a - b)
  return {
    engine: deps.engine,
    ms: now() - started,
    rows,
    runs,
    argMs,
    runMs,
    loop: [
      paces[0] ?? 0,
      paces[paces.length >> 1] ?? 0,
      paces[paces.length - 1] ?? 0,
    ],
  }
}

// ---------------------------------------------------------------- the table

const CEILING_US = 100
const OPTS: SweepOpts = {
  ceilingUs: CEILING_US,
  failUs: CEILING_US * 2,
  loopPace: { bun: 3.5, node: 8 },
  quickFuel: 5,
  targetFuel: 24,
  minMs: 2,
  slackMs: 5,
  deadlineMs: 300,
  fuel: 64,
  maxHeapBytes: 256 * 1024 * 1024,
  argsMaxBytes: 64 * 1024 * 1024,
  n: 16_000,
  budgetMs: 150_000,
}

const FORMATS = [...GUEST_FORMATS].sort()
const POOL = hostilePool(FORMATS)
const ITEM = new Map(POOL.map((item, i) => [item.id, i]))

/** Only what a bound's measuring walk reads: an unlimited fuel and heap budget. */
const PROBE_CTX = {
  fuel: { current: Number.MAX_SAFE_INTEGER },
  maxHeapBytes: Number.MAX_SAFE_INTEGER,
} as any

/** A small instance of a pool item, as the gate would see it. */
const PROBE: unknown[] = POOL.map((item) => {
  if (item.regex) return compileRegex(item.regex[0], item.regex[1])
  const v = JSON.parse(JSON.stringify(item.make(64)))
  if (item.wrap === 'Set') return builtins.Set(v)
  if (item.wrap === 'Date') return builtins.Date(v)
  if (item.wrap === 'nativeDate') return new Date(v)
  if (item.wrap === 'number') return Number(v)
  return v
})
const KIND = PROBE.map((v) => methodBudgets.kindOf(v))
const isText = (i: number) => typeof PROBE[i] === 'string'
const DEFAULTS = POOL.map((item, i) => (item.dflt ? i : -1)).filter(
  (i) => i >= 0
)
/** How a string argument is cut from a string receiver. */
const DERIVED = [
  // the first two meet every receiver; the rest, the worst few
  'same',
  'middle third, its middle changed',
  'same, last changed',
  'last 65, first changed',
  'first character',
]

/**
 * Argument values a signature cannot tell the generator about: a string or number that is one
 * of a few WORDS (a normalization form, a radix, an algorithm). Without them every such call is
 * refused and the call is never exercised. They only ADD rows: `[position or input, values]`.
 * `sweep` repeats the first position's rows with each value (the radix a string is parsed in).
 */
const WORDS: Record<
  string,
  { at: number | string; values: unknown[]; sweep?: boolean }
> = {
  'string.normalize': { at: 0, values: ['NFD', 'NFKC', 'NFKD'] },
  'global.parseInt': { at: 1, values: [2, 16, 36], sweep: true },
  'ns:Number.parseInt': { at: 1, values: [16] },
  'number.toString': { at: 0, values: [2, 36] },
  'number.toFixed': { at: 0, values: [100] },
  'number.toExponential': { at: 0, values: [100] },
  'number.toPrecision': { at: 0, values: [100] },
  'date.diff': { at: 1, values: ['days', 'ms'] },
  'atom.hash': { at: 'algorithm', values: ['SHA-1', 'SHA-512'] },
  'atom.random': { at: 'format', values: ['base36', 'integer'] },
  'atom.httpFetch': { at: 'method', values: ['GET', 'POST', 'TRACE'] },
}

/** Core atoms whose admission reads a policy from the run's context: swept under one, too. */
const POLICY_ATOMS = new Set(['httpFetch'])

/**
 * Steps the transpiler cannot write as a call by name, built as data (CLAUDE.md: hand-build
 * only what the transpiler cannot produce, and say which). The value under test arrives as the
 * expression a transpiled call would hold: a reference to a run argument.
 */
const HAND_BUILT: Record<
  string,
  {
    why: string
    step: (input: string, value: unknown) => Record<string, unknown>
  }
> = {
  if: {
    why: '`if` is a reserved word: no call by name',
    step: (input, value) => ({
      op: 'if',
      condition: { $expr: 'literal', value: true },
      then: [],
      else: [],
      [input]: value,
    }),
  },
  while: {
    why: '`while` is a reserved word; its body throws, so a truthy condition is read once',
    step: (input, value) => ({
      op: 'while',
      condition: { $expr: 'literal', value: false },
      body: [{ op: 'Error', args: ['stop'] }],
      [input]: value,
    }),
  },
  try: {
    why: '`try` is a reserved word: no call by name',
    step: (input, value) => ({
      op: 'try',
      try: [{ op: 'Error', args: ['thrown'] }],
      catch: [],
      [input]: value,
    }),
  },
  filter: {
    why: 'a call named `filter` is the global function; the atom is what `xs.filter(...)` compiles to',
    step: (input, value) => ({
      op: 'filter',
      items: [],
      as: 'x',
      condition: { $expr: 'literal', value: true },
      [input]: value,
    }),
  },
}

/** Callables no row is built for, each with why. An unlisted one with no rows fails. */
const NOT_BUILT: Record<string, string> = {
  'atom.return':
    'declares no inputs; it ends the function, and what it returns leaves by the result door (door-rules.test.ts)',
  'atom.varsLet':
    'its inputs are variable NAMES written in the AST, not values a run can pass (AST admission, not a call)',
}

interface Callable {
  id: string
  rows: number
  /** combinations the rules leave out: counted, never silent */
  dropped: number
}

interface Table {
  programs: Program[]
  rows: Row[]
  callables: Callable[]
  /** why a callable has no rows, found while building */
  unbuilt: Record<string, string>
}

/** An ordinary call of an io atom with no capability, for `capabilityNeeds`. */
const plainAtomCall = (op: string, sc: any): string => {
  const properties: Record<string, any> = sc.properties ?? {}
  const inputs = (sc.required ?? []).map(
    (k: string) => `${k}: ${literalFor(properties[k])}`
  )
  return `function f() { ${op}({ ${inputs.join(', ')} }); return { ok: 1 } }`
}

/** Does a value fit an input's JSON schema (the forms the core atoms use)? */
function fits(v: unknown, sc: any): boolean {
  if (!sc || typeof sc !== 'object' || Object.keys(sc).length === 0) return true
  if (Array.isArray(sc.anyOf)) return sc.anyOf.some((x: unknown) => fits(v, x))
  const kindOfValue =
    v === null
      ? 'null'
      : Array.isArray(v)
      ? 'array'
      : typeof v === 'number'
      ? 'number'
      : typeof v
  if (sc.type !== undefined) {
    const types: string[] = [].concat(sc.type)
    if (
      !types.includes(kindOfValue) &&
      !(
        kindOfValue === 'number' &&
        Number.isInteger(v) &&
        types.includes('integer')
      )
    )
      return false
  }
  if (kindOfValue === 'array' && sc.items && Object.keys(sc.items).length)
    return (v as unknown[]).every((x) => fits(x, sc.items))
  if (
    kindOfValue === 'object' &&
    sc.additionalProperties &&
    typeof sc.additionalProperties === 'object'
  )
    return Object.values(v as object).every((x) =>
      fits(x, sc.additionalProperties)
    )
  return true
}

/** An ordinary literal for an input a row is not varying. */
function literalFor(sc: any): string {
  if (fits('x', sc)) return "'x'"
  if (fits([], sc)) return '[]'
  if (fits({}, sc)) return '{}'
  if (fits(1, sc)) return '1'
  return 'false'
}

const schemaOf = (op: string): any => {
  const atom = (coreAtoms as Record<string, any>)[op]
  return atom?.inputSchema?.schema ?? atom?.inputSchema ?? {}
}
const ATOM_NAMES = [
  ...new Set([...Object.keys(coreAtoms), ...Object.keys(CORE_ATOM_INPUTS)]),
].sort()

/**
 * The io atoms that answer an ordinary call with "capability missing" when the host granted
 * none: asked of the VM, not listed. They are swept in full with stub capabilities, and get one
 * row without (the refusal itself); every other io atom is swept both ways, because without a
 * capability it runs the VM's own code (the URL admission, the run's default store).
 */
async function capabilityNeeds(): Promise<Set<string>> {
  const needs = new Set<string>()
  const vm = new AgentVM()
  for (const op of ATOM_NAMES) {
    const atom = (coreAtoms as Record<string, any>)[op]
    if (atom?.effects !== 'io' || HAND_BUILT[op] || NOT_BUILT['atom.' + op])
      continue
    const r = await vm.run(
      transpile(plainAtomCall(op, schemaOf(op))).ast,
      {},
      { fuel: 100, capabilities: { clock: systemClock, random: systemRandom } }
    )
    if (/capability/i.test(String(r.error?.message ?? ''))) needs.add(op)
  }
  return needs
}

function buildTable(needsCapability: Set<string>): Table {
  const programs: Program[] = []
  const programIndex = new Map<string, number>()
  const rows: Row[] = []
  const callables: Callable[] = []
  const unbuilt: Record<string, string> = {}
  const ALL = POOL.map((_, i) => i)
  /** One row per distinct call: two rules can arrive at the same one. */
  const ids = new Set<string>()
  const addRow = (row: Row) => {
    if (ids.has(row.id)) return
    ids.add(row.id)
    rows.push(row)
  }

  const programFor = (
    params: string[],
    setup: string[],
    call: string,
    patch?: Record<string, unknown>
  ): number => {
    // The call once by itself, then k times in a loop, each inside try/catch (a refusal a
    // guest can catch is a call it can repeat), timed by the run's own clock so that
    // admitting the arguments is not in the measurement. k = -1 makes no call at all.
    const source = `function f({ ${[...params, 'k'].join(', ')} }) {
${setup.map((line) => '  ' + line + '\n').join('')}  let c = 0
  const t0 = Date.now()
  if (k >= 0) {
    try { ${call} } catch (e) { c = c + 1 }
  }
  const t1 = Date.now()
  let j = 0
  while (j < k) {
    try { ${call} } catch (e) { c = c + 1 }
    j = j + 1
  }
  const t2 = Date.now()
  return { c, first: t1 - t0, loop: t2 - t1 }
}`
    const key = source + (patch ? JSON.stringify(patch) : '')
    if (!programIndex.has(key)) {
      programIndex.set(key, programs.length)
      const before = [...params, ...setup].join(';')
      programs.push(
        patch ? { source, setup: before, patch } : { source, setup: before }
      )
    }
    return programIndex.get(key)!
  }

  /** An argument: a pool item, a value cut from the receiver, or a word written in. */
  type Arg =
    | { kind: 'item'; i: number; x?: number }
    | { kind: 'derived'; how: string }
    | { kind: 'word'; value: unknown }
  const argLabel = (a: Arg) =>
    a.kind === 'item'
      ? POOL[a.i].id
      : a.kind === 'derived'
      ? `(${a.how})`
      : JSON.stringify(a.value)
  const fixedArg = (a: Arg) =>
    a.kind === 'word' || (a.kind === 'item' && !!POOL[a.i].tiny)
  /**
   * The multiple of n a row is also measured at, if every value in it that grows with n is a
   * `big` shape (or cut from one): 64 for text (a million characters), 16 for a container,
   * and a container only as an ARGUMENT of a call with no receiver, because admitting a
   * large one into a run costs milliseconds every time.
   */
  const bigOf = (receiver: number | undefined, args: Arg[]): number => {
    const items = [
      ...(receiver === undefined ? [] : [receiver]),
      ...args.flatMap((a) => (a.kind === 'item' ? [a.i] : [])),
    ].filter((i) => !POOL[i].tiny && !POOL[i].regex)
    if (items.length === 0 || !items.every((i) => POOL[i].big)) return 0
    if (items.every((i) => isText(i))) return 64
    return receiver === undefined ? 16 : 0
  }

  /** A call of a method-table entry: its receiver expression, and its arguments. */
  const methodRow = (
    callable: string,
    receiver: number | undefined,
    head: string, // 'r.name', 'Math.name', 'name'
    args: Arg[]
  ) => {
    const params: string[] = []
    const setup: string[] = []
    const refs: Record<string, Ref> = {}
    let target = head
    if (receiver !== undefined) {
      const item = POOL[receiver]
      if (item.regex)
        target = `(/${item.regex[0]}/${item.regex[1]})` + head.slice(1)
      else {
        params.push('r0')
        refs.r0 = { i: receiver }
        if (item.wrap === 'Set' || item.wrap === 'Date') {
          setup.push(`const r = ${item.wrap}(r0)`)
          target = 'r' + head.slice(1)
        } else target = 'r0' + head.slice(1)
      }
    }
    const written = args.map((a, p) => {
      if (a.kind === 'word') return JSON.stringify(a.value)
      if (a.kind === 'item' && POOL[a.i].regex)
        return `/${POOL[a.i].regex![0]}/${POOL[a.i].regex![1]}`
      params.push('a' + p)
      refs['a' + p] =
        a.kind === 'derived'
          ? { d: a.how }
          : { i: a.i, ...(a.x ? { x: a.x } : {}) }
      const wrap = a.kind === 'item' ? POOL[a.i].wrap : undefined
      if (wrap === 'Set' || wrap === 'Date') {
        setup.push(`const b${p} = ${wrap}(a${p})`)
        return 'b' + p
      }
      return 'a' + p
    })
    addRow({
      id: `${callable} | ${
        receiver === undefined ? '' : POOL[receiver].id + ' | '
      }${args.map(argLabel).join(', ')}`,
      callable,
      program: programFor(params, setup, `${target}(${written.join(', ')})`),
      refs,
      caps: 'none',
      ...((receiver === undefined || POOL[receiver].tiny) &&
      args.every(fixedArg)
        ? { fixed: true }
        : {}),
      ...(bigOf(receiver, args) ? { big: bigOf(receiver, args) } : {}),
    })
  }

  // ---- the method table
  const textIndex = ITEM.get('x')!
  const arrayIndex = ITEM.get('array: two short strings')!
  const nullIndex = ITEM.get('null')!
  const regexIndex = POOL.findIndex((item) => item.regex)
  for (const { where } of methodWorkDeclarations()) {
    const dot = where.indexOf('.')
    const kind = where.slice(0, dot)
    const name = where.slice(dot + 1)
    const before = rows.length
    let dropped = 0
    const namespace = kind.startsWith('ns:') ? kind.slice(3) : undefined
    const free = !!namespace || kind === 'global' // no receiver that is data
    const receivers = free
      ? []
      : ALL.filter(
          (i) =>
            KIND[i] === kind && (kind !== 'string' || POOL[i].group === 'text')
        )
    if (!free && receivers.length === 0) {
      unbuilt[where] = `the pool holds no value of kind '${kind}'`
      callables.push({ id: where, rows: 0, dropped: 0 })
      continue
    }
    const worst = receivers.filter((i) => POOL[i].few || receivers.length <= 8)
    const sample = namespace
      ? (builtins as any)[namespace]
      : kind === 'global'
      ? undefined
      : PROBE[receivers[0]]
    const head = namespace
      ? `${namespace}.${name}`
      : kind === 'global'
      ? name
      : `r.${name}`
    /** What the gate says of these arguments: taken, a type refused at `at`, or too many. */
    const gate = (
      args: unknown[]
    ): { ok: boolean; at?: number; arity?: boolean } => {
      try {
        if (kind === 'global') methodBudgets.globalBound(name, args, PROBE_CTX)
        else methodBudgets.bound(name, sample, args, PROBE_CTX)
      } catch (e: any) {
        const message = String(e?.message)
        const type = /argument (\d+) must be/.exec(message)
        if (type) return { ok: false, at: Number(type[1]) - 1 }
        if (/takes at most \d+ argument/.test(message))
          return { ok: false, arity: true }
        // any other refusal is the VM's to make at run time (a bound, a schema): a row
      }
      return { ok: true }
    }
    /** The default value for each position, given the defaults before it. */
    const defaults: number[] = []
    const admits = (p: number, i: number) => {
      const verdict = gate([
        ...defaults.slice(0, p).map((d) => PROBE[d]),
        PROBE[i],
      ])
      return (
        !verdict.arity &&
        (verdict.ok || (verdict.at !== undefined && verdict.at !== p))
      )
    }
    let positions = 0
    for (; positions < 4; positions++) {
      const d = DEFAULTS.find((i) => admits(positions, i))
      if (d === undefined) break
      defaults.push(d)
    }
    // The gate checks the arguments it is GIVEN, so a missing one is not refused there. A
    // position that refuses `undefined` is required: a call is written with every required
    // position filled, or it would only ever measure "the replacement is missing".
    const variadic =
      positions === 4 &&
      !gate([...defaults, defaults[3]].map((d) => PROBE[d])).arity
    let need = 0
    for (let q = 0; q < positions && !variadic; q++)
      if (
        gate([...defaults.slice(0, q).map((d) => PROBE[d]), undefined]).at === q
      )
        need = q + 1
    /** Arguments with position p set, defaults before it, and after it where one is required. */
    const complete = (p: number, value: Arg): Arg[] | undefined => {
      const args: Arg[] = defaults
        .slice(0, p)
        .map((i) => ({ kind: 'item', i } as Arg))
      args.push(value)
      for (let q = p + 1; q < need; q++)
        args.push({ kind: 'item', i: defaults[q] })
      const probe = (a: Arg) =>
        a.kind === 'item' ? PROBE[a.i] : a.kind === 'word' ? a.value : 'x'
      const verdict = gate(args.map(probe))
      // refused for its type or its count: not a call this position takes
      return verdict.arity || verdict.at !== undefined ? undefined : args
    }
    const emit = (set: number[], p: number, value: Arg) => {
      const args = complete(p, value)
      if (!args) return
      if (free) methodRow(where, undefined, head, args)
      else for (const r of set) methodRow(where, r, head, args)
    }
    // no arguments at all: every receiver
    if (gate([]).ok) {
      if (free) methodRow(where, undefined, head, [])
      else for (const r of receivers) methodRow(where, r, head, [])
    }
    for (let p = 0; p < positions; p++) {
      const takesText = admits(p, textIndex)
      // a position that takes a string, and neither an array nor null, READS the string (a
      // needle, a pattern, a number, a date); one that takes those too only holds a value
      const parses =
        takesText && !admits(p, arrayIndex) && !admits(p, nullIndex)
      const pattern = parses && admits(p, regexIndex)
      const admitted = ALL.filter((i) => (isText(i) ? takesText : admits(p, i)))
      let used = 0
      for (const i of admitted) {
        const item = POOL[i]
        const worstArg = !!(item.few || item.arg || item.dflt)
        // past the second position they repeat (rest arguments, a date's fields): a default
        if (p >= 2 && !item.dflt) continue
        // a regex literal, or pattern text, only where a pattern is read
        if (item.regex && !pattern) continue
        const full =
          !worstArg &&
          !item.regex &&
          // every string, for a position that parses one and has no string receiver
          ((parses && isText(i) && kind !== 'string') ||
            (pattern && item.group === 'regexSource'))
        if (!worstArg && !item.regex && !full) continue
        used++
        // an independent string argument is a quarter of a string receiver (a needle fits)
        const value: Arg = {
          kind: 'item',
          i,
          ...(kind === 'string' && isText(i) && !item.tiny ? { x: 0.25 } : {}),
        }
        // the worst few arguments meet the worst few receivers (but not one that is slow to
        // build, unless the argument is a default); the rest of the pool meets one
        // and a NUMBER meets the short receivers as well: a count repeats or pads those
        const set = free
          ? []
          : full && kind !== 'string'
          ? receivers.slice(0, 1)
          : item.dflt
          ? worst
          : typeof PROBE[i] === 'number'
          ? receivers.filter(
              (r) => (worst.includes(r) || POOL[r].tiny) && !POOL[r].lean
            )
          : worst.filter((r) => !POOL[r].lean)
        dropped += free ? 0 : receivers.length - set.length
        emit(set, p, value)
      }
      dropped += (admitted.length - used) * Math.max(1, receivers.length)
      // arguments cut from the receiver itself: the pairs a search or a comparison is slow on
      if (
        takesText &&
        p === 0 &&
        ['string', 'array', 'set', 'object'].includes(kind)
      )
        DERIVED.forEach((how, h) => {
          // where a pattern is read, a long string is a long PATTERN to compile: the worst
          // few receivers; elsewhere the first two cuts meet every receiver
          const set = h < 2 && !pattern ? receivers : worst
          dropped += receivers.length - set.length
          emit(set, p, { kind: 'derived', how })
        })
      const words = WORDS[where]
      if (words && words.at === p)
        for (const value of words.values) {
          if (words.sweep && p > 0) {
            // the number text and the worst few, again, with this word after it
            for (const i of ALL.filter(
              (x) =>
                isText(x) &&
                admits(0, x) &&
                (POOL[x].group === 'number' || POOL[x].few || POOL[x].arg)
            ))
              methodRow(where, undefined, head, [
                { kind: 'item', i },
                { kind: 'word', value },
              ])
          } else emit(receivers, p, { kind: 'word', value })
        }
    }
    if (rows.length === before && !unbuilt[where])
      unbuilt[where] = 'the gate took no call the generator could write'
    callables.push({ id: where, rows: rows.length - before, dropped })
  }

  // ---- the core atoms
  for (const op of ATOM_NAMES) {
    const id = 'atom.' + op
    const atom = (coreAtoms as Record<string, any>)[op]
    const before = rows.length
    let dropped = 0
    const sc = schemaOf(op)
    const properties: Record<string, any> = sc.properties ?? {}
    const required: string[] = sc.required ?? []
    const inputs = Object.keys(properties)
    if (NOT_BUILT[id]) {
      callables.push({ id, rows: 0, dropped: 0 })
      continue
    }
    const io = atom?.effects === 'io'
    const variants: Array<Row['caps']> = !io
      ? ['none']
      : [
          ...(needsCapability.has(op) ? [] : (['none'] as const)),
          'stub',
          ...(POLICY_ATOMS.has(op) ? (['policy'] as const) : []),
        ]
    const hand = HAND_BUILT[op]
    const atomRow = (
      input: string | undefined,
      value: Arg | undefined,
      caps: Array<Row['caps']>
    ) => {
      const ref = value?.kind === 'item' ? { i: value.i } : undefined
      const written = ref ? 'a0' : JSON.stringify((value as any)?.value)
      const others = required
        .filter((k) => k !== input)
        .map((k) => `${k}: ${literalFor(properties[k])}`)
      const program =
        hand && input
          ? programFor(
              ref ? ['a0'] : [],
              [],
              "evaluate({ value: 'HOSTILE_PACE_SLOT' })",
              hand.step(
                input,
                ref ? { $expr: 'ident', name: 'a0' } : (value as any)?.value
              )
            )
          : programFor(
              ref ? ['a0'] : [],
              [],
              `${op}({ ${[
                ...(input ? [`${input}: ${written}`] : []),
                ...others,
              ].join(', ')} })`
            )
      for (const cap of caps)
        addRow({
          id: `${id}${input ? '.' + input : ''} | ${
            value ? argLabel(value) : '(an ordinary call)'
          }${cap === 'none' ? '' : ` | capabilities: ${cap}`}`,
          callable: id,
          program,
          refs: ref ? { a0: ref } : {},
          caps: cap,
          ...(!value || fixedArg(value) ? { fixed: true } : {}),
          ...(value && bigOf(undefined, [value])
            ? { big: bigOf(undefined, [value]) }
            : {}),
          ...(typeof atom?.cost === 'number' && atom.cost > 1
            ? { cost: atom.cost }
            : {}),
        })
    }
    for (const input of inputs) {
      const sub = properties[input]
      const parses = fits('x', sub) && !fits(['x'], sub)
      for (const i of ALL) {
        const item = POOL[i]
        if (item.regex || item.wrap || !fits(PROBE[i], sub)) continue
        // the worst few of everything, under every set of capabilities; and for an input
        // that reads a string, every grammar: under the first set (the VM's own path where
        // there is one), or under all of them for an atom with a policy to admit against
        if (item.few || item.arg || item.dflt)
          atomRow(input, { kind: 'item', i }, variants)
        else if (parses && isText(i) && item.group !== 'text') {
          const under = POLICY_ATOMS.has(op) ? variants : variants.slice(0, 1)
          dropped += variants.length - under.length
          atomRow(input, { kind: 'item', i }, under)
        } else dropped++
      }
      const words = WORDS[id]
      if (words && words.at === input)
        for (const value of words.values)
          atomRow(input, { kind: 'word', value }, variants)
    }
    // the call itself, with nothing hostile in it: an atom of no inputs is still called, and
    // one that needs a capability is still refused
    if (!hand)
      atomRow(undefined, undefined, [
        ...new Set<Row['caps']>([
          ...variants,
          ...(io ? (['none'] as const) : []),
        ]),
      ])
    if (rows.length === before) unbuilt[id] = 'no pool value fits any input'
    callables.push({ id, rows: rows.length - before, dropped })
  }

  // ---- the apparatus: rows whose verdict is known in advance
  const big = ITEM.get('a run of one letter')!
  const small = ITEM.get('x')!
  const apparatus = (
    name: string,
    i: number,
    extra: Partial<Row> = {},
    call = `${name}({ v: a0 })`
  ) =>
    addRow({
      id: `apparatus.${name}`,
      callable: 'apparatus',
      program: programFor(['a0'], [], call),
      refs: { a0: { i } },
      caps: 'none',
      ...extra,
    })
  apparatus('paceUnderpriced', big)
  apparatus('paceMarginal', small, { fixed: true })
  apparatus('paceFirstCall', small, { fixed: true })
  apparatus('paceHonest', big)
  apparatus('paceSlowRefusal', small, { fixed: true })
  // bound, so that the return crosses into guest state and its refusal ends the run
  apparatus(
    'paceSlowHalt',
    small,
    { fixed: true },
    'const x = paceSlowHalt({ v: a0 })'
  )
  apparatus('pacePastDeadline', small, { fixed: true, deadlineMs: 100 })
  return { programs, rows, callables, unbuilt }
}

// ---------------------------------------------------------------- the ratchet

type Engine = 'bun' | 'node'

interface Known {
  /** Which rows: a pattern over row ids. */
  rows: RegExp
  /** What it is and why it is not fixed yet, in a line. */
  why: string
  /** What was measured, on which engine, at what size, and when. */
  measured: string
  /** Engines on which at least one of these rows MUST still overshoot: the ratchet. */
  still: Engine[]
  /** Engines on which they MAY: the family sits at the failing line and crosses it some runs. */
  may?: Engine[]
  /** µs per fuel no listed row may pass: a known overshoot is no licence for a worse one. */
  upTo: number
}

/**
 * Rows that overshoot TODAY, by family: one reason each, not one row each. An overshoot no
 * entry covers fails. An entry none of whose rows overshoots any more, on an engine it names
 * in `still`, fails too, and the failure says to delete it. And a covered row over its entry's
 * `upTo` fails: the list records what was measured, it does not excuse what was not.
 *
 * All of these are LINEAR (or bounded by the depth limit), between one and four times the
 * ceiling, on ordinary content as much as hostile. None is a call whose time grows faster than
 * its fuel without bound: those the sweep found are fixed (see the header).
 */
/** The atoms that hand a value OUT: to a capability, or to the trace. */
const HANDS_OUT =
  'atom\\.(consoleLog|consoleWarn|consoleError|agentRun|httpFetch|storeProcedure|storeQuery|storeQueryWhere|storeSet)\\.[A-Za-z]+'
const KNOWN_OVERSHOOTS: Known[] = [
  // 1. STRUCTURE IS PRICED AS BYTES, on the way out (findings 5 and 10). A value made of many
  //    small containers (thousands of pairs, of short strings, of small objects, an array or
  //    an object nested hundreds deep) is cheap to pay for and slow to walk, at every atom
  //    that hands a value to a capability or to the trace. Linear. Not fixed in 0.14.7 by
  //    the owner's decision: pricing structure is the 0.15 budget work. (A plain object's
  //    extra cost, 6,100 µs/fuel on Node, was a probe that threw for each one; beb7c23b.)
  {
    rows: new RegExp(
      `^${HANDS_OUT} \\| (array: |object: |schema: an? |program: n )`
    ),
    why: 'the outbound copy and its measure are charged by bytes; a value of many small containers costs 0.2 to 0.9 µs a container (owner: 0.15, price structure)',
    measured:
      '2026-12-17, beb7c23b, consoleLog of 4,000 values, by hand, µs/fuel Bun / Node: 4,000 x [i] 373 / 292 (1.967 and 1.540 ms for 5.274 fuel a call); 4,000 x {} 248 / 227; 4,000 [key, value] pairs 210 / 217; 4,000 x { a: i } 153 / 185; one object of 4,000 keys 91 / 154; an array nested 1,600 deep 249 / 272; an object nested 1,600 deep 117 / 209. In the sweep: up to 406 on Bun and 407 on Node (an array nested 1,600 deep, through agentRun and consoleLog).',
    still: ['node'],
    // On Bun they are at the line since 0.14.16 charges more for small values: 3 to 10 rows over it in six runs of
    // this family alone (2026-12-30), and none in one whole sweep.
    may: ['bun'],
    upTo: 600,
  },
  // 2. PRINTING A DEEPLY NESTED ARRAY, on Node (finding 6). Four times the depth is 8.6 times
  //    the time for 2.4 times the fuel; bounded by the depth limit of 2,000. Not fixed in
  //    0.14.7 by the owner's decision.
  {
    rows: /^(array\.(join|toString|toLocaleString)|ns:JSON\.stringify|atom\.jsonStringify\.value) \| array: nested deep/,
    why: 'the work per level grows with the depth and the charge per level does not; capped by the depth limit',
    measured:
      '2026-12-13, f41168de, by hand, an array 1,600 deep, µs/fuel Node / Bun: join 325 / 60 (1.005 ms for 3.095 fuel a call on Node), toString 297 / 72, JSON.stringify 166 / 40. In the sweep on Node: 300 to 330.',
    still: ['node'],
    // by hand Bun is under the ceiling; inside a sweep it has measured 448 at 400 deep
    may: ['bun'],
    upTo: 650,
  },
  // 3. SCHEMAS OF THOUSANDS OF MEMBERS, on Node (finding 7): at the ceiling by hand, over
  //    the failing line some runs inside the sweep. Not fixed in 0.14.7 by the owner's
  //    decision. The global `filter` with an example of thousands of keys belongs to this
  //    finding too (115 to 198 µs/fuel by hand on both engines), but every such call is
  //    refused and caught, and a refusal is held to twice the line, so no row of it fails.
  {
    rows: /^ns:Schema\.(union|tuple) \| (array|set): n short distinct strings$/,
    why: 'building a schema of thousands of members costs about 0.46 µs a member on Node for 0.0042 fuel',
    measured:
      '2026-12-13, f41168de, by hand, µs/fuel Node / Bun: Schema.union of 8,000 short strings 116 / 36 (3.926 ms for 33.878 fuel a call on Node), of 2,000: 105 / 40; Schema.tuple 109 / 39 at 8,000 (at 4fd92a8f). In the sweep on Node: up to 259.',
    still: [],
    may: ['node'],
    upTo: 400,
  },
]

/** Callables whose every call is refused, each with why. An unlisted one fails, and so does a
 * listed one that completes a call. */
const NEVER_COMPLETES: Record<string, string> = {
  'atom.Error': 'it throws: that is all it does',
  'atom.callLocal':
    'it calls a helper of the program by name, and the measuring program has none: every name is refused',
  'atom.consoleError':
    'it ends in an error by design (console.error stops the function), which the loop catches',
}

/** The table cannot quietly shrink: what `buildTable` produced when this was last looked at
 * (2026-12-17). More is fine (a method was added, the pool grew); fewer fails. */
const FLOOR = {
  callables: 272,
  pool: 300,
  rows: 32_184,
  methodRows: 23_238,
  atomRows: 8_939,
}

// ---------------------------------------------------------------- the test

const ROOT = join(import.meta.dir, '..', '..')
const DIST = join(ROOT, 'dist', 'tjs-vm-ast.js')
const LANG = join(ROOT, 'dist', 'tjs-lang.js')
const ONLY = process.env.HOSTILE_PACE_ONLY
  ? new RegExp(process.env.HOSTILE_PACE_ONLY)
  : undefined
const STATS = !!process.env.HOSTILE_PACE_STATS

const failing = (r: SizeResult) => r[1] === 'over' || r[1] === 'deadline'
/** The worst a row measured, in µs per fuel. */
const worstOf = (result: RowResult) =>
  Math.max(0, ...result.sizes.filter(failing).map((r) => r[2]))

/** One row's sizes, as a failure prints them: size, time, fuel, µs per fuel. */
function describeRow(
  id: string,
  result: RowResult,
  which: (r: SizeResult) => boolean = failing
): string {
  return [
    id,
    ...result.sizes
      .filter(which)
      .map(
        ([n, status, us, mMs, mFuel, calls, caught, ms1, fuel1, note]) =>
          `    n=${n}: ${
            status === 'deadline'
              ? 'PAST ITS DEADLINE, '
              : status === 'over'
              ? 'over, '
              : ''
          }${Math.round(us)} µs per fuel` +
          (mFuel
            ? ` (${mMs} ms for ${mFuel} fuel over ${calls} more call(s), ${caught} caught)`
            : '') +
          `; one call: ${ms1} ms for ${fuel1} fuel` +
          (note ? `; ${note}` : '')
      ),
  ].join('\n')
}

/**
 * A function sent to another process as its own text (`fn.toString()`) leaves its module
 * behind. Converted by our own toolchain (the dogfood lane runs this file that way), such a
 * function calls per-module helpers that are identities over JavaScript's own behaviour, and
 * the other process has none of them. The script below declares them, so the text runs
 * anywhere. Remove this when the emitter compiles those calls away (board #5502).
 */
const CONVERTED_HELPERS = `
  const LegacyDefault = (v) => v
  const LegacyDate = (...a) => new Date(...a)
  const LegacyTypeOf = (v) => typeof v
  const TypeOf = (v) => (v === null ? 'null' : typeof v)
`

describe('every call a guest can make keeps pace with its fuel on hostile content', () => {
  // NOT ON GITHUB'S RUNNER, and it says so there. The verdicts are a clock over fuel on the
  // machine the prices were measured on (`pace-verdict.probe.ts`). The other pace rows still
  // run on the shared runner with their pace not judged; this sweep cannot: its Bun half does
  // not finish inside its budget there (18,000 of 32,000 rows not run), and on a run where it
  // did, the known overshoots read worse and the apparatus rows flipped (push CI on main,
  // 2026-12-18 to 12-25: no run ended green, and this sweep was among the reasons). It runs
  // wherever else `test:fast` does, which is where a release is attested.
  if (!PACE_JUDGED) {
    console.log(
      '::notice title=hostile-pace::the pace sweep is not run on this runner; ' +
        'the attested lanes run it on the machine its prices were measured on'
    )
    it.skip('not run where the pace is not judged: test:fast and test:full run it', () => {})
    return
  }
  let table: Table
  let selected: Table
  const results: Partial<Record<Engine, SweepResult>> = {}
  let nodeFailure = ''

  beforeAll(async () => {
    table = buildTable(await capabilityNeeds())
    for (const row of table.rows) {
      const known = KNOWN_OVERSHOOTS.find((k) => k.rows.test(row.id))
      if (known) row.known = known.upTo
    }
    selected = ONLY
      ? { ...table, rows: table.rows.filter((row) => ONLY.test(row.id)) }
      : table
    const input = { programs: selected.programs, rows: selected.rows }
    const here = sweep(
      {
        engine: 'bun',
        transpile: transpile as any,
        AgentVM: AgentVM as any,
        defineAtom,
        s,
        pool: POOL,
        createProcedureStore,
        random: systemRandom,
      },
      input,
      OPTS
    )
    const there = (async () => {
      if (!existsSync(DIST)) return undefined
      // The pool and the sweep are evaluated from their own source text, so `node` runs the
      // same code against the built bundles. The table and the options go in a FILE: a pipe
      // would be written only when this process next turns its event loop, and the sweep
      // here does not for a long while, so `node` would start when Bun had finished.
      const file = join(tmpdir(), `hostile-pace-${process.pid}.json`)
      writeFileSync(
        file,
        JSON.stringify({ formats: FORMATS, table: input, opts: OPTS })
      )
      let out: string
      let err: string
      // removed whatever happens to the run (#5548): a failed one used to leave it behind
      try {
        const script = `
        const { readFileSync } = await import('node:fs')
        const { transpile } = await import(${JSON.stringify(LANG)})
        const vm = await import(${JSON.stringify(DIST)})
        const { s } = await import('tosijs-schema')
        const input = JSON.parse(readFileSync(${JSON.stringify(file)}, 'utf8'))
        ${CONVERTED_HELPERS}
        const pool = (${hostilePool.toString()})(input.formats)
        const sweep = ${sweep.toString()}
        const out = await sweep(
          {
            engine: 'node',
            transpile,
            AgentVM: vm.AgentVM,
            defineAtom: vm.defineAtom,
            s,
            pool,
            createProcedureStore: vm.createProcedureStore,
            random: vm.systemRandom,
          },
          input.table,
          input.opts
        )
        process.stdout.write(JSON.stringify(out) + '\\n')
      `
        const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
          cwd: ROOT,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: OPTS.budgetMs + 60_000,
          killSignal: 'SIGKILL',
        })
        ;[out, err] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ])
        await proc.exited
      } finally {
        rmSync(file, { force: true })
      }
      const line = out.trim().split('\n').pop() ?? ''
      if (line.startsWith('{')) return JSON.parse(line) as SweepResult
      nodeFailure = err.slice(0, 1500) || 'node printed nothing'
      return undefined
    })()
    // at the same time, in two processes: the verdicts are each run's own clock over its fuel
    const [bun, node] = await Promise.all([here, there])
    results.bun = bun
    results.node = node
    if (process.env.HOSTILE_PACE_DUMP)
      writeFileSync(
        process.env.HOSTILE_PACE_DUMP,
        JSON.stringify({
          rows: selected.rows.map((row) => row.id),
          callables: table.callables,
          unbuilt: table.unbuilt,
          bun,
          node,
        })
      )
    if (STATS) {
      const by: Record<string, number> = {}
      for (const c of table.callables) {
        const k = c.id.split('.')[0]
        by[k] = (by[k] ?? 0) + c.rows
      }
      console.log(
        `pool ${POOL.length}, programs ${table.programs.length}, callables ${
          table.callables.length
        }, rows ${table.rows.length} (methods ${
          table.rows.filter((r) => !/^(atom|apparatus)/.test(r.callable)).length
        }, atoms ${
          table.rows.filter((r) => r.callable.startsWith('atom.')).length
        }), dropped ${table.callables.reduce((t, c) => t + c.dropped, 0)}`
      )
      console.log(JSON.stringify(by))
      for (const result of [bun, node])
        if (result)
          console.log(
            `${result.engine}: ${result.rows.length} rows, ${
              result.runs
            } runs, ${Math.round(result.ms)} ms (${Math.round(
              result.argMs
            )} building arguments, ${Math.round(
              result.runMs
            )} in vm.run); the bare loop ran at ${result.loop
              .map((x) => x.toFixed(1))
              .join(' / ')} µs per fuel (fastest / median / slowest)`
          )
    }
  }, OPTS.budgetMs + 120_000)

  /** `it`, for each engine that ran; `node` is absent only where dist/ is. */
  const onEach = (
    name: string,
    check: (
      result: SweepResult,
      engine: Engine,
      at: (id: string) => RowResult
    ) => void
  ) => {
    for (const engine of ['bun', 'node'] as const)
      it(`${name} (${
        engine === 'bun' ? 'Bun' : 'Node, against dist/'
      })`, () => {
        if (engine === 'node' && !existsSync(DIST)) {
          // dist/ is built before the tests in CI; a skip there would read as a pass
          expect(process.env.CI).toBeUndefined()
          return
        }
        expect(nodeFailure).toBe('')
        const result = results[engine]!
        expect(result.rows.length).toBe(selected.rows.length)
        const index = new Map(selected.rows.map((row, i) => [row.id, i]))
        check(result, engine, (id) => result.rows[index.get(id)!])
      })
  }

  it('the table is the method table and the core atoms, and every callable is swept or explained', () => {
    const ids = table.callables.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    // by construction: every entry of the method table, and every core atom
    for (const { where } of methodWorkDeclarations())
      expect(ids).toContain(where)
    for (const op of Object.keys(coreAtoms)) expect(ids).toContain('atom.' + op)
    for (const op of Object.keys(CORE_ATOM_INPUTS))
      expect(ids).toContain('atom.' + op)
    // a callable with no rows is one the generator could not write a call for: listed, or it fails
    expect(table.unbuilt).toEqual({})
    const empty = table.callables.filter((c) => c.rows === 0).map((c) => c.id)
    expect(empty.sort()).toEqual(Object.keys(NOT_BUILT).sort())
    // a step built by hand is one of a core atom's, and says why
    for (const op of Object.keys(HAND_BUILT)) {
      expect(Object.keys(coreAtoms)).toContain(op)
      expect(HAND_BUILT[op].why.length).toBeGreaterThan(10)
    }
    // every row has an id of its own
    const seen = new Set<string>()
    const twice = table.rows.filter(
      (row) => seen.has(row.id) || !seen.add(row.id)
    )
    expect(twice.map((row) => row.id)).toEqual([])
    // Apparatus: the gate was READ. The signatures are private, so the table asks the gate
    // which values a position takes; if its messages change, these are the rows that vanish.
    const has = (id: string) => seen.has(id)
    for (const id of [
      // a needle cut from the receiver, on every string
      'string.indexOf | marks out of order in runs of 3 | (middle third, its middle changed)',
      // a regex literal where a pattern is read, and the template after it
      'string.replace | a…a b | /(a+)+$/, x',
      'string.replace | a run of one letter | x, $< repeated',
      // a word the signature cannot tell of
      'string.normalize | a run of U+16D67 | "NFKD"',
      // every grammar where a string is parsed
      'ns:JSON.parse | JSON text: nested arrays',
      'global.parseInt | number text: hexadecimal, 16',
      'global.Date | date text: open parentheses',
      'date.isBefore | date: 2020-01-02 | date text: a legacy date repeated',
      // values that are not strings
      'ns:Object.fromEntries | array: n [key, value] pairs',
      'set.has | set: strings of 16,400 characters | (same)',
      'ns:Schema.isValid | x, schema: a string of format email',
      'ns:JSON.stringify | array: nested deep',
      // atoms: no capability, a stub, and a policy
      'atom.httpFetch.url | URL: a hostname of dots',
      'atom.httpFetch.url | URL: a hostname of dots | capabilities: stub',
      'atom.httpFetch.url | URL: a hostname of dots | capabilities: policy',
      'atom.runCode.code | source: nested template literals | capabilities: stub',
      'atom.agentRun.agentId | program: n assignments | capabilities: stub',
      'atom.while.condition | a run of one letter',
    ])
      expect([id, has(id)]).toEqual([id, true])
    // a number is not a needle, and a string is not a count: the types were respected
    expect(
      has('string.indexOf | a run of one letter | number: half of n')
    ).toBe(false)
    expect(has('string.repeat | x | a run of one letter')).toBe(false)
    expect(has('string.repeat | x | number: half of n')).toBe(true)
    // the rows also measured at a million characters exist, and are few
    const big = table.rows.filter((row) => row.big).length
    expect(big).toBeGreaterThan(500)
    expect(big).toBeLessThan(table.rows.length / 5)
  })

  it('the table has not shrunk, and the pool is what it says', () => {
    const count = (test: (row: Row) => boolean) =>
      table.rows.filter(test).length
    const now = {
      callables: table.callables.length,
      pool: POOL.length,
      rows: table.rows.length,
      methodRows: count((row) => !/^(atom|apparatus)/.test(row.callable)),
      atomRows: count((row) => row.callable.startsWith('atom.')),
    }
    for (const key of Object.keys(FLOOR) as Array<keyof typeof FLOOR>)
      expect({ key, now: now[key], ok: now[key] >= FLOOR[key] }).toMatchObject({
        ok: true,
      })
    // what the rules leave out is counted where it is left out, per callable
    expect(table.callables.reduce((t, c) => t + c.dropped, 0)).toBeGreaterThan(
      table.rows.length
    )
    // the pool: every shape named once, with what it is aimed at
    expect(new Set(POOL.map((item) => item.id)).size).toBe(POOL.length)
    for (const item of POOL) expect(item.aim.length).toBeGreaterThan(10)
    // the invisible characters are the ones meant (built from code points, never typed)
    const at = (id: string, n: number) => POOL[ITEM.get(id)!].make(n) as string
    expect(at('a run of U+16D67', 8).codePointAt(0)).toBe(0x16d67)
    expect(
      [...at('marks out of order in runs of 30', 31)].map((ch) =>
        ch.codePointAt(0)
      )
    ).toEqual([0x61, ...Array(15).fill(0x301), ...Array(15).fill(0x316)])
    expect(
      at('marks joined by the Hangul vowel U+1161', 31).codePointAt(30)
    ).toBe(0x1161)
    expect(at('lone high surrogates', 3)).toBe('\ud800\ud800\ud800')
    expect(at('a…a b a…a', 9)).toBe('aaaabaaaa')
    // and a shape grows with n, or says it does not
    for (const item of POOL) {
      if (item.regex || item.tiny) continue
      const size = (n: number) =>
        JSON.stringify(
          item.make(Math.max(1, Math.round(n * (item.scale ?? 1))))
        ).length
      expect([item.id, size(OPTS.n * 4) > size(OPTS.n / 4)]).toEqual([
        item.id,
        true,
      ])
    }
  })

  onEach('the whole table ran', (result) => {
    const cut = result.rows.filter((r) => r.verdict === 'not-run').length
    expect({ cut, ms: Math.round(result.ms) }).toMatchObject({ cut: 0 })
    // nothing was too small to judge: a loop that is not over spent the fuel that makes a
    // short time mean something
    const thin = selected.rows
      .map((row, i) => [row.id, result.rows[i]] as const)
      .filter(([, r]) => r.sizes.some((sz) => sz[9] === 'thin'))
      .map(([id]) => id)
    expect(thin).toEqual([])
    expect((OPTS.minMs * 1000) / OPTS.ceilingUs).toBeLessThanOrEqual(
      OPTS.targetFuel
    )
  })

  onEach('the harness sees an overshoot', (_result, _engine, at) => {
    if (ONLY && !ONLY.test('apparatus.paceUnderpriced')) return
    const seen = (name: string) => {
      const r = at(`apparatus.${name}`)
      return { name, verdict: r.verdict, sizes: r.sizes.map((sz) => sz[1]) }
    }
    const note = (name: string) => at(`apparatus.${name}`).sizes[0][9]
    // a call whose time grows with its input and whose price does not
    expect(seen('paceUnderpriced')).toMatchObject({ verdict: 'over' })
    // 0.3 ms a call: under the slack as one call, over the ceiling in a loop
    expect(seen('paceMarginal')).toMatchObject({ verdict: 'over' })
    expect(note('paceMarginal')).toBe('')
    expect(at('apparatus.paceMarginal').sizes[0][5]).toBeGreaterThan(3)
    // slow on the first call of a run only: the absolute rule on the first call
    expect(seen('paceFirstCall')).toMatchObject({ verdict: 'over' })
    expect(note('paceFirstCall')).toBe('one call')
    // the control: as slow as the first, and paid for
    expect(seen('paceHonest')).toMatchObject({ verdict: 'ok' })
    expect(at('apparatus.paceHonest').completed).toBe(true)
    // a refusal after the work, caught or ending the run, is an overshoot like any other
    expect(seen('paceSlowRefusal')).toMatchObject({ verdict: 'over' })
    expect(seen('paceSlowHalt')).toMatchObject({ verdict: 'over' })
    expect(note('paceSlowHalt')).toContain('then the run ended')
    // and a call past its deadline is a failure with its numbers, not a hang
    expect(seen('pacePastDeadline')).toMatchObject({ verdict: 'deadline' })
    expect(at('apparatus.pacePastDeadline').sizes[0][7]).toBeGreaterThan(100)
  })

  onEach(
    'no call overshoots, but the known ones, which still do',
    (result, engine) => {
      const rows = selected.rows
        .map((row, i) => ({ row, result: result.rows[i] }))
        .filter(({ row }) => row.callable !== 'apparatus')
      const over = rows.filter(
        ({ result: r }) => r.verdict === 'over' || r.verdict === 'deadline'
      )
      const covers = (known: Known, id: string) =>
        known.rows.test(id) &&
        (known.still.includes(engine) || !!known.may?.includes(engine))
      // an overshoot nothing lists
      const unlisted = over
        .filter(
          ({ row }) => !KNOWN_OVERSHOOTS.some((known) => covers(known, row.id))
        )
        .map(({ row, result: r }) => describeRow(row.id, r))
      // a listed row that is worse than what was listed
      const worse = over
        .filter(({ row, result: r }) =>
          KNOWN_OVERSHOOTS.some(
            (known) => covers(known, row.id) && worstOf(r) > known.upTo
          )
        )
        .map(({ row, result: r }) => describeRow(row.id, r))
      // an entry that no longer overshoots here: the fix deletes it
      const fixed = KNOWN_OVERSHOOTS.filter(
        (known) =>
          known.still.includes(engine) &&
          rows.some(({ row }) => known.rows.test(row.id)) &&
          !over.some(({ row }) => known.rows.test(row.id))
      ).map(
        (known) =>
          `no row of ${known.rows} overshoots on ${engine} any more: DELETE THE ENTRY from KNOWN_OVERSHOOTS` +
          (known.still.length > 1 || known.may?.length
            ? ` (or take '${engine}' out of it, if it still overshoots on the other engine)`
            : '')
      )
      if (STATS) {
        // what sits between the ceiling and the failing line: reported, not failed
        const atCeiling = (r: SizeResult) =>
          !failing(r) && r[2] > OPTS.ceilingUs && r[3] >= 1
        const near = rows.filter(({ result: r }) => r.sizes.some(atCeiling))
        console.log(
          `${engine}: ${over.length} rows over ${OPTS.failUs} µs per fuel (${unlisted.length} unlisted), ${near.length} between ${OPTS.ceilingUs} and ${OPTS.failUs}\n` +
            over
              .map(({ row, result: r }) => describeRow(row.id, r))
              .join('\n') +
            '\n-- at the ceiling:\n' +
            near
              .map(({ row, result: r }) => describeRow(row.id, r, atCeiling))
              .join('\n')
        )
      }
      expect({ engine, unlisted }).toEqual({ engine, unlisted: [] })
      expect({ engine, worse }).toEqual({ engine, worse: [] })
      expect({ engine, fixed }).toEqual({ engine, fixed: [] })
    }
  )

  onEach(
    'every callable completes a call somewhere, or is listed',
    (result) => {
      if (ONLY) return
      const done = new Set<string>()
      selected.rows.forEach((row, i) => {
        if (result.rows[i].completed) done.add(row.callable)
      })
      const never = table.callables
        .filter((c) => c.rows > 0 && !done.has(c.id))
        .map((c) => c.id)
      expect(never.sort()).toEqual(Object.keys(NEVER_COMPLETES).sort())
    }
  )
})
