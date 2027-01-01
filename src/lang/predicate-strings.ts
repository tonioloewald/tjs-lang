/**
 * The built-ins a predicate is not handed as the engine ships them.
 *
 * A verified predicate compiles to native JavaScript, charged one unit of fuel per function
 * entry. That bounds a predicate only if every built-in it calls costs, in time and in what it
 * builds, in proportion to what it was handed. These do not (measured 2026-12-13, Bun 1.4.2
 * and Node 22.22):
 *
 * - `normalize` and `localeCompare` hand text to the engines' Unicode library, whose work is
 *   not linear in it. 40,000 acute accents and 40,000 graves-below held `normalize` for 9 s.
 *   A first bound refused a run of more than 30 combining marks; it was a guess about the
 *   library and was wrong: 100,000 of U+16D67, which is a letter, took 3.5 s (0.14.7
 *   re-review, R2-B1). `localeCompare` also takes a list of locales and an options object: a
 *   list `{ length: 100000000 }` is a loop of that many steps (0.6 to 0.8 s), and a long
 *   `collation` option is quadratic on Node (0.5 s for 400,000 characters).
 * - `includes`, `indexOf`, `lastIndexOf`, and `split`, `replace`, `replaceAll` with a string
 *   pattern, search: the engines' forward search takes haystack x needle for a long needle
 *   with its mismatch in the middle (a 10,001-character needle against a million characters:
 *   1.1 s), and V8's backward search does for any needle.
 * - `repeat`, `padStart`, `padEnd`, an array's `join`, `replace` and `replaceAll` BUILD, and
 *   what they build is a product: a string times a number, a list times a separator, a match
 *   count times a replacement. `(v) => v.s.repeat(v.n).length > 0` built 268 million
 *   characters from a 37-byte value for one unit of fuel (R2-M2). So do `Array(n)` and
 *   `Array.from({ length: n })`: `Array.from({ length: 20000000 })` is 160 MB from a number.
 *
 * ## The three bounds
 *
 * No bound here comes from a model of what a library does with a text. Each is one of:
 *
 * 1. A LENGTH LIMIT, and a charge for the worst case AT that length. `normalize` and
 *    `localeCompare` take at most `UNICODE_TEXT_MAX` (1,024) characters. Inside that limit
 *    `normalize` is charged the SQUARE of the length, and `localeCompare` a flat rate a
 *    character, its worst. The limit and the prices are the VM's own
 *    (`src/vm/string-methods.ts`), read by value; `predicate-builtins.test.ts` times every
 *    code point through this guard, as a run of itself and between composing marks, on both
 *    engines, on every run. One exception, which is a fact about Unicode and not about a
 *    library: text that is all ASCII is unchanged by every normalization form, so
 *    `normalize` answers it without calling the library, at any length. (For `localeCompare`
 *    two ASCII strings are charged the plain rate; the length limit stays, and so does the
 *    refusal of a run of more than `MARK_RUN_MAX` marks, as one more layer.) A locale tag or
 *    an option is at most `LOCALE_TAG_MAX` characters, a list of locales a real array of at
 *    most `LOCALE_LIST_MAX`, and each is charged what building a collator for it was
 *    measured to cost.
 * 2. ITS OWN SEARCH. A needle over `NATIVE_NEEDLE_MAX` (64) characters is found by a
 *    Knuth-Morris-Pratt search written here, linear in both strings whatever they hold. A
 *    needle of at most 64 is left to the engine: 64 x the haystack is linear.
 * 3. FUEL BY SIZE. Whatever BUILDS is charged for the size of what it will build, computed
 *    before any of it is built, at `PREDICATE_BYTES_PER_FUEL` (64) bytes a unit: a character
 *    is two bytes, an array slot eight. A predicate whose fuel cannot pay fails as out of
 *    fuel, which is the answer it already gives for a value it cannot afford. Work that
 *    builds nothing is charged the same way where it is not in proportion to what was handed
 *    over: the replacement loop pays for matches x template pieces, and `join` for every
 *    slot it looks at.
 *
 * ## The rates, and what they were measured against
 *
 * A function entry costs a unit of fuel and about a nanosecond. Where fuel is charged by
 * AMOUNT, a unit is held to 200 ns: the regex engine's meter is held to 2 ns a step
 * (`src/vm/regex.ts`), and a predicate pays `PREDICATE_FUEL_PER_REGEX_STEP` (0.01) for a
 * step. So a predicate that spends the default budget of a million units on such work ends in
 * a fifth of a second at worst. The charges below keep a factor of two inside that, as the
 * VM's do (measured 2026-12-13, Bun 1.4.2 and Node 22.22, by the sweep in
 * `predicate-builtins.test.ts`, which fails if a host does worse):
 *
 * - SIZE: 1/32 of a unit a character, 1/8 a slot (64 bytes a unit). The default budget buys
 *   64 MB, which is the AJS VM's default heap ceiling: 32 million characters. Building costs
 *   0.04 to 2 ns a character (`repeat`, the pads, `join`), so a unit is at most 64 ns. A
 *   regex replacement is charged for what it builds at this same rate (the `built` meter in
 *   `predicate.ts`); the regex engine's own working memory keeps its rate of 800 bytes a
 *   unit, at which the default budget would have been 800 MB of output, more than V8 can
 *   hold in one string.
 * - `normalize`: the VM's price, at what a step of its meter costs a predicate: 0.04 units a
 *   character SQUARED and 0.45 a character, 42,404 units at the limit. The worst call found
 *   took 3.9 ms on Bun (U+0F73 or U+0F81 after a run of accents: 3.75 ns a character
 *   squared) and 1.3 ms on Node: 100 and 31 ns a unit. A loop of such calls runs out of fuel
 *   after 23 of them.
 * - `localeCompare`: the VM's price: 6.05 units a character of the two strings together,
 *   12,390 at the limit. The worst found was 560 ns a character on Bun and 397 on Node
 *   (U+0F71, which starts collation contractions, in runs of 15 among accents): 93 and 73 ns
 *   a unit. Two ASCII strings: 0.45 a character, and 20 ns a unit at worst.
 * - A locale: 40 units and 8 a character of the tag; options: 64 units. Building a collator
 *   took 0.5 to 1.5 microseconds for `de`, 7.4 for a language with a region (Node), and up
 *   to 28 for a 46-character tag of fourteen unknown `-u-` keys: 92 ns a unit at worst. The
 *   engines keep the last collator, so a locale that repeats costs them 9 ns; it is charged
 *   the same, because the next call can name another.
 * - The replacement loop: 0.05 units for each template piece at each match, and one more a
 *   match (3.5 ns a step: 70 ns a unit). `join`: 0.05 units a slot looked at (3 ns for a
 *   hole on Node: 60 ns a unit).
 *
 * ## How a predicate gets it
 *
 * `lowerStringCalls` rewrites a call of one of the guarded names, keeping its shape:
 *
 *     RECV.includes(ARGS)    ->  __sr(RECV,'includes').includes(ARGS)
 *     RECV?.includes(ARGS)   ->  __sr(RECV,'includes')?.includes(ARGS)
 *     Array(ARGS)            ->  __sr(Array)(ARGS)
 *
 * `__sr(v, m)` is `STRING_GUARD_SOURCE` below. It answers `v` itself, so the call that follows
 * is the one the author wrote (an array's `includes`, a `TypeError` on a number, `undefined`
 * through `?.`), unless the function that call is about to run is one of the guarded
 * built-ins. That is decided by the FUNCTION, not by the receiver's type or the name: `v` is a
 * string, or `v[m]` is one of the built-ins (a String object; an array, for `join`; `Array`,
 * for `from`; an object or array a built-in was put on, under any of the guarded names). So
 * there is no receiver through which a lowered call reaches one of them unbounded. It then
 * answers an object whose `m` is the bounded form. `__sr(v)` with no name answers the bounded
 * `Array` when `v` is `Array`.
 *
 * A string that cannot make a search slow (at most 64 characters) is handed back as it is, so
 * the common call allocates nothing.
 *
 * A call is lowered whatever its ARGUMENTS are, a literal included. Leaving `s.split(',')` as
 * written looks safe and is not: the name says nothing about the function. With
 * `o.split = ''.localeCompare` and a `toString` that answers the value, `o.split('en')` is a
 * collation of the value, and only the guard, which looks at the function, sees that.
 *
 * ONE implementation, as source text, for both compilers: `compilePredicate` puts it in the
 * function it builds, and `emitVerifiedPredicate` inlines it, because emitted output stands
 * alone (the pattern of `src/unwrap-boxed.ts`). It spends from the predicate's own fuel in
 * both, through `__pay` (`STRING_GUARD_PAY`), which each compiler defines beside `__fuel`. It
 * is held to JavaScript's own results by `predicate-strings.test.ts`, a differential over
 * generated receivers and arguments, and to the VM's limits by a second one over
 * `src/vm/string-methods.ts`.
 *
 * The text is ASSEMBLED for the calls a predicate makes (`stringGuardSource`), because an
 * emitted guard carries it. A guard always knows every guarded built-in by function, though,
 * and one whose bounded form it does not carry, reached through an object, is refused. (That
 * takes a built-in put on an object under ANOTHER method's name: a call of a method by its
 * own name always carries its form.)
 *
 * ## What it does not see
 *
 * A CALL the predicate writes is what is lowered. A built-in read as a value and handed to
 * the ENGINE to call is not: as an object's `valueOf` or `toJSON`, as `JSON.parse`'s reviver,
 * or as the callback of `reduce` (`[v, undefined].reduce(Array.from)`), the engine calls it,
 * and no call of the predicate's is there to wrap. That is the limit
 * docs/predicate-source-format.md states for the whole verifier (it works on names and
 * syntax, which catches an author's mistakes and does not contain an author who is trying to
 * get out); the last row of "no receiver reaches" in the test file pins it.
 *
 * The built-ins are known by the functions of THIS realm. An array or a String object made in
 * another one (an iframe, a `vm` context) carries that realm's functions, and is not seen.
 *
 * ## It is written for the TJS pipeline
 *
 * An emitted guard is spliced into a module that TJS's later passes still rewrite. Three
 * things in an earlier draft of this text did not survive them: a `class` came out wrapped in
 * a Proxy with validated methods, a rest parameter in a property's arrow grew an array check,
 * and the truthiness pass wraps any test it cannot prove primitive in `__tjs.toBool(…)`. So
 * the text uses arrows and object literals only, no rest parameter in a property, and every
 * test in it is a comparison (`x === true`, never a bare call or name).
 * `predicate-strings.test.ts` checks that it comes out of `tjs()` byte for byte.
 *
 * It names three globals, `RangeError`, `Symbol` and `ArrayBuffer`, as the emitted fuel signal
 * and TJS's own inline runtime already do; `Array` it takes from a literal.
 */
import * as acorn from 'acorn'
import * as walk from 'acorn-walk'
import {
  COLLATE_UNITS_PER_CHAR,
  COMPAT_NONSTARTERS,
  MARK_RUN_MAX,
  NATIVE_NEEDLE_MAX,
  NORMALIZE_UNITS_PER_CHAR_SQUARED,
  SCAN_STEPS_PER_CHAR,
  UNICODE_SCAN_UNITS_PER_CHAR,
  UNICODE_TEXT_MAX,
} from '../vm/string-methods'
import { PREDICATE_FUEL_PER_REGEX_STEP } from './predicate-regex'

/**
 * The guarded STRING methods, in the order the helper indexes them. The first four are the
 * searches: for them a haystack of at most `NATIVE_NEEDLE_MAX` characters needs no bound.
 */
export const GUARDED_STRING_METHODS = [
  'includes',
  'indexOf',
  'lastIndexOf',
  'split',
  'normalize',
  'localeCompare',
  'replace',
  'replaceAll',
  'repeat',
  'padStart',
  'padEnd',
] as const

/** The guarded methods whose receiver is not a string: an array's `join`, and `Array.from`. */
export const GUARDED_OBJECT_METHODS = ['join', 'from'] as const

/** Every method name whose call is lowered, in the order the helper indexes them. */
export const GUARDED_METHODS = [
  ...GUARDED_STRING_METHODS,
  ...GUARDED_OBJECT_METHODS,
] as const

/** The one guarded call that is not a method: `Array(n)`. */
export const GUARDED_FUNCTION = 'Array'

/** How many of `GUARDED_METHODS`, from the front, are searches. */
const SEARCHES = 4
/** How many of `GUARDED_METHODS`, from the front, take a string receiver. */
const STRINGS = GUARDED_STRING_METHODS.length

const GUARDED: ReadonlySet<string> = new Set(GUARDED_METHODS)
const GUARDED_ON_STRINGS: ReadonlySet<string> = new Set(GUARDED_STRING_METHODS)

/** The name the lowered calls use. Reserved: a predicate may not declare or mention it. */
export const STRING_GUARD = '__sr'

/**
 * The name the guard spends fuel through: `__pay(units)`. Each compiler defines it beside
 * `__fuel`, over the same counter. Reserved, like `__sr`.
 */
export const STRING_GUARD_PAY = '__pay'

/**
 * What a refusal throws: a `RangeError` whose message starts with this. It is the emitted
 * guard's own out-of-fuel signal, on purpose: an input a predicate may not spend the time on
 * is the same answer as one it ran out of fuel on. The emitted guard answers `false` for it;
 * `compilePredicate` rethrows it as `PredicateFuelExhausted`.
 */
export const PREDICATE_REFUSAL = 'tjs:predicate-fuel'

/**
 * Bytes a unit of fuel buys of what a predicate BUILDS: a character is two, an array slot
 * eight. At the default budget (a million units) that is 64 MB.
 */
export const PREDICATE_BYTES_PER_FUEL = 64

/**
 * What the VM's string methods call a UNIT (the steps of its meter one scanned character
 * costs), in predicate fuel: 0.05. A predicate pays `PREDICATE_FUEL_PER_REGEX_STEP` for a
 * step of that meter when the regex engine spends one, so work the VM prices in steps costs
 * a predicate the same steps here. A step is held to 2 ns, so a unit of predicate fuel is
 * held to 200.
 */
const fuelFor = (units: number): number =>
  Number(
    (units * SCAN_STEPS_PER_CHAR * PREDICATE_FUEL_PER_REGEX_STEP).toPrecision(
      12
    )
  )
export const PREDICATE_FUEL_PER_UNIT = fuelFor(1)

/**
 * What the Unicode library costs, which is the VM's price for it (`src/vm/string-methods.ts`,
 * where the measurements are recorded; tosijs-vm's `string-reorder.test.ts` repeats them), converted:
 * `normalize` of text that is not ASCII, per character SQUARED (0.04) and per character
 * (0.45); `localeCompare`, per character of its two strings (6.05), or at the plain rate when
 * both are ASCII (0.45).
 */
export const NORMALIZE_FUEL_PER_CHAR_SQUARED = fuelFor(
  NORMALIZE_UNITS_PER_CHAR_SQUARED
)
export const UNICODE_FUEL_PER_CHAR = fuelFor(1 + UNICODE_SCAN_UNITS_PER_CHAR)
export const COLLATE_FUEL_PER_CHAR = fuelFor(1 + COLLATE_UNITS_PER_CHAR)

/** The longest locale tag, and the longest option value, `localeCompare` takes. */
export const LOCALE_TAG_MAX = 64
/** The longest list of locales `localeCompare` takes. */
export const LOCALE_LIST_MAX = 8
/** Units a locale tag costs, plus `LOCALE_FUEL_PER_CHAR` for each of its characters. */
export const LOCALE_FUEL = 40
export const LOCALE_FUEL_PER_CHAR = 8
/** Units an options object costs. */
export const COLLATE_OPTIONS_FUEL = 64

/** The most characters a number converts to (`-1.7976931348623157e+308` is 24). */
const NUMBER_CHARS = 25

const PAY = STRING_GUARD_PAY
const UNIT = PREDICATE_FUEL_PER_UNIT
const CHARS = PREDICATE_BYTES_PER_FUEL / 2
const SLOTS = PREDICATE_BYTES_PER_FUEL / 8

const BACKSLASH = '\\'

/** Characters that take part in reordering, as a regex class body, in escapes. */
const escaped = (chars: string) =>
  [...chars]
    .map(
      (c) =>
        BACKSLASH +
        'u' +
        c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')
    )
    .join('')

/** What counts as a mark: the host's `\p{M}` and the compatibility non-starters. */
const MARK_CLASS = `${BACKSLASH}p{M}${escaped(COMPAT_NONSTARTERS)}`

/** The parameters each bounded string method's wrapper takes, in `GUARDED_METHODS` order. */
const WRAPPER_PARAMS = [
  'p,f',
  'p,f',
  'p,f',
  'p,l',
  'f',
  't,l,o',
  'p,r',
  'p,r',
  'c',
  'l,f',
  'l,f',
] as const

const LOCALE_MESSAGE = `'localeCompare takes a locale tag of at most ${LOCALE_TAG_MAX} characters, or an array of at most ${LOCALE_LIST_MAX} of them'`
const OPTION_MESSAGE = `'localeCompare takes option values of at most ${LOCALE_TAG_MAX} characters'`

type Method = (typeof GUARDED_METHODS)[number]
type Part = 'run' | 'wide' | 'at' | 'kmp' | 'replace' | 'locale' | 'pad'

/**
 * The parts the bounded methods are built from, each one statement.
 *
 * - `no` (always present) refuses; `A` (always present) is `Array`, taken from a literal.
 * - `run` finds a run of marks one past the limit (the host's `\p{M}` plus the compatibility
 *   non-starters, the class tosijs-vm's `string-reorder.test.ts` holds to the host), counted in
 *   code points. It looks for a run only where one BEGINS, at the start of the text or after
 *   a character that is not a mark, so it reads each character about twice whatever the text
 *   holds. Only `localeCompare` uses it, on text already inside the length limit.
 * - `wide` finds a character that is not ASCII (a UTF-16 unit of 0x80 or more): one pass,
 *   nothing to backtrack over. It is the VM's test, character for character.
 * - `at` is ToIntegerOrInfinity clamped to the string, as the built-ins read a position
 *   (`d` is what NaN and a missing position mean: 0 forwards, the end backwards).
 * - `kmp` is the search for a long needle: forwards from `i`, or backwards from `i` with the
 *   needle reversed (by code unit). Linear in both strings, whatever they hold.
 * - `replace` is four functions:
 *   - `find` is StringIndexOf: the first index at or after `i`, the engine's own search for a
 *     needle of at most 64 and `kmp` past that. (The engine's `indexOf` answers the string's
 *     length for an empty needle sought past its end; this answers -1, as the specification's
 *     operation does, which is what ends a `replaceAll` of the empty string.)
 *   - `tpl` parses a replacement for a STRING pattern, once, in one pass (each `$` is looked
 *     at once): text, and 0 for `$&`, 1 for `` $` ``, 2 for `$'`. `$$` is a `$`. A string
 *     pattern has no captures, so `$1`, `$10` and `$<name>` are text, as is a `$` before
 *     anything else or at the end.
 *   - `rep` is `replace` and `replaceAll` for a string pattern: every match is found before
 *     anything is built or called (as the specification has it), the result's exact length
 *     is added up, and that length, with the loop's matches x pieces, is paid for before the
 *     result is built. A replacement FUNCTION is called for every match first, and what its
 *     answers add up to is paid for before they are joined.
 *   - `sub` decides who replaces: a pattern with a `Symbol.replace` method (a regex), or one
 *     that only claims to be a regex, is the engine's business (a regex literal runs on the
 *     metered engine, which charges what it builds); every string pattern is `rep`'s.
 * - `locale` is three functions: `tag` holds one locale tag to the length limit and pays for
 *   it; `loc` takes what `localeCompare` was handed as locales (a tag, or a real array of at
 *   most eight; any other object with a `length` is refused, because the engine would count
 *   to it); `opt` copies the five options that are text into a fresh object, each converted
 *   once and held to the limit, and the two booleans as they are. (It reads `numeric` and
 *   `ignorePunctuation` after the text options, where the engine reads them in between;
 *   only an options object with a getter could tell.)
 * - `pad` is `padStart` and `padEnd`: the result's length is the target length (its whole
 *   part, as the built-in reads it), paid for when there is padding to add.
 */
const PARTS: Record<Part, string> = {
  run: `const run=/(?:^|[^${MARK_CLASS}])[${MARK_CLASS}]{${
    MARK_RUN_MAX + 1
  }}/u;`,
  wide: `const wide=/[${BACKSLASH}u0080-${BACKSLASH}uFFFF]/;`,
  at: `const at=(x,n,d)=>(x=+x,x!==x?d:x<0?0:x>n?n:x-x%1);`,
  kmp:
    `const kmp=(s,p,i,b)=>{` +
    `const n=s.length,k=p.length,f=[0];` +
    `if(k>n)return -1;` +
    `const q=b===true?p.split('').reverse().join(''):p;` +
    `for(let a=1,j=0;a<k;a++){const x=q.charCodeAt(a);while(j>0&&x!==q.charCodeAt(j))j=f[j-1];if(x===q.charCodeAt(j))j++;f[a]=j}` +
    `if(b===true){if(i>n-k)i=n-k;` +
    `for(let a=i+k-1,j=0;a>=0;a--){const x=s.charCodeAt(a);while(j>0&&x!==q.charCodeAt(j))j=f[j-1];if(x===q.charCodeAt(j))j++;if(j===k)return a}` +
    `return -1}` +
    `for(let a=i,j=0;a<n;a++){if(n-a<k-j)return -1;const x=s.charCodeAt(a);while(j>0&&x!==q.charCodeAt(j))j=f[j-1];if(x===q.charCodeAt(j))j++;if(j===k)return a-k+1}` +
    `return -1};`,
  replace:
    `const find=(s,p,i)=>i>s.length-p.length?-1:p.length>${NATIVE_NEEDLE_MAX}?kmp(s,p,i,false):s.indexOf(p,i);` +
    `const tpl=(r)=>{const q=[];let a=0,b=r.indexOf('$');` +
    `while(b>=0&&b+1<r.length){const c=r.charCodeAt(b+1),x=c===38?0:c===96?1:c===39?2:c===36?3:-1;` +
    `if(x<0){b=r.indexOf('$',b+1);continue}` +
    `q.push(r.slice(a,b)+(x===3?'$':''));if(x<3)q.push(x);a=b+2;b=r.indexOf('$',a)}` +
    `q.push(r.slice(a));return q};` +
    `const rep=(s,p,r,all)=>{const n=s.length,k=p.length,m=[];` +
    `for(let i=find(s,p,0);i>=0;i=all===true?find(s,p,i+(k>0?k:1)):-1)m.push(i);` +
    `if(m.length===0)return s;` +
    `let out='',e=0;` +
    `if(typeof r==='function'){const q=[];let len=n-k*m.length;` +
    `for(let j=0;j<m.length;j++){const x=\`\${r(p,m[j],s)}\`;len+=x.length;q.push(x)}` +
    `${PAY}(len/${CHARS});` +
    `for(let j=0;j<m.length;j++){const i=m[j];out+=s.slice(e,i)+q[j];e=i+k}return out+s.slice(e)}` +
    `const q=tpl(r);let t=0,c0=0,c1=0,c2=0;` +
    `for(let j=0;j<q.length;j++){const x=q[j];if(typeof x==='string')t+=x.length;else if(x===0)c0++;else if(x===1)c1++;else c2++}` +
    `let len=n;for(let j=0;j<m.length;j++)len+=t+c0*k+c1*m[j]+c2*(n-m[j]-k)-k;` +
    `${PAY}(len/${CHARS}+m.length*(q.length+1)*${UNIT});` +
    `for(let j=0;j<m.length;j++){const i=m[j];out+=s.slice(e,i);` +
    `for(let h=0;h<q.length;h++){const x=q[h];out+=typeof x==='string'?x:x===0?p:x===1?s.slice(0,i):s.slice(i+k)}e=i+k}` +
    `return out+s.slice(e)};` +
    `const sub=(s,p,r,all)=>{` +
    `if(typeof p!=='string'){if(p!==undefined&&p!==null){const d=p[Symbol.replace];` +
    `if((d!==undefined&&d!==null)||(all===true&&p[Symbol.match]!==undefined))return all===true?s.replaceAll(p,r):s.replace(p,r)}` +
    `p=\`\${p}\`}` +
    `if(typeof r!=='function'&&typeof r!=='string')r=\`\${r}\`;` +
    `return rep(s,p,r,all)};`,
  locale:
    `const tag=(x)=>{if(typeof x==='object'&&x!==null)x=\`\${x}\`;` +
    `if(typeof x==='string'){if(x.length>${LOCALE_TAG_MAX})no(${LOCALE_MESSAGE});${PAY}(${LOCALE_FUEL}+${LOCALE_FUEL_PER_CHAR}*x.length)}` +
    `return x};` +
    `const loc=(l)=>{if(typeof l!=='object'||l===null)return l===undefined?l:tag(l);` +
    `if(A.isArray(l)!==true){if(l.length!==undefined)no(${LOCALE_MESSAGE});${PAY}(${LOCALE_FUEL});return l}` +
    `if(l.length>${LOCALE_LIST_MAX})no(${LOCALE_MESSAGE});` +
    `const q=[];for(let j=0;j<l.length;j++)if((j in l)===true)q.push(tag(l[j]));return q};` +
    `const opt=(o)=>{if(o===undefined||o===null)return o;${PAY}(${COLLATE_OPTIONS_FUEL});` +
    `const q={},ks=['usage','localeMatcher','collation','caseFirst','sensitivity'];` +
    `for(let j=0;j<5;j++){let x=o[ks[j]];` +
    `if(x!==undefined){if(typeof x!=='string')x=\`\${x}\`;if(x.length>${LOCALE_TAG_MAX})no(${OPTION_MESSAGE});q[ks[j]]=x}}` +
    `q.numeric=o.numeric;q.ignorePunctuation=o.ignorePunctuation;return q};`,
  pad:
    `const pad=(s,l,f,e)=>{l=+l;const n=l===1/0?l:l-l%1;` +
    `if(n>s.length){if(f!==undefined&&typeof f!=='string')f=\`\${f}\`;if(f!=='')${PAY}(n/${CHARS})}` +
    `return e===true?s.padEnd(l,f):s.padStart(l,f)};`,
}

/**
 * The bounded form of each method, and the parts it uses.
 *
 * A STRING method's form is an arrow taking the string first. A needle that is not a string
 * is measured as the text it converts to, converted as the built-in would, and in the
 * built-in's order (`split` reads its limit first). For `includes` the built-in is first
 * asked on an empty string, so that it, and not this text, refuses a regex; that converts
 * the argument a second time, which only an argument whose conversion has an effect could
 * tell. `split` hands a separator with a `Symbol.split` method (a regex) to the engine, as
 * the built-in would. No method takes more than three arguments, so none is passed by rest.
 *
 * - `normalize` converts its form once and asks the built-in on an empty string, so that an
 *   invalid form is the built-in's own `RangeError` whatever the text. ASCII comes back as it
 *   is. Other text is held to the limit and pays the square of its length first.
 * - `localeCompare` holds both strings to the limit, refuses a run of more than 30 marks in
 *   either (an extra layer: the length is the bound), pays, and then pays for its locales
 *   and options as it takes them.
 * - `repeat` pays for the string's length times the count. A count that is negative or
 *   infinite is left for the built-in to refuse, as is the result of an empty string.
 *
 * The forms of `join` and `from` take the receiver `v`, the built-in `f` that the call was
 * about to run, and the call's arguments:
 *
 * - `join` pays for the slots it will look at and the separators it will write before it
 *   looks at anything, so a `length` that is only a number is refused without a loop. Then it
 *   adds up what the elements will convert to (a string's length; at most 25 characters for a
 *   number; a nested array or an object by converting it), pays, and calls the built-in,
 *   whose result is JavaScript's in every case, cycles and holes included. An object element
 *   is converted twice, once here and once by the built-in.
 * - `from` pays eight bytes a slot for an ARRAY-LIKE (a `length` and no iterator), where the
 *   length is a number and not a size. An iterable costs what it holds, and a callback is a
 *   call.
 */
const FORMS: Record<Method, { needs: Part[]; form: string }> = {
  includes: {
    needs: ['at', 'kmp'],
    form: `(s,p,f)=>{if(typeof p!=='string'){''.includes(p);p=\`\${p}\`}return p.length>${NATIVE_NEEDLE_MAX}?kmp(s,p,at(f,s.length,0),false)!==-1:s.includes(p,f)}`,
  },
  indexOf: {
    needs: ['at', 'kmp'],
    form: `(s,p,f)=>{if(typeof p!=='string')p=\`\${p}\`;return p.length>${NATIVE_NEEDLE_MAX}?kmp(s,p,at(f,s.length,0),false):s.indexOf(p,f)}`,
  },
  lastIndexOf: {
    needs: ['at', 'kmp'],
    form: `(s,p,f)=>{if(typeof p!=='string')p=\`\${p}\`;return p.length>${NATIVE_NEEDLE_MAX}?kmp(s,p,at(f,s.length,s.length),true):s.lastIndexOf(p,f)}`,
  },
  split: {
    needs: ['kmp'],
    form:
      `(s,p,l)=>{if(typeof p!=='string'){if(p===undefined||p===null)return s.split(p,l);` +
      `const d=p[Symbol.split];if(d!==undefined&&d!==null)return s.split(p,l);` +
      `if(l!==undefined)l=l>>>0;p=\`\${p}\`}` +
      `if(p.length<=${NATIVE_NEEDLE_MAX})return s.split(p,l);` +
      `l=l===undefined?4294967295:l>>>0;const o=[];if(l===0)return o;let a=0;` +
      `for(let i=kmp(s,p,0,false);i>=0;i=kmp(s,p,a,false)){o.push(s.slice(a,i));if(o.length===l)return o;a=i+p.length}` +
      `o.push(s.slice(a));return o}`,
  },
  normalize: {
    needs: ['wide'],
    form:
      `(s,f)=>{if(f!==undefined&&typeof f!=='string')f=\`\${f}\`;''.normalize(f);` +
      `if(wide.test(s)!==true)return s;` +
      `if(s.length>${UNICODE_TEXT_MAX})no('normalize takes text of at most ${UNICODE_TEXT_MAX} characters, unless it is all ASCII');` +
      `${PAY}(s.length*(s.length*${NORMALIZE_FUEL_PER_CHAR_SQUARED}+${UNICODE_FUEL_PER_CHAR}));return s.normalize(f)}`,
  },
  localeCompare: {
    needs: ['run', 'wide', 'locale'],
    form:
      `(s,t,l,o)=>{if(typeof t!=='string')t=\`\${t}\`;` +
      `if(s.length>${UNICODE_TEXT_MAX}||t.length>${UNICODE_TEXT_MAX})no('localeCompare takes strings of at most ${UNICODE_TEXT_MAX} characters');` +
      `const w=wide.test(s)===true||wide.test(t)===true;` +
      `if(w===true&&(run.test(s)===true||run.test(t)===true))no('localeCompare takes at most ${MARK_RUN_MAX} combining marks in a row');` +
      `${PAY}((s.length+t.length)*(w===true?${COLLATE_FUEL_PER_CHAR}:${UNICODE_FUEL_PER_CHAR}));` +
      `l=loc(l);return s.localeCompare(t,l,opt(o))}`,
  },
  replace: { needs: ['kmp', 'replace'], form: `(s,p,r)=>sub(s,p,r,false)` },
  replaceAll: { needs: ['kmp', 'replace'], form: `(s,p,r)=>sub(s,p,r,true)` },
  repeat: {
    needs: [],
    form: `(s,c)=>{c=+c;if(c>0&&c<1/0)${PAY}(s.length*(c-c%1)/${CHARS});return s.repeat(c)}`,
  },
  padStart: { needs: ['pad'], form: `(s,l,f)=>pad(s,l,f,false)` },
  padEnd: { needs: ['pad'], form: `(s,l,f)=>pad(s,l,f,true)` },
  join: {
    needs: [],
    form:
      `(v,f,p)=>{let n=+v.length;if((n>0)!==true)n=0;` +
      `let k=1;if(p!==undefined){if(typeof p!=='string')p=\`\${p}\`;k=p.length}` +
      `${PAY}(n*${UNIT}+k*(n>1?n-1:0)/${CHARS});let t=0;` +
      `for(let j=0;j<n;j++){const x=v[j],y=typeof x;` +
      `t+=y==='string'?x.length:y==='number'?${NUMBER_CHARS}:x===undefined||x===null?0:y==='boolean'?5:\`\${x}\`.length}` +
      `${PAY}(t/${CHARS});return f.call(v,p)}`,
  },
  from: {
    needs: [],
    form:
      `(v,f,x,h)=>{if(x!==undefined&&x!==null){const d=x[Symbol.iterator];` +
      `if(d===undefined||d===null){const n=+x.length;if(n>0)${PAY}(n/${SLOTS})}}` +
      `return f.call(v,x,h)}`,
  },
}

/** The order the parts are written in (`replace` uses `kmp`). */
const PART_ORDER: Part[] = [
  'run',
  'wide',
  'at',
  'kmp',
  'replace',
  'locale',
  'pad',
]

/** Everything a guard can carry: every guarded method, and `Array`. */
const EVERYTHING: readonly string[] = [...GUARDED_METHODS, GUARDED_FUNCTION]

/**
 * The guard for a predicate that makes the calls in `methods` (method names, and `Array` for
 * the bare call), as one statement of JavaScript declaring `__sr`: the parts those methods
 * use, their bounded forms in `g` (at their index in `GUARDED_METHODS`, with `off` in the
 * place of the others), the names and the built-ins in the same order, and the wrappers.
 *
 * `wrap` builds the object a string receiver gets (one method, the one being called). The
 * last lines build the one a non-string receiver gets when the function it is about to call
 * is a guarded built-in: bounded if this guard carries its form, refused (`off`) if not. A
 * typed array's `join` is another function than an array's, so it is known by the receiver.
 */
export function stringGuardSource(
  methods: Iterable<string> = EVERYTHING
): string {
  const wanted = new Set(methods)
  const present = GUARDED_METHODS.map((m) => wanted.has(m))
  const bare = wanted.has(GUARDED_FUNCTION)
  const parts = new Set<Part>()
  GUARDED_METHODS.forEach((m, i) => {
    if (present[i]) for (const part of FORMS[m].needs) parts.add(part)
  })
  const all = present.every(Boolean)
  const join = GUARDED_METHODS.indexOf('join')
  return (
    `const ${STRING_GUARD}=(()=>{` +
    `const no=(w)=>{throw new RangeError('${PREDICATE_REFUSAL}: '+w)};` +
    `const A=[].constructor;` +
    PART_ORDER.filter((part) => parts.has(part))
      .map((part) => PARTS[part])
      .join('') +
    (all
      ? ''
      : `const off=()=>no('a built-in reached through an object is not one this predicate bounds');`) +
    `const g=[${GUARDED_METHODS.map((m, i) =>
      present[i] ? FORMS[m].form : 'off'
    ).join(',')}];` +
    `const names=[${GUARDED_METHODS.map((m) => `'${m}'`).join(',')}];` +
    `const nat=[${GUARDED_STRING_METHODS.map((m) => `''.${m}`).join(
      ','
    )},[].join,A.from];` +
    `const wrap=[${GUARDED_STRING_METHODS.map((m, i) =>
      present[i]
        ? `(v)=>({${m}:(${WRAPPER_PARAMS[i]})=>g[${i}](v,${WRAPPER_PARAMS[i]})})`
        : '0'
    ).join(',')}];` +
    (bare
      ? `const arr=(...a)=>{if(a.length===1){const n=a[0];if(typeof n==='number'&&n>0)${PAY}(n/${SLOTS})}return A(...a)};`
      : '') +
    `return (v,m)=>{` +
    (bare ? `if(m===undefined)return v===A?arr:v;` : '') +
    `if(typeof v==='string'){` +
    `const i=names.indexOf(m);` +
    // `join` and `from` are not a string's: the call that follows is the author's own
    (present.slice(STRINGS).some(Boolean) ? `if(i>=${STRINGS})return v;` : '') +
    // a string that cannot make a search slow is handed back as it is
    (present.slice(0, SEARCHES).some(Boolean)
      ? `if(i<${SEARCHES}&&v.length<=${NATIVE_NEEDLE_MAX})return v;`
      : '') +
    `return wrap[i](v)}` +
    `if(v===null||v===undefined)return v;` +
    `const f=v[m],i=nat.indexOf(f);` +
    `if(i<0)return ${
      present[join]
        ? `m==='join'&&typeof f==='function'&&ArrayBuffer.isView(v)===true?{join:(a)=>g[${join}](v,f,a)}:v`
        : 'v'
    };` +
    `return i<${STRINGS}?{[m]:(a,b,c)=>g[i](\`\${v}\`,a,b,c)}:{[m]:(a,b)=>g[i](v,f,a,b)}}` +
    `})();`
  )
}

/** The guard with every bounded form. */
export const STRING_GUARD_SOURCE = stringGuardSource()

/**
 * Does the chain `node` belongs to hold an optional link at or below it? (`a?.b`, `a?.b.c`,
 * `f?.(x).y`.) A parenthesised chain is a `ChainExpression` node of its own, which ends the
 * walk: its short-circuit does not reach past the parenthesis.
 */
export function chainHasOptional(node: any): boolean {
  let n = node
  for (;;) {
    if (n?.type === 'MemberExpression') {
      if (n.optional) return true
      n = n.object
    } else if (n?.type === 'CallExpression') {
      if (n.optional) return true
      n = n.callee
    } else return false
  }
}

/**
 * The receiver of a call that is lowered: `RECV` in `RECV.includes(…)`, `RECV?.includes(…)`
 * and `` RECV.includes`…` ``, or null when the call is left as written. Two kinds of call of a
 * STRING method are left alone, because the call is an array's own method and nothing can
 * have put another on it: one on an array LITERAL (`['a', 'b'].includes(x)`), and one on a
 * name in `arrays`, which the verifier has shown holds an array wherever the source mentions
 * it (a keyword table declared beside the predicates). `join` is an array's own method and is
 * what is bounded, so it is lowered on every receiver (`[...xs].join(sep)` is a literal).
 *
 * The verifier asks the same question (`needsStringGuard`), so what it refuses for not being
 * lowerable exactly is what would have been lowered.
 */
function loweredReceiver(
  callee: any,
  arrays: ReadonlySet<string>
): { recv: any; method: Method } | null {
  if (callee?.type !== 'MemberExpression' || callee.computed) return null
  const method = callee.property?.name
  if (typeof method !== 'string' || !GUARDED.has(method)) return null
  const recv = callee.object
  if (GUARDED_ON_STRINGS.has(method)) {
    if (recv.type === 'ArrayExpression') return null
    if (recv.type === 'Identifier' && arrays.has(recv.name)) return null
  }
  return { recv, method: method as Method }
}

/** Is the call of `callee` one `lowerStringCalls` will rewrite as a method call? */
export const needsStringGuard = (
  callee: any,
  arrays: ReadonlySet<string>
): boolean => loweredReceiver(callee, arrays) !== null

/**
 * Lower every guarded call in `source` to its wrapped form (see the top of this file). Edits
 * are by offset, as `injectFuel` makes them. `methods` is which calls were lowered (method
 * names, and `Array` for the bare call): the guard is built for those (`stringGuardSource`),
 * and with none the output needs no guard.
 */
export function lowerStringCalls(
  source: string,
  arrays: ReadonlySet<string> = new Set()
): {
  source: string
  methods: Set<string>
} {
  const ast = acorn.parse(source, { ecmaVersion: 'latest' }) as any
  // [offset, text, rank]: at one offset the outer receiver's opening comes first, which is the
  // one that ends last (`s.normalize().includes(x)`: both receivers begin at `s`).
  const edits: Array<[number, string, number]> = []
  const methods = new Set<string>()
  const lower = (callee: any) => {
    // `Array(n)`, whatever `Array` is here: the guard answers the bounded one only for the
    // built-in, and a name the source declared for itself is called as written
    if (callee?.type === 'Identifier' && callee.name === GUARDED_FUNCTION) {
      edits.push([callee.start, `${STRING_GUARD}(`, -callee.end])
      edits.push([callee.end, ')', 0])
      methods.add(GUARDED_FUNCTION)
      return
    }
    const found = loweredReceiver(callee, arrays)
    if (!found) return
    const { recv, method } = found
    // `(a, b).includes(x)`: a sequence would read as two arguments
    const seq = recv.type === 'SequenceExpression'
    edits.push([recv.start, `${STRING_GUARD}(${seq ? '(' : ''}`, -recv.end])
    edits.push([recv.end, `${seq ? ')' : ''},'${method}')`, 0])
    methods.add(method)
  }
  walk.simple(ast, {
    CallExpression: (n: any) => lower(n.callee),
    TaggedTemplateExpression: (n: any) => lower(n.tag),
  })
  if (!methods.size) return { source, methods }
  edits.sort((a, b) => a[0] - b[0] || a[2] - b[2])
  let out = ''
  let from = 0
  for (const [at, text] of edits) {
    out += source.slice(from, at) + text
    from = at
  }
  return { source: out + source.slice(from), methods }
}
