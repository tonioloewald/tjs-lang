/**
 * The string built-ins a predicate is not handed as the engine ships them.
 *
 * A verified predicate compiles to native JavaScript, charged one unit of fuel per function
 * entry. That bounds a predicate only if every built-in it calls costs in proportion to its
 * input, and these eight did not (0.14.7 review, M2; times measured 2026-12-13, Bun 1.4.2 and
 * Node 22.22):
 *
 * - `normalize`: the engines' Unicode library sorts a run of combining marks by insertion.
 *   `(v) => v.normalize('NFC') === v` on 40,000 acute accents and 40,000 graves-below held a
 *   certified predicate for 9 s on Bun and 2.5 s on Node, with no `PredicateFuelExhausted`.
 * - `localeCompare`: collation normalizes as it compares (3 s and 2.5 s on that string), is
 *   cubic on a run holding a mark that starts a contraction (1 s on 1,601 characters), and
 *   allocates up to 355 bytes a character inside the library.
 * - `includes`, `indexOf`, `lastIndexOf`: both engines' forward search takes haystack x needle
 *   for a long needle with its mismatch in the middle (a 10,001-character needle against a
 *   million characters: 1.1 s on both), and V8's backward search does for any needle.
 * - `split`, `replace`, `replaceAll` with a STRING pattern run that same forward search
 *   (`(v) => v.hay.split(v.needle).length`: 1.1 s on both for the same two strings), and the
 *   two that replace can build a result far larger than what they were given: `` $` `` and
 *   `$'` in a replacement each copy the rest of the string once per match, and any
 *   replacement is copied once per match. `'a'.repeat(n).replaceAll('a', "$'")` is
 *   n(n - 1) / 2 characters: 200 million from 20,000, in 26 ms, with 852 MB resident on Bun
 *   and 249 MB on Node once the result is read.
 *
 * The AJS VM was fixed for the same built-ins in `src/vm/string-methods.ts`, and this module
 * takes its rule and its numbers from there: do not price the host's library from a model of
 * its insides, BOUND THE INPUT so the work is linear whatever the library does. A run of more
 * than `MARK_RUN_MAX` combining marks is refused, `localeCompare` takes no string over
 * `LOCALE_COMPARE_MAX` characters, and a needle over `NATIVE_NEEDLE_MAX` characters is found
 * by a Knuth-Morris-Pratt search written here (1.4 to 4 ns a haystack character). Inside
 * those bounds the built-in itself runs, so every result is JavaScript's. A needle of at most
 * 64 is left to the engine for every search, the backward one included: over ten needle
 * shapes and four haystacks, the worst found was 16 ns a haystack character (Node,
 * `lastIndexOf`, a 64-character needle that fails on its last character), the same at one
 * and at two million characters, so it is linear.
 *
 * ## What a replacement may build
 *
 * With a string pattern and a string replacement, `replace` and `replaceAll` may build at most
 * `REPLACE_OUTPUT_FACTOR` (16) times the length of the string and the replacement together,
 * plus `REPLACE_OUTPUT_SLACK` characters; a result past that is refused before any of it is
 * built. The length is exact, not estimated: the matches are found first, and the template
 * is parsed once, so what each match will produce is arithmetic. Sixteen leaves every
 * ordinary replacement alone (the longest HTML entity is six characters for one, a tab
 * expanded to eight spaces is eight) and is the size of what `normalize` may already build
 * (NFKD expands one code point to eighteen). The slack keeps a small string from being
 * refused for a few long words. A replacement FUNCTION is not bounded here: it is the
 * author's own code, and each call of it costs fuel.
 *
 * ## How a predicate gets it
 *
 * `lowerStringCalls` rewrites a call of one of the eight names, keeping its shape:
 *
 *     RECV.includes(ARGS)    ->  __sr(RECV,'includes').includes(ARGS)
 *     RECV?.includes(ARGS)   ->  __sr(RECV,'includes')?.includes(ARGS)
 *
 * `__sr(v, m)` is `STRING_GUARD_SOURCE` below. It answers `v` itself, so the call that follows
 * is the one the author wrote (an array's `includes`, a `TypeError` on a number, `undefined`
 * through `?.`), unless the function that call is about to run is one of the eight string
 * built-ins AND the call could be one of the slow ones. That is decided by the FUNCTION, not
 * by the receiver's type: `v` is a string, or `v[m]` is one of the eight (a String object, or
 * an object or array the method was put on, whose `toString` supplies the text; the built-in
 * may sit under another of the eight names). So there is no receiver through which a lowered
 * call reaches a built-in unbounded. It then answers an object whose `m` is the bounded form
 * (`replace` and `replaceAll` always get one: how much they build depends on their arguments).
 *
 * (The method's name is passed because the function cannot be found without it. The design
 * this implements had `__sr(RECV)` wrap strings only; that left `Object(v).normalize()` and a
 * built-in assigned onto an array, `o[k] = ''[k]`, calling the engine directly.)
 *
 * A string that cannot make the call slow is also handed back as it is, so the common call
 * allocates nothing: for the searches and `split` a haystack of at most 64 characters (no
 * needle can cost more than 64 x 64 against it), for `normalize` a string with no run over
 * the limit.
 *
 * A call is lowered whatever its ARGUMENTS are, a literal included. Leaving `s.split(',')` as
 * written looks safe and is not: the name says nothing about the function. With
 * `o.split = ''.localeCompare` and a `toString` that answers the value, `o.split('en')` is a
 * collation of the value, and only the guard, which looks at the function, sees that.
 *
 * ONE implementation, as source text, for both compilers: `compilePredicate` puts it in the
 * function it builds, and `emitVerifiedPredicate` inlines it, because emitted output stands
 * alone (the pattern of `src/unwrap-boxed.ts`). It is held to JavaScript's own results by
 * `predicate-strings.test.ts`, a differential over generated receivers and arguments.
 *
 * The text is ASSEMBLED for the methods a predicate calls (`stringGuardSource`), because an
 * emitted guard carries it: about 1.5 KB for a search, 0.9 KB for `normalize`, 3.1 KB for a
 * replacement, 4.6 KB for all eight. A guard always knows all eight built-ins by function,
 * though, and a built-in whose bounded form it does not carry, reached through an object, is
 * refused. (That takes a built-in put on an object under ANOTHER method's name: a call of a
 * method by its own name always carries its form.)
 *
 * ## What it does not see
 *
 * A CALL the predicate writes is what is lowered. A built-in read as a value and handed to
 * the ENGINE to call is not: as an object's `valueOf` or `toJSON`, or as `JSON.parse`'s
 * reviver, the engine calls it on an object whose `toString` supplies the text, and no call
 * of the predicate's is there to wrap. That is the limit docs/predicate-source-format.md
 * states for the whole verifier (it works on names and syntax, which catches an author's
 * mistakes and does not contain an author who is trying to get out); the last row of "no
 * receiver reaches" in the test file pins it.
 *
 * ## It is written for the TJS pipeline
 *
 * An emitted guard is spliced into a module that TJS's later passes still rewrite. Three
 * things in an earlier draft of this text did not survive them: a `class` came out wrapped in
 * a Proxy with validated methods, a rest parameter in a property's arrow grew an array check,
 * and the truthiness pass wraps any test it cannot prove primitive in `__tjs.toBool(…)`. So
 * the text uses arrows and object literals only, no rest parameters, and every test in it is
 * a comparison (`x === true`, never a bare call or name). `predicate-strings.test.ts` checks
 * that it comes out of `tjs()` byte for byte.
 *
 * It names two globals, `RangeError` and `Symbol`, as the emitted fuel signal and TJS's own
 * inline runtime already do.
 */
import * as acorn from 'acorn'
import * as walk from 'acorn-walk'
import {
  COMPAT_NONSTARTERS,
  LOCALE_COMPARE_MAX,
  MARK_RUN_MAX,
  NATIVE_NEEDLE_MAX,
} from '../vm/string-methods'

/**
 * The eight methods, in the order the helper indexes them. The first four are the searches:
 * for them a haystack of at most `NATIVE_NEEDLE_MAX` characters needs no bound.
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
] as const

/** How many of `GUARDED_STRING_METHODS`, from the front, are searches. */
const SEARCHES = 4

const GUARDED: ReadonlySet<string> = new Set(GUARDED_STRING_METHODS)

/** The name the lowered calls use. Reserved: a predicate may not declare or mention it. */
export const STRING_GUARD = '__sr'

/**
 * What a refusal throws: a `RangeError` whose message starts with this. It is the emitted
 * guard's own out-of-fuel signal, on purpose: an input a predicate may not spend the time on
 * is the same answer as one it ran out of fuel on. The emitted guard answers `false` for it;
 * `compilePredicate` rethrows it as `PredicateFuelExhausted`.
 */
export const PREDICATE_REFUSAL = 'tjs:predicate-fuel'

/** A string replacement may build this many times the string and the replacement together… */
export const REPLACE_OUTPUT_FACTOR = 16
/** …plus this many characters. */
export const REPLACE_OUTPUT_SLACK = 4096

/** Characters that take part in reordering, as a regex class body, in escapes. */
const escaped = (chars: string) =>
  [...chars]
    .map(
      (c) =>
        '\\' + 'u' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')
    )
    .join('')

/** What counts as a mark: the host's `\p{M}` and the compatibility non-starters. */
const MARK_CLASS = `\\p{M}${escaped(COMPAT_NONSTARTERS)}`

/** The parameters each bounded method's wrapper takes, in `GUARDED_STRING_METHODS` order. */
const WRAPPER_PARAMS = [
  'p,f',
  'p,f',
  'p,f',
  'p,l',
  'f',
  't,l,o',
  'p,r',
  'p,r',
] as const

const TOO_MUCH = `' may build at most ${REPLACE_OUTPUT_FACTOR} times the length of the string and the replacement together'`

type Method = (typeof GUARDED_STRING_METHODS)[number]
type Part = 'run' | 'at' | 'kmp' | 'replace'

/**
 * The parts the bounded methods are built from, each one statement.
 *
 * - `no` (always present) refuses.
 * - `run` finds a run of marks one past the limit (the host's `\p{M}` plus the compatibility
 *   non-starters, the class `src/vm/string-reorder.test.ts` holds to the host), counted in
 *   code points. It looks for a run only where one BEGINS, at the start of the text or after
 *   a character that is not a mark, so it reads each character about twice whatever the text
 *   holds: 4 ns a character on Bun and 27 on Node at worst, the same at one and at two
 *   million characters. (A bare `[marks]{31}` starts over at every mark of a run one short of
 *   the limit: 26 and 195 ns.)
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
 *     is added up, and a result past the bound is refused.
 *   - `sub` decides who replaces. A pattern with a `Symbol.replace` method (a regex) is the
 *     engine's business, as is one that only claims to be a regex; so is a needle of at most
 *     64 with a function, or with a replacement that has no `$` and cannot outgrow the bound
 *     (for `replaceAll`, one no longer than fifteen times the needle, so that even a string
 *     made only of matches stays inside it).
 */
const PARTS: Record<Part, string> = {
  run: `const run=/(?:^|[^${MARK_CLASS}])[${MARK_CLASS}]{${
    MARK_RUN_MAX + 1
  }}/u;`,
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
    `if(typeof r==='function'){for(let j=0;j<m.length;j++){const i=m[j];out+=s.slice(e,i)+\`\${r(p,i,s)}\`;e=i+k}return out+s.slice(e)}` +
    `const q=tpl(r);let t=0,c0=0,c1=0,c2=0;` +
    `for(let j=0;j<q.length;j++){const x=q[j];if(typeof x==='string')t+=x.length;else if(x===0)c0++;else if(x===1)c1++;else c2++}` +
    `let len=n;for(let j=0;j<m.length;j++)len+=t+c0*k+c1*m[j]+c2*(n-m[j]-k)-k;` +
    `if(len>${REPLACE_OUTPUT_FACTOR}*(n+r.length)+${REPLACE_OUTPUT_SLACK})no((all===true?'replaceAll':'replace')+${TOO_MUCH});` +
    `for(let j=0;j<m.length;j++){const i=m[j];out+=s.slice(e,i);` +
    `for(let h=0;h<q.length;h++){const x=q[h];out+=typeof x==='string'?x:x===0?p:x===1?s.slice(0,i):s.slice(i+k)}e=i+k}` +
    `return out+s.slice(e)};` +
    `const sub=(s,p,r,all)=>{` +
    `if(typeof p!=='string'){if(p!==undefined&&p!==null){const d=p[Symbol.replace];` +
    `if((d!==undefined&&d!==null)||(all===true&&p[Symbol.match]!==undefined))return all===true?s.replaceAll(p,r):s.replace(p,r)}` +
    `p=\`\${p}\`}` +
    `const f=typeof r==='function';if(f!==true&&typeof r!=='string')r=\`\${r}\`;` +
    `if(p.length<=${NATIVE_NEEDLE_MAX}&&(f===true||(r.indexOf('$')<0&&(all!==true||r.length<=${
      REPLACE_OUTPUT_FACTOR - 1
    }*(p.length>0?p.length:1)))))return all===true?s.replaceAll(p,r):s.replace(p,r);` +
    `return rep(s,p,r,all)};`,
}

/**
 * The bounded form of each method, as an arrow taking the string first, and the parts it
 * uses. A needle that is not a string is measured as the text it converts to, converted as
 * the built-in would, and in the built-in's order (`split` reads its limit first). For
 * `includes` the built-in is first asked on an empty string, so that it, and not this text,
 * refuses a regex; that converts the argument a second time, which only an argument whose
 * conversion has an effect could tell. `split` hands a separator with a `Symbol.split` method
 * (a regex) to the engine, as the built-in would. No method takes more than three arguments,
 * so none is passed by rest.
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
    needs: ['run'],
    form: `(s,f)=>run.test(s)===true?no('normalize takes at most ${MARK_RUN_MAX} combining marks in a row'):s.normalize(f)`,
  },
  localeCompare: {
    needs: ['run'],
    form:
      `(s,t,l,o)=>{if(typeof t!=='string')t=\`\${t}\`;` +
      `if(s.length>${LOCALE_COMPARE_MAX}||t.length>${LOCALE_COMPARE_MAX})no('localeCompare takes strings of at most ${LOCALE_COMPARE_MAX} characters');` +
      `if(run.test(s)===true||run.test(t)===true)no('localeCompare takes at most ${MARK_RUN_MAX} combining marks in a row');` +
      `return s.localeCompare(t,l,o)}`,
  },
  replace: { needs: ['kmp', 'replace'], form: `(s,p,r)=>sub(s,p,r,false)` },
  replaceAll: { needs: ['kmp', 'replace'], form: `(s,p,r)=>sub(s,p,r,true)` },
}

/** The order the parts are written in (`replace` uses `kmp`). */
const PART_ORDER: Part[] = ['run', 'at', 'kmp', 'replace']

/**
 * The guard for a predicate that calls `methods`, as one statement of JavaScript declaring
 * `__sr`: the parts those methods use, their bounded forms in `g` (at their index in
 * `GUARDED_STRING_METHODS`, with `off` in the place of the others), the eight names and the
 * eight built-ins in the same order, and the wrappers.
 *
 * `wrap` builds the object a string receiver gets (one method, the one being called). The
 * last line builds the one a non-string receiver gets when the function it is about to call
 * is one of the eight: bounded if this guard carries its form, refused (`off`) if not.
 */
export function stringGuardSource(
  methods: Iterable<string> = GUARDED_STRING_METHODS
): string {
  const wanted = new Set(methods)
  const present = GUARDED_STRING_METHODS.map((m) => wanted.has(m))
  const parts = new Set<Part>()
  GUARDED_STRING_METHODS.forEach((m, i) => {
    if (present[i]) for (const part of FORMS[m].needs) parts.add(part)
  })
  const all = present.every(Boolean)
  return (
    `const ${STRING_GUARD}=(()=>{` +
    `const no=(w)=>{throw new RangeError('${PREDICATE_REFUSAL}: '+w)};` +
    PART_ORDER.filter((part) => parts.has(part))
      .map((part) => PARTS[part])
      .join('') +
    (all
      ? ''
      : `const off=()=>no('a string method reached through an object is not one this predicate bounds');`) +
    `const g=[${GUARDED_STRING_METHODS.map((m, i) =>
      present[i] ? FORMS[m].form : 'off'
    ).join(',')}];` +
    `const names=[${GUARDED_STRING_METHODS.map((m) => `'${m}'`).join(',')}];` +
    `const nat=[${GUARDED_STRING_METHODS.map((m) => `''.${m}`).join(',')}];` +
    `const wrap=[${GUARDED_STRING_METHODS.map((m, i) =>
      present[i]
        ? `(v)=>({${m}:(${WRAPPER_PARAMS[i]})=>g[${i}](v,${WRAPPER_PARAMS[i]})})`
        : '0'
    ).join(',')}];` +
    `return (v,m)=>{` +
    `if(typeof v==='string'){` +
    `const i=names.indexOf(m);` +
    // a string that cannot make the call slow is handed back as it is (only the tests that
    // can apply to a method this guard carries are written)
    (present.slice(0, SEARCHES).some(Boolean)
      ? `if(i<${SEARCHES}&&v.length<=${NATIVE_NEEDLE_MAX})return v;`
      : '') +
    (present[SEARCHES]
      ? `if(i===${SEARCHES}){if(v.length<=${MARK_RUN_MAX})return v;if(run.test(v)!==true)return v}`
      : '') +
    `return wrap[i](v)}` +
    `if(v===null||v===undefined)return v;` +
    `const i=nat.indexOf(v[m]);` +
    `return i<0?v:{[m]:(a,b,c)=>g[i](\`\${v}\`,a,b,c)}}` +
    `})();`
  )
}

/** The guard with all eight bounded forms. */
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
 * and `` RECV.includes`…` ``, or null when the call is left as written. Two kinds of call are
 * left alone, because the call is an array's own method and nothing can have put another on
 * it: one on an array LITERAL (`['a', 'b'].includes(x)`), and one on a name in `arrays`,
 * which the verifier has shown holds an array wherever the source mentions it (a keyword
 * table declared beside the predicates).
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
  if (recv.type === 'ArrayExpression') return null
  if (recv.type === 'Identifier' && arrays.has(recv.name)) return null
  return { recv, method: method as Method }
}

/** Is the call of `callee` one `lowerStringCalls` will rewrite? */
export const needsStringGuard = (
  callee: any,
  arrays: ReadonlySet<string>
): boolean => loweredReceiver(callee, arrays) !== null

/**
 * Lower every call of a guarded method in `source` to its receiver-wrapped form (see the top
 * of this file). Edits are by offset, as `injectFuel` makes them. `methods` is which methods
 * had a call lowered: the guard is built for those (`stringGuardSource`), and with none the
 * output needs no guard.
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
