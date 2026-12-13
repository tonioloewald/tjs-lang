/**
 * A certified predicate cannot be held by one value through a string built-in (0.14.7 review, M2).
 *
 * A verified predicate compiles to native JavaScript and pays fuel per function entry, so every
 * built-in it calls has to cost in proportion to its input, and build no more than in
 * proportion to it. Eight did not. Measured before each was bounded (2026-12-13, Bun 1.4.2
 * and Node 22.22):
 *
 *   - `(v) => v.normalize('NFC') === v` on 20,000 acute accents then 20,000 graves-below:
 *     2.3 s on Bun, 0.6 s on Node (quadratic: 9 s and 2.5 s at twice that), and no
 *     `PredicateFuelExhausted`; the same through `compilePredicateSchema` at fuel 10, and
 *     twice over through a TJS `Type` guard.
 *   - `a.localeCompare(b)` on 800 acutes and 800 U+0F71 against 800 U+0F71 (1,601 characters):
 *     1 s on both (cubic).
 *   - `hay.includes(needle)`, a million characters and a 10,001-character needle with its
 *     mismatch in the middle: 1.1 s on both. `hay.split(needle)`, `hay.replace(needle, 'x')`
 *     and `hay.replaceAll(needle, 'x')` the same (554 ms at 500,000 characters).
 *   - `s.replaceAll('a', "$'")` on 20,000 `a`s: 200 million characters in 26 ms, 852 MB
 *     resident on Bun and 249 MB on Node once the result is read.
 *
 * The fix bounds the input (`predicate-strings.ts`): a call of one of the eight names is
 * compiled as `__sr(RECV,'m').m(ARGS)`, and `__sr` hands back the receiver itself unless the
 * function about to run is one of the eight string built-ins, in which case the bounded form
 * runs. What this file checks:
 *
 *   - THE DIFFERENTIAL: a lowered call answers, or throws, exactly what JavaScript does, over
 *     generated receivers (strings either side of every threshold, arrays, typed arrays,
 *     numbers, null and undefined, objects with methods of their own, String objects),
 *     needles, positions, limits, every form of replacement and argument counts, in both
 *     compilers, on Bun and in a real `node`. Where a replacement would build past the bound
 *     the expected outcome is a refusal, decided from JavaScript's own answer, so the bound
 *     is checked to the character;
 *   - chains: `a?.b?.includes(x)` and its neighbours answer and throw as written;
 *   - the measured predicates answer or refuse at once, at two sizes, through every caller
 *     (`compilePredicate`, `compilePredicateSchema` at fuel 10, the evaluator, an emitted
 *     guard, a TJS `Type`), on Bun and in `node` against `dist/`;
 *   - the bounds themselves: 30 marks taken and 31 refused, 4,096 characters taken and 4,097
 *     refused, a needle of 64 and of 65, a replacement of 4,368 characters taken and of 4,369
 *     refused;
 *   - no receiver of a call reaches a built-in unbounded: a String object, a method copied
 *     onto an object or an array (under its own name, or under another's, with a literal
 *     argument), a needle or a template that only becomes long when converted; and what the
 *     guard does not see (a built-in the ENGINE calls) is pinned as open;
 *   - what the verifier refuses (the one call shape that cannot be compiled exactly, and every
 *     spelling that would call a built-in without going through the lowering) and what it must
 *     keep accepting beside each;
 *   - a refusal means "not valid" to every caller, never "valid";
 *   - the guard's text, whichever methods it is assembled for, survives TJS's later passes
 *     byte for byte.
 *
 * Every row that takes a time takes it with a deterministic outcome beside it (refused, or
 * the right answer), and at sizes where the unfixed code needs about a second, so a
 * regression fails in seconds, not minutes.
 *
 * ## What each part was shown to catch
 *
 * 63 mutants were seeded one at a time into the source (a copy kept aside), this file run,
 * and the source restored (2026-12-13). Every one fails at least one row:
 *
 *   - THE FIX REVERTED. With no call lowered and `dist/` rebuilt, 65 rows fail, in 40 s with
 *     the build. With only `split`, `replace` and `replaceAll` left as written, 31 fail in
 *     10 s: their measured rows, the bound, the differentials that expect a refusal, the
 *     verifier rows, and both `node` rows.
 *   - A wrong guard is caught by the differentials: either search falling back to the start
 *     of the needle, a missing position read as 0 by `lastIndexOf`, a position truncated the
 *     wrong way, `includes` not asking the built-in about a regex, `normalize` dropping its
 *     form, `localeCompare` dropping its options or converting with `String()`. For `split`:
 *     the limit ignored, a limit of 0, a limit read as a number, overlapping matches, the
 *     last piece dropped, a regex treated as text. For a replacement: `$$` as two dollars,
 *     `` $` `` and `$'` swapped, `$&` missed, `$1` treated as a capture, overlapping matches,
 *     `replace` replacing every match, a function handed its arguments in the wrong order,
 *     a replacement not converted, a regex treated as text. (The forward search, overlapping
 *     `split` and the swapped pair also in the `node` differential, with `dist/` rebuilt.)
 *   - The bound on what a replacement builds: one character short, not applied, forgetting
 *     what `$'` copies, a template with a `$` or a long replacement of a short needle left to
 *     the engine, the wrong method named.
 *   - A guard for string receivers only, one that matches a copied built-in by its name, or
 *     one that knows only the built-ins it bounds: the String object, copied-method and
 *     other-name rows of "no receiver reaches".
 *   - A needle measured before it is converted, a separator that is not a string left to the
 *     engine, a long needle found by the engine, or every haystack treated as a short one:
 *     the search rows of "the measured predicates" and of "no receiver reaches". A long
 *     string normalized or compared without the check; a run limit of 40; a run not seen
 *     where it begins the text or follows a line break; a length limit or a run limit on the
 *     receiver only: the rows of "the bounds".
 *   - The verifier accepting `a?.b.includes(x)`; refusing an optional last link; walking
 *     into a parenthesised chain; not reserving `__sr`.
 *   - An array literal, or a name shown to hold an array, being lowered; shadowing ignored
 *     when deciding that; `constantArrays` believed without `constants`; TJS not passing its
 *     array constants; a guard inlined where nothing was lowered, or carried whole whatever
 *     was called; a sequence receiver not parenthesised; a tagged template not lowered; a
 *     refusal not turned into `PredicateFuelExhausted`, or reported by the schema as running
 *     out of fuel.
 *
 * The rows that none of those fail are pins of what was already so, kept because the lowering
 * relies on it or must not disturb it: the spellings that were refused before this change,
 * the calls that are not one of the eight, a member named like one of the eight read as DATA,
 * JavaScript's own TypeError for a built-in called with no receiver, and the row that pins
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
  GUARDED_STRING_METHODS,
  lowerStringCalls,
  REPLACE_OUTPUT_FACTOR,
  REPLACE_OUTPUT_SLACK,
  STRING_GUARD_SOURCE,
  stringGuardSource,
} from './predicate-strings'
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

const timed = <T>(f: () => T): { ms: number; out: T | string } => {
  const t = performance.now()
  let out: T | string
  try {
    out = f()
  } catch (e: any) {
    out =
      e instanceof PredicateFuelExhausted
        ? `refused: ${e.refused}`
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

describe('the guard is one text, and it is what it says', () => {
  it('is plain ASCII, with the mark class in escapes', () => {
    // An invisible character pasted into this text would be a different class, silently.
    expect(/^[\x20-\x7e]+$/.test(STRING_GUARD_SOURCE)).toBe(true)
    expect(STRING_GUARD_SOURCE).toContain(
      'const run=/(?:^|[^\\p{M}\\uFF9E\\uFF9F])[\\p{M}\\uFF9E\\uFF9F]{31}/u;'
    )
  })

  it("takes its bounds from the VM's, by value", () => {
    expect([
      sm.NATIVE_NEEDLE_MAX,
      sm.MARK_RUN_MAX,
      sm.LOCALE_COMPARE_MAX,
    ]).toEqual([64, 30, 4096])
    expect(STRING_GUARD_SOURCE).toContain(`p.length>${sm.NATIVE_NEEDLE_MAX}?`)
    expect(STRING_GUARD_SOURCE).toContain(`s.length>${sm.LOCALE_COMPARE_MAX}`)
    expect(sm.COMPAT_NONSTARTERS).toBe(C(0xff9e, 0xff9f))
    // what a replacement may build, and the replacement the engine is trusted with
    expect([REPLACE_OUTPUT_FACTOR, REPLACE_OUTPUT_SLACK]).toEqual([16, 4096])
    expect(STRING_GUARD_SOURCE).toContain('if(len>16*(n+r.length)+4096)no(')
    expect(STRING_GUARD_SOURCE).toContain(
      'r.length<=15*(p.length>0?p.length:1)'
    )
  })

  /** Every way of choosing among the eight: the guard is assembled for the ones called. */
  const SUBSETS: string[][] = [
    [...GUARDED_STRING_METHODS],
    ...GUARDED_STRING_METHODS.map((m) => [m]),
    ['includes', 'split'],
    ['normalize', 'localeCompare'],
    ['replace', 'replaceAll'],
    ['lastIndexOf', 'normalize', 'replaceAll'],
  ]

  it('declares __sr and nothing else, whichever methods it is assembled for', () => {
    for (const methods of SUBSETS) {
      const text = stringGuardSource(methods)
      expect([methods, /^[\x20-\x7e]+$/.test(text)]).toEqual([methods, true])
      const kind = new Function(`"use strict";${text}return typeof __sr`)()
      expect([methods, kind]).toEqual([methods, 'function'])
      expect(text.startsWith('const __sr=(()=>{')).toBe(true)
      expect(text.endsWith('})();')).toBe(true)
      // it always knows all eight built-ins, by function
      expect(text).toContain(
        "const nat=[''.includes,''.indexOf,''.lastIndexOf,''.split,''.normalize,''.localeCompare,''.replace,''.replaceAll];"
      )
    }
    expect(stringGuardSource(GUARDED_STRING_METHODS)).toBe(STRING_GUARD_SOURCE)
    expect(stringGuardSource()).toBe(STRING_GUARD_SOURCE)
    // and is smaller for fewer: an emitted guard carries it
    const size = (m: string[]) => stringGuardSource(m).length
    expect(size(['normalize'])).toBeLessThan(1_000)
    expect(size(['includes'])).toBeLessThan(1_600)
    expect(size(['split'])).toBeLessThan(1_800)
    expect(size(['replace'])).toBeLessThan(3_200)
    expect(STRING_GUARD_SOURCE.length).toBeLessThan(4_700)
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
    // and every part of it: a predicate that calls all eight carries the whole text
    const all = tjs(`
Type Busy 'abc' {
  description: 'every bounded method'
  predicate(x) {
    return typeof x === 'string' && x.includes(x) && x.indexOf(x) === 0 && x.lastIndexOf(x) === 0 &&
      x.split(x).length === 2 && x.normalize() === x && x.localeCompare(x) === 0 &&
      x.replace(x, '') === '' && x.replaceAll(x, '') === ''
  }
}
function accept(s: Busy) { return 'ok' }
`).code
    expect(all).toContain(STRING_GUARD_SOURCE)
    expect(new Function(`${all}\nreturn accept`)()('abc')).toBe('ok')
  })

  it('is carried only by a predicate that calls one of the eight, and only its part', () => {
    const plain = emitVerifiedPredicate('function p(x) { return x > 0 }', 'p')
    expect(plain.code).not.toContain('__sr')
    for (const m of GUARDED_STRING_METHODS) {
      const r = emitVerifiedPredicate(
        `function p(x) { return x.${m}('a') === 0 }`,
        'p'
      )
      expect([m, r.code!.includes(stringGuardSource([m]))]).toEqual([m, true])
      expect(r.code).toContain(`__sr(x,'${m}').${m}('a')`)
    }
    const two = emitVerifiedPredicate(
      'function p(x) { return x.split(x).length > x.normalize().length }',
      'p'
    )
    expect(two.code).toContain(stringGuardSource(['split', 'normalize']))
  })

  it('knows all eight built-ins, and refuses one whose bounded form it does not carry', () => {
    // A guard assembled for `includes` alone meets `normalize` under the name `includes`.
    // It cannot bound it, so it does not run it.
    const p = compiled('v.o.includes(v.x)')
    const o = { includes: ''.normalize, toString: () => 'e' + ACUTE }
    expect(o.includes('NFC')).toBe(C(0xe9))
    expect(timed(() => p({ o, x: 'NFC' })).out).toBe(
      'refused: a string method reached through an object is not one this predicate bounds'
    )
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
    // an array literal's method is the array's
    ["x => ['a', 'b'].includes(x)", "x => ['a', 'b'].includes(x)"],
    // not one of the five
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
    expect(lowerStringCalls('x => s.startsWith(x)').methods.size).toBe(0)
  })

  it('leaves a name shown to hold an array, and only that name', () => {
    expect(
      lowerStringCalls('x => T.includes(x) && U.includes(x)', new Set(['T']))
        .source
    ).toBe("x => T.includes(x) && __sr(U,'includes').includes(x)")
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
 * `refuses` says when the guard is to REFUSE what JavaScript would answer (a replacement
 * that would build past the bound): then `compilePredicate` throws `PredicateFuelExhausted`
 * and the emitted guard answers false. It is given JavaScript's own answer to decide by, so
 * the bound is checked against the engine, to the character.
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
 * Would this replacement be past what a replacement may build? Only a STRING replacement is
 * bounded (a function is the author's code), and JavaScript's own answer is the length.
 */
const pastTheBound = (recv: unknown, replacement: unknown, answer: Outcome) =>
  typeof replacement !== 'function' &&
  typeof answer.value === 'string' &&
  answer.value.length >
    REPLACE_OUTPUT_FACTOR * (textOf(recv).length + textOf(replacement).length) +
      REPLACE_OUTPUT_SLACK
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
    it(`${m}: every form of replacement, needles either side of 64, and the bound to the character`, () => {
      const byTemplate = [`v.r.${m}(v.a, v.b)`, `v.r?.${m}(v.a, v.b)`].map(
        (e) => threeWays(e, (v, answer) => pastTheBound(v.r, v.b, answer))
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
      let refused = 0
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
          if (r.refused) refused++
          else if (r.want.value !== hay) changed++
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
      // Apparatus: the guard's own search ran, replacements happened, and some were refused
      expect(rows).toBeGreaterThan(7_000)
      expect(long).toBeGreaterThan(80)
      expect(changed).toBeGreaterThan(2_000)
      if (m === 'replaceAll') expect(refused).toBeGreaterThan(20)
    })

  it('a replacement that is not a string is converted as JavaScript converts it', () => {
    const one = threeWays('v.r.replace(v.a, v.b)', (v, a) =>
      pastTheBound(v.r, v.b, a)
    )
    const all = threeWays('v.r.replaceAll(v.a, v.b)', (v, a) =>
      pastTheBound(v.r, v.b, a)
    )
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
      const tooLong = pastTheBound(hay, template, { value: wantAll })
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
        all: tooLong
          ? 'refused: replaceAll may build at most 16 times the length of the string and the replacement together'
          : wantAll,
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
    ].map((e) => threeWays(e, (v, a) => pastTheBound(v.r, "<$&$`|$'>", a)))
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
    () => ({ includes: ['x'], normalize: 1 }),
  ],
  ['a function', () => () => 1],
  // These reach the string built-ins through a receiver that is not a string: the bounded
  // form runs, and inside the bounds it answers what the built-in does.
  ['a String object', () => new String('abcabcab')],
  ['a long String object', () => new String('ab'.repeat(200) + 'c')],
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
      toString: () => 'ab'.repeat(60) + 'c',
    }),
  ],
]
/** A built-in under ANOTHER of the eight names: bounded only by a guard that carries it. */
const CROSSED = () => ({
  includes: ''.normalize,
  normalize: ''.lastIndexOf,
  split: ''.localeCompare,
  replace: ''.indexOf,
  indexOf: ''.replaceAll,
  localeCompare: ''.split,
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
    // marks inside the bound, ligatures and halfwidth forms: what normalization changes
    'e' + ACUTE + 'A' + C(0x30a) + C(0xfb01) + C(0xff76) + HALFWIDTH,
    ('a' + BELOW.repeat(15) + ACUTE.repeat(15)).repeat(40),
    C(0xd83d, 0xde00) + 'x' + C(0xd83d),
    'Resume',
    'r' + 'e' + ACUTE + 'sume' + ACUTE,
  ]
  /** Six call shapes of `m`, each with what it passes as the replacement (for the bound). */
  const shapesOf = (m: string) => {
    // an array is compared by its text
    const show = (call: string) =>
      m === 'split' ? `JSON.stringify(${call})` : call
    const replaces = m === 'replace' || m === 'replaceAll'
    const none = () => undefined
    const second = (v: Record<string, unknown>) => v.b
    return (
      [
        [`v.r.${m}()`, none],
        [`v.r.${m}(v.a)`, none],
        [`v.r.${m}(v.a, v.b)`, second],
        [`v.r.${m}(v.a, v.b, v.c)`, second],
        [`v.r?.${m}(v.a, v.b)`, second],
        [`v.r.${m}?.(v.a)`, none],
      ] as const
    ).map(([call, replacement]) =>
      threeWays(
        show(call),
        replaces
          ? (v, answer) => pastTheBound(v.r, replacement(v), answer)
          : undefined
      )
    )
  }
  for (const m of GUARDED_STRING_METHODS) {
    it(`${m}: every receiver, every argument, five call shapes`, () => {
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
      for (const [rn, r] of receivers)
        for (const [an, a] of ARGUMENTS) {
          // every second argument once, then a sample of thirds
          for (const [bn, b] of ARGUMENTS) {
            const [cn, c] = g.pick(ARGUMENTS)
            const f = g.pick(shapes)
            // fresh values each time: a call must not see what another did to them
            const res = f({ r: r(), a: a(), b: b(), c: c() })
            rows++
            if ('threw' in res.want) threw++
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
              })
          }
        }
      // Apparatus: both outcomes are common
      expect(rows).toBeGreaterThan(15_000)
      expect(threw).toBeGreaterThan(1_000)
      expect(answered).toBeGreaterThan(3_000)
    })
  }

  it('a built-in under another of the eight names answers as the built-in does', () => {
    // In a predicate that calls all eight, so the guard carries every form: `o.includes(x)`
    // is `normalize`, `o.split(x)` is `localeCompare`, and so on round.
    const every = `function every(x) { return [x.includes(x), x.indexOf(x), x.lastIndexOf(x), x.split(x), x.normalize(), x.localeCompare(x), x.replace(x, x), x.replaceAll(x, x)] }\n`
    // [the call, and whether what it reaches is a replacement, which has a bound]
    const calls: Array<[string, boolean]> = [
      ['v.r.includes(v.a)', false],
      ['v.r.normalize(v.a, v.b)', false],
      ['v.r.split(v.a)', false],
      ['v.r.replace(v.a, v.b)', false],
      ['JSON.stringify(v.r.localeCompare(v.a, v.b))', false],
      ['v.r.indexOf(v.a, v.b)', true],
    ]
    let rows = 0
    let answered = 0
    for (const [call, replaces] of calls) {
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
          const answer = outcome(() => native(v))
          const got = outcome(() => viaCompile(v))
          const emit =
            'value' in answer
              ? outcome(() => viaEmit({ ...v, want: answer.value }))
              : outcome(() => viaEmit(v))
          const refused = replaces && pastTheBound(v.r, v.b, answer)
          const want: Outcome = refused
            ? { threw: 'PredicateFuelExhausted' }
            : answer
          const wantEmit: Outcome = refused
            ? { value: false }
            : 'value' in answer
            ? { value: true }
            : answer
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
    expect(rows).toBeGreaterThan(3_000)
    expect(answered).toBeGreaterThan(500)
  })

  it('a member that is DATA is still data: the receiver is handed back untouched', () => {
    const p = compiled('v.r.includes === v.r.includes && v.r.normalize')
    expect(p({ r: { includes: ['x'], normalize: 1 } })).toBe(1)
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
    'v.s?.split(v.x).join("|")',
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

describe('the bounds', () => {
  const norm = compiled('v.normalize("NFC")')
  const cmp = compiled('v.a.localeCompare(v.b)')
  const refusal = (f: () => unknown) => {
    try {
      f()
      return 'accepted'
    } catch (e: any) {
      return e instanceof PredicateFuelExhausted
        ? e.refused
        : `threw ${e?.constructor?.name}`
    }
  }
  const MARKS = `at most ${sm.MARK_RUN_MAX} combining marks in a row`

  it(`normalize takes ${sm.MARK_RUN_MAX} marks in a row and not one more`, () => {
    const at = 'a' + marks(sm.MARK_RUN_MAX / 2)
    expect(norm(at)).toBe(at.normalize('NFC'))
    expect(refusal(() => norm(at + ACUTE))).toBe(`normalize takes ${MARKS}`)
    // many full runs, each inside the bound: taken, and answered as the built-in does
    const many = at.repeat(500)
    expect(norm(many)).toBe(many.normalize('NFC'))
    // a run is counted wherever it is, and across the two halfwidth forms
    expect(refusal(() => norm('x'.repeat(5000) + ACUTE.repeat(31) + 'y'))).toBe(
      `normalize takes ${MARKS}`
    )
    expect(refusal(() => norm('a' + HALFWIDTH.repeat(31)))).toBe(
      `normalize takes ${MARKS}`
    )
    expect(refusal(() => norm('a' + HALFWIDTH.repeat(30)))).toBe('accepted')
    // a run that begins the text, or follows a line break or half of a surrogate pair
    for (const before of ['', '\n', C(0xd83d), 'a\n', C(0x2028)]) {
      expect([before, refusal(() => norm(before + marks(15)))]).toEqual([
        before,
        'accepted',
      ])
      expect([before, refusal(() => norm(before + marks(15) + ACUTE))]).toEqual(
        [before, `normalize takes ${MARKS}`]
      )
    }
    // marks are counted, not UTF-16 units: thirty marks outside the BMP are sixty units
    const astral = String.fromCodePoint(0x1d165)
    expect(/^\p{M}$/u.test(astral)).toBe(true)
    expect(refusal(() => norm('a' + astral.repeat(30)))).toBe('accepted')
    expect(refusal(() => norm('a' + astral.repeat(31)))).toBe(
      `normalize takes ${MARKS}`
    )
  })

  it('localeCompare holds both strings to the same run', () => {
    const at = 'a' + marks(sm.MARK_RUN_MAX / 2)
    expect(cmp({ a: at, b: at + 'x' })).toBe(at.localeCompare(at + 'x'))
    expect(refusal(() => cmp({ a: at + ACUTE, b: 'x' }))).toBe(
      `localeCompare takes ${MARKS}`
    )
    expect(refusal(() => cmp({ a: 'x', b: at + ACUTE }))).toBe(
      `localeCompare takes ${MARKS}`
    )
  })

  it(`localeCompare takes ${sm.LOCALE_COMPARE_MAX} characters and not one more, either side`, () => {
    const at = 'ab'.repeat(sm.LOCALE_COMPARE_MAX / 2)
    const over = at + 'a'
    const LENGTH = `localeCompare takes strings of at most ${sm.LOCALE_COMPARE_MAX} characters`
    expect(cmp({ a: at, b: at })).toBe(0)
    expect(refusal(() => cmp({ a: over, b: 'x' }))).toBe(LENGTH)
    expect(refusal(() => cmp({ a: 'x', b: over }))).toBe(LENGTH)
    // an argument is measured as the text it becomes
    expect(refusal(() => cmp({ a: 'x', b: [over] }))).toBe(LENGTH)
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

  const TOO_MUCH = (m: string) =>
    `${m} may build at most ${REPLACE_OUTPUT_FACTOR} times the length of the string and the replacement together`
  const bound = (s: string, r: string) =>
    REPLACE_OUTPUT_FACTOR * (s.length + r.length) + REPLACE_OUTPUT_SLACK
  const all = compiled('v.s.replaceAll(v.p, v.r)')
  const one = compiled('v.s.replace(v.p, v.r)')

  it(`a replacement may build ${REPLACE_OUTPUT_FACTOR} times the string and the replacement together, and ${REPLACE_OUTPUT_SLACK} more: not one character past it`, () => {
    // Every character a match, each replaced by seventeen: 17n against 16(n + 17) + 4096,
    // which is 16n + 4368. So 4,368 characters are taken and 4,369 are not.
    const r17 = 'x'.repeat(17)
    for (const n of [4_368, 4_369]) {
      const s = 'a'.repeat(n)
      const want = s.replaceAll('a', r17)
      const over = want.length > bound(s, r17)
      expect([n, over]).toEqual([n, n === 4_369])
      expect([n, refusal(() => all({ s, p: 'a', r: r17 }))]).toEqual([
        n,
        over ? TOO_MUCH('replaceAll') : 'accepted',
      ])
      if (!over) expect(all({ s, p: 'a', r: r17 })).toBe(want)
    }
    // The same with a needle the guard searches for itself, and `$&` doing the copying.
    const needle = 'ab'.repeat(40)
    for (const copies of [16, 17, 18]) {
      const template = '$&'.repeat(copies)
      const s = needle.repeat(400)
      const want = s.replaceAll(needle, template)
      const over = want.length > bound(s, template)
      expect([
        copies,
        refusal(() => all({ s, p: needle, r: template })),
      ]).toEqual([copies, over ? TOO_MUCH('replaceAll') : 'accepted'])
      if (!over) expect(all({ s, p: needle, r: template })).toBe(want)
      else expect(copies).toBeGreaterThan(16)
    }
  })

  it("$' and $` copy the rest of the string at every match: refused, at two sizes, at once", () => {
    // 'a' n times over, every 'a' replaced by what follows it: n(n - 1) / 2 characters.
    // Natively that is 12 million from 5,000 characters, 50 million from 10,000 and 200
    // million from 20,000 (852 MB resident on Bun); at 40,000 Node throws a RangeError.
    for (const n of [5_000, 10_000])
      for (const [template, p] of [
        ["$'", 'a'],
        ['$`', 'a'],
        ["<$'>", 'aa'],
      ]) {
        const r = timed(() => all({ s: 'a'.repeat(n), p, r: template }))
        expect({ n, template, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
          n,
          template,
          out: `refused: ${TOO_MUCH('replaceAll')}`,
          quick: true,
        })
      }
    // ONE match can outgrow it too, with enough copies in the template
    const s = 'a' + 'b'.repeat(999)
    const template = "$'".repeat(5_000)
    expect(s.length + 5_000 * 999 > bound(s, template)).toBe(true)
    expect(refusal(() => one({ s, p: 'a', r: template }))).toBe(
      TOO_MUCH('replace')
    )
    // and so can a string too short to make a search slow
    const short = 'a'.repeat(sm.NATIVE_NEEDLE_MAX)
    expect(refusal(() => all({ s: short, p: 'a', r: "$'".repeat(500) }))).toBe(
      TOO_MUCH('replaceAll')
    )
  })

  it('what an author writes is far inside it', () => {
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
      const viaAll = refusal(() => all({ s: text.slice(0, 600), p, r }))
      expect([p, viaAll]).toEqual([p, 'accepted'])
      expect(all({ s: text.slice(0, 600), p, r })).toBe(
        text.slice(0, 600).replaceAll(p, r)
      )
      expect(one({ s: text, p, r })).toBe(text.replace(p, r))
    }
    // a small string is never refused for a few long words
    expect(all({ s: 'a-b-c', p: '-', r: 'x'.repeat(1_000) })).toBe(
      'a-b-c'.replaceAll('-', 'x'.repeat(1_000))
    )
  })

  it("a replacement FUNCTION is the author's own code: called once a match, not bounded", () => {
    const byFunction = compiled('v.s.replaceAll(v.p, (m) => v.r)')
    const s = 'a'.repeat(1_000)
    const r = 'x'.repeat(100)
    expect(s.length * r.length).toBeGreaterThan(bound(s, r))
    expect(byFunction({ s, p: 'a', r })).toBe(s.replaceAll('a', () => r))
    // each call is a function entry, and fuel is what bounds those
    const tight = compilePredicate(
      'function p(v) { return v.s.replaceAll(v.p, (m) => v.r) }',
      ['p'],
      { fuel: 100 }
    ).p
    expect(refusal(() => tight({ s, p: 'a', r }))).toBe(undefined)
  })
})

// ---------------------------------------------------------------- what was measured

/**
 * The three predicates of the finding. Sizes are those at which the unfixed code takes about
 * a second on the slower engine, twice: a regression costs seconds, and is told apart from a
 * slow machine by the outcome beside the time.
 */
const NORMALIZE_SIZES = [15_000, 30_000]
const COMPARE_SIZES = [600, 1_200]
const SEARCH_SIZES = [500_000, 1_000_000]
/** `'a'.repeat(n).replaceAll('a', "$'")` is n(n - 1) / 2 characters: 12 MB and 50 MB. */
const AMPLIFIED_SIZES = [5_000, 10_000]
const midMiss = (k: number) => 'a'.repeat(k) + 'b' + 'a'.repeat(k)
const contraction = (n: number) => ({
  a: 'a' + ACUTE.repeat(n) + TIBETAN.repeat(n),
  b: 'a' + TIBETAN.repeat(n),
})

describe('the measured predicates answer or refuse at once (Bun)', () => {
  const MARK_REFUSAL = `at most ${sm.MARK_RUN_MAX} combining marks in a row`

  it('normalize, through compilePredicate', () => {
    const p = compilePredicate(
      "function p(v) { return v.normalize('NFC') === v }",
      ['p']
    ).p
    for (const n of NORMALIZE_SIZES) {
      const r = timed(() => p(marks(n)))
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: `refused: normalize takes ${MARK_REFUSAL}`,
        quick: true,
      })
    }
    expect(p('e' + ACUTE)).toBe(false)
    expect(p(C(0xe9))).toBe(true)
  })

  it('localeCompare on a run that starts contractions, under the length limit', () => {
    const p = compilePredicate(
      'function p(v) { return v.a.localeCompare(v.b) === 0 }',
      ['p']
    ).p
    for (const n of COMPARE_SIZES) {
      const v = contraction(n)
      expect(v.a.length).toBeLessThan(sm.LOCALE_COMPARE_MAX)
      const r = timed(() => p(v))
      expect({ n, out: r.out, quick: r.ms < LIMIT_MS }).toEqual({
        n,
        out: `refused: localeCompare takes ${MARK_REFUSAL}`,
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
              message: `failed predicate at / (it refused the value: normalize takes ${MARK_REFUSAL})`,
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
    // and a replacement that would build too much is not a pass
    const amplified = emitted(
      'function p(v) { return v.s.replaceAll("a", v.r).length > 0 }'
    )
    expect(amplified({ s: 'aaa', r: "$'" })).toBe(true)
    expect(amplified({ s: 'a'.repeat(5_000), r: "$'" })).toBe(false)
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
  // Each of these verifies. Each CALLS a string built-in through something that is not a
  // string, or hands it a needle that is only long once converted. The first size is the
  // deterministic check; a hostile value must not buy time either.
  const hostile = marks(NORMALIZE_SIZES[0])
  const REFUSED = `refused: normalize takes at most ${sm.MARK_RUN_MAX} combining marks in a row`
  const UNBOUNDED =
    'refused: a string method reached through an object is not one this predicate bounds'
  const rows: Array<[string, string, unknown, unknown]> = [
    [
      'a String object',
      '(v) => Object(v).normalize("NFC") === v',
      hostile,
      REFUSED,
    ],
    [
      'a built-in put on an array, by a key built at run time',
      '(v) => { const k = ["norm", "alize"].join(""); const o = [v]; o[k] = ""[k]; return o.normalize("NFC") === v }',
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
      `refused: localeCompare takes at most ${sm.MARK_RUN_MAX} combining marks in a row`,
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
      `refused: localeCompare takes at most ${sm.MARK_RUN_MAX} combining marks in a row`,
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
      'split put on an array, by a key built at run time',
      '(v) => { const k = ["sp", "lit"].join(""); const o = [v.hay]; o[k] = ""[k]; return o.split(v.needle).length }',
      { hay: 'a'.repeat(SEARCH_SIZES[0]), needle: midMiss(5_000) },
      1,
    ],
    [
      'a replacement template that is an array: its text is the template',
      '(v) => v.s.replaceAll("a", [v.r]).length',
      { s: 'a'.repeat(5_000), r: "$'" },
      'refused: replaceAll may build at most 16 times the length of the string and the replacement together',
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
    // `toJSON`, or as JSON's reviver, which the engine calls on an object whose `toString`
    // supplies the text. No call of the predicate's is involved, so nothing is bounded.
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
    for (const m of GUARDED_STRING_METHODS) {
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
      // the argument's chain is its own
      '(v) => v.s.includes(v.a?.b)',
      // not one of the five: nothing is compiled differently
      '(v) => v.a?.b.startsWith("x")',
      '(v) => v.a?.b.slice(1).length',
      // A member with one of the eight names is data until it is called. Reading one is NOT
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
    ]
    for (const [source, why] of rows)
      it(source, () => {
        expect(messages(source).join('\n')).toContain(why)
      })
  })
})

// ---------------------------------------------------------------- what a refusal means

describe('a refusal means "not valid" to every caller', () => {
  // The predicate would answer TRUE if the built-in ran: `!==` on text that is not in NFC.
  const SOURCE = "(v) => v.normalize('NFC') !== v"
  const value = 'a' + ACUTE.repeat(31)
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
    expect(caught.refused).toBe(
      'normalize takes at most 30 combining marks in a row'
    )
    expect(caught.message).toBe(
      'predicate refused a value it cannot check in bounded time: normalize takes at most 30 combining marks in a row'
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
          message:
            'failed predicate at / (it refused the value: normalize takes at most 30 combining marks in a row)',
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

  it('a replacement that would build too much is refused the same way, by every caller', () => {
    // The predicate would answer TRUE if the replacement were built: the result is not empty.
    const source = "(v) => v.s.replaceAll('a', v.r).length > 0"
    const big = { s: 'a'.repeat(5_000), r: "$'" }
    const small = { s: 'aaa', r: "$'" }
    const WHY =
      'replaceAll may build at most 16 times the length of the string and the replacement together'
    const p = compilePredicateEntry(source)
    expect(p(small)).toBe(true)
    let caught: any
    try {
      p(big)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(PredicateFuelExhausted)
    expect(caught.refused).toBe(WHY)
    const check = compilePredicateSchema({ $predicate: trustPredicate(source) })
    expect(check(small).valid).toBe(true)
    expect(check(big)).toEqual({
      valid: false,
      errors: [
        {
          path: '/',
          message: `failed predicate at / (it refused the value: ${WHY})`,
        },
      ],
    })
    const evaluate = createPredicateEvaluator()
    expect(evaluate(trustPredicate(source), small)).toBe(true)
    expect(evaluate(trustPredicate(source), big)).toBe(false)
    const guard = emitted(
      "function p(v) { return v.s.replaceAll('a', v.r).length > 0 }"
    )
    expect([guard(small), guard(big)]).toEqual([true, false])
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
        try { out = f() } catch (e) { out = e?.name === 'PredicateFuelExhausted' ? 'refused: ' + e.refused : 'threw ' + e?.constructor?.name }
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
      const others = [() => ['a', 'ab'], () => Uint8Array.of(1, 2), () => null, () => undefined, () => 5, () => ({}),
        () => ({ includes: () => 'own', normalize: () => 'own', split: () => ['own'], replaceAll: () => 'own' }), () => new String('ab'.repeat(50)),
        () => ({ lastIndexOf: ''.lastIndexOf, includes: ''.includes, split: ''.split, replace: ''.replace, replaceAll: ''.replaceAll, toString: () => 'ab'.repeat(50) })]
      const args = [() => undefined, () => null, () => 2, () => 'NFD', () => 'de', () => ['ab'.repeat(40)], () => /a/, () => ({ toString: () => 'b' }), () => NaN, () => -1, () => '[$&]', () => "$'$\`", () => (m, i) => '<' + i + '>']
      const textOf = (x) => { try { return \`\${x}\` } catch { return '' } }
      const REFUSED = JSON.stringify({ threw: 'PredicateFuelExhausted' })
      for (const m of ${JSON.stringify([...GUARDED_STRING_METHODS])}) {
        const replaces = m === 'replace' || m === 'replaceAll'
        // [the call, and what it passes as the replacement]
        const shapes = [['v.r.' + m + '(v.a, v.b)', (v) => v.b], ['v.r?.' + m + '(v.a)', () => undefined], ['v.r.' + m + '?.(v.a, v.b)', (v) => v.b], ['v.r.' + m + '()', () => undefined]]
        const fns = shapes.map(([e, repl]) => [e, repl, new Function('v', '"use strict"; return (' + e + ')'), L.compilePredicate('function p(v) { return ' + e + ' }', ['p']).p])
        const check = (v) => {
          for (const [e, repl, native, lowered] of fns) {
            const answer = outcome(() => native(v))
            // a string replacement that would build past the bound is refused, to the character
            const r = repl(v)
            const over = replaces && typeof r !== 'function' && typeof answer.value === 'string' &&
              answer.value.length > ${REPLACE_OUTPUT_FACTOR} * (textOf(v.r).length + textOf(r).length) + ${REPLACE_OUTPUT_SLACK}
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
        for (const r of others) for (const a of args) for (const b of args) check({ r: r(), a: a(), b: b() })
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
  const MARK_REFUSAL = `at most ${sm.MARK_RUN_MAX} combining marks in a row`

  it('the measured predicates answer or refuse at once', () => {
    if (!ready()) return
    const want: Record<string, unknown> = {}
    for (const n of NORMALIZE_SIZES) {
      want[`normalize ${n}`] = `refused: normalize takes ${MARK_REFUSAL}`
      want[
        `schema ${n}`
      ] = `failed predicate at / (it refused the value: normalize takes ${MARK_REFUSAL})`
      want[`guard ${n}`] = false
      want[`type ${n}`] = 'MonadicError'
    }
    for (const n of COMPARE_SIZES)
      want[
        `localeCompare ${n}`
      ] = `refused: localeCompare takes ${MARK_REFUSAL}`
    for (const n of SEARCH_SIZES) {
      want[`includes ${n}`] = false
      want[`lastIndexOf ${n}`] = -1
      want[`split ${n}`] = 1
      want[`replace ${n}`] = n
      want[`replaceAll ${n}`] = n
    }
    for (const n of AMPLIFIED_SIZES)
      want[`amplified ${n}`] =
        'refused: replaceAll may build at most 16 times the length of the string and the replacement together'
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
    expect(results.differential.rows).toBeGreaterThan(80_000)
    expect(results.differential.long).toBeGreaterThan(150)
    expect(results.differential.refused).toBeGreaterThan(20)
  })
})
