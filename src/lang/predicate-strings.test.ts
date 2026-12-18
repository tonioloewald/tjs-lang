/**
 * A certified predicate cannot be held, or made to build, by one value through a built-in
 * (0.14.7 review, M2; re-review, R2-B1, R2-M2, r2-m7).
 *
 * A verified predicate compiles to native JavaScript and pays fuel per function entry, so every
 * built-in it calls has to cost, in time and in what it builds, in proportion to what it was
 * handed. Measured before each was bounded (2026-12-13, Bun 1.4.2 and Node 22.22):
 *
 *   - `(v) => v.normalize('NFC') === v` on 20,000 acute accents then 20,000 graves-below:
 *     2.3 s on Bun, 0.6 s on Node (quadratic: 9 s and 2.5 s at twice that), and no
 *     `PredicateFuelExhausted`; then, through a first guard that refused a run of more than 30
 *     marks, on 100,000 of U+16D67, which is a letter: 3.5 s.
 *   - `a.localeCompare(b)` on 800 acutes and 800 U+0F71 against 800 U+0F71: 1 s (cubic).
 *   - `hay.includes(needle)`, a million characters and a 10,001-character needle with its
 *     mismatch in the middle: 1.1 s on both. `split`, `replace` and `replaceAll` the same.
 *   - `s.replaceAll('a', "$'")` on 20,000 `a`s: 200 million characters in 26 ms;
 *     `(v) => v.s.repeat(v.n)`: 268 million from a 37-byte value, for one unit of fuel, and
 *     `compilePredicateSchema` at fuel 10 answered `valid: true`;
 *     `replaceAll('', '$&'.repeat(n))`, which builds nothing: 11.1 s at n = 40,000.
 *
 * The fix (`predicate-strings.ts`): a call of a guarded name is compiled as
 * `__sr(RECV,'m').m(ARGS)`, and `Array(n)` as `__sr(Array)(n)`; `__sr` hands back the receiver
 * itself unless the function about to run is one of the guarded built-ins, in which case the
 * bounded form runs. THIS file holds the guard to JavaScript, and to its limits:
 *
 *   - THE DIFFERENTIAL: a lowered call answers, or throws, exactly what JavaScript does, over
 *     generated receivers (strings either side of every threshold, arrays, typed arrays,
 *     lists that are only a length, numbers, null and undefined, objects with methods of their
 *     own, String objects), needles, positions, limits, counts, separators, every form of
 *     replacement and argument counts, in both compilers, on Bun and in a real `node`. What
 *     the guard REFUSES is decided by an oracle that knows the documented limits and nothing
 *     of the guard's text (`refusalOf`), and its own source runs in `node` too;
 *   - chains: `a?.b?.includes(x)` and its neighbours answer and throw as written;
 *   - the limits, to the character: 1,024 characters taken by `normalize` and `localeCompare`
 *     and 1,025 refused, ASCII of any length never reaching the library, 30 marks and 31, a
 *     locale of 64 characters and 65, a list of eight and nine, a needle of 64 and of 65;
 *   - what each review measured answers or refuses at once, at two sizes, through every
 *     caller (`compilePredicate`, `compilePredicateSchema` at fuel 10, the evaluator, an
 *     emitted guard, a TJS `Type`), on Bun and in `node` against `dist/`;
 *   - no receiver of a call reaches a built-in unbounded: a String object, a method copied
 *     onto an object or an array (under its own name, or under another's, with a literal
 *     argument), a typed array, a literal that spreads, an argument that only becomes large
 *     when converted; and what the guard does not see (a built-in the ENGINE calls) is pinned
 *     as open;
 *   - what the verifier refuses (the one call shape that cannot be compiled exactly, every
 *     spelling that would call a built-in without going through the lowering, the three
 *     statics nothing can bound, the guard's own names) and what it must keep accepting;
 *   - a refusal, and running out of fuel, mean "not valid" to every caller, never "valid";
 *   - the guard's text, whichever calls it is assembled for, survives TJS's later passes
 *     byte for byte.
 *
 * `predicate-builtins.test.ts` holds the other half: that the list of bounded built-ins is
 * CLOSED (every name a predicate may call is classified, and each class is checked), what
 * each is charged, to the character, peak memory, every code point through `normalize` and
 * `localeCompare`, and the agreement with the VM.
 *
 * Every row that takes a time takes it with a deterministic outcome beside it (refused, out of
 * fuel, or the right answer), and at sizes where the unfixed code needs about a second, so a
 * regression fails in seconds, not minutes.
 *
 * ## What each part was shown to catch
 *
 * 55 mutants were seeded one at a time into the source (a copy kept aside), this file and
 * `predicate-builtins.test.ts` run, and the source restored (2026-12-17). Every one fails at
 * least two rows:
 *
 *   - THE FIX REVERTED. With no call lowered and `dist/` rebuilt, 88 rows fail, in under a
 *     minute with the build. With the regex engine building at its old rate, both
 *     peak-memory rows. With a unit of fuel buying 800 bytes, or a meter that does not stop:
 *     the charges, the peak-memory rows and what each review measured.
 *   - `normalize`: no length limit, a limit of 1,025, no charge, a charge by the length and
 *     not its square (the sweep over every code point fails), ASCII handed to the library,
 *     Latin-1 taken for ASCII, a form not judged before the text.
 *   - `localeCompare`: a length limit or a run limit on the receiver only, no run limit, the
 *     plain rate for everything, no charge; a list of locales that is only a length taken, a
 *     list or a tag or an option of any size, a locale or options for nothing, options
 *     dropped or missing `numeric`.
 *   - What builds: `repeat`, the pads, `join` (its separators, its elements, its slots, a
 *     number counted as one character), `Array.from`, `Array(n)` and a replacement (what it
 *     builds, its loop, a function's answers), each not charged or charged for the wrong
 *     thing; the peak-memory rows fail for each that amplifies, on Bun and in `node`.
 *   - What is lowered: `join` on a literal or `Array(n)` left as written, a typed array's
 *     `join` not seen, `join` wrapped on a string.
 *   - The verifier accepting `String.raw` called or held, an indent or a spread into
 *     `JSON.stringify`, `Array.fromAsync`, or not reserving `__pay`; an emitted meter that
 *     does not deduct.
 *   - A wrong guard is still caught by the differentials: a search falling back to the start
 *     of the needle, `` $` `` and `$'` swapped, `split` ignoring its limit, `$$` as two
 *     dollars (a sample of the 63 mutants of the earlier rounds, whose rows are unchanged).
 *   - ONE SIDE ONLY: the VM alone taking a longer string, calling Latin-1 ASCII, or dropping
 *     the run limit, fails the differential between the two.
 *
 * The rows that none of those fail are pins of what was already so, kept because the lowering
 * relies on it or must not disturb it: the spellings that were refused before this change,
 * the calls that are not guarded, a member named like a guarded method read as DATA,
 * JavaScript's own TypeError for a built-in called with no receiver, and the rows that pin
 * what the guard does not see.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import {
  compilePredicate,
  compilePredicateEntry,
  createPredicateEvaluator,
  emitVerifiedPredicate,
  PredicateFuelExhausted,
  trustPredicate,
  verifyPredicate,
} from './predicate'
import { compilePredicateSchema } from './predicate-schema'
import {
  COLLATE_FUEL_PER_CHAR,
  COLLATE_OPTIONS_FUEL,
  GUARDED_FUNCTION,
  GUARDED_METHODS,
  GUARDED_STRING_METHODS,
  LOCALE_FUEL,
  LOCALE_FUEL_PER_CHAR,
  LOCALE_LIST_MAX,
  LOCALE_TAG_MAX,
  lowerStringCalls,
  NORMALIZE_FUEL_PER_CHAR_SQUARED,
  PREDICATE_BYTES_PER_FUEL,
  PREDICATE_FUEL_PER_UNIT,
  STRING_GUARD_SOURCE,
  stringGuardSource,
  UNICODE_FUEL_PER_CHAR,
} from './predicate-strings'
import { PREDICATE_FUEL_PER_REGEX_STEP } from './predicate-regex'
import { tjs } from './index'
import * as sm from '../vm/string-methods'

const C = (...codes: number[]) => String.fromCharCode(...codes)
const ACUTE = C(0x301)
const BELOW = C(0x316)
/** A mark that also starts collation contractions: the cubic case. */
const TIBETAN = C(0xf71)
const HALFWIDTH = C(0xff9e)
/** `n` acutes then `n` graves-below: every one of the second half sorts before the first. */
const marks = (n: number) => ACUTE.repeat(n) + BELOW.repeat(n)

/** Generous: every bounded call here takes well under a millisecond or a few of them. */
const LIMIT_MS = 250

const TEXT_REFUSAL = `normalize takes text of at most ${sm.UNICODE_TEXT_MAX} characters, unless it is all ASCII`
const MARK_REFUSAL = `localeCompare takes at most ${sm.MARK_RUN_MAX} combining marks in a row`

const timed = <T>(f: () => T): { ms: number; out: T | string } => {
  const t = performance.now()
  let out: T | string
  try {
    out = f()
  } catch (e: any) {
    out =
      e instanceof PredicateFuelExhausted
        ? e.refused === undefined
          ? 'out of fuel'
          : `refused: ${e.refused}`
        : `threw ${e?.constructor?.name}`
  }
  return { ms: performance.now() - t, out }
}

/** A compiled entry (the raw result is returned: `compilePredicate` passes it through). */
const compiled = (body: string) =>
  compilePredicate(`function p(v) { return ${body} }`, ['p']).p

/** An emitted guard, evaluated: `(value) => boolean`. */
const emitted = (source: string, entry = 'p'): ((v: unknown) => boolean) => {
  const r = emitVerifiedPredicate(source, entry)
  if (!r.safe) throw new Error(r.diagnostics.map((d) => d.message).join('; '))
  return new Function(`"use strict"; return ${r.code}`)()
}

// ---------------------------------------------------------------- the guard's text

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

describe('the guard is one text, and it is what it says', () => {
  it('is plain ASCII, with the mark class in escapes', () => {
    // An invisible character pasted into this text would be a different class, silently.
    expect(/^[\x20-\x7e]+$/.test(STRING_GUARD_SOURCE)).toBe(true)
    expect(STRING_GUARD_SOURCE).toContain(
      'const run=/(?:^|[^\\p{M}\\uFF9E\\uFF9F])[\\p{M}\\uFF9E\\uFF9F]{31}/u;'
    )
  })

  it('tells ASCII from the rest with one class, in escapes', () => {
    const BS = String.fromCharCode(92)
    expect(STRING_GUARD_SOURCE).toContain(
      `const wide=/[${BS}u0080-${BS}uFFFF]/;`
    )
  })

  it("takes its limits from the VM's, by value, and its rates from this module's", () => {
    expect([
      sm.NATIVE_NEEDLE_MAX,
      sm.MARK_RUN_MAX,
      sm.UNICODE_TEXT_MAX,
    ]).toEqual([64, 30, 1024])
    expect(STRING_GUARD_SOURCE).toContain(`p.length>${sm.NATIVE_NEEDLE_MAX}?`)
    expect(STRING_GUARD_SOURCE).toContain(
      `if(s.length>${sm.UNICODE_TEXT_MAX})no('normalize takes`
    )
    expect(STRING_GUARD_SOURCE).toContain(
      `if(s.length>${sm.UNICODE_TEXT_MAX}||t.length>${sm.UNICODE_TEXT_MAX})no('localeCompare takes`
    )
    expect(STRING_GUARD_SOURCE).toContain(`]{${sm.MARK_RUN_MAX + 1}}/u;`)
    expect(sm.COMPAT_NONSTARTERS).toBe(C(0xff9e, 0xff9f))
    // The Unicode library's price is the VM's, converted: a step of its meter costs a
    // predicate what a step costs it when the regex engine spends one.
    const unit = sm.SCAN_STEPS_PER_CHAR * PREDICATE_FUEL_PER_REGEX_STEP
    const near = (a: number, b: number) => Math.abs(a - b) < 1e-9
    expect([
      near(PREDICATE_FUEL_PER_UNIT, unit),
      near(
        NORMALIZE_FUEL_PER_CHAR_SQUARED,
        sm.NORMALIZE_UNITS_PER_CHAR_SQUARED * unit
      ),
      near(UNICODE_FUEL_PER_CHAR, (1 + sm.UNICODE_SCAN_UNITS_PER_CHAR) * unit),
      near(COLLATE_FUEL_PER_CHAR, (1 + sm.COLLATE_UNITS_PER_CHAR) * unit),
    ]).toEqual([true, true, true, true])
    expect([
      PREDICATE_BYTES_PER_FUEL,
      PREDICATE_FUEL_PER_UNIT,
      NORMALIZE_FUEL_PER_CHAR_SQUARED,
      UNICODE_FUEL_PER_CHAR,
      COLLATE_FUEL_PER_CHAR,
      LOCALE_TAG_MAX,
      LOCALE_LIST_MAX,
      LOCALE_FUEL,
      LOCALE_FUEL_PER_CHAR,
      COLLATE_OPTIONS_FUEL,
    ]).toEqual([64, 0.05, 0.04, 0.45, 6.05, 64, 8, 40, 8, 64])
    // every charge in the text, as written: an amount paid before the built-in is called
    for (const charge of [
      '__pay(s.length*(s.length*0.04+0.45));return s.normalize(f)',
      '__pay((s.length+t.length)*(w===true?6.05:0.45));',
      '__pay(40+8*x.length)',
      '__pay(64);',
      '__pay(s.length*(c-c%1)/32);return s.repeat(c)',
      "if(f!=='')__pay(n/32)}return e===true?s.padEnd(l,f):s.padStart(l,f)",
      '__pay(n*0.05+k*(n>1?n-1:0)/32);',
      '__pay(t/32);return f.call(v,p)',
      'if(n>0)__pay(n/8)}}return f.call(v,x,h)',
      '__pay(n/8)}return A(...a)',
      '__pay(len/32);',
      '__pay(len/32+m.length*(q.length+1)*0.05);',
    ])
      expect([charge, STRING_GUARD_SOURCE.includes(charge)]).toEqual([
        charge,
        true,
      ])
    // and no other: twelve charges, and one more for a locale object the engine made
    expect(STRING_GUARD_SOURCE.split('__pay(').length - 1).toBe(13)
  })

  /** Ways of choosing among the guarded calls: the guard is assembled for the ones made. */
  const EVERY: string[] = [...GUARDED_METHODS, GUARDED_FUNCTION]
  const SUBSETS: string[][] = [
    EVERY,
    ...EVERY.map((m) => [m]),
    ['includes', 'split'],
    ['normalize', 'localeCompare'],
    ['replace', 'replaceAll'],
    ['lastIndexOf', 'normalize', 'replaceAll'],
    ['repeat', 'join', 'Array'],
    ['padStart', 'padEnd', 'from'],
  ]

  it('declares __sr and nothing else, whichever calls it is assembled for', () => {
    for (const methods of SUBSETS) {
      const text = stringGuardSource(methods)
      expect([methods, /^[\x20-\x7e]+$/.test(text)]).toEqual([methods, true])
      const kind = new Function(
        '__pay',
        `"use strict";${text}return typeof __sr`
      )(() => {})
      expect([methods, kind]).toEqual([methods, 'function'])
      expect(text.startsWith('const __sr=(()=>{')).toBe(true)
      expect(text.endsWith('})();')).toBe(true)
      // it always knows every guarded built-in, by function
      expect(text).toContain(
        "const nat=[''.includes,''.indexOf,''.lastIndexOf,''.split,''.normalize,''.localeCompare,''.replace,''.replaceAll,''.repeat,''.padStart,''.padEnd,[].join,A.from];"
      )
    }
    expect(GUARDED_METHODS.length).toBe(13)
    expect(stringGuardSource(EVERY)).toBe(STRING_GUARD_SOURCE)
    expect(stringGuardSource()).toBe(STRING_GUARD_SOURCE)
    // and is smaller for fewer: an emitted guard carries it
    const size = (m: string[]) => stringGuardSource(m).length
    expect(size(['repeat'])).toBeLessThan(1_000)
    expect(size(['normalize'])).toBeLessThan(1_200)
    expect(size(['join'])).toBeLessThan(1_350)
    expect(size(['includes'])).toBeLessThan(1_750)
    expect(size(['split'])).toBeLessThan(2_000)
    expect(size(['localeCompare'])).toBeLessThan(2_500)
    expect(size(['replace'])).toBeLessThan(3_200)
    expect(STRING_GUARD_SOURCE.length).toBeLessThan(7_100)
  })

  it('comes out of tjs() byte for byte: no later pass rewrites it', () => {
    // An emitted guard is spliced into a module TJS goes on rewriting. A `class` in this text
    // came out wrapped in a Proxy with validated methods, and a bare test would come out
    // inside `__tjs.toBool(…)`: in the search loop, that is a call per character.
    const { code } = tjs(`
Type Clean 'abc' {
  description: 'text in NFC'
  predicate(x) { return typeof x === 'string' && x.normalize('NFC') === x }
}
function accept(s: Clean) { return 'ok' }
`)
    expect(code).toContain(stringGuardSource(['normalize']))
    expect(code).toContain("__sr(x,'normalize').normalize('NFC')")
    // and so does what it spends fuel through
    expect(code).toContain(
      "const __pay = (n) => { if ((n >= 0) !== true) n = 1 / 0; if ((__f -= n) < 0) throw new RangeError('tjs:predicate-fuel'); };"
    )
    // and every part of it: a predicate that makes every guarded call carries the whole text
    const all = tjs(`
Type Busy 'abc' {
  description: 'every bounded call'
  predicate(x) {
    return typeof x === 'string' && x.includes(x) && x.indexOf(x) === 0 && x.lastIndexOf(x) === 0 &&
      x.split(x).length === 2 && x.normalize() === x && x.localeCompare(x) === 0 &&
      x.replace(x, '') === '' && x.replaceAll(x, '') === '' && x.repeat(2).length === 6 &&
      x.padStart(5).length === 5 && x.padEnd(5, '-') === 'abc--' && [x, x].join('-').length === 7 &&
      Array.from(x).length === 3 && Array(2).length === 2
  }
}
function accept(s: Busy) { return 'ok' }
`).code
    expect(all).toContain(STRING_GUARD_SOURCE)
    expect(new Function(`${all}\nreturn accept`)()('abc')).toBe('ok')
    expect(new Function(`${all}\nreturn accept`)()('abcd')?.name).toBe(
      'MonadicError'
    )
  })

  it('is carried only by a predicate that makes a guarded call, and only its part', () => {
    const plain = emitVerifiedPredicate('function p(x) { return x > 0 }', 'p')
    expect(plain.code).not.toContain('__sr')
    expect(plain.code).not.toContain('__pay')
    const rows: Array<[string, string, string]> = [
      ...GUARDED_STRING_METHODS.map((m): [string, string, string] => [
        m,
        `x.${m}('a') === 0`,
        `__sr(x,'${m}').${m}('a')`,
      ]),
      ['join', "x.join('a') === 0", "__sr(x,'join').join('a')"],
      ['from', 'Array.from(x).length === 0', "__sr(Array,'from').from(x)"],
      ['Array', 'Array(x).length === 0', '__sr(Array)(x)'],
    ]
    for (const [m, body, lowered] of rows) {
      const r = emitVerifiedPredicate(`function p(x) { return ${body} }`, 'p')
      expect([m, r.code!.includes(stringGuardSource([m]))]).toEqual([m, true])
      expect(r.code).toContain(lowered)
      // and what the guard spends fuel through, over the guard's own counter
      expect(r.code).toContain(
        "const __pay = (n) => { if ((n >= 0) !== true) n = 1 / 0; if ((__f -= n) < 0) throw new RangeError('tjs:predicate-fuel'); };"
      )
    }
    const two = emitVerifiedPredicate(
      'function p(x) { return x.split(x).length > x.normalize().length }',
      'p'
    )
    expect(two.code).toContain(stringGuardSource(['split', 'normalize']))
  })

  it('knows every guarded built-in, and refuses one whose bounded form it does not carry', () => {
    const UNBOUNDED =
      'refused: a built-in reached through an object is not one this predicate bounds'
    // A guard assembled for `includes` alone meets `normalize` under the name `includes`.
    // It cannot bound it, so it does not run it.
    const p = compiled('v.o.includes(v.x)')
    const o = { includes: ''.normalize, toString: () => 'e' + ACUTE }
    expect(o.includes('NFC')).toBe(C(0xe9))
    expect(timed(() => p({ o, x: 'NFC' })).out).toBe(UNBOUNDED)
    // an array's `join`, under that name, on a list that is only a length
    expect(
      timed(() => p({ o: { length: 1e7, includes: [].join }, x: '-' })).out
    ).toBe(UNBOUNDED)
    // The same call in a predicate that also calls `normalize` somewhere is bounded, and
    // inside the bounds answers what the built-in does.
    const both = compilePredicate(
      `function other(x) { return x.normalize() }
       function p(v) { return v.o.includes(v.x) }`,
      ['p']
    ).p
    expect(both({ o, x: 'NFC' })).toBe(C(0xe9))
    // a method called by its own name always carries its form
    expect(p({ o: new String('abc'), x: 'b' })).toBe(true)
  })
})

// ---------------------------------------------------------------- the lowering

describe('the lowering wraps the receiver and keeps the call', () => {
  const rows: Array<[string, string]> = [
    ['x => s.includes(x)', "x => __sr(s,'includes').includes(x)"],
    ['x => s?.includes(x)', "x => __sr(s,'includes')?.includes(x)"],
    ['x => s.includes?.(x)', "x => __sr(s,'includes').includes?.(x)"],
    ['x => (s.includes)(x)', "x => (__sr(s,'includes').includes)(x)"],
    ['x => s.includes`abc`', "x => __sr(s,'includes').includes`abc`"],
    [
      'x => a?.b?.lastIndexOf(x, 2).toFixed()',
      "x => __sr(a?.b,'lastIndexOf')?.lastIndexOf(x, 2).toFixed()",
    ],
    // the outer receiver begins where the inner one does: the outer opens first
    [
      "x => s.normalize('NFC').includes(x)",
      "x => __sr(__sr(s,'normalize').normalize('NFC'),'includes').includes(x)",
    ],
    // a sequence would read as two arguments
    ['x => (a, b).indexOf(x)', "x => (__sr((a, b),'indexOf')).indexOf(x)"],
    [
      'x => s.localeCompare(t.normalize()) < 0',
      "x => __sr(s,'localeCompare').localeCompare(__sr(t,'normalize').normalize()) < 0",
    ],
    // the three that take a string as plain text, whatever their arguments are
    ["x => s.split(',')", "x => __sr(s,'split').split(',')"],
    ["x => s.replace(/a/g, '')", "x => __sr(s,'replace').replace(/a/g, '')"],
    [
      'x => s?.replaceAll(p, (m) => m + m)',
      "x => __sr(s,'replaceAll')?.replaceAll(p, (m) => m + m)",
    ],
    [
      "x => s.split('.').map((y) => y.replaceAll('-', ''))",
      "x => __sr(s,'split').split('.').map((y) => __sr(y,'replaceAll').replaceAll('-', ''))",
    ],
    // the ones that build: a string's, an array's (a literal too: it may hold a spread), and
    // the two ways to make an array from a number
    ['x => s.repeat(n)', "x => __sr(s,'repeat').repeat(n)"],
    [
      'x => s.padStart(n, f).padEnd(m)',
      "x => __sr(__sr(s,'padStart').padStart(n, f),'padEnd').padEnd(m)",
    ],
    ['x => [...xs].join(s)', "x => __sr([...xs],'join').join(s)"],
    [
      'x => Array.from(v, (y) => y)',
      "x => __sr(Array,'from').from(v, (y) => y)",
    ],
    ['x => Array(n).join(s)', "x => __sr(__sr(Array)(n),'join').join(s)"],
    ['x => Array?.(n)', 'x => __sr(Array)?.(n)'],
    ['x => Array`5`', 'x => __sr(Array)`5`'],
    // `Array` as a value is not a call of it, and `Array.isArray` is not `Array`
    [
      'x => xs.map(Array) && Array.isArray(x)',
      'x => xs.map(Array) && Array.isArray(x)',
    ],
    // an array literal's method is the array's
    ["x => ['a', 'b'].includes(x)", "x => ['a', 'b'].includes(x)"],
    // not a guarded name
    ['x => s.startsWith(x) && s.at(0)', 'x => s.startsWith(x) && s.at(0)'],
  ]
  for (const [source, want] of rows)
    it(source, () => {
      expect(lowerStringCalls(source).source).toBe(want)
    })

  it('says which methods it lowered: the guard is assembled for those', () => {
    expect(
      [
        ...lowerStringCalls(
          'x => s.split(x).length + t.normalize().indexOf(x) + [1].includes(x)'
        ).methods,
      ].sort()
    ).toEqual(['indexOf', 'normalize', 'split'])
    expect(
      [
        ...lowerStringCalls('x => Array(x).join(s) + Array.from(x).length')
          .methods,
      ].sort()
    ).toEqual(['Array', 'from', 'join'])
    expect(lowerStringCalls('x => s.startsWith(x)').methods.size).toBe(0)
  })

  it('leaves a name shown to hold an array, and only that name', () => {
    expect(
      lowerStringCalls('x => T.includes(x) && U.includes(x)', new Set(['T']))
        .source
    ).toBe("x => T.includes(x) && __sr(U,'includes').includes(x)")
    // `join` is the array's own method and is what is bounded: lowered on that name too
    expect(lowerStringCalls('x => T.join(x)', new Set(['T'])).source).toBe(
      "x => __sr(T,'join').join(x)"
    )
  })

  // What decides `arrays`, seen through the emitted text.
  const lowered = (source: string, opts = {}) =>
    emitVerifiedPredicate(source, 'p', opts).code!.includes('__sr(')
  it('a keyword table beside the predicates is an array wherever it is named', () => {
    expect(
      lowered("const T = ['a', 'b']\nfunction p(x) { return T.includes(x) }")
    ).toBe(false)
  })
  it('but not where a parameter or a local of that name could be meant', () => {
    expect(
      lowered("const T = ['a']\nfunction p(T) { return T.includes('a') }")
    ).toBe(true)
    expect(
      lowered(
        "const T = ['a']\nfunction p(x) { const T = x; return T.includes('a') }"
      )
    ).toBe(true)
    expect(
      lowered(
        "const T = ['a']\nfunction h(x) { try { return x } catch (T) { return T.includes('a') } }\nfunction p(x) { return h(x) }"
      )
    ).toBe(true)
  })
  it('nor a table that is not an array literal', () => {
    expect(
      lowered("const T = 'abc'\nfunction p(x) { return T.includes(x) }")
    ).toBe(true)
    expect(
      lowered(
        "const T = Array.from('abc')\nfunction p(x) { return T.includes(x) }"
      )
    ).toBe(true)
  })
  it('a vouched constant is left alone only when the caller says it is an array', () => {
    const source = 'function p(x) { return NAMES.includes(x) }'
    const constants = new Set(['NAMES'])
    expect(lowered(source, { constants })).toBe(true)
    expect(lowered(source, { constants, constantArrays: constants })).toBe(
      false
    )
    // a name the source declares is the source's, whatever the caller says
    expect(
      lowered('function p(NAMES) { return NAMES.includes("a") }', {
        constants,
        constantArrays: constants,
      })
    ).toBe(true)
    // and `constantArrays` vouches for nothing by itself
    expect(
      emitVerifiedPredicate(source, 'p', { constantArrays: constants }).safe
    ).toBe(false)
  })
  it('TJS passes its array constants: the documented idiom carries no guard', () => {
    const { code } = tjs(`
const NAMES = ['a', 'b']
const PREFIX = 'ab'
Type Name 'a' {
  description: 'a name'
  predicate(x) { return NAMES.includes(x) }
}
Type Part 'a' {
  description: 'part of the prefix'
  predicate(x) { return typeof x === 'string' && PREFIX.includes(x) }
}
`)
    expect(code).toContain('NAMES.includes(x)')
    expect(code).toContain("__sr(PREFIX,'includes').includes(x)")
  })
})

// ---------------------------------------------------------------- the differential

/** What running `f` did: its value, or the class of what it threw. */
const outcome = (f: () => unknown) => {
  try {
    return { value: f() }
  } catch (e: any) {
    return { threw: e?.constructor?.name ?? typeof e }
  }
}

type Outcome = { value?: unknown; threw?: string }

/**
 * One expression over `v`, three ways: as JavaScript runs it, compiled, and emitted. The
 * emitted guard answers a boolean, so it is given the JavaScript result to compare with
 * (`Object.is`), and must throw what JavaScript threw.
 *
 * `refuses` says when the guard is to REFUSE what JavaScript would answer or throw (text past
 * a limit of `normalize` or `localeCompare`): then `compilePredicate` throws
 * `PredicateFuelExhausted` and the emitted guard answers false. It is decided by `refusalOf`,
 * which knows the documented limits and nothing of the guard's text.
 */
function threeWays(
  expr: string,
  refuses?: (v: Record<string, unknown>, want: Outcome) => boolean
) {
  const native = new Function('v', `"use strict"; return (${expr})`) as (
    v: unknown
  ) => unknown
  const viaCompile = compiled(expr)
  const viaEmit = emitted(
    `function p(v) { return Object.is((${expr}), v.want) }`
  )
  return (v: Record<string, unknown>) => {
    const answer = outcome(() => native(v))
    const got = outcome(() => viaCompile(v))
    const emit =
      'value' in answer
        ? outcome(() => viaEmit({ ...v, want: answer.value }))
        : outcome(() => viaEmit(v))
    const refused = refuses !== undefined && refuses(v, answer)
    const want: Outcome = refused ? { threw: 'PredicateFuelExhausted' } : answer
    const wantEmit: Outcome = refused
      ? { value: false }
      : 'value' in answer
      ? { value: true }
      : answer
    return { want, got, emit, wantEmit, refused }
  }
}

/** The text a value converts to, or '' where it converts to none. */
const textOf = (x: unknown): string => {
  try {
    return `${x}`
  } catch {
    return ''
  }
}
/**
 * What the guard REFUSES, decided from its documented limits and from nothing in its text:
 * the oracle of the differential. `text` is the receiver as text, `a`, `b` and `c` the
 * arguments. A refusal comes before any error the built-in would raise for the same call,
 * except the ones raised by converting what is measured (a form, the other string).
 *
 * Self-contained, so that its own source can be handed to a real `node` (`toString`).
 */
function refusalOf(
  m: string,
  text: string,
  a: unknown,
  b: unknown,
  c: unknown,
  L: { text: number; run: number; compat: string; tag: number; list: number }
): string | null {
  const wide = (s: string) => {
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) return true
    return false
  }
  const longRun = (s: string) => {
    let run = 0
    for (const ch of s)
      if (/^\p{M}$/u.test(ch) || L.compat.includes(ch)) {
        if (++run > L.run) return true
      } else run = 0
    return false
  }
  if (m === 'normalize') {
    // a form that is not one is the built-in's own error, whatever the text
    try {
      ''.normalize(a as string)
    } catch {
      return null
    }
    return wide(text) && text.length > L.text ? 'text' : null
  }
  if (m !== 'localeCompare') return null
  let that: string
  try {
    that = typeof a === 'string' ? a : `${a}`
  } catch {
    return null
  }
  if (text.length > L.text || that.length > L.text) return 'length'
  if ((wide(text) || wide(that)) && (longRun(text) || longRun(that)))
    return 'marks'
  // the locales: a tag, or a real array of a few
  if (typeof b === 'string') {
    if (b.length > L.tag) return 'locale'
  } else if (typeof b === 'object' && b !== null) {
    if (Array.isArray(b)) {
      if (b.length > L.list) return 'locale'
      for (let j = 0; j < b.length; j++) {
        if (!(j in b)) continue
        let x: unknown = b[j]
        if (typeof x === 'object' && x !== null)
          try {
            x = `${x}`
          } catch {
            return null
          }
        if (typeof x === 'string' && x.length > L.tag) return 'locale'
      }
    } else if ((b as { length?: unknown }).length !== undefined) return 'locale'
  }
  // the options that are text
  if (c !== undefined && c !== null)
    for (const k of [
      'usage',
      'localeMatcher',
      'collation',
      'caseFirst',
      'sensitivity',
    ]) {
      let x: unknown = (c as Record<string, unknown>)[k]
      if (x === undefined) continue
      if (typeof x !== 'string')
        try {
          x = `${x}`
        } catch {
          return null
        }
      if ((x as string).length > L.tag) return 'option'
    }
  return null
}
const ORACLE_LIMITS = {
  text: sm.UNICODE_TEXT_MAX,
  run: sm.MARK_RUN_MAX,
  compat: sm.COMPAT_NONSTARTERS,
  tag: LOCALE_TAG_MAX,
  list: LOCALE_LIST_MAX,
}
/** Does calling `m` on `r` run the STRING built-in of that name? (Then its limits apply.) */
function reaches(m: string, r: unknown): boolean {
  if (typeof r === 'string') return true
  if (typeof r !== 'object' || r === null) return false
  return (r as Record<string, unknown>)[m] === ('' as any)[m]
}
/** The same value (NaN is NaN, -0 is not 0), or the same class of error. */
const same = (a: Outcome, b: Outcome) =>
  'threw' in a || 'threw' in b
    ? a.threw === b.threw
    : Object.is(a.value, b.value)

/** A deterministic generator: the corpus is the same on every run. */
function lcg(seed: number) {
  let x = seed
  const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  return {
    rnd,
    int: (n: number) => Math.floor(rnd() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)],
  }
}

/** Text over a small alphabet in runs, to a length: where a failure table is exercised. */
function text(g: ReturnType<typeof lcg>, length: number): string {
  // 'a' and 'b' in runs, with an astral character and a lone surrogate now and then: the
  // search compares code units, and a needle may be cut inside a pair
  const units = ['a', 'b', 'ab', 'aab', C(0xd83d, 0xde00), C(0xd83d), 'A']
  let out = ''
  while (out.length < length) {
    const u = g.rnd() < 0.85 ? g.pick(['a', 'b']) : g.pick(units)
    out += u.repeat(1 + g.int(g.rnd() < 0.3 ? 40 : 4))
  }
  return out.slice(0, length)
}

const HAY_LENGTHS = [0, 1, 2, 30, 63, 64, 65, 66, 100, 300, 1500]
const NEEDLE_LENGTHS = [0, 1, 2, 31, 63, 64, 65, 66, 129, 700]

describe('a lowered search answers what JavaScript answers', () => {
  const SHAPES = (m: string) => ({
    'no argument': `v.r.${m}()`,
    'a needle': `v.r.${m}(v.a)`,
    'a needle and a position': `v.r.${m}(v.a, v.b)`,
    'through ?.': `v.r?.${m}(v.a, v.b)`,
    'an optional call': `v.r.${m}?.(v.a, v.b)`,
  })
  for (const m of ['includes', 'indexOf', 'lastIndexOf'] as const) {
    it(`${m}: strings either side of every threshold, every kind of position`, () => {
      const g = lcg(m.length * 7 + 3)
      const run = Object.values(SHAPES(m)).map((e) => threeWays(e))
      let rows = 0
      let long = 0
      let found = 0
      for (const hl of HAY_LENGTHS)
        for (const kl of NEEDLE_LENGTHS)
          for (let rep = 0; rep < 4; rep++) {
            const hay = text(g, hl)
            // cut from the haystack (a match is common), a near miss, or a stranger
            const kind = g.int(3)
            const from = g.int(Math.max(1, hl - kl + 1))
            let needle =
              kind === 0 || hl < kl ? text(g, kl) : hay.slice(from, from + kl)
            if (kind === 1 && needle.length > 1) {
              const at = g.int(needle.length)
              needle =
                needle.slice(0, at) +
                (needle[at] === 'a' ? 'b' : 'a') +
                needle.slice(at + 1)
            }
            if (
              needle.length > sm.NATIVE_NEEDLE_MAX &&
              hay.length > sm.NATIVE_NEEDLE_MAX
            )
              long++
            for (const pos of [
              undefined,
              0,
              1,
              -3,
              NaN,
              2.7,
              hay.length - needle.length,
              hay.length,
              hay.length + 9,
              Infinity,
              -Infinity,
              '3',
              null,
              true,
            ]) {
              const v = { r: hay, a: needle, b: pos }
              for (const f of run) {
                const r = f(v)
                rows++
                if (r.want.value !== -1 && r.want.value !== false) found++
                if (!same(r.got, r.want) || !same(r.emit, r.wantEmit))
                  expect({ m, hay, needle, pos, ...r }).toEqual({
                    m,
                    hay,
                    needle,
                    pos,
                    want: r.want,
                    got: r.want,
                    emit: r.wantEmit,
                    wantEmit: r.wantEmit,
                  })
              }
            }
          }
      // Apparatus: the guard's own search ran, and searches found things
      expect(rows).toBeGreaterThan(25_000)
      expect(long).toBeGreaterThan(60)
      expect(found).toBeGreaterThan(5_000)
    })
  }

  it('a near miss that overlaps the match: what the failure table is for', () => {
    // After matching most of the needle and failing, the search has to resume INSIDE what it
    // just matched. A table that falls back too far skips the real occurrence.
    const first = compiled('v.r.indexOf(v.a)')
    const last = compiled('v.r.lastIndexOf(v.a)')
    const has = compiled('v.r.includes(v.a)')
    for (const k of [40, 100, 700]) {
      const needle = 'a'.repeat(k) + 'b' + 'a'.repeat(k + 1) + 'c'
      const hay =
        'a'.repeat(k) + 'b' + 'a'.repeat(k + 1) + 'b' + 'a'.repeat(k + 1) + 'c'
      expect(hay.indexOf(needle)).toBe(k + 2)
      expect(first({ r: hay, a: needle })).toBe(k + 2)
      expect(has({ r: hay, a: needle })).toBe(true)
      // and backwards: the same trap, mirrored
      const rneedle = [...needle].reverse().join('')
      const rhay = [...hay].reverse().join('')
      expect(last({ r: rhay, a: rneedle })).toBe(rhay.lastIndexOf(rneedle))
      expect(rhay.lastIndexOf(rneedle)).toBe(0)
    }
  })

  it('periodic needles after a prefix of themselves, 3,000 of them', () => {
    // needle = a unit repeated, a break, the unit repeated again; haystack = a prefix of the
    // needle and then the needle, so a match can start inside the prefix
    const g = lcg(9)
    const letter = () => g.pick(['a', 'b'])
    const first = compiled('v.r.indexOf(v.a, v.b)')
    const last = compiled('v.r.lastIndexOf(v.a, v.b)')
    let early = 0
    let exact = 0
    for (let i = 0; i < 3_000; i++) {
      let unit = ''
      const period = 1 + g.int(7)
      while (unit.length < period) unit += letter()
      const needle =
        unit.repeat(10 + g.int(40)) +
        (g.rnd() < 0.5 ? letter() : '') +
        unit.repeat(g.int(40))
      if (needle.length <= sm.NATIVE_NEEDLE_MAX) continue
      const q = g.int(needle.length)
      const hay = needle.slice(0, q) + needle + 'ab' + needle.slice(q)
      const want = hay.indexOf(needle)
      if (want < q) early++
      else exact++
      const pos = g.pick([undefined, 0, 1, q, q + 1, hay.length - 3])
      expect({
        needle,
        q,
        pos,
        first: first({ r: hay, a: needle, b: pos }),
        last: last({ r: hay, a: needle, b: pos }),
      }).toEqual({
        needle,
        q,
        pos,
        first: hay.indexOf(needle, pos),
        last: hay.lastIndexOf(needle, pos),
      })
    }
    // Apparatus: both outcomes occur (a match inside the prefix, and one only after it)
    expect(early).toBeGreaterThan(200)
    expect(exact).toBeGreaterThan(200)
  })
})

/**
 * Every form a replacement can take for a STRING pattern. There are no captures, so `$1`,
 * `$10`, `$0` and `$<x>` are text; a `$` at the end, or before anything but `$ & \` '`, is a
 * `$`; and `$$$&` is a dollar and then the match.
 */
const TEMPLATES = [
  '',
  'x',
  '$',
  '$$',
  '$&',
  '$`',
  "$'",
  '$$$&',
  '$$&',
  '$&$',
  '$0',
  '$1',
  '$10',
  '$99',
  '$<x>',
  '$<',
  'a$',
  '$$$',
  '$$$$',
  '$&$&',
  "$'$`",
  "[$`|$&|$']",
  'pre$&post',
  '$x',
  '$ ',
  '$$1$$<a>$$',
  'ab'.repeat(40),
  '-'.repeat(20) + '$&' + '-'.repeat(20),
]
/** A limit as `split` reads it: ToUint32, and no limit at all for undefined. */
const LIMITS = [
  undefined,
  0,
  1,
  2,
  3,
  7,
  -1,
  2.7,
  NaN,
  Infinity,
  '2',
  null,
  true,
  4294967296,
  4294967297,
]

describe('split, replace and replaceAll answer what JavaScript answers', () => {
  /** A haystack and a needle: cut from it (a match is common), a near miss, or a stranger. */
  const pairs = (seed: number) => {
    const g = lcg(seed)
    const out: Array<[string, string]> = []
    for (const hl of HAY_LENGTHS)
      for (const kl of NEEDLE_LENGTHS)
        for (let rep = 0; rep < 4; rep++) {
          const hay = text(g, hl)
          const kind = g.int(3)
          const from = g.int(Math.max(1, hl - kl + 1))
          let needle =
            kind === 0 || hl < kl ? text(g, kl) : hay.slice(from, from + kl)
          if (kind === 1 && needle.length > 1) {
            const at = g.int(needle.length)
            needle =
              needle.slice(0, at) +
              (needle[at] === 'a' ? 'b' : 'a') +
              needle.slice(at + 1)
          }
          out.push([hay, needle])
          // and the needle several times over, so there is more than one match to find
          if (rep === 0 && needle.length > 0 && hl > 0)
            out.push([needle + hay + needle + needle + hay.slice(0, 7), needle])
        }
    return out
  }

  it('split: every limit, needles either side of 64', () => {
    const shapes = [
      'JSON.stringify(v.r.split(v.a))',
      'JSON.stringify(v.r.split(v.a, v.b))',
      'JSON.stringify(v.r?.split(v.a, v.b))',
    ].map((e) => threeWays(e))
    let rows = 0
    let long = 0
    let many = 0
    for (const [hay, needle] of pairs(31)) {
      if (
        needle.length > sm.NATIVE_NEEDLE_MAX &&
        hay.length > sm.NATIVE_NEEDLE_MAX
      )
        long++
      for (const limit of LIMITS)
        for (const f of shapes) {
          const r = f({ r: hay, a: needle, b: limit })
          rows++
          if (typeof r.want.value === 'string' && r.want.value.includes('","'))
            many++
          if (!same(r.got, r.want) || !same(r.emit, r.wantEmit))
            expect({ hay, needle, limit, got: r.got, emit: r.emit }).toEqual({
              hay,
              needle,
              limit,
              got: r.want,
              emit: r.wantEmit,
            })
        }
    }
    // Apparatus: the guard's own search ran, and strings were split into several pieces
    expect(rows).toBeGreaterThan(20_000)
    expect(long).toBeGreaterThan(80)
    expect(many).toBeGreaterThan(3_000)
  })

  for (const m of ['replace', 'replaceAll'] as const)
    it(`${m}: every form of replacement, needles either side of 64`, () => {
      const byTemplate = [`v.r.${m}(v.a, v.b)`, `v.r?.${m}(v.a, v.b)`].map(
        (e) => threeWays(e)
      )
      const byFunction = [
        // written in the predicate: it is called with the match, where it is, and the string
        `v.r.${m}(v.a, (m, i, w) => "<" + m.length + "@" + i + "/" + w.length + ">")`,
        // handed in with the value: with exactly those three arguments, and no receiver
        `v.r.${m}(v.a, v.f)`,
      ].map((e) => threeWays(e))
      const handed = function (this: unknown, ...args: unknown[]) {
        return `{${args.length}:${typeof this}:${String(args[1])}}`
      }
      let rows = 0
      let long = 0
      let changed = 0
      let n = 0
      for (const [hay, needle] of pairs(m.length)) {
        if (
          needle.length > sm.NATIVE_NEEDLE_MAX &&
          hay.length > sm.NATIVE_NEEDLE_MAX
        )
          long++
        // six templates a pair, so that every template meets every kind of pair
        const templates = [0, 1, 2, 3, 4, 5].map(
          (j) => TEMPLATES[(n * 7 + j) % TEMPLATES.length]
        )
        n++
        const check = (
          r: ReturnType<ReturnType<typeof threeWays>>,
          template: unknown
        ) => {
          rows++
          if (r.want.value !== hay) changed++
          if (!same(r.got, r.want) || !same(r.emit, r.wantEmit))
            expect({ hay, needle, template, got: r.got, emit: r.emit }).toEqual(
              {
                hay,
                needle,
                template,
                got: r.want,
                emit: r.wantEmit,
              }
            )
        }
        for (const template of templates)
          for (const f of byTemplate)
            check(f({ r: hay, a: needle, b: template }), template)
        for (const f of byFunction)
          check(f({ r: hay, a: needle, f: handed }), 'a function')
      }
      // Apparatus: the guard's own search ran, and replacements happened
      expect(rows).toBeGreaterThan(7_000)
      expect(long).toBeGreaterThan(80)
      expect(changed).toBeGreaterThan(2_000)
    })

  it('a replacement that is not a string is converted as JavaScript converts it', () => {
    const one = threeWays('v.r.replace(v.a, v.b)')
    const all = threeWays('v.r.replaceAll(v.a, v.b)')
    const hay = 'ab'.repeat(50) + 'c' + 'ab'.repeat(50)
    for (const needle of ['b', 'ab'.repeat(40), 'ab'.repeat(20) + 'c'])
      for (const replacement of [
        undefined,
        null,
        5,
        NaN,
        true,
        ['$&', 1],
        { toString: () => "$'" },
        new String('$$'),
        1n,
        Symbol('r'),
      ])
        for (const f of [one, all]) {
          const r = f({ r: hay, a: needle, b: replacement })
          if (!same(r.got, r.want) || !same(r.emit, r.wantEmit))
            expect({ needle, got: r.got, emit: r.emit }).toEqual({
              needle,
              got: r.want,
              emit: r.wantEmit,
            })
        }
  })

  it('matches do not overlap: a periodic needle, 1,500 of them', () => {
    // haystack = the unit many times over; needle = the unit a few times. Where a match ends
    // the next search begins, so `aaaa` split by `aa` is three pieces, not four.
    const g = lcg(77)
    const pieces = compiled('JSON.stringify(v.r.split(v.a, v.b))')
    const all = compiled('v.r.replaceAll(v.a, v.b)')
    const first = compiled('v.r.replace(v.a, v.b)')
    let longNeedles = 0
    for (let i = 0; i < 1_500; i++) {
      let unit = ''
      const period = 1 + g.int(5)
      while (unit.length < period) unit += g.pick(['a', 'b'])
      const needle = unit.repeat(1 + g.int(g.rnd() < 0.5 ? 6 : 60))
      const hay =
        unit.repeat(g.int(4)) +
        needle.repeat(1 + g.int(5)) +
        g.pick(['', 'a', 'b', unit]) +
        needle.repeat(g.int(3))
      if (needle.length > sm.NATIVE_NEEDLE_MAX) longNeedles++
      const limit = g.pick([undefined, 1, 2, 5])
      const template = g.pick(['', '-', '<$&>', '$$', "$`$'"])
      const wantAll = hay.replaceAll(needle, template)
      expect({
        needle,
        hay,
        pieces: pieces({ r: hay, a: needle, b: limit }),
        all: timed(() => all({ r: hay, a: needle, b: template })).out,
        first: first({ r: hay, a: needle, b: template }),
      }).toEqual({
        needle,
        hay,
        pieces: JSON.stringify(hay.split(needle, limit as number)),
        all: wantAll,
        first: hay.replace(needle, template),
      })
    }
    expect(longNeedles).toBeGreaterThan(300)
  })

  it('the empty string, as a haystack and as a pattern', () => {
    const calls = [
      'JSON.stringify(v.r.split(v.a))',
      'JSON.stringify(v.r.split(v.a, 2))',
      'v.r.replace(v.a, "<$&$`|$\'>")',
      'v.r.replaceAll(v.a, "<$&$`|$\'>")',
      'v.r.replaceAll(v.a, (m, i) => i)',
    ].map((e) => threeWays(e))
    for (const hay of ['', 'a', 'abc', 'ab'.repeat(40)])
      for (const needle of ['', 'a', hay, hay + 'x', 'ab'.repeat(40)])
        for (const f of calls) {
          const r = f({ r: hay, a: needle })
          if (!same(r.got, r.want) || !same(r.emit, r.wantEmit))
            expect({ hay, needle, got: r.got, emit: r.emit }).toEqual({
              hay,
              needle,
              got: r.want,
              emit: r.wantEmit,
            })
        }
  })

  it("a regex is still the engine's business, through the metered adapter", () => {
    // compilePredicate lowers a regex literal onto the linear engine, and the bounded form
    // hands a pattern with a Symbol.split or Symbol.replace method to the built-in, which
    // hands it to that. (An emitted guard certifies no regex literal.)
    const p = compilePredicate(
      `const WORD = /b+/g
       function pieces(s) { return s.split(/a+/).join('|') }
       function limited(s) { return s.split(/a+/, 2).join('|') }
       function one(s) { return s.replace(/(a)(b)/, '$2$1') }
       function every(s) { return s.replaceAll(WORD, (m) => m.length) }
       function named(s) { return s.replace(WORD, "[$&$']") }`,
      ['pieces', 'limited', 'one', 'every', 'named']
    )
    for (const s of ['', 'xaaybz', 'ab'.repeat(50), 'abba'.repeat(30) + 'c'])
      expect({
        s,
        pieces: p.pieces(s),
        limited: p.limited(s),
        one: p.one(s),
        every: p.every(s),
        named: p.named(s),
      }).toEqual({
        s,
        pieces: s.split(/a+/).join('|'),
        limited: s.split(/a+/, 2).join('|'),
        one: s.replace(/(a)(b)/, '$2$1'),
        every: s.replaceAll(/b+/g, (m) => String(m.length)),
        named: s.replace(/b+/g, "[$&$']"),
      })
    // and a pattern handed in with the value keeps its own protocol and its own errors
    const q = compilePredicate(
      `function all(v) { return v.s.replaceAll(v.p, 'x') }
       function parts(v) { return v.s.split(v.p).length }`,
      ['all', 'parts']
    )
    const s = 'ab'.repeat(50)
    expect(q.all({ s, p: /b/g })).toBe(s.replaceAll(/b/g, 'x'))
    expect(timed(() => q.all({ s, p: /b/ })).out).toBe('threw TypeError')
    expect(q.parts({ s, p: /b/ })).toBe(51)
    expect(q.parts({ s, p: { [Symbol.split]: () => ['mine'] } })).toBe(1)
  })
})

/** Receivers that are not strings, and what they must go on doing. */
const own = {
  includes: (x: unknown) => `own includes ${String(x)}`,
  indexOf: () => 7,
  lastIndexOf: () => 8,
  normalize: (f: unknown) => `own normalize ${String(f)}`,
  localeCompare: () => 3,
  split: (x: unknown) => ['own split', String(x)],
  replace: () => 'own replace',
  replaceAll: (x: unknown, y: unknown) => `own replaceAll ${typeof y}`,
  repeat: (n: unknown) => `own repeat ${String(n)}`,
  padStart: () => 'own padStart',
  padEnd: (n: unknown, f: unknown) => `own padEnd ${typeof f}`,
}
const OTHER_RECEIVERS: Array<[string, () => unknown]> = [
  ['an array of strings', () => ['a', 'b', 'ab', 'NFC']],
  ['an array with NaN and null', () => [1, NaN, 'x', null]],
  ['an empty array', () => []],
  ['a typed array', () => Uint8Array.of(1, 2, 3, 2)],
  ['a float array with NaN', () => Float64Array.of(1.5, NaN)],
  ['null', () => null],
  ['undefined', () => undefined],
  ['a number', () => 5],
  ['NaN', () => NaN],
  ['a boolean', () => true],
  ['a bigint', () => 10n],
  ['a symbol', () => Symbol('s')],
  ['a plain object', () => ({})],
  ['an object with no prototype', () => Object.create(null)],
  ['an object with methods of its own', () => ({ ...own })],
  [
    'an object whose members are data',
    () => ({ includes: ['x'], normalize: 1, repeat: 2 }),
  ],
  ['a function', () => () => 1],
  // These reach the string built-ins through a receiver that is not a string: the bounded
  // form runs, and inside the bounds it answers what the built-in does.
  ['a String object', () => new String('abcabcab')],
  ['a long String object', () => new String('ab'.repeat(200) + 'c')],
  [
    'a String object past the length limit, not ASCII',
    () => new String(('e' + ACUTE).repeat(600)),
  ],
  [
    'an object the built-ins were copied onto',
    () => ({
      includes: ''.includes,
      indexOf: ''.indexOf,
      lastIndexOf: ''.lastIndexOf,
      normalize: ''.normalize,
      localeCompare: ''.localeCompare,
      split: ''.split,
      replace: ''.replace,
      replaceAll: ''.replaceAll,
      repeat: ''.repeat,
      padStart: ''.padStart,
      padEnd: ''.padEnd,
      toString: () => 'ab'.repeat(60) + 'c',
    }),
  ],
]
/** A built-in under ANOTHER of the names: bounded only by a guard that carries it. */
const CROSSED = () => ({
  includes: ''.normalize,
  normalize: ''.lastIndexOf,
  split: ''.localeCompare,
  replace: ''.indexOf,
  indexOf: ''.replaceAll,
  localeCompare: ''.split,
  padStart: ''.repeat,
  repeat: ''.padEnd,
  padEnd: ''.padStart,
  toString: () => 'ab'.repeat(60) + 'NFC' + 'en',
})
const ARGUMENTS: Array<[string, () => unknown]> = [
  ['undefined', () => undefined],
  ['null', () => null],
  ['an empty string', () => ''],
  ['a letter', () => 'a'],
  ['two letters', () => 'ab'],
  ['a form', () => 'NFC'],
  ['another form', () => 'NFKD'],
  ['not a form', () => 'nfc'],
  ['a locale', () => 'de'],
  ['not a locale', () => 'not a locale !!'],
  ['a number', () => 2],
  ['NaN', () => NaN],
  ['true', () => true],
  ['a long string', () => 'ab'.repeat(40) + 'c'],
  ['an array of two', () => ['a', 'b']],
  // its TEXT is a long needle: converted once, then measured
  ['an array whose text is long', () => ['ab'.repeat(60) + 'c']],
  ['an object with a toString', () => ({ toString: () => 'ab' })],
  ['an object with a valueOf', () => ({ valueOf: () => 2 })],
  ['an object with options', () => ({ sensitivity: 'base', numeric: true })],
  ['a regex', () => /ab/],
  ['a String object', () => new String('ab')],
  ['a symbol', () => Symbol('a')],
  ['a bigint', () => 1n],
  // what a replacement can hold
  ['a template with the match', () => '[$&]'],
  ['a template with the rest of the string', () => "$'|$`"],
  ['a template of dollars', () => '$$$1$<n>$'],
  ['a function', () => (m: string, i: number) => `<${m.length}@${i}>`],
]

describe('a lowered call on anything answers, or throws, what JavaScript does', () => {
  const STRINGS = [
    '',
    'a',
    'abcabcab',
    'ab'.repeat(40) + 'c',
    'ab'.repeat(700) + 'c',
    // marks, ligatures and halfwidth forms: what normalization changes
    'e' + ACUTE + 'A' + C(0x30a) + C(0xfb01) + C(0xff76) + HALFWIDTH,
    ('a' + BELOW.repeat(15) + ACUTE.repeat(15)).repeat(30),
    // past the length limit, and with a run past the mark limit: refused where it matters
    ('a' + BELOW.repeat(15) + ACUTE.repeat(15)).repeat(40),
    'x' + ACUTE.repeat(40),
    C(0xd83d, 0xde00) + 'x' + C(0xd83d),
    'Resume',
    'r' + 'e' + ACUTE + 'sume' + ACUTE,
  ]
  /** Six call shapes of `m`, each with the arguments it passes (for what is refused). */
  const shapesOf = (m: string) => {
    // an array is compared by its text
    const show = (call: string) =>
      m === 'split' ? `JSON.stringify(${call})` : call
    const given =
      (...names: string[]) =>
      (v: Record<string, unknown>) =>
        names.map((n) => v[n])
    return (
      [
        [`v.r.${m}()`, given()],
        [`v.r.${m}(v.a)`, given('a')],
        [`v.r.${m}(v.a, v.b)`, given('a', 'b')],
        [`v.r.${m}(v.a, v.b, v.c)`, given('a', 'b', 'c')],
        [`v.r?.${m}(v.a, v.b)`, given('a', 'b')],
        [`v.r.${m}?.(v.a)`, given('a')],
      ] as const
    ).map(([call, args]) =>
      threeWays(show(call), (v) => {
        const [a, b, c] = args(v)
        return (
          reaches(m, v.r) &&
          refusalOf(m, textOf(v.r), a, b, c, ORACLE_LIMITS) !== null
        )
      })
    )
  }
  for (const m of GUARDED_STRING_METHODS) {
    it(`${m}: every receiver, every argument, six call shapes`, () => {
      const shapes = shapesOf(m)
      const receivers: Array<[string, () => unknown]> = [
        ...OTHER_RECEIVERS,
        ...STRINGS.map((s, i): [string, () => unknown] => [
          `string ${i}`,
          () => s,
        ]),
      ]
      const g = lcg(m.length)
      let rows = 0
      let threw = 0
      let answered = 0
      let refused = 0
      for (const [rn, r] of receivers)
        for (const [an, a] of ARGUMENTS) {
          // every second argument once, then a sample of thirds
          for (const [bn, b] of ARGUMENTS) {
            const [cn, c] = g.pick(ARGUMENTS)
            const f = g.pick(shapes)
            // fresh values each time: a call must not see what another did to them
            const res = f({ r: r(), a: a(), b: b(), c: c() })
            rows++
            if (res.refused) refused++
            else if ('threw' in res.want) threw++
            else answered++
            if (!same(res.got, res.want) || !same(res.emit, res.wantEmit))
              expect({ m, rn, an, bn, cn, ...res }).toEqual({
                m,
                rn,
                an,
                bn,
                cn,
                want: res.want,
                got: res.want,
                emit: res.wantEmit,
                wantEmit: res.wantEmit,
                refused: res.refused,
              })
          }
        }
      // Apparatus: every outcome is common, and the two that have limits met them
      expect(rows).toBeGreaterThan(20_000)
      expect(threw).toBeGreaterThan(1_000)
      expect(answered).toBeGreaterThan(3_000)
      if (m === 'normalize' || m === 'localeCompare')
        expect(refused).toBeGreaterThan(200)
      else expect(refused).toBe(0)
    })
  }

  it('a built-in under another of the names answers as the built-in does', () => {
    // In a predicate that calls every one, so the guard carries every form: `o.includes(x)`
    // is `normalize`, `o.split(x)` is `localeCompare`, and so on round.
    const every = `function every(x) { return [x.includes(x), x.indexOf(x), x.lastIndexOf(x), x.split(x), x.normalize(), x.localeCompare(x), x.replace(x, x), x.replaceAll(x, x), x.repeat(1), x.padStart(1), x.padEnd(1), [x].join(x)] }\n`
    const calls = [
      'v.r.includes(v.a)',
      'v.r.normalize(v.a, v.b)',
      'v.r.split(v.a)',
      'v.r.replace(v.a, v.b)',
      'JSON.stringify(v.r.localeCompare(v.a, v.b))',
      'v.r.indexOf(v.a, v.b)',
      'v.r.padStart(v.a)',
      'v.r.repeat(v.a, v.b)',
      'v.r.padEnd(v.a)',
    ]
    let rows = 0
    let answered = 0
    for (const call of calls) {
      const native = new Function('v', `"use strict"; return (${call})`)
      const viaCompile = compilePredicate(
        `${every}function p(v) { return ${call} }`,
        ['p']
      ).p
      const viaEmit = emitted(
        `${every}function p(v) { return Object.is((${call}), v.want) }`
      )
      for (const [an, a] of ARGUMENTS)
        for (const [bn, b] of ARGUMENTS) {
          const v = { r: CROSSED(), a: a(), b: b() }
          const want = outcome(() => native(v))
          const got = outcome(() => viaCompile(v))
          const emit =
            'value' in want
              ? outcome(() => viaEmit({ ...v, want: want.value }))
              : outcome(() => viaEmit(v))
          const wantEmit: Outcome = 'value' in want ? { value: true } : want
          rows++
          if ('value' in want) answered++
          if (!same(got, want) || !same(emit, wantEmit))
            expect({ call, an, bn, got, emit }).toEqual({
              call,
              an,
              bn,
              got: want,
              emit: wantEmit,
            })
        }
    }
    expect(rows).toBeGreaterThan(5_000)
    expect(answered).toBeGreaterThan(1_000)
  })

  it('a member that is DATA is still data: the receiver is handed back untouched', () => {
    const p = compiled('v.r.includes === v.r.includes && v.r.normalize')
    expect(p({ r: { includes: ['x'], normalize: 1 } })).toBe(1)
    const q = compiled('v.r.join === v.r.join && v.r.repeat')
    expect(q({ r: { join: ',', repeat: 3 } })).toBe(3)
  })
})

describe('join, Array.from and Array answer, or throw, what JavaScript does', () => {
  const sparse = () => {
    const a: unknown[] = Array(5)
    a[1] = 'x'
    a[4] = 2
    return a
  }
  const cyclic = () => {
    const a: unknown[] = [1]
    a.push(a, [a, 2])
    return a
  }
  const LISTS: Array<[string, () => unknown]> = [
    ['strings', () => ['a', 'bc', '', 'def']],
    [
      'every kind of element',
      () => [1, 2.5, -0, NaN, Infinity, null, undefined, true, false, 'x'],
    ],
    ['a bigint among them', () => [1, 10n ** 30n, 'x']],
    ['nested', () => [[1, [2, 3]], [], [[]], 'x']],
    [
      'objects',
      () => [
        {},
        { toString: () => 'T' },
        new String('s'),
        { valueOf: () => 9 },
      ],
    ],
    ['holes', sparse],
    ['a cycle', cyclic],
    ['empty', () => []],
    ['one', () => ['only']],
    ['a symbol among them', () => ['a', Symbol('s')]],
    [
      'numbers at their longest',
      () => [
        -1.7976931348623157e308, 5e-324, -2.2250738585072014e-308, 1e21,
        -123456789012345680000, 0.000001234567890123,
      ],
    ],
    [
      'a typed array',
      () => Float64Array.of(1.5, NaN, -0, -1.7976931348623157e308),
    ],
    ['a bigint array', () => BigInt64Array.of(1n, -2n)],
    [
      'an array-like with join put on it',
      () => ({ length: 3, 0: 'a', 2: 'c', join: [].join }),
    ],
    [
      'an array-like whose length is text',
      () => ({ length: '2', 0: 'a', 1: 'b', join: [].join }),
    ],
    ['an array-like with no length', () => ({ 0: 'a', join: [].join })],
    [
      'an array-like with a negative length',
      () => ({ length: -3, join: [].join }),
    ],
    ['a string', () => 'abc'],
    ['a String object', () => new String('abc')],
    [
      'an object with its own join',
      () => ({ join: (s: unknown) => `own ${String(s)}` }),
    ],
    ['an object whose join is data', () => ({ join: 'data' })],
    ['a set', () => new Set([1, 'a', 1])],
    ['a map', () => new Map([['k', 1]])],
    ['an array-like, no join', () => ({ length: 3, 0: 'a', 2: 'c' })],
    [
      'an array-like of length 2.7',
      () => ({ length: 2.7, 0: 'a', 1: 'b', 2: 'c' }),
    ],
    ['null', () => null],
    ['undefined', () => undefined],
    ['a number', () => 5],
    ['zero', () => 0],
    ['a fraction', () => 2.5],
    ['a negative number', () => -1],
    ['NaN', () => NaN],
    ['a number in text', () => '3'],
    ['true', () => true],
  ]
  const SEPARATORS: Array<[string, () => unknown]> = [
    ['undefined', () => undefined],
    ['null', () => null],
    ['empty', () => ''],
    ['a comma', () => ','],
    ['two characters', () => '--'],
    ['a number', () => 5],
    ['an array', () => ['x', 'y']],
    ['an object with a toString', () => ({ toString: () => '|' })],
    ['a symbol', () => Symbol('sep')],
    ['long', () => 'ab'.repeat(40)],
    ['a function', () => (x: unknown, i: number) => [x, i]],
    ['three', () => 3],
  ]
  const calls = [
    'v.r.join()',
    'v.r.join(v.a)',
    'v.r?.join(v.a)',
    'v.r.join?.(v.a)',
    'v.r.join(v.a, v.b)',
    '[...v.r].join(v.a)',
    '[v.r, v.r].join(v.a)',
    'JSON.stringify(Array.from(v.r))',
    'JSON.stringify(Array.from(v.r, v.a))',
    'JSON.stringify(Array.from(v.r, (x, i) => [i, x]))',
    'Array.from(v.r).length',
    'JSON.stringify(Array(v.r))',
    'JSON.stringify(Array(v.r, v.a))',
    'JSON.stringify(Array())',
    'Array(v.r).length',
    'JSON.stringify(Array(...[v.r]))',
    'JSON.stringify(Array?.(v.r))',
    'Array(v.r).join(v.a)',
    'Array.from({ length: v.r }).join(v.a)',
  ]
  for (const call of calls)
    it(call, () => {
      const f = threeWays(call)
      let rows = 0
      let threw = 0
      let answered = 0
      for (const [rn, r] of LISTS)
        for (const [an, a] of SEPARATORS) {
          const res = f({ r: r(), a: a(), b: 'ignored' })
          rows++
          if ('threw' in res.want) threw++
          else answered++
          if (!same(res.got, res.want) || !same(res.emit, res.wantEmit))
            expect({ call, rn, an, ...res }).toEqual({
              call,
              rn,
              an,
              want: res.want,
              got: res.want,
              emit: res.wantEmit,
              wantEmit: res.wantEmit,
              refused: false,
            })
        }
      // Apparatus: both outcomes happen (nothing can make `Array()` throw)
      expect(rows).toBe(LISTS.length * SEPARATORS.length)
      if (!call.includes('Array()')) expect(threw).toBeGreaterThan(0)
      expect(answered).toBeGreaterThan(5)
    })

  it('a name the source declares as `Array` is called as written', () => {
    const p = compilePredicate(
      `function Array(n) { return 'mine ' + n }
       function p(v) { return Array(v) }`,
      ['p']
    ).p
    expect(p(1e9)).toBe('mine 1000000000')
  })
})

describe('chains answer and throw as written', () => {
  const g = lcg(41)
  const long = text(g, 400)
  const VALUES: Array<Record<string, unknown>> = [
    {},
    { a: null, s: null, t: null },
    { a: {}, s: 'abc', t: 'abd', x: 'b' },
    { a: { b: null }, s: 'abc', t: 'ABC', x: 'z' },
    { a: { b: 'hello' }, s: 'hello', t: 'help', x: 'l' },
    { a: { b: ['l', 'x'] }, s: ['l'], t: 'x', x: 'l' },
    { a: { b: long }, s: long, t: long.slice(3), x: long.slice(200, 300) },
    { a: { b: long }, s: long, t: 'ab', x: long.slice(200, 300) + 'c' },
    { a: { b: 5 }, s: 5, t: 6, x: 5 },
    { a: { b: 'e' + ACUTE }, s: 'e' + ACUTE + 'ab', t: C(0xe9), x: C(0xe9) },
    { a: 'str', s: undefined, t: 'q', x: 'a', q: 1 },
  ]
  const EXPRESSIONS = [
    'v.a?.b?.includes(v.x)',
    'v.a?.b?.indexOf(v.x)',
    'v.a?.b?.lastIndexOf(v.x) ?? "none"',
    'v.a?.b?.normalize("NFD").length',
    'v.a?.b?.localeCompare(v.t)',
    'v.s?.includes(v.x)',
    'v.s?.indexOf(v.x).toFixed(1)',
    'v.s?.normalize()?.includes(v.x)',
    '(v.a?.b).includes(v.x)',
    '(v.a?.b)?.includes(v.x)',
    'v.a.b?.includes(v.x)',
    'v.s.includes?.(v.x)',
    '(v.s.includes)(v.x)',
    'v.s.normalize("NFD").includes(v.x)',
    'v.s.indexOf(v.t.normalize())',
    '(v.q, v.s).indexOf(v.x)',
    'v.s.includes`ab`',
    'v.s.normalize`NFD`.length',
    'v.s.localeCompare(v.t) < 0 ? v.s.lastIndexOf(v.x) : v.t.indexOf(v.x)',
    '[v.s, v.t].map((y) => y.includes(v.x)).join()',
    'v.s.includes(v.x) === v.t.includes(v.x) && !!v.a?.b?.includes(v.x)',
    'JSON.stringify(v.a?.b?.split(v.x))',
    'v.s?.split(v.x)?.join("|")',
    'v.a?.b?.repeat(2)?.padStart(v.n, v.x)',
    'v.a?.b?.join(v.x)?.includes(v.x)',
    'v.s.split(v.x).map((y) => y.replaceAll(v.t, "-")).join()',
    'v.a?.b?.replace(v.x, "[$&]")',
    'v.s?.replaceAll(v.x, v.t).length',
    '(v.a?.b).replaceAll(v.x, (m) => m.length)',
    'v.s.replace(v.x, v.t).split(v.t).length',
    'v.s.split`ab`.length',
  ]
  for (const expr of EXPRESSIONS)
    it(expr, () => {
      const f = threeWays(expr)
      let threw = 0
      for (const v of VALUES) {
        const r = f(v)
        if ('threw' in r.want) threw++
        if (!same(r.got, r.want) || !same(r.emit, r.wantEmit))
          expect({ v, got: r.got, emit: r.emit }).toEqual({
            v,
            got: r.want,
            emit: r.wantEmit,
          })
      }
      // Apparatus: these values make every one of these expressions throw at least once,
      // except the ones that guard every link
      const total =
        /^(JSON\.stringify\()?\(?v\.a\?\.b\)?\?\.(includes|indexOf|lastIndexOf|split|replace)/.test(
          expr
        )
      if (!total) expect(threw).toBeGreaterThan(0)
    })
})

// ---------------------------------------------------------------- the bounds

/** Runs `f` and reports the longest string the engine's own method was called on. */
function longestSeenBy<T>(
  method: 'normalize' | 'localeCompare',
  f: () => T
): { result: T; longest: number } {
  const proto = String.prototype as any
  const original = proto[method]
  let longest = -1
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

describe('the bounds', () => {
  const norm = compiled('v.normalize("NFC")')
  const cmp = compiled('v.a.localeCompare(v.b)')
  const cmpWith = compiled('v.a.localeCompare(v.b, v.l, v.o)')
  const refusal = (f: () => unknown) => {
    try {
      f()
      return 'accepted'
    } catch (e: any) {
      return e instanceof PredicateFuelExhausted
        ? e.refused ?? 'out of fuel'
        : `threw ${e?.constructor?.name}`
    }
  }
  const CAP = sm.UNICODE_TEXT_MAX
  const LENGTH = `localeCompare takes strings of at most ${CAP} characters`
  const LOCALE = `localeCompare takes a locale tag of at most ${LOCALE_TAG_MAX} characters, or an array of at most ${LOCALE_LIST_MAX} of them`
  const OPTION = `localeCompare takes option values of at most ${LOCALE_TAG_MAX} characters`
  const E_ACUTE = C(0xe9)

  it(`normalize takes ${CAP} characters that are not all ASCII, and not one more`, () => {
    for (const unit of [E_ACUTE, ACUTE, C(0x1161), C(0x4e00), HALFWIDTH]) {
      const most = unit.repeat(CAP)
      expect(norm(most)).toBe(most.normalize('NFC'))
      expect([unit, refusal(() => norm(most + unit))]).toEqual([
        unit,
        TEXT_REFUSAL,
      ])
    }
    // counted as a string's length is, in UTF-16 units: 512 letters outside the BMP are 1,024
    const astral = String.fromCodePoint(0x16d67)
    expect(refusal(() => norm(astral.repeat(CAP / 2)))).toBe('accepted')
    expect(refusal(() => norm(astral.repeat(CAP / 2) + 'a'))).toBe(TEXT_REFUSAL)
  })

  it('one character that is not ASCII, anywhere, brings the limit', () => {
    for (const s of [
      E_ACUTE + 'a'.repeat(CAP),
      'a'.repeat(CAP) + E_ACUTE,
      'a'.repeat(600) + C(0x80) + 'a'.repeat(600),
    ])
      expect(refusal(() => norm(s))).toBe(TEXT_REFUSAL)
    // U+007F is the last ASCII character
    const del = C(0x7f).repeat(5_000)
    expect(norm(del)).toBe(del)
  })

  it('all ASCII is answered at any length, and never reaches the library', () => {
    const long = 'The quick brown fox. '.repeat(50_000)
    const seen = longestSeenBy('normalize', () => norm(long))
    // the one call the library gets is the empty string, to judge the form
    expect([seen.result === long, seen.longest]).toEqual([true, 0])
    // that ASCII is its own normal form is true of every ASCII character, in every form
    const ascii = Array.from({ length: 128 }, (_, i) => C(i)).join('')
    for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD'])
      expect(ascii.normalize(form)).toBe(ascii)
  })

  it("a form that is not one is the built-in's own RangeError, whatever the text", () => {
    const any = compiled('v.s.normalize(v.f)')
    for (const s of [
      'abc',
      E_ACUTE,
      'a'.repeat(5_000),
      E_ACUTE.repeat(CAP + 1),
    ])
      expect([s.length, refusal(() => any({ s, f: 'nfc' }))]).toEqual([
        s.length,
        'threw RangeError',
      ])
    // and a form is converted once, as the built-in converts it
    expect(any({ s: 'e' + ACUTE, f: ['NFC'] })).toBe(E_ACUTE)
    expect(any({ s: 'abc', f: ['NFKD'] })).toBe('abc')
  })

  it('what the text HOLDS decides nothing: a run of marks is text like any other', () => {
    // The first bound refused a run of more than 30 marks. A guess about the library.
    for (const s of [
      'a' + marks(200),
      HALFWIDTH.repeat(900),
      String.fromCodePoint(0x1d165).repeat(500),
    ])
      expect(norm(s)).toBe(s.normalize('NFC'))
  })

  it(`localeCompare takes ${CAP} characters and not one more, either side, ASCII or not`, () => {
    for (const unit of ['ab', E_ACUTE + 'b']) {
      const at = unit.repeat(CAP / 2)
      const over = at + 'a'
      expect(cmp({ a: at, b: at })).toBe(0)
      expect(refusal(() => cmp({ a: over, b: 'x' }))).toBe(LENGTH)
      expect(refusal(() => cmp({ a: 'x', b: over }))).toBe(LENGTH)
      // an argument is measured as the text it becomes
      expect(refusal(() => cmp({ a: 'x', b: [over] }))).toBe(LENGTH)
    }
  })

  it(`localeCompare also refuses a run of more than ${sm.MARK_RUN_MAX} marks, in either string`, () => {
    const at = 'a' + marks(sm.MARK_RUN_MAX / 2)
    expect(cmp({ a: at, b: at + 'x' })).toBe(at.localeCompare(at + 'x'))
    expect(refusal(() => cmp({ a: at + ACUTE, b: 'x' }))).toBe(MARK_REFUSAL)
    expect(refusal(() => cmp({ a: 'x', b: at + ACUTE }))).toBe(MARK_REFUSAL)
    // many full runs, each inside the limit: taken, and answered as the built-in does
    const many = at.repeat(33)
    expect(cmp({ a: many, b: many + 'x' })).toBe(many.localeCompare(many + 'x'))
    // a run is counted wherever it is, and across the two halfwidth forms
    expect(
      refusal(() =>
        cmp({ a: 'x'.repeat(500) + ACUTE.repeat(31) + 'y', b: 'x' })
      )
    ).toBe(MARK_REFUSAL)
    expect(refusal(() => cmp({ a: 'a' + HALFWIDTH.repeat(31), b: 'x' }))).toBe(
      MARK_REFUSAL
    )
    expect(refusal(() => cmp({ a: 'a' + HALFWIDTH.repeat(30), b: 'x' }))).toBe(
      'accepted'
    )
    // a run that begins the text, or follows a line break or half of a surrogate pair
    for (const before of ['', '\n', C(0xd83d), 'a\n', C(0x2028)]) {
      expect([
        before,
        refusal(() => cmp({ a: before + marks(15), b: 'x' })),
      ]).toEqual([before, 'accepted'])
      expect([
        before,
        refusal(() => cmp({ a: before + marks(15) + ACUTE, b: 'x' })),
      ]).toEqual([before, MARK_REFUSAL])
    }
    // marks are counted, not UTF-16 units: thirty marks outside the BMP are sixty units
    const astral = String.fromCodePoint(0x1d165)
    expect(/^\p{M}$/u.test(astral)).toBe(true)
    expect(refusal(() => cmp({ a: 'a' + astral.repeat(30), b: 'x' }))).toBe(
      'accepted'
    )
    expect(refusal(() => cmp({ a: 'a' + astral.repeat(31), b: 'x' }))).toBe(
      MARK_REFUSAL
    )
  })

  /** What JavaScript does with the same call: its value, or the class of what it throws. */
  const native = (v: { a: string; b: string; l?: unknown; o?: unknown }) => {
    try {
      return v.a.localeCompare(v.b, v.l as any, v.o as any)
    } catch (e: any) {
      return `threw ${e?.constructor?.name}`
    }
  }
  const lowered = (v: { a: string; b: string; l?: unknown; o?: unknown }) => {
    const r = refusal(() => cmpWith(v))
    return r === 'accepted' ? cmpWith(v) : r
  }

  it(`a locale tag takes ${LOCALE_TAG_MAX} characters, a list ${LOCALE_LIST_MAX} tags, and a list is a real array`, () => {
    const v = { a: 'a', b: 'B' }
    // private-use subtags: a valid tag of any length
    const tagOf = (n: number) =>
      ('en-x-' + 'abcdefgh-'.repeat(8)).slice(0, n - 5) + 'vwxyz'
    expect([tagOf(64).length, tagOf(65).length]).toEqual([64, 65])
    expect(native({ ...v, l: tagOf(65) })).toBe(native({ ...v, l: 'en' }))
    expect(lowered({ ...v, l: tagOf(64) })).toBe(native({ ...v, l: tagOf(64) }))
    expect(lowered({ ...v, l: tagOf(65) })).toBe(LOCALE)
    const eight = ['en', 'de', 'fr', 'sv', 'ja', 'zh', 'ar', 'tr']
    expect(lowered({ ...v, l: eight })).toBe(native({ ...v, l: eight }))
    expect(lowered({ ...v, l: [...eight, 'es'] })).toBe(LOCALE)
    // a tag in a list is held to the same length, as the text it becomes
    expect(lowered({ ...v, l: ['en', tagOf(65)] })).toBe(LOCALE)
    expect(lowered({ ...v, l: [{ toString: () => tagOf(65) }] })).toBe(LOCALE)
    expect(lowered({ ...v, l: [{ toString: () => 'sv' }] })).toBe(
      native({ ...v, l: [{ toString: () => 'sv' }] })
    )
    // A list that is not an array is refused: the engine would count to its `length`
    // (`{ length: 100000000 }` took 0.6 s on Bun and 0.8 s on Node, from 21 bytes of JSON).
    const counted = timed(() =>
      refusal(() => cmpWith({ ...v, l: { length: 1e8 } }))
    )
    expect({ out: counted.out, quick: counted.ms < LIMIT_MS }).toEqual({
      out: LOCALE,
      quick: true,
    })
    expect(lowered({ ...v, l: { 0: 'de', length: 1 } })).toBe(LOCALE)
    expect(lowered({ ...v, l: new String('de') })).toBe(LOCALE)
    // everything else is JavaScript's: its answers and its errors
    for (const l of [
      undefined,
      'de',
      'sv',
      '!!',
      'x',
      5,
      true,
      {},
      [],
      ['de'],
      [5],
      [null],
      null,
    ])
      expect([String(l), lowered({ ...v, l })]).toEqual([
        String(l),
        native({ ...v, l }),
      ])
    // and the locale decides, as it does in JavaScript: a-umlaut sorts after z in Swedish
    const umlaut = C(0xe4)
    expect(native({ a: 'z', b: umlaut, l: 'sv' })).toBe(-1)
    expect(native({ a: 'z', b: umlaut, l: 'de' })).toBe(1)
    for (const l of ['sv', 'de'])
      expect(lowered({ a: 'z', b: umlaut, l })).toBe(
        native({ a: 'z', b: umlaut, l })
      )
  })

  it(`an option takes ${LOCALE_TAG_MAX} characters, converted once`, () => {
    for (const [a, b, o] of [
      ['a', 'A', { sensitivity: 'base' }],
      ['a', 'A', { sensitivity: 'case' }],
      ['10', '9', { numeric: true }],
      ['10', '9', { numeric: false }],
      ['10', '9', { numeric: 'yes' }],
      ['a', 'A', { caseFirst: 'upper' }],
      ['a-b', 'ab', { ignorePunctuation: true }],
      ['a', 'b', { usage: 'search', localeMatcher: 'lookup' }],
      ['a', 'b', { collation: 'phonebk' }],
      ['a', 'A', { sensitivity: ['base'] }],
      ['a', 'b', {}],
      ['a', 'b', 'base'],
      ['a', 'b', 7],
      ['a', 'b', null],
      // not one of its values: the built-in's own RangeError
      ['a', 'b', { sensitivity: 'loud' }],
      ['a', 'b', { usage: 'x'.repeat(LOCALE_TAG_MAX) }],
    ] as const)
      expect([JSON.stringify(o), lowered({ a, b, o })]).toEqual([
        JSON.stringify(o),
        native({ a, b, o }),
      ])
    // past the limit it is refused, whichever option it is, and as the text it becomes
    const long = 'x'.repeat(LOCALE_TAG_MAX + 1)
    for (const key of [
      'usage',
      'localeMatcher',
      'collation',
      'caseFirst',
      'sensitivity',
    ])
      expect([key, lowered({ a: 'a', b: 'b', o: { [key]: long } })]).toEqual([
        key,
        OPTION,
      ])
    expect(lowered({ a: 'a', b: 'b', o: { collation: [long] } })).toBe(OPTION)
    // A long `collation` is quadratic on Node: 0.5 s for 400,000 characters.
    const r = timed(() =>
      refusal(() =>
        cmpWith({ a: 'a', b: 'b', o: { collation: 'abc-'.repeat(100_000) } })
      )
    )
    expect({ out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
      out: OPTION,
      quick: true,
    })
  })

  it(`a needle of ${sm.NATIVE_NEEDLE_MAX} and one of ${
    sm.NATIVE_NEEDLE_MAX + 1
  } answer alike`, () => {
    const first = compiled('v.r.indexOf(v.a)')
    const last = compiled('v.r.lastIndexOf(v.a)')
    const has = compiled('v.r.includes(v.a)')
    const hay = 'ab'.repeat(200) + 'c' + 'ab'.repeat(200)
    for (const k of [sm.NATIVE_NEEDLE_MAX, sm.NATIVE_NEEDLE_MAX + 1]) {
      const present = hay.slice(380, 380 + k)
      const absent = present.slice(0, k - 1) + 'z'
      for (const needle of [present, absent])
        expect([
          k,
          first({ r: hay, a: needle }),
          last({ r: hay, a: needle }),
          has({ r: hay, a: needle }),
        ]).toEqual([
          k,
          hay.indexOf(needle),
          hay.lastIndexOf(needle),
          hay.includes(needle),
        ])
    }
  })

  const all = compiled('v.s.replaceAll(v.p, v.r)')
  const one = compiled('v.s.replace(v.p, v.r)')

  it('what an author writes is answered, as JavaScript answers it', () => {
    const quotes = '"'.repeat(3_000)
    expect(all({ s: quotes, p: '"', r: '&quot;' })).toBe(
      quotes.replaceAll('"', '&quot;')
    )
    const tabs = 'a\tb\t'.repeat(1_000)
    expect(all({ s: tabs, p: '\t', r: ' '.repeat(8) })).toBe(
      tabs.replaceAll('\t', ' '.repeat(8))
    )
    const text = 'the cat sat on the mat. '.repeat(200)
    for (const [p, r] of [
      ['cat', 'dog'],
      [' ', ''],
      ['the', '<b>$&</b>'],
      ['mat', '[$`]'],
    ]) {
      expect(all({ s: text.slice(0, 600), p, r })).toBe(
        text.slice(0, 600).replaceAll(p, r)
      )
      expect(one({ s: text, p, r })).toBe(text.replace(p, r))
    }
    expect(all({ s: 'a-b-c', p: '-', r: 'x'.repeat(1_000) })).toBe(
      'a-b-c'.replaceAll('-', 'x'.repeat(1_000))
    )
    // and a sixteen-fold result, which the first bound refused: a megabyte from 60 KB
    const wide = 'a'.repeat(60_000)
    expect(all({ s: wide, p: 'a', r: 'x'.repeat(17) }).length).toBe(1_020_000)
  })

  it('a replacement FUNCTION is called once a match, and what its answers add up to is paid for', () => {
    const byFunction = compiled('v.s.replaceAll(v.p, (m) => v.r)')
    const s = 'a'.repeat(1_000)
    const r = 'x'.repeat(100)
    expect(byFunction({ s, p: 'a', r })).toBe(s.replaceAll('a', () => r))
    // each call is a function entry, and fuel is what bounds those
    const tight = compilePredicate(
      'function p(v) { return v.s.replaceAll(v.p, (m) => v.r) }',
      ['p'],
      { fuel: 100 }
    ).p
    expect(refusal(() => tight({ s, p: 'a', r }))).toBe('out of fuel')
    // and a function that answers the whole string for every match builds its square
    const whole = compiled('v.s.replaceAll("a", (m, i, w) => w).length')
    for (const n of AMPLIFIED_SIZES) {
      const t = timed(() => whole({ s: 'a'.repeat(n) }))
      expect({ n, out: t.out, quick: t.ms < LIMIT_MS }).toEqual({
        n,
        out: 'out of fuel',
        quick: true,
      })
    }
    expect(whole({ s: 'aaa' })).toBe(9)
  })
})

// ---------------------------------------------------------------- what was measured

/**
 * The predicates of the finding. Sizes are those at which the unfixed code takes about a
 * second on the slower engine, twice: a regression costs seconds, and is told apart from a
 * slow machine by the outcome beside the time.
 */
const NORMALIZE_SIZES = [15_000, 30_000]
/** `contraction(n)` is 2n + 1 characters: both sizes are inside the length limit. */
const COMPARE_SIZES = [255, 510]
const SEARCH_SIZES = [500_000, 1_000_000]
/** `'a'.repeat(n).replaceAll('a', "$'")` is n(n - 1) / 2 characters: 50 and 200 million. */
const AMPLIFIED_SIZES = [10_000, 20_000]
const midMiss = (k: number) => 'a'.repeat(k) + 'b' + 'a'.repeat(k)
const contraction = (n: number) => ({
  a: 'a' + ACUTE.repeat(n) + TIBETAN.repeat(n),
  b: 'a' + TIBETAN.repeat(n),
})

describe('the measured predicates answer or refuse at once (Bun)', () => {
  it('normalize, through compilePredicate', () => {
    const p = compilePredicate(
      "function p(v) { return v.normalize('NFC') === v }",
      ['p']
    ).p
    for (const n of NORMALIZE_SIZES) {
      const r = timed(() => p(marks(n)))
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: `refused: ${TEXT_REFUSAL}`,
        quick: true,
      })
    }
    expect(p('e' + ACUTE)).toBe(false)
    expect(p(C(0xe9))).toBe(true)
  })

  it('normalize on what the second review measured: a letter, and marks joined by jamo', () => {
    // 100,000 of U+16D67, which is a letter and so in no run of marks: 3.5 s through the
    // first guard, with no refusal (R2-B1). Runs of three marks joined by a Hangul jamo.
    const p = compilePredicate(
      "function p(v) { return v.normalize('NFC') === v }",
      ['p']
    ).p
    const KIRAT = String.fromCodePoint(0x16d67)
    for (const s of [
      KIRAT.repeat(50_000),
      KIRAT.repeat(100_000),
      (ACUTE.repeat(3) + C(0x1161)).repeat(25_000),
      (ACUTE + BELOW + ACUTE + C(0x11a8)).repeat(25_000),
      (String.fromCodePoint(0x113c2).repeat(30) + C(0x1161)).repeat(3_000),
    ]) {
      const r = timed(() => p(s))
      expect({ n: s.length, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n: s.length,
        out: `refused: ${TEXT_REFUSAL}`,
        quick: true,
      })
    }
    // inside the limit they are answered, as the built-in answers
    for (const s of [
      KIRAT.repeat(512),
      (ACUTE.repeat(3) + C(0x1161)).repeat(256),
    ])
      expect(p(s)).toBe(s.normalize('NFC') === s)
  })

  it('localeCompare on a run that starts contractions, inside the length limit', () => {
    const p = compilePredicate(
      'function p(v) { return v.a.localeCompare(v.b) === 0 }',
      ['p']
    ).p
    for (const n of COMPARE_SIZES) {
      const v = contraction(n)
      expect(v.a.length).toBeLessThanOrEqual(sm.UNICODE_TEXT_MAX)
      const r = timed(() => p(v))
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: `refused: ${MARK_REFUSAL}`,
        quick: true,
      })
    }
    expect(p({ a: 'a', b: 'a' })).toBe(true)
  })

  it('includes, indexOf and lastIndexOf with a long needle', () => {
    const p = compilePredicate(
      `function has(v) { return v.hay.includes(v.needle) }
       function first(v) { return v.hay.indexOf(v.needle) }
       function last(v) { return v.hay.lastIndexOf(v.needle) }`,
      ['has', 'first', 'last']
    )
    for (const n of SEARCH_SIZES) {
      const hay = 'a'.repeat(n)
      // absent (the mismatch is in the middle), and present only at the far end
      const absent = { hay, needle: midMiss(5_000) }
      const tail = { hay: hay + midMiss(5_000), needle: midMiss(5_000) }
      const head = { hay: midMiss(5_000) + hay, needle: midMiss(5_000) }
      for (const [name, v, want] of [
        ['has', absent, false],
        ['first', absent, -1],
        ['last', absent, -1],
        ['has', tail, true],
        ['first', tail, n],
        ['last', head, 0],
      ] as const) {
        const r = timed(() => p[name](v))
        expect({ name, n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
          name,
          n,
          out: want,
          quick: true,
        })
      }
    }
  })

  it('split, replace and replaceAll with a long needle that is not a literal', () => {
    // The same search, through the three methods that take a string as plain text. Measured
    // before they were bounded: `(v) => v.hay.split(v.needle).length` 554 ms at 500,000
    // characters and 1.1 s at a million, on both engines; replace and replaceAll the same.
    const p = compilePredicate(
      `function pieces(v) { return v.hay.split(v.needle).length }
       function first(v) { return v.hay.replace(v.needle, 'x').length }
       function all(v) { return v.hay.replaceAll(v.needle, 'x').length }`,
      ['pieces', 'first', 'all']
    )
    const needle = midMiss(5_000)
    for (const n of SEARCH_SIZES) {
      const hay = 'a'.repeat(n)
      // absent (the mismatch is in the middle), and present at both ends
      const absent = { hay, needle }
      const twice = { hay: needle + hay + needle, needle }
      for (const [name, v, want] of [
        ['pieces', absent, 1],
        ['first', absent, n],
        ['all', absent, n],
        ['pieces', twice, 3],
        ['first', twice, n + needle.length + 1],
        ['all', twice, n + 2],
      ] as const) {
        const r = timed(() => p[name](v))
        expect({ name, n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
          name,
          n,
          out: want,
          quick: true,
        })
      }
    }
  })

  it("$' and $` copy the rest of the string at every match: out of fuel, at two sizes, at once", () => {
    // 'a' n times over, every 'a' replaced by what follows it: n(n - 1) / 2 characters.
    // Natively that is 50 million from 10,000 characters and 200 million from 20,000 (852 MB
    // resident on Bun); at 40,000 Node throws a RangeError.
    const all = compiled('v.s.replaceAll(v.p, v.r)')
    for (const n of AMPLIFIED_SIZES)
      for (const [template, p] of [
        ["$'", 'a'],
        ['$`', 'a'],
        ["<$'$`>", 'aa'],
      ]) {
        const r = timed(() => all({ s: 'a'.repeat(n), p, r: template }))
        expect({ n, template, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
          n,
          template,
          out: 'out of fuel',
          quick: true,
        })
      }
  })

  it('a replacement loop that builds nothing is still work: matches x template pieces', () => {
    // `replaceAll('', '$&'.repeat(n))`: every position matches the empty string, and each
    // match walks a template of n references to it. 11.1 s at n = 40,000 through the first
    // guard, which bounded only what was BUILT, and this builds nothing (r2-m7).
    const all = compiled('v.s.replaceAll(v.p, v.r).length')
    for (const n of [20_000, 40_000]) {
      const r = timed(() => all({ s: 'a'.repeat(n), p: '', r: '$&'.repeat(n) }))
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: 'out of fuel',
        quick: true,
      })
    }
    // a small one is answered, as the built-in answers
    expect(all({ s: 'abc', p: '', r: '$&$&-' })).toBe(
      'abc'.replaceAll('', '$&$&-').length
    )
  })

  it('through compilePredicateSchema at fuel 10: invalid, and it says why', () => {
    const check = compilePredicateSchema(
      {
        type: 'string',
        $predicate: trustPredicate("(v) => v.normalize('NFC') === v"),
      },
      { fuel: 10 }
    )
    for (const n of NORMALIZE_SIZES) {
      const r = timed(() => check(marks(n)))
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: {
          valid: false,
          errors: [
            {
              path: '/',
              message: `failed predicate at / (it refused the value: ${TEXT_REFUSAL})`,
            },
          ],
        },
        quick: true,
      })
    }
    expect(check(C(0xe9)).valid).toBe(true)
  })

  it('through the evaluator: false', () => {
    const source = trustPredicate('(v) => v.a.localeCompare(v.b) < 0')
    const evaluate = createPredicateEvaluator()
    for (const n of COMPARE_SIZES) {
      const r = timed(() => evaluate(source, contraction(n)))
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: false,
        quick: true,
      })
    }
    expect(evaluate(source, { a: 'a', b: 'b' })).toBe(true)
  })

  it('through an emitted guard: false', () => {
    const guard = emitted("function p(v) { return v.normalize('NFC') !== v }")
    for (const n of NORMALIZE_SIZES) {
      // the predicate would answer TRUE for this value if it ran: a refusal is not a pass
      const r = timed(() => guard(marks(n)))
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: false,
        quick: true,
      })
    }
    expect(guard('e' + ACUTE)).toBe(true)
    const search = emitted('function p(v) { return v.hay.includes(v.needle) }')
    const pieces = emitted(
      'function p(v) { return v.hay.split(v.needle).length === 2 }'
    )
    const swapped = emitted(
      "function p(v) { return v.hay.replaceAll(v.needle, '<$&>').length === v.hay.length + 2 }"
    )
    for (const n of SEARCH_SIZES) {
      const v = { hay: 'a'.repeat(n) + midMiss(5_000), needle: midMiss(5_000) }
      for (const [name, guard] of [
        ['includes', search],
        ['split', pieces],
        ['replaceAll', swapped],
      ] as const) {
        const r = timed(() => guard(v))
        expect({ name, n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
          name,
          n,
          out: true,
          quick: true,
        })
      }
    }
    // and a replacement its fuel cannot pay for is not a pass
    const amplified = emitted(
      'function p(v) { return v.s.replaceAll("a", v.r).length > 0 }'
    )
    expect(amplified({ s: 'aaa', r: "$'" })).toBe(true)
    for (const n of AMPLIFIED_SIZES) {
      const r = timed(() => amplified({ s: 'a'.repeat(n), r: "$'" }))
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: false,
        quick: true,
      })
    }
  })

  it('through a TJS Type whose predicate calls normalize', () => {
    const { code } = tjs(`
Type Clean 'abc' {
  description: 'text in NFC'
  predicate(x) { return typeof x === 'string' && x.normalize('NFC') === x }
}
function accept(s: Clean) { return 'ok' }
`)
    const accept = new Function(`${code}\nreturn accept`)()
    expect(accept('abc')).toBe('ok')
    expect(accept('e' + ACUTE)?.name).toBe('MonadicError')
    for (const n of NORMALIZE_SIZES) {
      const r = timed(() => accept(marks(n))?.name)
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: 'MonadicError',
        quick: true,
      })
    }
  })
})

describe('no receiver reaches a built-in unbounded', () => {
  // Each of these verifies. Each CALLS a guarded built-in through something that is not what
  // its name suggests, or hands it an argument that is only large once converted. The outcome
  // is the deterministic check; a hostile value must not buy time either.
  const hostile = marks(NORMALIZE_SIZES[0])
  const REFUSED = `refused: ${TEXT_REFUSAL}`
  const UNBOUNDED =
    'refused: a built-in reached through an object is not one this predicate bounds'
  const FUEL = 'out of fuel'
  const manyByMany = () => ({
    xs: Array.from({ length: 20_000 }, () => 'a'),
    sep: 'x'.repeat(20_000),
  })
  const rows: Array<[string, string, unknown, unknown]> = [
    [
      'a String object',
      '(v) => Object(v).normalize("NFC") === v',
      hostile,
      REFUSED,
    ],
    // (An ARRAY written by a key built at run time no longer verifies at all, since 0.14.7:
    // `predicate-builtins.test.ts`, "an array a predicate makes is as long as what was put in
    // it". The two halves of that row are kept: an array carrying the built-in under its own
    // name, and an object given it by a key built at run time.)
    [
      'a built-in put on an array, under its own name',
      '(v) => { const o = [v]; o.normalize = "".normalize; return o.normalize("NFC") === v }',
      hostile,
      REFUSED,
    ],
    [
      'a built-in put on an object, by a key built at run time',
      '(v) => { const k = ["norm", "alize"].join(""); const o = { toString: () => v }; o[k] = ""[k]; return o.normalize("NFC") === v }',
      hostile,
      REFUSED,
    ],
    [
      'a built-in put on an object under another name, in a predicate that bounds it',
      '(v) => { const o = { includes: "".normalize, toString: () => v }; return o.includes("NFC") === v.normalize("NFC") }',
      hostile,
      REFUSED,
    ],
    [
      'a built-in put on an object under another name, in a predicate that does not',
      '(v) => { const o = { includes: "".normalize, toString: () => v }; return o.includes("NFC") === v }',
      hostile,
      UNBOUNDED,
    ],
    // The call that looks safest: a short LITERAL argument. The name says `split`, the
    // function is a collation of the value.
    [
      'a built-in under another name, called with a literal',
      '(v) => { const o = { split: "".localeCompare, toString: () => v.a }; return o.split("b") === 0 }',
      contraction(COMPARE_SIZES[0]),
      UNBOUNDED,
    ],
    [
      'the same, where the predicate bounds localeCompare',
      '(v) => { const o = { split: "".localeCompare, toString: () => v.a }; return o.split("b") === v.a.localeCompare("b") }',
      contraction(COMPARE_SIZES[0]),
      `refused: ${MARK_REFUSAL}`,
    ],
    [
      'a tagged template is a call',
      '(v) => v.normalize`NFC` === v',
      hostile,
      REFUSED,
    ],
    [
      'localeCompare on a String object',
      '(v) => Object(v.a).localeCompare(v.b) === 0',
      contraction(COMPARE_SIZES[0]),
      `refused: ${MARK_REFUSAL}`,
    ],
    [
      'a needle that is an array: its text is the needle',
      '(v) => v.hay.includes([v.needle])',
      { hay: 'a'.repeat(SEARCH_SIZES[0]), needle: midMiss(5_000) },
      false,
    ],
    [
      'a needle that is a String object',
      '(v) => v.hay.indexOf(Object(v.needle))',
      { hay: 'a'.repeat(SEARCH_SIZES[0]), needle: midMiss(5_000) },
      -1,
    ],
    [
      'a haystack that is a String object',
      '(v) => Object(v.hay).includes(v.needle)',
      { hay: 'a'.repeat(SEARCH_SIZES[0]), needle: midMiss(5_000) },
      false,
    ],
    [
      'split by a needle that is an array',
      '(v) => v.hay.split([v.needle]).length',
      { hay: 'a'.repeat(SEARCH_SIZES[0]), needle: midMiss(5_000) },
      1,
    ],
    [
      'replaceAll of a needle that is a String object',
      '(v) => v.hay.replaceAll(Object(v.needle), "x").length',
      { hay: 'a'.repeat(SEARCH_SIZES[0]), needle: midMiss(5_000) },
      SEARCH_SIZES[0],
    ],
    [
      'replace on a haystack that is a String object',
      '(v) => Object(v.hay).replace(v.needle, "x").length',
      { hay: 'a'.repeat(SEARCH_SIZES[0]), needle: midMiss(5_000) },
      SEARCH_SIZES[0],
    ],
    [
      'split put on an array, under its own name',
      '(v) => { const o = [v.hay]; o.split = "".split; return o.split(v.needle).length }',
      { hay: 'a'.repeat(SEARCH_SIZES[0]), needle: midMiss(5_000) },
      1,
    ],
    [
      'split put on an object, by a key built at run time',
      '(v) => { const k = ["sp", "lit"].join(""); const o = { toString: () => v.hay }; o[k] = ""[k]; return o.split(v.needle).length }',
      { hay: 'a'.repeat(SEARCH_SIZES[0]), needle: midMiss(5_000) },
      1,
    ],
    [
      'a replacement template that is an array: its text is the template',
      '(v) => v.s.replaceAll("a", [v.r]).length',
      { s: 'a'.repeat(AMPLIFIED_SIZES[0]), r: "$'" },
      FUEL,
    ],
    // the ones that build
    [
      'repeat on a String object',
      '(v) => Object(v.s).repeat(v.n).length',
      { s: 'ab', n: 1e8 },
      FUEL,
    ],
    [
      'a count that is only large once converted',
      '(v) => v.s.repeat([v.n]).length',
      { s: 'ab', n: '1e8' },
      FUEL,
    ],
    [
      'padEnd under another name, in a predicate that bounds it',
      '(v) => { const o = { includes: "".padEnd, toString: () => "a" }; return o.includes(v.n).length + "a".padEnd(1).length }',
      { n: 2e8 },
      FUEL,
    ],
    [
      'padEnd under another name, in a predicate that does not',
      '(v) => { const o = { includes: "".padEnd, toString: () => "a" }; return o.includes(v.n).length }',
      { n: 2e8 },
      UNBOUNDED,
    ],
    [
      "an array's join put on a list that is only a length",
      '(v) => { const o = { length: v.n, includes: [].join }; return o.includes(v.s).length + [v.s].join("").length }',
      { n: 3e7, s: 'x' },
      FUEL,
    ],
    [
      'the same, in a predicate that does not bound join',
      '(v) => { const o = { length: v.n, includes: [].join }; return o.includes(v.s).length }',
      { n: 3e7, s: 'x' },
      UNBOUNDED,
    ],
    [
      "a typed array's join is its own function: known by the receiver",
      '(v) => v.bytes.join(v.sep).length',
      { bytes: new Uint8Array(1_000_000), sep: 'x'.repeat(100_000) },
      FUEL,
    ],
    [
      'join of a literal that spreads',
      '(v) => [...v.xs].join(v.sep).length',
      manyByMany(),
      FUEL,
    ],
    [
      'a separator that is only long once converted',
      '(v) => v.xs.join([v.sep]).length',
      manyByMany(),
      FUEL,
    ],
    [
      'an array made from a number, then joined',
      '(v) => Array(v.n).join(v.s).length',
      { n: 5_000_000, s: 'abcdefghijklmnop' },
      FUEL,
    ],
    [
      'Array.from of a list that is only a length',
      '(v) => Array.from(v).length',
      { length: 3e7 },
      FUEL,
    ],
    [
      'Array through a spread',
      '(v) => Array(...v.args).length',
      { args: [1e9] },
      FUEL,
    ],
    // A built-in read as a value can be handed to a callback method, which calls it with
    // no receiver: JavaScript's own TypeError, at once.
    [
      'a built-in passed as a callback has no receiver',
      '(v) => ["NFC"].map(v.normalize).length > 0',
      hostile,
      'threw TypeError',
    ],
  ]
  for (const [name, source, value, want] of rows)
    it(`${name}`, () => {
      expect(verifyPredicate(source).safe).toBe(true)
      const fn = compilePredicateEntry(source)
      const r = timed(() => fn(value))
      expect({ out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        out: want,
        quick: true,
      })
    })

  it('what the guard does not see: a built-in the ENGINE calls, not the predicate', () => {
    // Everything above is a call the predicate WRITES, which is what is lowered. A built-in
    // read as a value can also be handed to the engine to call: as an object's `valueOf` or
    // `toJSON`, as JSON's reviver, or as the callback of `reduce`, which the engine calls
    // with arguments of its own choosing. No call of the predicate's is involved, so
    // nothing is bounded.
    //
    // This is the same limit docs/predicate-source-format.md states for names ("The checks
    // work on names and syntax"): enough to catch an author's mistakes, not to contain an
    // author who is trying to get out, which is why only trusted sources run. It takes that
    // author: nobody installs `''.normalize` as a `valueOf` by accident. The rows pin that
    // these VERIFY and answer what the engine answers, so the day one is refused or bounded
    // this fails, and the page has to change with it.
    const rows: Array<[string, unknown]> = [
      ['(v) => +{ valueOf: "".normalize, toString: () => v } > 0', '5'],
      [
        '(v) => JSON.stringify({ NFC: { toJSON: "".normalize, toString: () => v } })',
        'e' + ACUTE,
      ],
      ['(v) => JSON.parse(v, "".replace)', JSON.stringify(["<$'>", '0ab'])],
      ['(v) => [v, undefined].reduce(Array.from).length', { length: 3 }],
    ]
    for (const [source, value] of rows) {
      expect([source, verifyPredicate(source).safe]).toEqual([source, true])
      const native = new Function(`"use strict"; return (${source})`)()
      expect([source, compilePredicateEntry(source)(value)]).toEqual([
        source,
        native(value),
      ])
    }
  })
})

// ---------------------------------------------------------------- the verifier

describe('the verifier', () => {
  const messages = (source: string) =>
    verifyPredicate(source).diagnostics.map((d) => d.message)

  describe('refuses the one call shape that cannot be compiled exactly', () => {
    for (const m of [...GUARDED_STRING_METHODS, 'join']) {
      it(`a?.b.${m}(x), and names the spelling that can`, () => {
        const got = messages(`(v) => v.a?.b.${m}(v.x)`)
        expect(got.length).toBe(1)
        expect(got[0]).toContain(`'.${m}()' is called on a receiver`)
        expect(got[0]).toContain(`\`a?.b?.${m}(x)\``)
      })
    }
    for (const source of [
      '(v) => v.a?.[v.k].includes(v.x)',
      '(v) => v?.a.b.c.indexOf(v.x)',
      '(v) => v.a?.b.normalize().length',
      '(v) => v.a?.b.includes?.(v.x)',
      'function h(x) { return x }\nfunction p(v) { return h?.(v).includes("a") }',
      '(v) => v.a?.slice(1).lastIndexOf(v.x)',
      // a literal argument does not make the call safe to leave (see "no receiver reaches")
      '(v) => v.a?.b.split(",").length',
      '(v) => v.a?.trim().replaceAll("-", "")',
      '(v) => v.a?.b.replace(/x/, "")',
      '(v) => v.a?.b.repeat(2)',
      '(v) => v.a?.b.padStart(8, "0")',
      '(v) => v.xs?.slice(1).join(",")',
    ])
      it(source, () => {
        expect(messages(source).join('\n')).toContain(
          'is called on a receiver that an earlier `?.` can skip'
        )
      })
  })

  describe('and accepts what is beside it', () => {
    for (const source of [
      '(v) => v.a?.b?.includes(v.x)',
      '(v) => (v.a?.b).includes(v.x)',
      '(v) => v.s?.includes(v.x)',
      '(v) => v.a.b?.c?.indexOf(v.x)',
      '(v) => v.s.includes?.(v.x)',
      '(v) => v.s?.normalize()?.includes(v.x)',
      '(v) => v.a?.b?.split(",").length',
      '(v) => v.a?.trim()?.replaceAll("-", "")',
      '(v) => v.s?.replace(/x/, "")',
      '(v) => (v.a?.b).split(v.x)',
      '(v) => v.a?.b?.repeat(2)',
      '(v) => v.xs?.join(",")',
      '(v) => Array?.from(v.xs)',
      '(v) => Array?.(v.n)',
      // the argument's chain is its own
      '(v) => v.s.includes(v.a?.b)',
      // not a guarded name: nothing is compiled differently
      '(v) => v.a?.b.startsWith("x")',
      '(v) => v.a?.b.slice(1).length',
      // A member with one of the guarded names is data until it is called. Reading one is NOT
      // refused: a value named `includes`, `normalize` or `replace` is ordinary in a
      // configuration object. A built-in read as a value cannot be called bare or through
      // `.call`; as a callback it has no receiver; put on an object and called there, the
      // guard recognises it by the function. What is left is the engine calling it: see the
      // last row of "no receiver reaches".
      '(cfg) => Array.isArray(cfg.includes) && cfg.normalize === true',
      '({ includes, normalize }) => Array.isArray(includes) && normalize === true',
    ])
      it(source, () => {
        expect(messages(source)).toEqual([])
      })
  })

  describe('refuses every spelling that would call a built-in without the lowering', () => {
    // All but the last three were refused before this change, by rules about call shapes and
    // names that have nothing to do with strings. They are pinned here because the lowering
    // relies on them: each is a way to run `String.prototype.includes` that it never sees.
    const rows: Array<[string, string]> = [
      // a computed callee
      ['(v) => v.s["includes"](v.x)', 'unsupported call form in a predicate'],
      ['(v) => v.s[v.k](v.x)', 'unsupported call form in a predicate'],
      ['(v) => v.s?.["normalize"]()', 'unsupported call form in a predicate'],
      // through Function.prototype
      [
        '(v) => "".includes.call(v.s, v.x)',
        "method '.call()' is not a known pure method",
      ],
      [
        '(v) => "".normalize.apply(v.s, [])',
        "method '.apply()' is not a known pure method",
      ],
      [
        '(v) => "".localeCompare.bind(v.s)(v.x)',
        'unsupported call form in a predicate',
      ],
      [
        '(v) => String.prototype.includes.call(v.s, v.x)',
        "'prototype' cannot be read in a predicate",
      ],
      [
        '(v) => Reflect.apply("".includes, v.s, [v.x])',
        "'Reflect' is not declared in this predicate",
      ],
      // a built-in held in a local is not callable
      [
        '(v) => { const f = v.s.includes; return f(v.x) }',
        "unknown reference 'f'",
      ],
      [
        '(v) => { const { normalize } = v.s; return normalize("NFC") }',
        "unknown reference 'normalize'",
      ],
      // nor as some other callee
      ['(v) => (0, v.s.includes)(v.x)', 'unsupported call form in a predicate'],
      [
        '(v) => (v.q ? v.s.indexOf : v.s.lastIndexOf)(v.x)',
        'unsupported call form in a predicate',
      ],
      // a receiver for a callback is refused
      ['(v) => [v.x].map(v.s.includes, v.s)', "'.map()' is given a thisArg"],
      // and the guard's own name cannot be taken or called
      ['(v) => __sr(v, "includes")', "'__sr' is reserved"],
      [
        '(v) => { const __sr = (x) => x; return v.includes("a") }',
        "'__sr' is reserved",
      ],
      ['(__sr) => __sr.includes("a")', "'__sr' is reserved"],
      // nor what the guard spends fuel through: a predicate that could call it could pay itself
      ['(v) => __pay(-1e9) === undefined', "'__pay' is reserved"],
      [
        '(v) => { const __pay = (x) => x; return v.repeat(2) }',
        "'__pay' is reserved",
      ],
      ['(__pay) => __pay.length', "'__pay' is reserved"],
    ]
    for (const [source, why] of rows)
      it(source, () => {
        expect(messages(source).join('\n')).toContain(why)
      })
  })

  describe('refuses the three statics that nothing here can bound', () => {
    const RAW = "'String.raw' can only tag a template"
    const INDENT =
      "'JSON.stringify' takes a value and a replacer in a predicate"
    const ASYNC = "'Array.fromAsync' is asynchronous"
    const rows: Array<[string, string]> = [
      // reads a `raw` list of whatever length the value claims
      ['(v) => String.raw({ raw: v }).length', RAW],
      ['(v) => String.raw(v, 1, 2).length', RAW],
      ['(v) => [v].map(String.raw).length', RAW],
      ['(v) => { const o = { join: String.raw }; return o.join(v) }', RAW],
      // an indent grows the text with the square of the nesting depth
      ['(v) => JSON.stringify(v, null, 2).length', INDENT],
      ['(v) => JSON.stringify(v, null, v.indent).length', INDENT],
      ['(v) => JSON.stringify(v, undefined, "\\t").length', INDENT],
      ['(v) => JSON.stringify(...v).length', INDENT],
      ['(v) => JSON.stringify(v, ...v.rest).length', INDENT],
      // runs after the predicate has answered, a step per microtask
      ['(v) => Array.fromAsync(v) !== null', ASYNC],
      ['(v) => [v].map(Array.fromAsync).length', ASYNC],
    ]
    for (const [source, why] of rows)
      it(source, () => {
        expect(messages(source).join('\n')).toContain(why)
      })
    for (const source of [
      '(v) => String.raw`a${v}b`.length',
      '(v) => JSON.stringify(v).length',
      '(v) => JSON.stringify(v, null).length',
      '(v) => JSON.stringify(v, ["a", "b"]).length',
      '(v) => JSON.stringify(v, (k, x) => x).length',
      '(v) => [v].map(JSON.stringify).length',
      '(v) => Array.from(v).length',
      '(v) => Array.of(v).length',
    ])
      it(`and accepts ${source}`, () => {
        expect(messages(source)).toEqual([])
      })

    it('what an indent did, and does not do now', () => {
      // 2,000 nested arrays are 4 KB of JSON; indented by ten they are 40 MB of text (and
      // 4,000 are 160 MB: the square).
      const deep = JSON.parse('['.repeat(2_000) + ']'.repeat(2_000))
      expect(JSON.stringify(deep, null, 10).length).toBeGreaterThan(39_000_000)
      const p = compilePredicateEntry('(v) => JSON.stringify(v).length')
      expect(p(deep)).toBe(4_000)
    })
  })
})

// ---------------------------------------------------------------- what a refusal means

describe('a refusal means "not valid" to every caller', () => {
  // The predicate would answer TRUE if the built-in ran: `!==` on text that is not in NFC.
  const SOURCE = "(v) => v.normalize('NFC') !== v"
  // 1,026 characters, not ASCII: one pair past the limit
  const value = ('e' + ACUTE).repeat(sm.UNICODE_TEXT_MAX / 2 + 1)
  it('the value would pass if it were checked', () => {
    expect(value.normalize('NFC') !== value).toBe(true)
  })

  it('compilePredicate throws PredicateFuelExhausted, which says what was refused', () => {
    const p = compilePredicateEntry(SOURCE)
    let caught: any
    try {
      p(value)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(PredicateFuelExhausted)
    expect(caught.name).toBe('PredicateFuelExhausted')
    expect(caught.refused).toBe(TEXT_REFUSAL)
    expect(caught.message).toBe(
      `predicate refused a value it cannot check in bounded time: ${TEXT_REFUSAL}`
    )
  })

  it('running out of fuel is still told apart', () => {
    const p = compilePredicate(
      'function p(xs) { return xs.every((x) => x >= 0) }',
      ['p'],
      { fuel: 10 }
    ).p
    let caught: any
    try {
      p(Array.from({ length: 100 }, (_, i) => i))
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(PredicateFuelExhausted)
    expect(caught.refused).toBeUndefined()
    expect(caught.message).toBe('predicate exceeded its fuel budget (10)')
  })

  it('compilePredicateSchema: a validation error, not a throw and not a pass', () => {
    const r = compilePredicateSchema({ $predicate: trustPredicate(SOURCE) })(
      value
    )
    expect(r).toEqual({
      valid: false,
      errors: [
        {
          path: '/',
          message: `failed predicate at / (it refused the value: ${TEXT_REFUSAL})`,
        },
      ],
    })
  })

  it('createPredicateEvaluator: false', () => {
    expect(createPredicateEvaluator()(trustPredicate(SOURCE), value)).toBe(
      false
    )
  })

  it('an emitted guard: false', () => {
    const guard = emitted("function p(v) { return v.normalize('NFC') !== v }")
    expect(guard('e' + ACUTE)).toBe(true)
    expect(guard(value)).toBe(false)
  })

  it('a TJS Type: the value is not of the type', () => {
    const { code } = tjs(`
Type Loose 'abc' {
  description: 'text that is not in NFC, or is'
  predicate(x) { return typeof x === 'string' && (x.normalize('NFC') !== x || x === 'abc') }
}
function accept(s: Loose) { return 'ok' }
`)
    const accept = new Function(`${code}\nreturn accept`)()
    expect(accept('e' + ACUTE)).toBe('ok')
    expect(accept(value)?.name).toBe('MonadicError')
  })

  it('what fuel cannot pay to build is out of fuel, to every caller, and never a pass', () => {
    // Each predicate would answer TRUE if the thing were built: the result is not empty.
    // [the source, a small value it answers true for, a value it cannot afford]
    const rows: Array<[string, unknown, unknown]> = [
      [
        "(v) => v.s.replaceAll('a', v.r).length > 0",
        { s: 'aaa', r: "$'" },
        { s: 'a'.repeat(10_000), r: "$'" },
      ],
      [
        '(v) => v.s.repeat(v.n).length > 0',
        { s: 'ab', n: 3 },
        { s: 'a', n: 268_435_456 },
      ],
      [
        '(v) => v.s.padStart(v.n, v.f).length > 0',
        { s: 'ab', n: 9, f: 'xy' },
        { s: 'a', n: 2e8, f: 'xy' },
      ],
      [
        '(v) => v.s.padEnd(v.n).length > 0',
        { s: 'ab', n: 9 },
        { s: 'a', n: 2e8 },
      ],
      [
        '(v) => v.xs.join(v.s).length > 0',
        { xs: ['a', 'b'], s: '-' },
        {
          xs: Array.from({ length: 20_000 }, () => 'a'),
          s: 'x'.repeat(20_000),
        },
      ],
      ['(v) => Array(v.n).length > 0', { n: 3 }, { n: 1e9 }],
      [
        '(v) => Array.from({ length: v.n }).length > 0',
        { n: 3 },
        { n: 20_000_000 },
      ],
    ]
    for (const [source, small, big] of rows) {
      const p = compilePredicateEntry(source)
      expect([source, p(small)]).toEqual([source, true])
      let caught: any
      const r = timed(() => {
        try {
          p(big)
        } catch (e) {
          caught = e
        }
      })
      expect([source, caught instanceof PredicateFuelExhausted]).toEqual([
        source,
        true,
      ])
      expect([source, caught.refused, caught.message]).toEqual([
        source,
        undefined,
        'predicate exceeded its fuel budget (1000000)',
      ])
      const check = compilePredicateSchema({
        $predicate: trustPredicate(source),
      })
      expect([source, check(small).valid]).toEqual([source, true])
      expect([source, check(big)]).toEqual([
        source,
        {
          valid: false,
          errors: [
            {
              path: '/',
              message: 'failed predicate at / (it ran out of fuel)',
            },
          ],
        },
      ])
      const evaluate = createPredicateEvaluator()
      expect(evaluate(trustPredicate(source), small)).toBe(true)
      expect(evaluate(trustPredicate(source), big)).toBe(false)
      const body = source.slice(source.indexOf('=>') + 3)
      const guard = emitted(`function p(v) { return ${body} }`)
      expect([source, guard(small), guard(big)]).toEqual([source, true, false])
      expect([source, r.ms < LIMIT_MS]).toEqual([source, true])
    }
  })

  it('the review own predicate at fuel 10: not valid, where it answered valid', () => {
    // `compilePredicateSchema` at fuel 10 answered `valid: true` after building 268 million
    // characters from this 37-byte value (0.14.7 re-review, R2-M2).
    const check = compilePredicateSchema(
      {
        $predicate: trustPredicate(
          '(v) => v.s.repeat(v.n).charCodeAt(v.n) > 0'
        ),
      },
      { fuel: 10 }
    )
    const value = JSON.parse('{"s":"a","n":268435456}')
    const r = timed(() => check(value))
    expect({ out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
      out: {
        valid: false,
        errors: [
          { path: '/', message: 'failed predicate at / (it ran out of fuel)' },
        ],
      },
      quick: true,
    })
    // what fuel 10 does buy: 9 units after the call itself, 32 characters each
    expect(check({ s: 'ab', n: 144 }).valid).toBe(true)
    expect(check({ s: 'ab', n: 145 }).valid).toBe(false)
  })

  it('a predicate that catches it has decided for itself', () => {
    // The refusal is thrown inside the predicate, like any error a built-in raises, so an
    // author's own `try` sees it. That is their decision about their own code; nothing ran long.
    const p = compilePredicateEntry(
      "(v) => { try { return v.normalize() } catch { return 'caught' } }"
    )
    expect(p(value)).toBe('caught')
    expect(p('e' + ACUTE)).toBe(C(0xe9))
  })

  it('but it cannot go on spending: once fuel is gone, every call after it fails too', () => {
    // A predicate that catches "out of fuel" and carries on would have an unbounded budget.
    // The counter stays below zero, so the next function entry, or the next charge, throws.
    const p = compilePredicateEntry(
      `(v) => {
        try { return v.s.repeat(v.n).length } catch { /* carry on */ }
        return [1, 2, 3].map((x) => x + 1).length
      }`
    )
    expect(timed(() => p({ s: 'a', n: 2e8 })).out).toBe('out of fuel')
    expect(p({ s: 'a', n: 5 })).toBe(5)
  })
})

// ---------------------------------------------------------------- Node, against dist/

describe('in a real node, against dist/', () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-lang.js')
  let results: any = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const script = `
      const L = await import(${JSON.stringify(dist)})
      const C = (...c) => String.fromCharCode(...c)
      const ACUTE = C(0x301), BELOW = C(0x316), TIBETAN = C(0xf71)
      const marks = (n) => ACUTE.repeat(n) + BELOW.repeat(n)
      const midMiss = (k) => 'a'.repeat(k) + 'b' + 'a'.repeat(k)
      const contraction = (n) => ({ a: 'a' + ACUTE.repeat(n) + TIBETAN.repeat(n), b: 'a' + TIBETAN.repeat(n) })
      const timed = (f) => {
        const t = performance.now()
        let out
        try { out = f() } catch (e) { out = e?.name === 'PredicateFuelExhausted' ? (e.refused === undefined ? 'out of fuel' : 'refused: ' + e.refused) : 'threw ' + e?.constructor?.name }
        return { ms: performance.now() - t, out }
      }
      const out = { measured: {}, differential: { rows: 0, long: 0, refused: 0, mismatches: [] } }
      const norm = L.compilePredicate("function p(v) { return v.normalize('NFC') === v }", ['p']).p
      const cmp = L.compilePredicate('function p(v) { return v.a.localeCompare(v.b) === 0 }', ['p']).p
      const search = L.compilePredicate('function has(v) { return v.hay.includes(v.needle) }\\nfunction last(v) { return v.hay.lastIndexOf(v.needle) }\\nfunction pieces(v) { return v.hay.split(v.needle).length }\\nfunction first(v) { return v.hay.replace(v.needle, "x").length }\\nfunction all(v) { return v.hay.replaceAll(v.needle, "x").length }\\nfunction amplified(v) { return v.hay.replaceAll("a", v.needle).length }', ['has', 'last', 'pieces', 'first', 'all', 'amplified'])
      const schema = L.compilePredicateSchema({ $predicate: L.trustPredicate("(v) => v.normalize('NFC') === v") }, { fuel: 10 })
      const guard = new Function('return ' + L.emitVerifiedPredicate("function p(v) { return v.normalize('NFC') !== v }", 'p').code)()
      const accept = new Function(L.tjs(${JSON.stringify(`
Type Clean 'abc' {
  description: 'text in NFC'
  predicate(x) { return typeof x === 'string' && x.normalize('NFC') === x }
}
function accept(s: Clean) { return 'ok' }
`)}).code + '\\nreturn accept')()
      for (const n of ${JSON.stringify(NORMALIZE_SIZES)}) {
        out.measured['normalize ' + n] = timed(() => norm(marks(n)))
        out.measured['schema ' + n] = timed(() => schema(marks(n)).errors[0]?.message)
        out.measured['guard ' + n] = timed(() => guard(marks(n)))
        out.measured['type ' + n] = timed(() => accept(marks(n))?.name)
      }
      for (const n of ${JSON.stringify(COMPARE_SIZES)})
        out.measured['localeCompare ' + n] = timed(() => cmp(contraction(n)))
      for (const n of ${JSON.stringify(SEARCH_SIZES)}) {
        out.measured['includes ' + n] = timed(() => search.has({ hay: 'a'.repeat(n), needle: midMiss(5000) }))
        out.measured['lastIndexOf ' + n] = timed(() => search.last({ hay: 'a'.repeat(n), needle: midMiss(5000) }))
        out.measured['split ' + n] = timed(() => search.pieces({ hay: 'a'.repeat(n), needle: midMiss(5000) }))
        out.measured['replace ' + n] = timed(() => search.first({ hay: 'a'.repeat(n), needle: midMiss(5000) }))
        out.measured['replaceAll ' + n] = timed(() => search.all({ hay: 'a'.repeat(n), needle: midMiss(5000) }))
      }
      for (const n of ${JSON.stringify(AMPLIFIED_SIZES)})
        out.measured['amplified ' + n] = timed(() => search.amplified({ hay: 'a'.repeat(n), needle: "$'" }))
      out.sane = [norm(C(0xe9)), cmp({ a: 'a', b: 'a' }), accept('abc'), guard('e' + ACUTE)]

      // The differential again, on this engine: its built-ins are the reference here.
      let x = 17
      const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
      const int = (n) => Math.floor(rnd() * n)
      const text = (length) => {
        let s = ''
        while (s.length < length) s += 'ab'[int(2)].repeat(1 + int(rnd() < 0.3 ? 40 : 4))
        return s.slice(0, length)
      }
      const outcome = (f) => { try { return { value: f() } } catch (e) { return { threw: e?.name } } }
      const E = C(0xe9)
      const others = [() => ['a', 'ab'], () => Uint8Array.of(1, 2), () => null, () => undefined, () => 5, () => ({}),
        () => ({ includes: () => 'own', normalize: () => 'own', split: () => ['own'], replaceAll: () => 'own', repeat: () => 'own' }), () => new String('ab'.repeat(50)),
        () => ({ lastIndexOf: ''.lastIndexOf, includes: ''.includes, split: ''.split, replace: ''.replace, replaceAll: ''.replaceAll, normalize: ''.normalize, localeCompare: ''.localeCompare, repeat: ''.repeat, padStart: ''.padStart, padEnd: ''.padEnd, toString: () => 'ab'.repeat(50) }),
        () => E.repeat(600), () => E.repeat(1100), () => 'a'.repeat(1100), () => 'a' + ACUTE.repeat(40)]
      const args = [() => undefined, () => null, () => 2, () => 'NFD', () => 'de', () => ['ab'.repeat(40)], () => /a/, () => ({ toString: () => 'b' }), () => NaN, () => -1, () => '[$&]', () => "$'$\`", () => (m, i) => '<' + i + '>', () => E.repeat(1100), () => ({ sensitivity: 'base' }), () => ({ length: 3 })]
      ${CONVERTED_HELPERS}
      const textOf = ${textOf.toString()}
      const reaches = ${reaches.toString()}
      const refusalOf = ${refusalOf.toString()}
      const LIMITS = ${JSON.stringify(ORACLE_LIMITS)}
      const REFUSED = JSON.stringify({ threw: 'PredicateFuelExhausted' })
      for (const m of ${JSON.stringify([...GUARDED_STRING_METHODS])}) {
        const replaces = m === 'replace' || m === 'replaceAll'
        // [the call, and the arguments it passes]
        const shapes = [['v.r.' + m + '(v.a, v.b)', (v) => [v.a, v.b]], ['v.r?.' + m + '(v.a)', (v) => [v.a]], ['v.r.' + m + '?.(v.a, v.b)', (v) => [v.a, v.b]], ['v.r.' + m + '()', () => []], ['v.r.' + m + '(v.a, v.b, v.c)', (v) => [v.a, v.b, v.c]]]
        const fns = shapes.map(([e, given]) => [e, given, new Function('v', '"use strict"; return (' + e + ')'), L.compilePredicate('function p(v) { return ' + e + ' }', ['p']).p])
        const check = (v) => {
          for (const [e, given, native, lowered] of fns) {
            const answer = outcome(() => native(v))
            // what the guard refuses, decided from its documented limits and not from its text
            const [a, b, c] = given(v)
            const over = reaches(m, v.r) && refusalOf(m, textOf(v.r), a, b, c, LIMITS) !== null
            const want = over ? REFUSED : JSON.stringify(answer)
            const got = JSON.stringify(outcome(() => lowered(v)))
            out.differential.rows++
            if (over) out.differential.refused++
            if (want !== got && out.differential.mismatches.length < 5)
              out.differential.mismatches.push({ e, want: want.slice(0, 200), got: got.slice(0, 200), r: String(v.r).slice(0, 80), a: String(v.a).slice(0, 80), b: String(v.b).slice(0, 40) })
          }
        }
        for (const hl of [0, 1, 63, 64, 65, 300, 1500])
          for (const kl of [0, 1, 63, 64, 65, 66, 400])
            for (let rep = 0; rep < 6; rep++) {
              const hay = text(hl)
              const from = int(Math.max(1, hl - kl + 1))
              const needle = rep % 2 ? text(kl) : hay.slice(from, from + kl)
              if (needle.length > 64 && hay.length > 64) out.differential.long++
              for (const pos of [undefined, 0, -3, NaN, 2.7, hay.length - needle.length, hay.length + 9, Infinity])
                check({ r: hay, a: needle, b: pos })
              // and, for the two that replace, what a replacement can hold
              if (replaces) for (const template of ['', '$&$&', "$'", '$\`|$$', '$1$<n>$', 'x'.repeat(20), (m, i) => i])
                check({ r: hay, a: needle, b: template })
            }
        for (const r of others) for (const a of args) for (const b of args) check({ r: r(), a: a(), b: b(), c: args[(out.differential.rows >> 2) % args.length]() })
      }
      // the three whose receiver is not a string
      const lists = [() => ['a', 'bc', ''], () => [1, 2.5, null, undefined, true, [3, [4]]], () => [], () => Float64Array.of(1.5, NaN), () => ({ length: 3, 0: 'a', 2: 'c', join: [].join }), () => 'abc', () => null, () => ({ join: (s) => 'own ' + s }), () => ({ length: 2 }), () => new Set([1, 2]), () => 3, () => 2.5, () => -1]
      const seps = [() => undefined, () => null, () => '', () => '--', () => 5, () => ({ toString: () => '|' }), () => 'ab'.repeat(40), () => (x, i) => [x, i]]
      for (const e of ['v.r.join()', 'v.r.join(v.a)', 'v.r?.join(v.a, v.b)', 'JSON.stringify(Array.from(v.r))', 'JSON.stringify(Array.from(v.r, v.a))', 'JSON.stringify(Array(v.r))', 'JSON.stringify(Array(v.r, v.a))', 'Array(...[v.r]).length']) {
        const native = new Function('v', '"use strict"; return (' + e + ')')
        const lowered = L.compilePredicate('function p(v) { return ' + e + ' }', ['p']).p
        for (const r of lists) for (const a of seps) {
          const want = JSON.stringify(outcome(() => native({ r: r(), a: a() })))
          const got = JSON.stringify(outcome(() => lowered({ r: r(), a: a() })))
          out.differential.rows++
          if (want !== got && out.differential.mismatches.length < 5)
            out.differential.mismatches.push({ e, want: want.slice(0, 200), got: got.slice(0, 200), r: String(r()).slice(0, 80) })
        }
      }
      console.log(JSON.stringify(out))
    `
    const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 120_000,
      killSignal: 'SIGKILL',
    })
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    if (line.startsWith('{')) results = JSON.parse(line)
    else failure = err.slice(0, 1200) || 'node printed nothing'
  }, 180_000)

  const ready = () => {
    if (!existsSync(dist)) {
      // dist/ is built before the tests in CI; a skip there would read as a pass
      expect(process.env.CI).toBeUndefined()
      return false
    }
    expect(failure).toBe('')
    return true
  }

  it('the measured predicates answer or refuse at once', () => {
    if (!ready()) return
    const want: Record<string, unknown> = {}
    for (const n of NORMALIZE_SIZES) {
      want[`normalize ${n}`] = `refused: ${TEXT_REFUSAL}`
      want[
        `schema ${n}`
      ] = `failed predicate at / (it refused the value: ${TEXT_REFUSAL})`
      want[`guard ${n}`] = false
      want[`type ${n}`] = 'MonadicError'
    }
    for (const n of COMPARE_SIZES)
      want[`localeCompare ${n}`] = `refused: ${MARK_REFUSAL}`
    for (const n of SEARCH_SIZES) {
      want[`includes ${n}`] = false
      want[`lastIndexOf ${n}`] = -1
      want[`split ${n}`] = 1
      want[`replace ${n}`] = n
      want[`replaceAll ${n}`] = n
    }
    for (const n of AMPLIFIED_SIZES) want[`amplified ${n}`] = 'out of fuel'
    for (const [name, out] of Object.entries(want)) {
      const r = results.measured[name]
      expect({ name, out: r?.out, quick: r?.ms < LIMIT_MS }).toEqual({
        name,
        out,
        quick: true,
      })
    }
    expect(results.sane).toEqual([true, true, 'ok', true])
  })

  it('a lowered call answers what this engine answers', () => {
    if (!ready()) return
    expect(results.differential.mismatches).toEqual([])
    // Apparatus
    expect(results.differential.rows).toBeGreaterThan(100_000)
    expect(results.differential.long).toBeGreaterThan(150)
    expect(results.differential.refused).toBeGreaterThan(200)
  })
})
