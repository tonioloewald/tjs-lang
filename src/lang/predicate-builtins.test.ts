/**
 * Every built-in a predicate may call is CLASSIFIED: what bounds its time, and what bounds
 * what it builds (0.14.7 re-review: R2-M2, R2-B1, r2-m7, r2-m9).
 *
 * A verified predicate compiles to native JavaScript and pays one unit of fuel per function
 * entry. That is a bound only if every built-in it can call costs, in time and in what it
 * builds, in proportion to what it was handed. The first two rounds of this fix bounded the
 * ones somebody had measured (five string methods, then eight). The second review measured
 * four more, in ten minutes: `repeat`, `padStart`, `padEnd` and `join` build a product of
 * two things, one of which is only a number (`(v) => v.s.repeat(v.n)`: 268 million characters
 * from a 37-byte value, for one unit of fuel). A list of the ones somebody measured is not a
 * bound. So this file holds the whole list, and it is CLOSED:
 *
 *   - THE TABLE. Every name in `PURE_INSTANCE_METHODS`, every function the host has on a
 *     pure namespace (`Math`, `JSON`, `Object`, `Array`, `String`, `Number`) and every pure
 *     global is classified here, with what bounds it. A name that is not classified fails, a
 *     classified name that no longer exists fails, and each class is CHECKED, not asserted:
 *     a method said to cost what its receiver holds is timed at two sizes on content chosen
 *     against it; one said to be constant is timed on its worst arguments; one said to call
 *     back is run on more elements than it has fuel for; one said to be refused is given to
 *     the verifier; and one said to be bounded by the guard must be one the guard lowers.
 *   - THE CHARGES, counted. The guard is run with a meter that counts, and what it pays is
 *     compared with JavaScript's own answer: the size of what was built, to the character.
 *     And the charge comes first: the built-in is never called for what cannot be paid for.
 *   - PEAK MEMORY, on Bun and in a real `node` against `dist/`: each amplifier, on the input
 *     the review used, is out of fuel and the process has not grown; a control that the
 *     budget does pay for is built, and the measure sees it.
 *   - THE STANDING SWEEP, on Bun and in a real `node`: every code point the host has (1.1
 *     million), as a run of itself, after a run of accents and as a JOINER between marks,
 *     through the guarded `normalize` and `localeCompare`, at the length limit and at half
 *     of it. What each takes must be covered by what it was charged. The arrangements are
 *     the ones tosijs-vm's `string-reorder.test.ts` uses for the VM; the judging is by predicate
 *     fuel. A host whose library is slow on some character nobody thought of fails here.
 *   - THE VM AND THE GUARD AGREE. The same limits, by value, and the same answers: every
 *     text either both take (and answer alike) or both refuse, around every limit. A fix made
 *     on one side only fails here (r2-m9).
 *
 * What it cannot see is said where it is checked: `predicate-strings.test.ts`, "what the
 * guard does not see"; and the last section here, which pins what stays in proportion to
 * FUEL TIMES SIZE and not to fuel alone, and what a predicate written to grow can still
 * build (`s + s` in a recursion): the OPERATORS are not in the table, only what is called.
 *
 * Which mutants each part was shown to catch is listed in `predicate-strings.test.ts`.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import {
  compilePredicateEntry,
  EFFECTFUL_STATICS,
  MUTATING_STATICS,
  PredicateFuelExhausted,
  PURE_GLOBALS,
  PURE_INSTANCE_METHODS,
  PURE_NAMESPACES,
  REFUSED_STATICS,
  verifyPredicate,
} from './predicate'
import { PREDICATE_FUEL_PER_REGEX_STEP } from './predicate-regex'
import {
  COLLATE_FUEL_PER_CHAR,
  COLLATE_OPTIONS_FUEL,
  GUARDED_METHODS,
  LOCALE_FUEL,
  LOCALE_FUEL_PER_CHAR,
  NORMALIZE_FUEL_PER_CHAR_SQUARED,
  PREDICATE_BYTES_PER_FUEL,
  PREDICATE_FUEL_PER_UNIT,
  STRING_GUARD_SOURCE,
  stringGuardSource,
  UNICODE_FUEL_PER_CHAR,
} from './predicate-strings'
import * as sm from '../vm/string-methods'
import { PACE_JUDGED, PACE_TAG, withinPace } from '../vm/pace-verdict.probe'

const C = (...codes: number[]) => String.fromCodePoint(...codes)
const ACUTE = C(0x301)
const BELOW = C(0x316)
const E_ACUTE = C(0xe9)
const CAP = sm.UNICODE_TEXT_MAX
/** Characters a unit of fuel builds, and array slots. */
const CHARS = PREDICATE_BYTES_PER_FUEL / 2
const SLOTS = PREDICATE_BYTES_PER_FUEL / 8
const UNIT = PREDICATE_FUEL_PER_UNIT

/**
 * Nanoseconds a unit of predicate fuel is held to. The regex engine is the measure: a step of
 * its meter is held to 2 ns (`src/vm/regex.ts`), and a predicate pays
 * `PREDICATE_FUEL_PER_REGEX_STEP` a step, so a unit is a hundred steps.
 */
const NS_PER_FUEL = 2 / PREDICATE_FUEL_PER_REGEX_STEP

/** A string that is one flat buffer, not a rope of the pieces it was made from. */
const flat = (s: string): string => JSON.parse(JSON.stringify(s))
/** `unit` over and over, to exactly `n` characters. */
const text = (unit: string) => (n: number) =>
  flat(unit.repeat(Math.ceil(n / unit.length)).slice(0, n))

const bestOf = (f: () => unknown, reps = 3): number => {
  let best = Infinity
  for (let i = 0; i < reps; i++) {
    const t = performance.now()
    f()
    best = Math.min(best, performance.now() - t)
  }
  return best
}

// ---------------------------------------------------------------- the table

/**
 * What bounds a built-in:
 *
 *   - `receiver`: time and result in proportion to what it is handed (its receiver and its
 *     arguments), with a constant. Timed at two sizes.
 *   - `constant`: bounded whatever it is handed. Timed on its worst arguments.
 *   - `callback`: calls the predicate's own function for each element, and each call is a
 *     unit of fuel. Run on more elements than it has fuel for.
 *   - `lazy`: answers an iterator; it costs when it is read, an element at a time.
 *   - `search`, `unicode`, `size`: bounded by the guard (`predicate-strings.ts`): its own
 *     linear search past a 64-character needle; a length limit and the worst case charged;
 *     fuel for the size of what it builds, before it builds it.
 *   - `regex`: its pattern can only be a regex literal, which runs on the metered engine.
 *   - `refused`: the verifier does not accept it.
 *   - `helper`: one of TJS's own pure helpers, present only in code TJS emits.
 */
type Bound =
  | 'receiver'
  | 'constant'
  | 'callback'
  | 'lazy'
  | 'search'
  | 'unicode'
  | 'size'
  | 'regex'
  | 'refused'
  | 'helper'
/** A predicate and the value of size `n` it is timed on. */
type Probe = [source: string, make: (n: number) => unknown]
interface Entry {
  bounds: Bound[]
  why: string
  probes?: Probe[]
}
const entry =
  (...bounds: Bound[]) =>
  (why: string, ...probes: Probe[]): Entry => ({ bounds, why, probes })
const receiver = entry('receiver')
const constant = entry('constant')
const callback = entry('callback')

const wideText = text(C(0x4e2d))
const strings = (n: number) =>
  Array.from({ length: Math.ceil(n / 100) }, (_, i) =>
    flat('x'.repeat(99) + (i % 10))
  )
const record = (n: number) =>
  Object.fromEntries(
    Array.from({ length: Math.ceil(n / 10) }, (_, i) => ['k' + i, 1])
  )

const METHODS: Record<string, Entry> = {
  // ---- a string's
  startsWith: receiver('compares at most the length of its argument', [
    '(v) => v.s.startsWith(v.t)',
    (n) => ({ s: text('a')(n), t: text('a')(n - 1) + 'b' }),
  ]),
  endsWith: receiver('compares at most the length of its argument', [
    '(v) => v.s.endsWith(v.t)',
    (n) => ({ s: text('a')(n), t: 'b' + text('a')(n - 1) }),
  ]),
  includes: entry('search')(
    "a string's: the engine for a needle of at most 64 characters, a linear search of its own past that; an array's: its length",
    [
      '(v) => v.xs.includes(v.t)',
      (n) => ({ xs: strings(n), t: 'x'.repeat(99) + 'z' }),
    ]
  ),
  indexOf: entry('search')(
    "a string's: searched as `includes` is; an array's: its length",
    [
      '(v) => v.xs.indexOf(v.t)',
      (n) => ({ xs: strings(n), t: 'x'.repeat(99) + 'z' }),
    ]
  ),
  lastIndexOf: entry('search')(
    "a string's: searched as `includes` is, backwards; an array's: its length",
    [
      '(v) => v.xs.lastIndexOf(v.t)',
      (n) => ({ xs: strings(n), t: 'x'.repeat(99) + 'z' }),
    ]
  ),
  slice: receiver('a part of the receiver; an array is copied', [
    '(v) => v.s.slice(1, -1).length + v.xs.slice(1).length',
    (n) => ({ s: text('a')(n), xs: strings(n) }),
  ]),
  substring: receiver('a part of the receiver', [
    '(v) => v.s.substring(1, v.s.length - 1).length',
    (n) => ({ s: text('a')(n) }),
  ]),
  substr: receiver('a part of the receiver', [
    '(v) => v.s.substr(1, v.s.length - 2).length',
    (n) => ({ s: text('a')(n) }),
  ]),
  toLowerCase: receiver(
    'one pass; at most three characters for one',
    ['(v) => v.s.toLowerCase().length', (n) => ({ s: text(C(0x3a3))(n) })],
    [
      '(v) => v.s.toLowerCase().length',
      (n) => ({ s: text('I' + C(0x307))(n) }),
    ],
    [
      '(v) => v.s.toLowerCase().length',
      (n) => ({ s: text('A' + C(0x3a3) + ACUTE)(n) }),
    ]
  ),
  toUpperCase: receiver(
    'one pass; at most three characters for one (U+0390)',
    ['(v) => v.s.toUpperCase().length', (n) => ({ s: text(C(0x390))(n) })],
    ['(v) => v.s.toUpperCase().length', (n) => ({ s: text(C(0xdf))(n) })]
  ),
  trim: receiver(
    'a pass from each end',
    ['(v) => v.s.trim().length', (n) => ({ s: text(' ')(n) })],
    ['(v) => v.s.trim().length', (n) => ({ s: 'x' + text(' ')(n) + 'x' })]
  ),
  trimStart: receiver('a pass from the start', [
    '(v) => v.s.trimStart().length',
    (n) => ({ s: text(' ')(n) + 'x' }),
  ]),
  trimEnd: receiver('a pass from the end', [
    '(v) => v.s.trimEnd().length',
    (n) => ({ s: 'x' + text(' ')(n) }),
  ]),
  split: entry('search')(
    'searched as `includes` is; the pieces are parts of the receiver, at most one more than its length',
    ['(v) => v.s.split("").length', (n) => ({ s: wideText(n) })],
    ['(v) => v.s.split(",").length', (n) => ({ s: text('a,')(n) })]
  ),
  replace: entry(
    'search',
    'size',
    'regex'
  )(
    'a string pattern: searched as `includes` is, and the result paid for before it is built; a regex: the metered engine, which is charged for what it builds at the same rate'
  ),
  replaceAll: entry(
    'search',
    'size',
    'regex'
  )('as `replace`, and the loop pays for its matches x template pieces'),
  match: entry('regex')('only a regex literal is accepted'),
  matchAll: entry('regex')('only a regex literal is accepted'),
  search: entry('regex')('only a regex literal is accepted'),
  charAt: constant('one position', [
    '(v) => v.s.charAt(v.s.length - 1)',
    (n) => ({ s: text('a')(n) }),
  ]),
  charCodeAt: constant('one position', [
    '(v) => v.s.charCodeAt(v.s.length - 1)',
    (n) => ({ s: text('a')(n) }),
  ]),
  codePointAt: constant('one position', [
    '(v) => v.s.codePointAt(v.s.length - 2)',
    (n) => ({ s: text(C(0x1f600))(n) }),
  ]),
  at: constant('one position', [
    '(v) => v.s.at(-1) + v.xs.at(-1)',
    (n) => ({ s: text('a')(n), xs: strings(n) }),
  ]),
  padStart: entry('size')(
    'the length of the result is paid for before it is built'
  ),
  padEnd: entry('size')(
    'the length of the result is paid for before it is built'
  ),
  repeat: entry('size')(
    'the length of the result is paid for before it is built'
  ),
  concat: receiver('the sum of what it is handed', [
    '(v) => v.s.concat(v.s, v.s).charCodeAt(v.s.length * 2) + v.xs.concat(v.xs).length',
    (n) => ({ s: text('a')(n), xs: strings(n) }),
  ]),
  normalize: entry('unicode')(
    'all ASCII: answered without the library; anything else: at most 1,024 characters, and the square of its length paid first'
  ),
  localeCompare: entry('unicode')(
    'at most 1,024 characters a side and 30 marks in a row, a locale and options of at most 64 characters, each paid for at its worst first'
  ),
  // ---- an array's
  every: callback('a call for each element', [
    '(v) => v.every((x) => x >= 0)',
    (n) => n,
  ]),
  some: callback('a call for each element', [
    '(v) => v.some((x) => x < 0)',
    (n) => n,
  ]),
  map: callback('a call for each element', [
    '(v) => v.map((x) => x).length',
    (n) => n,
  ]),
  filter: callback('a call for each element', [
    '(v) => v.filter((x) => x < 0).length',
    (n) => n,
  ]),
  reduce: callback('a call for each element', [
    '(v) => v.reduce((a, x) => a + x, 0)',
    (n) => n,
  ]),
  reduceRight: callback('a call for each element', [
    '(v) => v.reduceRight((a, x) => a + x, 0)',
    (n) => n,
  ]),
  find: callback('a call for each element', [
    '(v) => v.find((x) => x < 0)',
    (n) => n,
  ]),
  findIndex: callback('a call for each element', [
    '(v) => v.findIndex((x) => x < 0)',
    (n) => n,
  ]),
  findLast: callback('a call for each element', [
    '(v) => v.findLast((x) => x < 0)',
    (n) => n,
  ]),
  findLastIndex: callback('a call for each element', [
    '(v) => v.findLastIndex((x) => x < 0)',
    (n) => n,
  ]),
  flatMap: callback('a call for each element', [
    '(v) => v.flatMap((x) => [x]).length',
    (n) => n,
  ]),
  forEach: callback('a call for each element', [
    '(v) => v.forEach((x) => x)',
    (n) => n,
  ]),
  flat: receiver(
    'every element of the tree it is handed, once for each path to it',
    [
      '(v) => v.xs.flat().length',
      (n) => ({ xs: Array.from({ length: n / 4 }, () => [1, 2]) }),
    ],
    [
      '(v) => v.xs.flat(Infinity).length',
      (n) => {
        let xs: unknown[] = []
        for (let i = 0; i < Math.min(n / 40, 5_000); i++) xs = [xs, 1]
        return { xs }
      },
    ]
  ),
  join: entry('size')(
    'the slots it looks at and the length of the result are paid for before it is built'
  ),
  keys: entry('lazy')('an iterator'),
  entries: entry('lazy')('an iterator'),
  values: entry('lazy')('an iterator'),
  // ---- a regex's
  test: entry('regex')('a regex literal runs on the metered engine'),
  exec: entry('regex')('a regex literal runs on the metered engine'),
  // ---- a number's, and everything's
  toFixed: constant('at most 100 digits', [
    '(v) => v.toFixed(100).length',
    () => 1.23456789e20,
  ]),
  toPrecision: constant('at most 100 digits', [
    '(v) => v.toPrecision(100).length',
    () => 1.23456789e-300,
  ]),
  toString: receiver(
    "a number's: at most 1,100 digits; an array's: its elements and a comma each, once for each path to them",
    [
      '(v) => v.xs.toString().length',
      (n) => ({ xs: Array.from({ length: n / 2 }, () => 'a') }),
    ],
    [
      '(v) => v.x.toString(2).length + v.y.toString(3).length',
      () => ({ x: 5e-324, y: 0.1 }),
    ]
  ),
  valueOf: constant('the value itself', [
    '(v) => v.valueOf() === v',
    (n) => text('a')(n),
  ]),
  hasOwnProperty: receiver('the length of the key', [
    '(v) => v.o.hasOwnProperty(v.s)',
    (n) => ({ o: { a: 1 }, s: text('k')(n) }),
  ]),
}

/** The pure globals a predicate calls by bare name. */
const digits: Probe[] = ['9', '0', '1e5', ' '].flatMap((unit): Probe[] => [
  ['(v) => Number(v) > 0', text(unit)],
])
const GLOBALS: Record<string, Entry> = {
  parseInt: receiver(
    'the text it reads',
    ['(v) => parseInt(v) > 0', text('9')],
    ['(v) => parseInt(v, 36) > 0', text('z')],
    ['(v) => parseInt(v, 7) > 0', (n) => '0x' + text('f')(n)]
  ),
  parseFloat: receiver(
    'the text it reads',
    ['(v) => parseFloat(v) > 0', text('9')],
    ['(v) => parseFloat(v) > 0', (n) => '0.' + text('0')(n) + '1'],
    ['(v) => parseFloat(v) > 0', (n) => text('1')(n) + 'e5']
  ),
  isNaN: receiver('the text it reads', ['(v) => isNaN(v)', text('9')]),
  isFinite: receiver('the text it reads', [
    '(v) => isFinite(v)',
    (n) => '0.' + text('1234567')(n),
  ]),
  encodeURIComponent: receiver(
    'one pass; at most nine characters for one',
    ['(v) => encodeURIComponent(v).length', wideText],
    ['(v) => encodeURIComponent(v).length', text(C(0x1f600))]
  ),
  decodeURIComponent: receiver(
    'one pass; no longer than the text',
    [
      '(v) => decodeURIComponent(v).length',
      (n) => '%E4%B8%AD'.repeat(Math.floor(n / 9)),
    ],
    [
      '(v) => decodeURIComponent(v).length',
      (n) => '%41'.repeat(Math.floor(n / 3)),
    ]
  ),
  String: receiver('the text of what it is handed: an array as `toString` is', [
    '(v) => String(v).length',
    (n) => Array.from({ length: n / 2 }, () => 'a'),
  ]),
  Number: receiver('the text it reads', ...digits, [
    '(v) => Number(v) > 0',
    (n) => '0x' + text('f')(n),
  ]),
  Boolean: constant('one test', ['(v) => Boolean(v)', text('a')]),
  Array: entry('size')(
    '`Array(n)` pays for n slots before it makes them; with any other arguments, a list of them'
  ),
  Object: constant('wraps what it is handed', [
    '(v) => Object(v) !== null',
    text('a'),
  ]),
  Eq: entry('helper')('footgun-free equality: two values, no walk'),
  NotEq: entry('helper')('footgun-free equality: two values, no walk'),
  Is: entry('helper')('structural equality: both trees, once for each path'),
  IsNot: entry('helper')('structural equality: both trees, once for each path'),
  TypeOf: entry('helper')('one test'),
}

/** The host's functions on the pure namespaces. */
const each = (ns: string, names: string, e: Entry): Record<string, Entry> =>
  Object.fromEntries(names.split(' ').map((n) => [`${ns}.${n}`, e]))
const numbers = constant('numbers in, a number out', [
  '(v) => Math.abs(v) + Math.pow(v, 0.5) + Math.sin(v) + Math.cbrt(v) + Math.clz32(v)',
  () => 1.7976931348623157e308,
])
const refusedStatic = entry('refused')
const STATICS: Record<string, Entry> = {
  ...each(
    'Math',
    'abs acos acosh asin asinh atan atan2 atanh cbrt ceil clz32 cos cosh exp expm1 f16round floor fround imul log log10 log1p log2 pow round sign sin sinh sqrt tan tanh trunc',
    numbers
  ),
  ...each(
    'Math',
    'max min hypot',
    receiver('its arguments', [
      '(v) => Math.max(...v) + Math.min(...v) + Math.hypot(...v)',
      (n) => Array.from({ length: Math.min(n / 8, 50_000) }, (_, i) => i),
    ])
  ),
  'Math.sumPrecise': receiver('the list it is handed', [
    '(v) => Math.sumPrecise(v) > 0',
    (n) => Array.from({ length: n / 8 }, (_, i) => i),
  ]),
  'Math.random': refusedStatic('not deterministic'),
  'JSON.parse': receiver(
    'the text; a reviver is a call for each value',
    ['(v) => JSON.parse(v).length', (n) => '[' + text('9')(n) + ']'],
    [
      '(v) => JSON.parse(v).length',
      (n) =>
        '["' +
        (String.fromCharCode(92) + 'u0041').repeat(Math.floor(n / 6)) +
        '"]',
    ],
    [
      '(v) => JSON.parse(v).a',
      (n) => '{' + '"a":1,'.repeat(Math.floor(n / 6)) + '"a":1}',
    ],
    [
      '(v) => JSON.parse(v).k1',
      (n) =>
        '{' +
        Array.from({ length: n / 12 }, (_, i) => `"k${i}":1`).join(',') +
        '}',
    ]
  ),
  'JSON.stringify': receiver(
    'the value, once for each path to each part of it; an indent is refused',
    ['(v) => JSON.stringify(v).length', text(C(1))],
    ['(v) => JSON.stringify(v).length', text(C(0xd800))],
    ['(v) => JSON.stringify(v).length', record]
  ),
  'JSON.rawJSON': receiver('the text', [
    '(v) => JSON.rawJSON(v) !== null',
    text('9'),
  ]),
  'JSON.isRawJSON': constant('one test', [
    '(v) => JSON.isRawJSON(v)',
    text('9'),
  ]),
  ...each(
    'Object',
    'entries keys values getOwnPropertyNames getOwnPropertyDescriptors getOwnPropertySymbols',
    receiver(
      "the object's own properties (a string's: one for each character)",
      [
        '(v) => Object.keys(v).length + Object.values(v).length + Object.entries(v).length + Object.getOwnPropertyNames(v).length',
        record,
      ]
    )
  ),
  'Object.fromEntries': receiver('the pairs it is handed', [
    '(v) => Object.fromEntries(v).k1',
    (n) => Array.from({ length: n / 10 }, (_, i) => ['k' + i, 1]),
  ]),
  'Object.groupBy': callback('a call for each element', [
    '(v) => Object.groupBy(v, (x) => x % 2).length',
    (n) => n,
  ]),
  ...each(
    'Object',
    'is hasOwn getPrototypeOf getOwnPropertyDescriptor isExtensible isFrozen isSealed create',
    constant('one object, looked at', [
      '(v) => Object.is(v, v) && Object.hasOwn(v, "k1") && Object.isFrozen(v) === false && Object.getPrototypeOf(v) !== null && Object.create(null) !== null',
      record,
    ])
  ),
  ...each(
    'Object',
    'assign defineProperty defineProperties setPrototypeOf freeze seal preventExtensions',
    refusedStatic(
      'changes its argument (`Object.assign` onto a literal is allowed, and copies what it is handed)'
    )
  ),
  'Array.isArray': constant('one test', ['(v) => Array.isArray(v)', strings]),
  'Array.of': receiver('a list of its arguments', [
    '(v) => Array.of(...v).length',
    (n) => Array.from({ length: Math.min(n / 8, 50_000) }, (_, i) => i),
  ]),
  'Array.from': entry('size')(
    'an array-like (a `length`, no iterator) pays for its slots before they are made; an iterable costs what it holds'
  ),
  'Array.fromAsync': refusedStatic(
    'asynchronous: it runs after the predicate has answered'
  ),
  ...each(
    'String',
    'fromCharCode fromCodePoint',
    receiver('a character for each argument', [
      '(v) => String.fromCharCode(...v).length + String.fromCodePoint(...v).length',
      (n) => Array.from({ length: Math.min(n / 8, 50_000) }, () => 65),
    ])
  ),
  'String.raw': refusedStatic(
    'except as a template tag, where its list is the template own text'
  ),
  ...each(
    'Number',
    'isFinite isInteger isNaN isSafeInteger',
    constant('one test', [
      '(v) => Number.isInteger(v) || Number.isFinite(v) || Number.isNaN(v) || Number.isSafeInteger(v)',
      text('9'),
    ])
  ),
  ...each(
    'Number',
    'parseFloat parseInt',
    receiver('the text it reads', [
      '(v) => Number.parseFloat(v) + Number.parseInt(v) > 0',
      text('9'),
    ])
  ),
}
/** Functions only some hosts have (Bun 1.4 has both; Node 22 has neither). */
const NOT_ON_EVERY_HOST = new Set(['Math.f16round', 'Math.sumPrecise'])

/** The verdict for every name, a line each: what the release notes and the review are given. */
const verdicts = (): string[] =>
  [
    ...Object.entries(METHODS).map(([n, e]) => [`.${n}()`, e] as const),
    ...Object.entries(GLOBALS).map(([n, e]) => [`${n}()`, e] as const),
    ...Object.entries(STATICS).map(([n, e]) => [`${n}()`, e] as const),
  ].map(([n, e]) => `${n}: ${e.bounds.join(' + ')}: ${e.why}`)

/** Sizes a "costs what it is handed" method is timed at. */
const PROBE_N = 100_000
/**
 * The most a call may take at four times that: 250 ns a character. The slowest one measured
 * is 40 (JSON.stringify of lone surrogates, on Node); a quadratic one at a hundredth of a
 * nanosecond a character squared would take 1.6 s.
 */
const LINEAR_MS = (4 * PROBE_N * 250) / 1e6

describe('every built-in a predicate may call is classified', () => {
  const tables: Array<[string, Record<string, Entry>]> = [
    ['method', METHODS],
    ['global', GLOBALS],
    ['static', STATICS],
  ]

  it('every pure instance method, and no other', () => {
    expect(Object.keys(METHODS).sort()).toEqual(
      [...PURE_INSTANCE_METHODS].sort()
    )
  })

  it('every pure global, and no other', () => {
    expect(Object.keys(GLOBALS).sort()).toEqual([...PURE_GLOBALS].sort())
  })

  it('every function the host has on a pure namespace, and no other', () => {
    const host: string[] = []
    for (const ns of PURE_NAMESPACES) {
      const o = (globalThis as any)[ns]
      for (const name of Object.getOwnPropertyNames(o))
        if (typeof o[name] === 'function') host.push(`${ns}.${name}`)
    }
    // Apparatus: the host was read
    expect(host.length).toBeGreaterThan(70)
    expect(host.filter((n) => !(n in STATICS))).toEqual([])
    expect(
      Object.keys(STATICS).filter(
        (n) => !host.includes(n) && !NOT_ON_EVERY_HOST.has(n)
      )
    ).toEqual([])
  })

  it('every entry says what bounds it, and a class that is timed has something to time', () => {
    for (const [kind, table] of tables)
      for (const [name, e] of Object.entries(table)) {
        expect([kind, name, e.bounds.length > 0, e.why.length > 5]).toEqual([
          kind,
          name,
          true,
          true,
        ])
        const timed = e.bounds.some(
          (b) => b === 'receiver' || b === 'constant' || b === 'callback'
        )
        if (timed)
          expect([kind, name, (e.probes ?? []).length > 0]).toEqual([
            kind,
            name,
            true,
          ])
      }
  })

  it('what the table calls bounded by the guard is what the guard lowers', () => {
    const byGuard = (e: Entry) =>
      e.bounds.some((b) => b === 'search' || b === 'unicode' || b === 'size')
    expect(
      Object.keys(METHODS)
        .filter((n) => byGuard(METHODS[n]))
        .sort()
    ).toEqual(GUARDED_METHODS.filter((m) => m !== 'from').sort())
    // the two that are not methods of a value
    expect(byGuard(STATICS['Array.from']) && byGuard(GLOBALS.Array)).toBe(true)
    expect(
      [...Object.keys(STATICS), ...Object.keys(GLOBALS)].filter((n) =>
        byGuard({ ...STATICS, ...GLOBALS }[n])
      )
    ).toEqual(['Array.from', 'Array'])
  })

  it('what the table calls refused, the verifier refuses; the rest it accepts', () => {
    const refusedByList = new Set([
      ...EFFECTFUL_STATICS,
      ...MUTATING_STATICS,
      ...REFUSED_STATICS.keys(),
      'String.raw',
    ])
    for (const [name, e] of Object.entries(STATICS)) {
      const refused = e.bounds.includes('refused')
      // `Date.now` is on the list for a namespace that is not a pure one
      expect([name, refusedByList.has(name)]).toEqual([name, refused])
      const safe = verifyPredicate(`(v) => ${name}(v) !== 0`).safe
      expect([name, safe]).toEqual([name, !refused])
    }
    for (const name of refusedByList)
      if (name !== 'Date.now')
        expect([name, name in STATICS]).toEqual([name, true])
  })

  describe('costs what it is handed: timed at two sizes, on content chosen against it', () => {
    for (const [kind, table] of tables)
      for (const [name, e] of Object.entries(table)) {
        if (!e.bounds.some((b) => b === 'receiver' || b === 'search')) continue
        ;(e.probes ?? []).forEach(([source, make], i) =>
          it(`${kind} ${name}, ${i + 1}: ${source}`, () => {
            expect(verifyPredicate(source).safe).toBe(true)
            const p = compilePredicateEntry(source)
            const [small, big] = [make(PROBE_N), make(4 * PROBE_N)]
            p(make(64))
            let t1 = bestOf(() => p(small))
            let t4 = bestOf(() => p(big))
            const linear = () => t4 < LINEAR_MS && t4 < 8 * t1 + 5
            // A reading the machine made slow is not what the call costs (`split('')` of
            // 400,000 characters failed this once on GitHub's runner, under the dogfood
            // lane's load, and passed in every other run). So a reading that is not linear is
            // taken twice more, the best of all of them counting; a call that is not linear
            // stays so however often it is timed.
            for (let again = 0; again < 2 && !linear(); again++) {
              t1 = Math.min(
                t1,
                bestOf(() => p(small))
              )
              t4 = Math.min(
                t4,
                bestOf(() => p(big))
              )
            }
            expect({
              name,
              t1: +t1.toFixed(2),
              t4: +t4.toFixed(2),
              linear: linear(),
            }).toMatchObject({ linear: true })
          })
        )
      }
  })

  describe('bounded whatever it is handed: its worst arguments, in microseconds', () => {
    for (const [kind, table] of tables)
      for (const [name, e] of Object.entries(table)) {
        if (!e.bounds.includes('constant')) continue
        ;(e.probes ?? []).forEach(([source, make]) =>
          it(`${kind} ${name}: ${source}`, () => {
            expect(verifyPredicate(source).safe).toBe(true)
            const p = compilePredicateEntry(source)
            const [small, big] = [make(PROBE_N), make(4 * PROBE_N)]
            p(small)
            const t1 = bestOf(() => p(small), 5)
            const t4 = bestOf(() => p(big), 5)
            // a tenth of a millisecond, at either size (the slowest is a denormal in base 2
            // on Node, 5 microseconds; see the last section)
            expect({
              name,
              micros: [t1 * 1e3, t4 * 1e3],
              bounded: t1 < 0.1 && t4 < 0.1,
            }).toMatchObject({ bounded: true })
          })
        )
      }
  })

  describe('calls back for each element: more elements than fuel is out of fuel', () => {
    const numbersTo = (n: number) => Array.from({ length: n }, (_, i) => i)
    for (const [kind, table] of tables)
      for (const [name, e] of Object.entries(table)) {
        if (!e.bounds.includes('callback')) continue
        const [source] = e.probes![0]
        it(`${kind} ${name}: ${source}`, () => {
          expect(verifyPredicate(source).safe).toBe(true)
          const tight = compilePredicateEntry(source, { fuel: 50 })
          // inside its fuel it answers; past it, it stops
          expect(() => tight(numbersTo(40))).not.toThrow()
          expect(() => tight(numbersTo(60))).toThrow(PredicateFuelExhausted)
        })
      }
  })

  it('answers an iterator: nothing is walked until it is read', () => {
    for (const name of ['keys', 'entries', 'values']) {
      expect(METHODS[name].bounds).toEqual(['lazy'])
      const p = compilePredicateEntry(`(v) => typeof v.${name}().next`)
      const big = Array.from({ length: 1_000_000 }, (_, i) => i)
      expect(p(big)).toBe('function')
      expect(bestOf(() => p(big))).toBeLessThan(1)
    }
  })

  it('takes a regex literal and nothing else; and the literal is metered', () => {
    for (const name of ['match', 'matchAll', 'search']) {
      expect(METHODS[name].bounds).toEqual(['regex'])
      expect(
        verifyPredicate(`(v) => v.s.${name}(v.p) !== null`).diagnostics[0]
          ?.message
      ).toContain('needs a regex literal')
      expect(verifyPredicate(`(v) => v.s.${name}(/a+/g) !== null`).safe).toBe(
        true
      )
    }
    for (const call of [
      '/^(a|b|ab)*c$/.test(v)',
      '/^(a|b|ab)*c$/.exec(v) !== null',
      'v.match(/(a|b|ab)*c/) !== null',
      'v.search(/(a|b|ab)*c/) >= 0',
      'v.replace(/a/g, "bb").length > 0',
      'v.replaceAll(/a/g, "bb").length > 0',
      'v.split(/a/).length > 0',
    ]) {
      const p = compilePredicateEntry(`(v) => ${call}`, { fuel: 2_000 })
      expect(() => p('ab'.repeat(8))).not.toThrow()
      const t = performance.now()
      expect(() => p('ab'.repeat(200_000))).toThrow(PredicateFuelExhausted)
      expect(performance.now() - t).toBeLessThan(250)
    }
  })

  it('the verdicts, a line for every name', () => {
    const lines = verdicts()
    expect(lines.length).toBe(
      PURE_INSTANCE_METHODS.size +
        PURE_GLOBALS.size +
        Object.keys(STATICS).length
    )
    if (process.env.PREDICATE_VERDICTS) console.log(lines.join('\n'))
  })
})

// ---------------------------------------------------------------- the charges, counted

/** The whole guard over a meter that COUNTS: `paid` is what the last call was charged. */
let paid = 0
let ceiling = Infinity
const sr: (v: unknown, m?: string) => any = new Function(
  '__pay',
  `"use strict";${STRING_GUARD_SOURCE}return __sr`
)((units: number) => {
  paid += units
  if (!(paid <= ceiling)) throw new Error('no fuel')
})
/** What `f` answers, and what it was charged. */
const charged = <T>(f: () => T): { out: T; paid: number } => {
  paid = 0
  ceiling = Infinity
  const out = f()
  return { out, paid }
}
const close = (a: number, b: number) =>
  Math.abs(a - b) < 1e-6 * (1 + Math.abs(b))

/** A deterministic generator. */
function lcg(seed: number) {
  let x = seed
  const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  return {
    rnd,
    int: (n: number) => Math.floor(rnd() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)],
  }
}

describe('the charge is the size of what JavaScript builds, to the character', () => {
  it('repeat: the length of the result', () => {
    const g = lcg(1)
    let rows = 0
    for (let i = 0; i < 400; i++) {
      const s = 'abc'.repeat(g.int(40)).slice(0, g.int(100))
      const count = g.pick([0, 1, 2, 7, 100, 3.9, '5', true, NaN, [3]])
      const want = s.repeat(count as number)
      const r = charged(() => sr(s, 'repeat').repeat(count))
      expect([s.length, String(count), r.out, r.paid * CHARS]).toEqual([
        s.length,
        String(count),
        want,
        want.length,
      ])
      rows++
    }
    expect(rows).toBe(400)
    // a count the built-in refuses is refused by the built-in, and nothing is paid
    for (const count of [-1, Infinity, -Infinity]) {
      paid = 0
      expect(() => sr('ab', 'repeat').repeat(count)).toThrow(RangeError)
      expect(paid).toBe(0)
    }
  })

  it('padStart and padEnd: the length of the result, when there is padding to add', () => {
    const g = lcg(2)
    for (const m of ['padStart', 'padEnd'] as const)
      for (let i = 0; i < 400; i++) {
        const s = 'abc'.repeat(g.int(8)).slice(0, g.int(20))
        const length = g.pick([
          0,
          1,
          5,
          19,
          20,
          21,
          64,
          300,
          7.9,
          '12',
          NaN,
          -3,
        ])
        const fill = g.pick([undefined, ' ', 'xy', '', 'abcdefgh', 7, null])
        const want = (s as any)[m](length, fill)
        const r = charged(() => sr(s, m)[m](length, fill))
        // nothing is built when the string is long enough already, or there is nothing to pad with
        const built = want === s ? 0 : want.length
        expect([
          m,
          s.length,
          String(length),
          String(fill),
          r.out,
          r.paid * CHARS,
        ]).toEqual([m, s.length, String(length), String(fill), want, built])
      }
  })

  it('join: a unit for each slot looked at, and the length of the result', () => {
    const g = lcg(3)
    for (let i = 0; i < 400; i++) {
      const xs = Array.from({ length: g.int(30) }, () =>
        g.pick(['', 'a', 'bcd', 'x'.repeat(40), null, undefined])
      )
      const sep = g.pick([undefined, '', ',', '--', 'ab'.repeat(20), 5, null])
      const want = xs.join(sep as string)
      const r = charged(() => sr(xs, 'join').join(sep))
      expect([
        i,
        r.out,
        close(r.paid, xs.length * UNIT + want.length / CHARS),
      ]).toEqual([i, want, true])
    }
    // an element that is not text is paid for as the text it becomes: a number at its longest
    // (25 characters), anything else by converting it
    const mixed = [
      1,
      -1.7976931348623157e308,
      true,
      [1, [2, 3]],
      { toString: () => 'T' },
      10n,
    ]
    const r = charged(() => sr(mixed, 'join').join('+'))
    expect(r.out).toBe(mixed.join('+'))
    const elements = 25 + 25 + 5 + '1,2,3'.length + 1 + 2
    expect(close(r.paid, mixed.length * UNIT + (5 + elements) / CHARS)).toBe(
      true
    )
    expect(r.paid * CHARS).toBeGreaterThanOrEqual(r.out.length)
  })

  /** Matches of `p` in `s` as `replaceAll` finds them, and the pieces of a template. */
  const matchesOf = (s: string, p: string, all: boolean) => {
    const n = p.length === 0 ? s.length + 1 : s.split(p).length - 1
    return all ? n : Math.min(n, 1)
  }
  const piecesOf = (template: string) => {
    let refs = 0
    let dollars = 0
    for (const m of template.matchAll(/\$[$&`']/g))
      if (m[0] === '$$') dollars++
      else refs++
    return 2 * refs + dollars + 1
  }

  it('replace and replaceAll: the length of the result, and a unit for each piece of each match', () => {
    const g = lcg(4)
    const TEMPLATES = [
      '',
      'x',
      '[$&]',
      "$'",
      '$`',
      "<$`|$'>",
      '$$',
      '$$$&$$',
      '$1$<n>$',
      'ab'.repeat(30),
      '$&'.repeat(9),
    ]
    let grew = 0
    for (const m of ['replace', 'replaceAll'] as const)
      for (let i = 0; i < 600; i++) {
        const s = Array.from({ length: g.int(60) }, () =>
          g.pick(['a', 'b', 'ab', 'aab'])
        ).join('')
        const p = g.pick([
          'a',
          'b',
          'ab',
          'ba',
          '',
          'zz',
          s.slice(3, 9),
          'ab'.repeat(40),
        ])
        const template = g.pick(TEMPLATES)
        const want = (s as any)[m](p, template) as string
        const matches = matchesOf(s, p, m === 'replaceAll')
        const r = charged(() => sr(s, m)[m](p, template))
        const expected =
          matches === 0
            ? 0
            : want.length / CHARS + matches * (piecesOf(template) + 1) * UNIT
        if (want.length > 4 * s.length) grew++
        expect([m, s, p, template, r.out, close(r.paid, expected)]).toEqual([
          m,
          s,
          p,
          template,
          want,
          true,
        ])
      }
    // Apparatus: some of these were amplifiers
    expect(grew).toBeGreaterThan(50)
  })

  it('a replacement function: the length of what its answers add up to', () => {
    const g = lcg(5)
    for (let i = 0; i < 300; i++) {
      const s = Array.from({ length: g.int(60) }, () =>
        g.pick(['a', 'b', 'ab'])
      ).join('')
      const p = g.pick(['a', 'b', 'ab', '', 'zz'])
      const f = g.pick([
        (m: string) => m + m,
        (_m: string, at: number) => at,
        (_m: string, _at: number, whole: string) => whole,
        () => undefined,
      ])
      const want = s.replaceAll(p, f as any)
      const r = charged(() => sr(s, 'replaceAll').replaceAll(p, f))
      const matches = matchesOf(s, p, true)
      expect([
        s,
        p,
        r.out,
        close(r.paid, matches === 0 ? 0 : want.length / CHARS),
      ]).toEqual([s, p, want, true])
    }
  })

  it('Array(n) and Array.from: eight bytes a slot, where the length is only a number', () => {
    const arr = sr(Array)
    for (const n of [0, 1, 7, 1_000, 65_536]) {
      const r = charged(() => arr(n))
      expect([n, r.out.length, r.paid * SLOTS]).toEqual([n, n, n])
    }
    // a list of its arguments is not a length
    for (const args of [[], ['3'], [2, 3], [null], [[5]], [true]])
      expect([String(args), charged(() => arr(...args)).paid]).toEqual([
        String(args),
        0,
      ])
    for (const n of [0, 1, 7, 1_000, 65_536, '12', 2.7]) {
      const r = charged(() => sr(Array, 'from').from({ length: n }))
      expect([n, r.out.length, r.paid * SLOTS]).toEqual([n, Math.floor(+n), +n])
    }
    // an iterable costs what it holds, and nothing here
    for (const x of ['abc', [1, 2, 3], new Set([1, 2]), new Map([[1, 2]])])
      expect(charged(() => sr(Array, 'from').from(x)).paid).toBe(0)
  })

  it('normalize: nothing for ASCII; otherwise the square of the length, whatever it holds', () => {
    for (const n of [0, 1, 100, CAP, 5_000, 100_000])
      expect([
        n,
        charged(() => sr('a'.repeat(n), 'normalize').normalize('NFKD')).paid,
      ]).toEqual([n, 0])
    const price = (n: number) =>
      n * (n * NORMALIZE_FUEL_PER_CHAR_SQUARED + UNICODE_FUEL_PER_CHAR)
    for (const n of [1, 2, 31, 100, 512, CAP])
      for (const unit of [
        E_ACUTE,
        ACUTE,
        C(0x1161),
        C(0x4e2d),
        E_ACUTE + 'a',
        C(0xff9e),
      ]) {
        const s = text(unit)(n)
        for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD', undefined]) {
          const r = charged(() => sr(s, 'normalize').normalize(form))
          expect([n, r.out, close(r.paid, price(n))]).toEqual([
            n,
            s.normalize(form),
            true,
          ])
        }
      }
    // at the limit: 42,404 units, of a default budget of a million
    expect(Math.round(price(CAP))).toBe(42_404)
  })

  it('localeCompare: both strings at the worst rate, or at the plain rate when both are ASCII; a locale and options each have their price', () => {
    const rate = (a: string, b: string) =>
      (a.length + b.length) *
      (/^[\x20-\x7e]*$/.test(a + b)
        ? UNICODE_FUEL_PER_CHAR
        : COLLATE_FUEL_PER_CHAR)
    const tag = (t: string) => LOCALE_FUEL + LOCALE_FUEL_PER_CHAR * t.length
    for (const [a, b] of [
      ['', ''],
      ['a', 'b'],
      ['a'.repeat(CAP), 'A'.repeat(CAP)],
      [E_ACUTE, 'e'],
      ['abc', 'ab' + E_ACUTE],
      [text('a' + ACUTE.repeat(30))(CAP), 'x'],
    ]) {
      const r = charged(() => sr(a, 'localeCompare').localeCompare(b))
      expect([a.length, r.out, close(r.paid, rate(a, b))]).toEqual([
        a.length,
        a.localeCompare(b),
        true,
      ])
      for (const l of ['de', 'sv-SE', 'en-u-kn-true']) {
        const withTag = charged(() =>
          sr(a, 'localeCompare').localeCompare(b, l)
        )
        expect(close(withTag.paid, rate(a, b) + tag(l))).toBe(true)
        const list = charged(() =>
          sr(a, 'localeCompare').localeCompare(b, [l, 'en'])
        )
        expect(close(list.paid, rate(a, b) + tag(l) + tag('en'))).toBe(true)
        const both = charged(() =>
          sr(a, 'localeCompare').localeCompare(b, l, { sensitivity: 'base' })
        )
        expect(
          close(both.paid, rate(a, b) + tag(l) + COLLATE_OPTIONS_FUEL)
        ).toBe(true)
      }
    }
    // at the limit: 12,390 units for two strings that are not ASCII
    expect(Math.round(2 * CAP * COLLATE_FUEL_PER_CHAR)).toBe(12_390)
  })
})

describe('the charge comes first: what cannot be paid for is never built, and never reaches the built-in', () => {
  /** Runs `f` with a budget of 100 units; what it answered, or how it threw. */
  const broke = (f: () => unknown): unknown => {
    paid = 0
    ceiling = 100
    try {
      return f()
    } catch (e: any) {
      return `threw ${e?.message}`
    } finally {
      ceiling = Infinity
    }
  }
  /** Calls of a String method while `f` runs, on a string that is not empty. */
  function stringCalls(method: string, f: () => unknown) {
    const proto = String.prototype as any
    const original = proto[method]
    let calls = 0
    proto[method] = function (this: string, ...args: unknown[]) {
      if (String(this).length > 0) calls++
      return original.apply(this, args)
    }
    try {
      return { out: f(), calls }
    } finally {
      proto[method] = original
    }
  }
  const strings: Array<[string, string, (afford: boolean) => unknown]> = [
    ['repeat', 'repeat', (ok) => sr('ab', 'repeat').repeat(ok ? 3 : 1e6)],
    [
      'padStart',
      'padStart',
      (ok) => sr('ab', 'padStart').padStart(ok ? 9 : 1e6),
    ],
    ['padEnd', 'padEnd', (ok) => sr('ab', 'padEnd').padEnd(ok ? 9 : 1e6, 'xy')],
    [
      'normalize',
      'normalize',
      (ok) => sr(E_ACUTE.repeat(ok ? 3 : CAP), 'normalize').normalize('NFC'),
    ],
    [
      'localeCompare',
      'localeCompare',
      (ok) =>
        sr(E_ACUTE.repeat(ok ? 3 : CAP), 'localeCompare').localeCompare(
          E_ACUTE
        ),
    ],
    [
      'localeCompare, a locale it cannot pay for',
      'localeCompare',
      (ok) =>
        sr('a', 'localeCompare').localeCompare(
          'b',
          ok ? 'de' : 'en-x-' + 'abcdefgh-'.repeat(5) + 'z'
        ),
    ],
    [
      'localeCompare, options it cannot pay for',
      'localeCompare',
      (ok) =>
        sr('a', 'localeCompare').localeCompare(
          'b',
          ok ? undefined : 'de-DE',
          ok ? undefined : { numeric: true }
        ),
    ],
  ]
  for (const [name, method, call] of strings)
    it(name, () => {
      // Apparatus: with fuel, the built-in IS called, once, and the spy sees it
      const paidFor = stringCalls(method, () => broke(() => call(true)))
      expect([name, paidFor.calls]).toEqual([name, 1])
      const r = stringCalls(method, () => broke(() => call(false)))
      expect([name, r.out, r.calls]).toEqual([name, 'threw no fuel', 0])
    })

  /** A list that counts how often one of its elements is read. */
  const counting = (length: number, withJoin: boolean) => {
    let reads = 0
    const target: Record<string, unknown> = { length, 0: 'a', 1: 'b' }
    if (withJoin) target.join = [].join
    const list = new Proxy(target, {
      get(t, k) {
        if (typeof k === 'string' && k !== 'length' && k !== 'join') reads++
        return t[k as string]
      },
    })
    return { list, reads: () => reads }
  }

  it('join: no element is read, and nothing is joined', () => {
    const small = counting(2, true)
    expect(broke(() => sr(small.list, 'join').join('-'))).toBe('a-b')
    // read once to be measured, once by the built-in
    expect(small.reads()).toBe(4)
    // a list that is only a length: refused on the count, before the first element
    const counted = counting(3_000_000, true)
    expect(broke(() => sr(counted.list, 'join').join(''))).toBe('threw no fuel')
    expect(counted.reads()).toBe(0)
    // a short list and a long separator: refused on the separators, before the first element
    const wide = counting(2_000, true)
    expect(broke(() => sr(wide.list, 'join').join('x'.repeat(2_000)))).toBe(
      'threw no fuel'
    )
    expect(wide.reads()).toBe(0)
    // long elements: they are measured (read once), and the built-in never runs
    const long = Array.from({ length: 50 }, () => 'x'.repeat(200))
    let reads = 0
    const seen = new Proxy(long, {
      get(t, k) {
        if (typeof k === 'string' && /^\d+$/.test(k)) reads++
        return (t as any)[k]
      },
    })
    expect(broke(() => sr(seen, 'join').join(''))).toBe('threw no fuel')
    expect(reads).toBe(50)
  })

  it('Array.from: no slot is read, and no array is made', () => {
    const small = counting(2, false)
    expect(broke(() => sr(Array, 'from').from(small.list))).toEqual(['a', 'b'])
    expect(small.reads()).toBeGreaterThan(0)
    const counted = counting(3_000_000, false)
    expect(broke(() => sr(Array, 'from').from(counted.list))).toBe(
      'threw no fuel'
    )
    expect(counted.reads()).toBe(0)
  })

  it('Array(n): nothing is made', () => {
    expect((broke(() => sr(Array)(5)) as unknown[]).length).toBe(5)
    expect(broke(() => sr(Array)(1e9))).toBe('threw no fuel')
  })

  it('a replacement is not built either: the loop that builds it never starts', () => {
    // 20,000 matches, each replaced by the rest of the string: 200 million characters.
    const s = flat('a'.repeat(20_000))
    const proto = String.prototype as any
    const original = proto.slice
    let slices = 0
    proto.slice = function (this: string, ...args: unknown[]) {
      if (this.length === s.length) slices++
      return original.apply(this, args)
    }
    try {
      const t = performance.now()
      expect(broke(() => sr(s, 'replaceAll').replaceAll('a', "$'"))).toBe(
        'threw no fuel'
      )
      expect(slices).toBe(0)
      expect(performance.now() - t).toBeLessThan(250)
      // Apparatus: when it can pay, the receiver is sliced for every match
      slices = 0
      expect(
        charged(() => sr(s.slice(0, 50), 'replaceAll').replaceAll('a', '-')).out
      ).toBe('-'.repeat(50))
    } finally {
      proto.slice = original
    }
  })
})

// ---------------------------------------------------------------- peak memory

/**
 * Each amplifier on the input the review used, EACH IN A PROCESS OF ITS OWN: the outcome, and
 * how much the process's PEAK resident memory grew while the predicate ran. Then a control:
 * something the default budget does pay for, which must be built and must show.
 *
 * THE PEAK IS THE PROCESS'S OWN. On Linux `resourceUsage().maxRSS` is not: a process starts
 * with the high-water mark of the one that started it, here the test runner's (7.2 GB on the
 * CI runner), so every row read as nothing built there, the control included, on both
 * engines (push CI, 2026-12-18 to 12-25). There the peak is `VmHWM` in /proc/self/status,
 * which starts again with the program. And each row has its own process because the peak
 * only rises: two rows build what the budget pays for (15 and 27 MB), and where freed memory
 * goes back to the system a later row would fit under that.
 *
 * [name, the predicate, the value as source text]
 */
const AMPLIFIERS: Array<[string, string, string]> = [
  [
    'repeat',
    '(v) => v.s.repeat(v.n).charCodeAt(v.n - 1) > 0',
    "{ s: 'a', n: 268435456 }",
  ],
  [
    'padStart',
    '(v) => v.s.padStart(v.n).charCodeAt(0) > 0',
    "{ s: 'a', n: 268435456 }",
  ],
  [
    'padEnd',
    '(v) => v.s.padEnd(v.n, v.f).charCodeAt(v.n - 1) > 0',
    "{ s: 'a', n: 268435456, f: 'xy' }",
  ],
  [
    'join',
    '(v) => v.xs.join(v.sep).charCodeAt(1) > 0',
    "{ xs: Array.from({ length: 20000 }, () => 'a'), sep: 'x'.repeat(20000) }",
  ],
  [
    'join of an array made from a number',
    '(v) => Array(v.n).join(v.s).charCodeAt(1) > 0',
    "{ n: 2000000, s: 'x'.repeat(200) }",
  ],
  [
    'replaceAll',
    `(v) => v.s.replaceAll('a', "$'").charCodeAt(0) >= 0`,
    "{ s: 'a'.repeat(20000) }",
  ],
  [
    'replaceAll by a function',
    '(v) => v.s.replaceAll("a", (m, i, w) => w).charCodeAt(0) >= 0',
    "{ s: 'a'.repeat(16000) }",
  ],
  [
    'a regex replacement',
    `(v) => v.s.replace(/a/g, "$'").charCodeAt(0) >= 0`,
    "{ s: 'a'.repeat(20000) }",
  ],
  [
    'Array.from',
    '(v) => Array.from({ length: v.n }).length > 0',
    '{ n: 30000000 }',
  ],
  ['Array(n), read', '(v) => [...Array(v.n)].length > 0', '{ n: 30000000 }'],
]
/** 24 million characters: 750,000 units of a million. Two bytes each, so 48 megabytes. */
const CONTROL: [string, string, string] = [
  'control',
  '(v) => v.s.repeat(v.n).charCodeAt(v.n - 1) > 0',
  "{ s: '\u3042', n: 24000000 }",
]
/** One row, named by PREDICATE_MEMORY_ROW: megabytes, with the peak before for a failure to show. */
const memoryScript = (module: string) => `
  const L = await import(${JSON.stringify(module)})
  const { readFileSync } = await import('node:fs')
  const peak = () =>
    process.platform === 'linux'
      ? Number(/VmHWM:\\s+(\\d+) kB/.exec(readFileSync('/proc/self/status', 'utf8'))[1]) / 1024
      : process.resourceUsage().maxRSS / 1024
  const [name, source, value] = ${JSON.stringify([
    ...AMPLIFIERS,
    CONTROL,
  ])}.find((row) => row[0] === process.env.PREDICATE_MEMORY_ROW)
  const p = L.compilePredicate('function p(v) { return ' + source.slice(source.indexOf('=>') + 3) + ' }', ['p']).p
  const v = (0, eval)('(' + value + ')')
  const before = peak()
  const t = performance.now()
  let outcome
  try { outcome = String(p(v)) } catch (e) { outcome = e?.name === 'PredicateFuelExhausted' ? 'out of fuel' : 'threw ' + e?.name + ': ' + e?.message }
  console.log(JSON.stringify({ outcome, ms: performance.now() - t, grew: peak() - before, before }))
`
type Memory = Record<
  string,
  { outcome: string; ms: number; grew: number; before: number }
>
function judgeMemory(engine: string, r: Memory) {
  for (const [name] of AMPLIFIERS)
    expect({
      engine,
      name,
      ...r[name],
      bounded:
        r[name]?.outcome === 'out of fuel' &&
        r[name].grew < 32 &&
        // "at once" is not seconds. (250 ms failed when 450 suites shared the machine, in
        // the dogfood lane; what the row guards is the memory, and building took 20 ms.)
        r[name].ms < 2_000,
    }).toMatchObject({ bounded: true })
  // Apparatus: what the budget pays for IS built, and the measure sees it
  expect({
    engine,
    ...r.control,
    seen: r.control?.outcome === 'true' && r.control.grew > 16,
  }).toMatchObject({ seen: true })
}
const spawned = async (
  cmd: string[],
  cwd: string,
  env: Record<string, string> = {}
) => {
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 240_000,
    killSignal: 'SIGKILL',
  })
  const out = await new Response(proc.stdout).text()
  const err = await new Response(proc.stderr).text()
  await proc.exited
  return { line: out.trim().split('\n').pop() ?? '', err }
}

const root = join(import.meta.dir, '..', '..')
const dist = join(root, 'dist', 'tjs-lang.js')
/** dist/ is built before the tests in CI; a skip there would read as a pass. */
const haveDist = () => {
  if (existsSync(dist)) return true
  expect(process.env.CI).toBeUndefined()
  return false
}

describe('one small value does not make a predicate build: peak memory', () => {
  /** Every row in a process of its own, one after another: what ran, or what the process said. */
  const measured = async (cmd: string[]) => {
    const rows: Memory = {}
    const failed: string[] = []
    for (const [name] of [...AMPLIFIERS, CONTROL]) {
      const { line, err } = await spawned(cmd, root, {
        PREDICATE_MEMORY_ROW: name,
      })
      if (line.startsWith('{')) rows[name] = JSON.parse(line)
      else failed.push(`${name}: ${err.slice(0, 300)}`)
    }
    return { rows, failed }
  }
  let bun: ReturnType<typeof measured>
  let node: ReturnType<typeof measured> | undefined
  beforeAll(() => {
    bun = measured([
      process.execPath,
      '-e',
      memoryScript(join(import.meta.dir, 'predicate.ts')),
    ])
    if (existsSync(dist))
      node = measured(['node', '--input-type=module', '-e', memoryScript(dist)])
  })

  it('on Bun', async () => {
    const { rows, failed } = await bun
    expect(failed).toEqual([])
    judgeMemory('bun', rows)
  }, 300_000)

  it('in a real node, against dist/', async () => {
    if (!haveDist()) return
    const { rows, failed } = await node!
    expect(failed).toEqual([])
    judgeMemory('node', rows)
  }, 300_000)
})

// ---------------------------------------------------------------- the standing sweep

/**
 * The sweep, as source text, so the SAME code runs here and in a real `node`. It is the
 * VM's (tosijs-vm's `string-reorder.test.ts`), with the guard in the place of the VM's method.
 *
 * First pass: every code point, in short strings (128 characters), three arrangements for
 * each method, straight to the engine. Anything that costs more per character than linear
 * work does is kept. Second pass: what was kept is timed again (a timer blip keeps
 * hundreds), then measured THROUGH THE GUARD at the limit and at half of it, in every
 * arrangement and form, with a meter that counts what the guard pays. It returns the worst
 * nanoseconds per unit of fuel paid, for each method, and what it was. Then what a locale
 * and an options object cost to build, inside their limits, against what they pay.
 */
const SWEEP = `
  const CAP = ${CAP}, RUN = ${sm.MARK_RUN_MAX}
  const COMPAT = ${JSON.stringify(sm.COMPAT_NONSTARTERS)}
  let paid = 0
  const __pay = (n) => { paid += n }
  ${stringGuardSource(['normalize', 'localeCompare'])}
  const now = () => performance.now() * 1e6
  const best = (f, reps) => { let b = Infinity; for (let i = 0; i < reps; i++) { const t = now(); f(); b = Math.min(b, now() - t) } return b }
  const fill = (unit, cap) => unit.repeat(Math.floor(cap / unit.length))
  const A = String.fromCharCode(0x301), B = String.fromCharCode(0x316)
  const MARK = /^\\p{M}$/u
  const isMark = (c) => MARK.test(c) || COMPAT.includes(c)
  const hex = (cp) => 'U+' + cp.toString(16).toUpperCase().padStart(4, '0')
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
  // through the guard: [nanoseconds, units of fuel it paid]
  let refused = 0
  const viaNormalize = (s, form, reps) => { let p = 0; const ns = best(() => { paid = 0; __sr(s, 'normalize').normalize(form); p = paid }, reps); return [ns, p] }
  const viaCompare = (s, o, reps, l, opt) => {
    let p = 0
    try { const ns = best(() => { paid = 0; __sr(s, 'localeCompare').localeCompare(o, l, opt); p = paid }, reps); return [ns, p] }
    catch (e) { if (String(e && e.message).startsWith('tjs:predicate-fuel')) { refused++; return null } throw e }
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
  const worst = { normalize: { nsPerFuel: 0 }, compare: { nsPerFuel: 0 }, asciiCompare: { nsPerFuel: 0 }, locale: { nsPerFuel: 0 } }
  const note = (key, ns, fuel, what) => { if (fuel > 0 && ns / fuel > worst[key].nsPerFuel) worst[key] = { nsPerFuel: ns / fuel, ms: ns / 1e6, fuel, what } }
  let slowN = 0, slowC = 0, nsPerCharSquared = 0, nsPerChar = 0, unpaid = 0
  const notAscii = (s) => { for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) return true; return false }
  const TOP = 40
  const sawN = (cp, shape, form, s, reps) => {
    const [ns, fuel] = viaNormalize(s, form, reps)
    if (!(fuel > 0) && notAscii(s)) unpaid++
    nsPerCharSquared = Math.max(nsPerCharSquared, ns / (s.length * s.length))
    note('normalize', ns, fuel, hex(cp) + ' ' + form + ' ' + shape + ' at ' + s.length)
    return ns
  }
  const sawC = (cp, shape, s, o, reps) => {
    const r = viaCompare(s, o, reps)
    if (r === null) return 0
    if (!(r[1] > 0)) unpaid++
    nsPerChar = Math.max(nsPerChar, r[0] / (s.length + o.length))
    note('compare', r[0], r[1], hex(cp) + ' ' + shape + ' at ' + s.length)
    return r[0]
  }
  const rankedN = []
  for (const cp of keptN) {
    const c = String.fromCodePoint(cp)
    let again = 0, at = null
    for (const [shape, make] of Object.entries(N_SHAPES)) { const s = make(c, SMALL); for (const form of FORMS) { const v = best(() => s.normalize(form), 3) / s.length; if (v > again) { again = v; at = [shape, form] } } }
    if (again <= LINEAR_NS_PER_CHAR) continue
    slowN++
    rankedN.push([sawN(cp, at[0], at[1], N_SHAPES[at[0]](c, CAP), 2), cp])
  }
  rankedN.sort((x, y) => y[0] - x[0]).slice(0, TOP).forEach(([, cp], i) => {
    const c = String.fromCodePoint(cp)
    for (const [shape, make] of Object.entries(N_SHAPES)) for (const form of FORMS) for (const cap of i < 5 ? [CAP, CAP >> 1] : [CAP])
      sawN(cp, shape, form, make(c, cap), 3)
  })
  const rankedC = []
  for (const cp of keptC) {
    const c = String.fromCodePoint(cp), m = isMark(c)
    let again = 0, at = null
    for (const [shape, make] of Object.entries(C_SHAPES)) { const [s, o] = make(c, m, SMALL); const v = best(() => s.localeCompare(o), 3) / (s.length + o.length); if (v > again) { again = v; at = shape } }
    if (again <= LINEAR_NS_PER_CHAR) continue
    slowC++
    const [s, o] = C_SHAPES[at](c, m, CAP)
    rankedC.push([sawC(cp, at, s, o, 2), cp])
  }
  rankedC.sort((x, y) => y[0] - x[0]).slice(0, TOP).forEach(([, cp], i) => {
    const c = String.fromCodePoint(cp), m = isMark(c)
    for (const [shape, make] of Object.entries(C_SHAPES)) for (const cap of i < 5 ? [CAP, CAP >> 1] : [CAP]) {
      const [s, o] = make(c, m, cap)
      sawC(cp, shape, s, o, 3)
    }
  })
  // the plain rate: every ASCII character against a few partners, four ways, and as digits
  for (let cp = 0; cp < 128; cp++) for (const d of ['a', 'A', '0', ' ', '-', String.fromCharCode(1), 'h', 'z']) {
    const c = String.fromCharCode(cp)
    for (const [s, o] of [
      [fill(c + d, CAP), fill(d + c, CAP)],
      [fill(c + d, CAP - 1) + 'x', fill(c + d, CAP - 1) + 'y'],
      [fill(c + d, CAP), fill(c + d, CAP)],
      [fill(c, CAP), fill(c.toUpperCase() === c ? c.toLowerCase() : c.toUpperCase(), CAP)],
    ]) {
      const r = viaCompare(s, o, 2)
      if (r !== null) note('asciiCompare', r[0], r[1], hex(cp) + ' with ' + hex(d.charCodeAt(0)))
    }
  }
  // what a locale and options cost to build, inside their limits: a different one every call,
  // so that no cache answers
  const L = 'abcdefghijklmnopqrstuvwxyz'
  const two = (i) => L[i % 26] + L[((i / 26) | 0) % 26]
  const LANG = ['en', 'de', 'fr', 'sv', 'ja', 'zh', 'ar', 'tr', 'es', 'pl', 'ru', 'ko', 'he', 'th', 'vi', 'fi']
  const ALL = { usage: 'search', localeMatcher: 'lookup', collation: 'phonebk', numeric: true, caseFirst: 'upper', sensitivity: 'accent', ignorePunctuation: true }
  const LOCALES = {
    'a language': (i) => [LANG[i % 16]],
    'a language and a region': (i) => [LANG[i % 16] + '-' + two(i).toUpperCase()],
    'a language nobody has': (i) => [two(i)],
    'script and region': (i) => [LANG[i % 16] + '-Latn-' + two(i).toUpperCase()],
    'two keywords and private use': (i) => ['de-u-co-phonebk-kn-true-x-' + two(i)],
    'six known keywords': (i) => [LANG[i % 16] + '-u-ca-gregory-co-phonebk-kf-upper-kn-true-ks-level1-nu-latn'],
    'fourteen unknown keys': (i) => ['en-u-' + Array.from({ length: 14 }, (_, j) => two(i + j * 37)).join('-')],
    'six unknown pairs': (i) => ['en-u-' + Array.from({ length: 6 }, (_, j) => two(i + j * 37) + '-abcde').join('-')],
    'variants': (i) => ['en-' + Array.from({ length: 6 }, (_, j) => 'v' + String(1000000 + i + j * 1000)).join('-')],
    'private use': (i) => ['en-x-' + 'abcdefgh-'.repeat(6) + two(i)],
    'eight languages': (i) => [Array.from({ length: 8 }, (_, j) => LANG[(i + j) % 16])],
    'eight of fourteen unknown keys': (i) => [Array.from({ length: 8 }, (_, k) => 'en-u-' + Array.from({ length: 14 }, (_, j) => two(i + k * 5 + j * 37)).join('-'))],
    'options alone': () => [undefined, { numeric: true }],
    'every option': () => [undefined, ALL],
    'a tag and every option': (i) => [LANG[i % 16] + '-u-ca-gregory-co-phonebk-kf-upper-kn-true-ks-level1-nu-latn', ALL],
    'eight tags and every option': (i) => [Array.from({ length: 8 }, (_, k) => 'en-u-' + Array.from({ length: 14 }, (_, j) => two(i + k * 5 + j * 37)).join('-')), ALL],
  }
  for (const [name, make] of Object.entries(LOCALES)) {
    const K = 200
    const args = Array.from({ length: K + 20 }, (_, i) => make(i))
    for (let i = K; i < K + 20; i++) viaCompare('a', 'b', 1, args[i][0], args[i][1])
    let ns = 0, fuel = 0
    for (let i = 0; i < K; i++) { const r = viaCompare('a', 'b', 1, args[i][0], args[i][1]); if (r !== null) { ns += r[0]; fuel += r[1] } }
    note('locale', ns / K, fuel / K, name)
  }
  const result = { scanned, kept: [keptN.size, keptC.size], slow: [slowN, slowC], nsPerCharSquared, nsPerChar, refused, unpaid, worst }
`

type Worst = { nsPerFuel: number; ms?: number; fuel?: number; what?: string }
type Sweep = {
  scanned: number
  kept: [number, number]
  slow: [number, number]
  nsPerCharSquared: number
  nsPerChar: number
  refused: number
  unpaid: number
  worst: {
    normalize: Worst
    compare: Worst
    asciiCompare: Worst
    locale: Worst
  }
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
  // nothing went to the library unpaid, and nothing the sweep made was refused (its strings
  // are inside the limits: a refusal would be a call it did not measure)
  expect({ engine, unpaid: r.unpaid, refused: r.refused }).toEqual({
    engine,
    unpaid: 0,
    refused: 0,
  })
  // no call at the limit is long: milliseconds, where the unbounded ones took seconds
  for (const op of ['normalize', 'compare'] as const)
    expect({
      engine,
      op,
      ...r.worst[op],
      short: (r.worst[op].ms ?? 0) < 40,
    }).toMatchObject({ short: true })
}

/**
 * Every code point, in every arrangement tried: what it takes is covered by what it paid. The
 * pace is a clock against a ceiling fixed on the release machine, so it has rows of its own:
 * on GitHub's runner they run and say the pace is not judged (`pace-verdict.probe.ts`; building
 * a collator for a new locale read 283 ns a unit of fuel there against the 200 here).
 */
const PACED = ['normalize', 'compare', 'asciiCompare', 'locale'] as const
function judgePace(engine: string, r: Sweep) {
  for (const op of PACED)
    expect({
      engine,
      op,
      ...r.worst[op],
      measured: r.worst[op].nsPerFuel > 0,
      covered: withinPace(r.worst[op].nsPerFuel, NS_PER_FUEL),
    }).toMatchObject({ measured: true, covered: true })
}

/**
 * A pause of the machine is one long call, and reads as a slow text: beside the whole suite the
 * Bun row was over its ceiling once in the four times the release lanes ran it on 2026-12-25,
 * and alone it reads 101 against 200 every time. So a sweep over the ceiling is made again, and
 * an operation is slow when three sweeps say so: each keeps its quickest worst.
 */
async function settled(
  first: Sweep,
  again: () => Sweep | Promise<Sweep>
): Promise<Sweep> {
  const quicker = (a: Worst, b: Worst): Worst =>
    Math.min(a.nsPerFuel, b.nsPerFuel) === b.nsPerFuel ? b : a
  const worst = { ...first.worst }
  const over = () =>
    PACED.some((op) => !withinPace(worst[op].nsPerFuel, NS_PER_FUEL))
  for (let more = 2; more > 0 && over(); more--) {
    const next = await again()
    for (const op of PACED) worst[op] = quicker(worst[op], next.worst[op])
  }
  return { ...first, worst }
}

describe('every code point the host has is covered by what the guard charges, at the limit', () => {
  const sweepNode = () =>
    spawned(
      [
        'node',
        '--input-type=module',
        '-e',
        `${SWEEP}\nconsole.log(JSON.stringify(result))`,
      ],
      root
    )
  let node: ReturnType<typeof sweepNode> | undefined
  beforeAll(() => {
    // started first, so it runs beside the in-process sweep
    node = sweepNode()
  })

  it('apparatus: a sweep over the ceiling is made again, and three over it are slow', async () => {
    const reads = (nsPerFuel: number) =>
      ({
        worst: Object.fromEntries(PACED.map((op) => [op, { nsPerFuel }])),
      } as unknown as Sweep)
    const run = async (...readings: number[]) => {
      let made = 1
      const r = await settled(reads(readings[0]), () => reads(readings[made++]))
      return [made, r.worst.locale.nsPerFuel]
    }
    const over = NS_PER_FUEL * 2
    expect([
      await run(101),
      await run(NaN, 101, 101),
      ...(PACE_JUDGED
        ? [await run(over, 101), await run(over, over + 1, over + 2)]
        : []),
    ]).toEqual([
      [1, 101],
      // a sweep that measured nothing stays one that measured nothing
      [PACE_JUDGED ? 3 : 1, NaN],
      ...(PACE_JUDGED
        ? [
            [2, 101],
            [3, over],
          ]
        : []),
    ])
  })

  it('a unit of fuel is held to 200 ns: a hundred steps of the regex meter', () => {
    expect(NS_PER_FUEL).toBe(200)
  })

  // one sweep for both of an engine's rows
  let here: Sweep | undefined
  const sweepBun = (): Sweep => new Function(`${SWEEP}\nreturn result`)()
  const onBun = (): Sweep => (here ??= sweepBun())
  const onNode = async (from = node!): Promise<Sweep> => {
    const { line, err } = await from
    // Thrown, not expected: a slow sweep is made again, and the number of checks a test makes
    // must not depend on the clock (the dogfood gate compares it).
    if (!line.startsWith('{') || err)
      throw new Error(`the sweep did not finish in node: ${err.slice(0, 400)}`)
    return JSON.parse(line)
  }

  it('on Bun', () => {
    const r = onBun()
    if (process.env.PREDICATE_SWEEP)
      console.log('bun', JSON.stringify(r, null, 1))
    judgeSweep('bun', r)
  }, 300_000)

  it(
    `on Bun: what it takes is covered by what it paid${PACE_TAG}`,
    async () => judgePace('bun', await settled(onBun(), sweepBun)),
    300_000
  )

  it('in a real node', async () => {
    const r = await onNode()
    if (process.env.PREDICATE_SWEEP)
      console.log('node', JSON.stringify(r, null, 1))
    judgeSweep('node', r)
  }, 300_000)

  it(
    `in a real node: what it takes is covered by what it paid${PACE_TAG}`,
    async () =>
      judgePace(
        'node',
        await settled(await onNode(), () => onNode(sweepNode()))
      ),
    300_000
  )
})

// ---------------------------------------------------------------- the VM and the guard

const free = { alloc: () => {}, steps: () => {} }
/** accepted with a value, refused, or the class of anything else thrown. */
const verdictOf = (f: () => unknown): string => {
  try {
    return `answers ${JSON.stringify(f())}`
  } catch (e: any) {
    const message = String(e?.message)
    if (message.startsWith('tjs:predicate-fuel')) return 'refuses'
    // the VM's refusals are TypeErrors in its own words
    if (
      e instanceof TypeError &&
      /^(normalize|localeCompare) (takes|refuses)/.test(message)
    )
      return 'refuses'
    return `throws ${e?.constructor?.name}`
  }
}

describe('the VM and the guard hold the same text to the same limits', () => {
  it('by value: one constant each, read by both', () => {
    // The guard's text holds the VM's numbers, and this module holds none of its own.
    expect(STRING_GUARD_SOURCE).toContain(
      `if(s.length>${sm.UNICODE_TEXT_MAX})no('normalize`
    )
    expect(STRING_GUARD_SOURCE).toContain(
      `s.length>${sm.UNICODE_TEXT_MAX}||t.length>${sm.UNICODE_TEXT_MAX}`
    )
    expect(STRING_GUARD_SOURCE).toContain(`]{${sm.MARK_RUN_MAX + 1}}/u;`)
    expect(STRING_GUARD_SOURCE).toContain(
      `p.length>${sm.NATIVE_NEEDLE_MAX}?kmp(`
    )
    expect(STRING_GUARD_SOURCE).toContain(
      `find=(s,p,i)=>i>s.length-p.length?-1:p.length>${sm.NATIVE_NEEDLE_MAX}?kmp(`
    )
    for (const c of sm.COMPAT_NONSTARTERS)
      expect(STRING_GUARD_SOURCE).toContain(
        String.fromCharCode(92) +
          'u' +
          c.charCodeAt(0).toString(16).toUpperCase()
      )
    // and the price of the Unicode library is the VM's, at what a step costs a predicate
    const step = PREDICATE_FUEL_PER_REGEX_STEP * sm.SCAN_STEPS_PER_CHAR
    expect(
      close(
        NORMALIZE_FUEL_PER_CHAR_SQUARED,
        sm.NORMALIZE_UNITS_PER_CHAR_SQUARED * step
      )
    ).toBe(true)
    expect(
      close(COLLATE_FUEL_PER_CHAR, (1 + sm.COLLATE_UNITS_PER_CHAR) * step)
    ).toBe(true)
    expect(
      close(UNICODE_FUEL_PER_CHAR, (1 + sm.UNICODE_SCAN_UNITS_PER_CHAR) * step)
    ).toBe(true)
  })

  /** Text of every kind, at every length around the limit. */
  const UNITS: Array<[string, string]> = [
    ['ASCII', 'a'],
    ['the last ASCII character', C(0x7f)],
    ['the first that is not', C(0x80)],
    ['a precomposed letter', E_ACUTE],
    ['an accent', ACUTE],
    ['a letter the library composes', C(0x16d67)],
    ['a jamo', C(0x1161)],
    ['a halfwidth voiced mark', C(0xff9e)],
    ['a ligature', C(0xfdfa)],
    ['a lone surrogate', String.fromCharCode(0xd83d)],
    ['ASCII with one accent', 'abcdefg' + ACUTE],
  ]
  const LENGTHS = [
    0,
    1,
    2,
    31,
    32,
    64,
    65,
    CAP - 1,
    CAP,
    CAP + 1,
    CAP + 2,
    2 * CAP,
    5_000,
  ]
  const texts = (): Array<[string, string]> => {
    const out: Array<[string, string]> = []
    for (const [name, unit] of UNITS)
      for (const n of LENGTHS) out.push([`${name} x ${n}`, text(unit)(n)])
    // one character that is not ASCII in long ASCII, wherever it is
    for (const at of [0, 600, CAP, 2 * CAP])
      out.push([
        `ASCII with U+00E9 at ${at}`,
        'a'.repeat(at) + E_ACUTE + 'a'.repeat(2 * CAP - at),
      ])
    // runs of marks either side of the mark limit, wherever they are
    for (const run of [
      sm.MARK_RUN_MAX - 1,
      sm.MARK_RUN_MAX,
      sm.MARK_RUN_MAX + 1,
      2 * sm.MARK_RUN_MAX,
    ])
      for (const before of ['', 'a', 'a\n', 'x'.repeat(500)])
        for (const mark of [ACUTE, C(0xff9e), C(0x1d165), ACUTE + BELOW])
          out.push([
            `${run} of U+${mark.codePointAt(0)!.toString(16)} after ${
              before.length
            }`,
            before +
              text(mark)(
                run * (mark.length === 2 && mark !== ACUTE + BELOW ? 2 : 1)
              ) +
              'z',
          ])
    return out
  }

  it('normalize: every text, every form, either both answer alike or both refuse', () => {
    let rows = 0
    const seen = new Set<string>()
    for (const [name, s] of texts())
      for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD', undefined, 'nfc', '']) {
        const vm = verdictOf(() => sm.normalize(s, form, free))
        const guard = verdictOf(() => sr(s, 'normalize').normalize(form))
        rows++
        seen.add(vm.split(' ')[0])
        if (vm !== guard)
          expect({ name, form, guard }).toEqual({ name, form, guard: vm })
      }
    // Apparatus: all three outcomes happened
    expect(rows).toBeGreaterThan(1_400)
    expect([...seen].sort()).toEqual(['answers', 'refuses', 'throws'])
  })

  it('localeCompare: every pair, either both answer alike or both refuse', () => {
    const all = texts()
    const g = lcg(9)
    let rows = 0
    const seen = new Set<string>()
    const check = (a: [string, string], b: [string, string]) => {
      const vm = verdictOf(() => sm.localeCompare(a[1], b[1], free))
      const guard = verdictOf(() =>
        sr(a[1], 'localeCompare').localeCompare(b[1])
      )
      rows++
      seen.add(vm.split(' ')[0])
      if (vm !== guard)
        expect({ a: a[0], b: b[0], guard }).toEqual({
          a: a[0],
          b: b[0],
          guard: vm,
        })
    }
    // every text against a short one and against itself, both ways round; then a sample of pairs
    for (const t of all) {
      check(t, ['x', 'x'])
      check(['x', 'x'], t)
      check(t, t)
    }
    for (let i = 0; i < 2_000; i++) check(g.pick(all), g.pick(all))
    // a missing argument is the text "undefined", in both
    expect(
      verdictOf(() => sr('undefined', 'localeCompare').localeCompare())
    ).toBe(verdictOf(() => sm.localeCompare('undefined', undefined, free)))
    expect(rows).toBeGreaterThan(2_500)
    expect([...seen].sort()).toEqual(['answers', 'refuses'])
  })

  it('the searches: the same answer for every needle, either side of the length the engine is trusted with', () => {
    const g = lcg(11)
    const word = (n: number) => {
      let out = ''
      while (out.length < n)
        out += g.pick(['a', 'b', 'ab', 'aab']).repeat(1 + g.int(4))
      return out.slice(0, n)
    }
    let rows = 0
    let long = 0
    for (const hl of [0, 1, 63, 64, 65, 300, 1_500])
      for (const kl of [0, 1, 63, 64, 65, 66, 129, 400])
        for (let rep = 0; rep < 6; rep++) {
          const hay = word(hl)
          const from = g.int(Math.max(1, hl - kl + 1))
          const needle = rep % 2 ? word(kl) : hay.slice(from, from + kl)
          if (kl > sm.NATIVE_NEEDLE_MAX && hl > sm.NATIVE_NEEDLE_MAX) long++
          for (const at of [undefined, 0, 3, hl - kl, hl + 5]) {
            const rowsHere: Array<[string, unknown, unknown]> = [
              [
                'indexOf',
                sm.indexOf(hay, needle, at, free),
                sr(hay, 'indexOf').indexOf(needle, at),
              ],
              [
                'lastIndexOf',
                sm.lastIndexOf(hay, needle, at, free),
                sr(hay, 'lastIndexOf').lastIndexOf(needle, at),
              ],
            ]
            for (const [m, vm, guard] of rowsHere) {
              rows++
              if (vm !== guard)
                expect({ m, hay, needle, at, guard }).toEqual({
                  m,
                  hay,
                  needle,
                  at,
                  guard: vm,
                })
            }
          }
          for (const limit of [undefined, 0, 1, 3]) {
            const vm = JSON.stringify(sm.split(hay, needle, limit, free))
            const guard = JSON.stringify(sr(hay, 'split').split(needle, limit))
            rows++
            if (vm !== guard)
              expect({ m: 'split', hay, needle, limit, guard }).toEqual({
                m: 'split',
                hay,
                needle,
                limit,
                guard: vm,
              })
          }
          for (const template of ['', 'x', '[$&]', "$'|$`", '$$', '$1$<n>']) {
            for (const [m, vm, guard] of [
              [
                'replace',
                sm.replace(hay, needle, template, free),
                sr(hay, 'replace').replace(needle, template),
              ],
              [
                'replaceAll',
                sm.replaceAll(hay, needle, template, free),
                sr(hay, 'replaceAll').replaceAll(needle, template),
              ],
            ] as const) {
              rows++
              if (vm !== guard)
                expect({ m, hay, needle, template, guard }).toEqual({
                  m,
                  hay,
                  needle,
                  template,
                  guard: vm,
                })
            }
          }
        }
    // Apparatus
    expect(rows).toBeGreaterThan(8_000)
    expect(long).toBeGreaterThan(50)
  })
})

// ---------------------------------------------------------------- what stays as it was

describe('what fuel does NOT bound, stated: time and memory go with fuel TIMES size', () => {
  it('a method that costs what it is handed costs that for every call of it', () => {
    // A predicate pays a unit for a function entry, whatever the function then reads. So a
    // loop of n calls, each over a string of m characters, is n x m of work for n units. With
    // a value of two megabytes that is a hundred thousand searches of a megabyte each. This
    // is the model's own limit, as it was before this change: fuel bounds a predicate to a
    // multiple of the size of what it holds, and what it can BUILD is now bounded by fuel.
    const q = compilePredicateEntry('(v) => v.xs.some((x) => v.s.includes(x))')
    const s = flat('a'.repeat(50_000))
    const needle = 'a'.repeat(63) + 'b'
    const one = bestOf(() => q({ s, xs: [needle] }))
    const xs = Array.from({ length: 400 }, () => needle)
    const many = bestOf(() => q({ s, xs }))
    expect(q({ s, xs })).toBe(false)
    // 400 units of fuel, and four hundred times the work of one
    expect(many).toBeGreaterThan(one * 20)
    expect(many).toBeLessThan(5_000)
  })

  it('a predicate that feeds what it builds back into itself doubles it, for a unit a time', () => {
    // What is charged by size is what a BUILT-IN builds. `s + s`, `xs.concat(xs)` and
    // `[...xs, ...xs]` each build the sum of what they are handed, which is in proportion,
    // and so costs nothing; in a recursion that hands the result back, the sum doubles at
    // every call. Measured (2026-12-17, Bun 1.4.2, fuel 100): 27 calls of `s + s` and a read,
    // 128 MB from a 31-byte value; 25 calls of `xs.concat(xs)`, 1 GB from 17 bytes. It takes
    // a predicate written to grow; nothing here stops one. Pinned at a size that costs
    // nothing to run, so that the day the operators are charged this fails and the page
    // (docs/predicate-source-format.md, "What a bound does not cover") changes with it.
    const p = compilePredicateEntry(
      `function text(s, k) { return k === 0 ? s : text(s + s, k - 1) }
       function list(xs, k) { return k === 0 ? xs : list(xs.concat(xs), k - 1) }
       function spread(xs, k) { return k === 0 ? xs : spread([...xs, ...xs], k - 1) }
       function p(v) { return [text(v.s, v.k).length, list(v.xs, v.k).length, spread(v.xs, v.k).length] }`,
      { fuel: 100 }
    )
    expect(p({ s: 'a', xs: [1], k: 20 })).toEqual([1 << 20, 1 << 20, 1 << 20])
  })

  it('the slowest call that is a constant: a denormal in base 2', () => {
    // `(5e-324).toString(2)` is 1,075 digits: 5 microseconds on Node, for the unit its caller
    // paid. Bounded, and twenty-five times the pace of everything charged by amount.
    const p = compilePredicateEntry(
      '(v) => v.every((x) => x.toString(2).length > 1000)'
    )
    const xs = Array.from({ length: 20_000 }, () => 5e-324)
    const ms = bestOf(() => p(xs))
    expect(p(xs)).toBe(true)
    expect(ms).toBeLessThan(2_000)
  })
})

/**
 * An array a predicate makes is as long as what was put in it (0.14.7 second re-review, R3-M2).
 *
 * An array's length follows its highest index. `counts[x.bucket] = 1`, `a.length = v.n`,
 * `a[v.i]++` and `Object.assign([], v)` make an array as long as a NUMBER IN THE VALUE says, and
 * every built-in that then reads it walks that length: the 33-byte value
 * `{"items":[{"bucket":1000000000}]}` held a predicate for 11.8 s at fuel 10, and printing such
 * an array took 700 MB. Nothing a predicate pays for sees it, so the verifier refuses the three
 * shapes and names what to write. A write by a LITERAL index, a write to an OBJECT by a
 * computed key, and every way of building an array from what goes in it stay legal.
 */
describe('an array a predicate makes is as long as what was put in it', () => {
  /** name -> [the source, something the message must name as the fix] */
  const REFUSED: Record<string, [string, string]> = {
    'a write at an index that comes from the value': [
      `(v) => { const counts = []; v.items.forEach((x) => { counts[x.bucket] = 1 }); return counts.includes(2) }`,
      'use an object when the keys come from the value',
    ],
    'a compound assignment at a computed index': [
      `(v) => { const a = [0]; a[v.i] += 1; return a.includes(2) }`,
      '[...a, x]',
    ],
    'an update at a computed index': [
      `(v) => { const a = [0]; a[v.i]++; return a.includes(2) }`,
      '[...a, x]',
    ],
    'the length, set from the value': [
      `(v) => { const a = []; a.length = v.n; return a.includes(1) }`,
      'concat',
    ],
    'the length, by a quoted key': [
      `(v) => { const a = []; a['length'] = v.n; return a.includes(1) }`,
      'concat',
    ],
    'Object.assign onto an array literal': [
      `(v) => Object.assign([], v).includes(1)`,
      '[...v.items]',
    ],
    // not a number at all: a key built at run time, used to hang a built-in on the array
    'a write to an array by a key built at run time': [
      `(v) => { const k = ["norm", "alize"].join(""); const o = [v]; o[k] = ""[k]; return o.normalize("NFC") === v }`,
      'use an object when the keys come from the value',
    ],
  }
  /** name -> [the source, a value, what it answers] */
  const ACCEPTED: Record<string, [string, unknown, boolean]> = {
    'an object keyed by the value (the rewrite the message names)': [
      `(v) => { const o = {}; v.items.forEach((x) => { o[x.bucket] = 1 }); return Object.keys(o).length < 10 }`,
      { items: [{ bucket: 1000000000 }] },
      true,
    ],
    'an array built with map': [
      `(v) => v.items.map((x) => x.bucket).length < 10`,
      { items: [{ bucket: 1000000000 }] },
      true,
    ],
    'an array built with concat': [
      `(v) => v.items.reduce((a, x) => a.concat([x.bucket]), []).length < 10`,
      { items: [{ bucket: 1000000000 }] },
      true,
    ],
    'a spread literal': [
      `(v) => [...v.items, 1].length === 2`,
      { items: [0] },
      true,
    ],
    'a write at a literal index': [
      `(v) => { const a = [0, 0]; a[0] = v.n; a[1] = 2; return a[0] > a[1] }`,
      { n: 5 },
      true,
    ],
    'Object.assign onto an object literal': [
      `(v) => Object.assign({}, v).n > 0`,
      { n: 1 },
      true,
    ],
    'a delete at a computed index (it cannot lengthen anything)': [
      `(v) => { const a = [1, 2]; delete a[v.i]; return a.length === 2 }`,
      { i: 0 },
      true,
    ],
    'a named property on an array': [
      `(v) => { const a = []; a.note = v.n; return a.length === 0 }`,
      { n: 1 },
      true,
    ],
  }

  for (const [name, [source, fix]] of Object.entries(REFUSED))
    it(`refused: ${name}`, () => {
      const r = verifyPredicate(source)
      expect(r.safe).toBe(false)
      const message = String(r.diagnostics[0]?.message ?? r.diagnostics[0])
      expect([name, message.includes(fix)]).toEqual([name, true])
      expect(() => compilePredicateEntry(source)).toThrow('Not predicate-safe')
    })

  for (const [name, [source, value, answer]] of Object.entries(ACCEPTED))
    it(`accepted: ${name}`, () => {
      expect([name, verifyPredicate(source).diagnostics]).toEqual([name, []])
      const t = performance.now()
      // fuel 10: the budget the review used, which the refused shapes ran past for seconds
      expect(compilePredicateEntry(source, { fuel: 100 })(value)).toBe(answer)
      expect(performance.now() - t).toBeLessThan(500)
    })

  it('every spelling a message names is one that verifies', () => {
    // the fixes named above, each as a predicate of its own
    for (const source of [
      `(v) => { const a = [1]; return [...a, v.x].length === 2 }`,
      `(v) => [1].concat([v.x]).length === 2`,
      `(v) => v.items.map((x) => x).length >= 0`,
      `(v) => [...v.items].length >= 0`,
      `(v) => Object.assign({}, v) !== null`,
      `(v) => { const o = {}; o[v.key] = 1; return Object.keys(o).length === 1 }`,
    ])
      expect([source, verifyPredicate(source).diagnostics]).toEqual([
        source,
        [],
      ])
  })
})
