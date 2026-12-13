/**
 * The string built-ins a predicate is not handed as the engine ships them.
 *
 * A verified predicate compiles to native JavaScript, charged one unit of fuel per function
 * entry. That bounds a predicate only if every built-in it calls costs in proportion to its
 * input, and these five did not (0.14.7 review, M2; times measured 2026-12-13, Bun 1.4.2 and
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
 *
 * The AJS VM was fixed for the same built-ins in `src/vm/string-methods.ts`, and this module
 * takes its rule and its numbers from there: do not price the host's library from a model of
 * its insides, BOUND THE INPUT so the work is linear whatever the library does. A run of more
 * than `MARK_RUN_MAX` combining marks is refused, `localeCompare` takes no string over
 * `LOCALE_COMPARE_MAX` characters, and a needle over `NATIVE_NEEDLE_MAX` characters is found
 * by a Knuth-Morris-Pratt search written here (1.5 to 3.7 ns a haystack character). Inside
 * those bounds the built-in itself runs, so every result is JavaScript's. A needle of at most
 * 64 is left to the engine for all three searches, the backward one included: over ten
 * needle shapes and four haystacks, the worst found was 16 ns a haystack character (Node,
 * `lastIndexOf`, a 64-character needle that fails on its last character), the same at one
 * and at two million characters, so it is linear.
 *
 * ## How a predicate gets it
 *
 * `lowerStringCalls` rewrites every call of one of the five names, keeping its shape:
 *
 *     RECV.includes(ARGS)    ->  __sr(RECV,'includes').includes(ARGS)
 *     RECV?.includes(ARGS)   ->  __sr(RECV,'includes')?.includes(ARGS)
 *
 * `__sr(v, m)` is `STRING_GUARD_SOURCE` below. It answers `v` itself, so the call that follows
 * is the one the author wrote (an array's `includes`, a `TypeError` on a number, `undefined`
 * through `?.`), unless the function that call is about to run is one of the five string
 * built-ins AND the call could be one of the slow ones. That is decided by the FUNCTION, not
 * by the receiver's type: `v` is a string, or `v[m]` is one of the five (a String object, or
 * an object or array the method was put on, whose `toString` supplies the text; the built-in
 * may sit under another of the five names). So there is no receiver through which a lowered
 * call reaches a built-in unbounded. It then answers an object whose `m` is the bounded form.
 *
 * (The method's name is passed because the function cannot be found without it. The design
 * this implements had `__sr(RECV)` wrap strings only; that left `Object(v).normalize()` and a
 * built-in assigned onto an array, `o[k] = ''[k]`, calling the engine directly.)
 *
 * A string that cannot make the call slow is also handed back as it is, so the common call
 * allocates nothing: for the searches a haystack of at most 64 characters (no needle can cost
 * more than 64 x 64 against it), for `normalize` a string with no run over the limit.
 *
 * ONE implementation, as source text, for both compilers: `compilePredicate` puts it in the
 * function it builds, and `emitVerifiedPredicate` inlines it, because emitted output stands
 * alone (the pattern of `src/unwrap-boxed.ts`). It is held to JavaScript's own results by
 * `predicate-strings.test.ts`, a differential over generated receivers and arguments.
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
 */
import * as acorn from 'acorn'
import * as walk from 'acorn-walk'
import {
  COMPAT_NONSTARTERS,
  LOCALE_COMPARE_MAX,
  MARK_RUN_MAX,
  NATIVE_NEEDLE_MAX,
} from '../vm/string-methods'

/** The five methods, in the order the helper indexes them. */
export const GUARDED_STRING_METHODS = [
  'includes',
  'indexOf',
  'lastIndexOf',
  'normalize',
  'localeCompare',
] as const

const GUARDED: ReadonlySet<string> = new Set(GUARDED_STRING_METHODS)

/** Is `name` one of the methods whose calls are lowered? */
export const isGuardedStringMethod = (name: string): boolean =>
  GUARDED.has(name)

/** The name the lowered calls use. Reserved: a predicate may not declare or mention it. */
export const STRING_GUARD = '__sr'

/**
 * What a refusal throws: a `RangeError` whose message starts with this. It is the emitted
 * guard's own out-of-fuel signal, on purpose: an input a predicate may not spend the time on
 * is the same answer as one it ran out of fuel on. The emitted guard answers `false` for it;
 * `compilePredicate` rethrows it as `PredicateFuelExhausted`.
 */
export const PREDICATE_REFUSAL = 'tjs:predicate-fuel'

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
const WRAPPER_PARAMS = ['p,f', 'p,f', 'p,f', 'f', 't,l,o'] as const

/**
 * The guard, as one statement of JavaScript declaring `__sr`.
 *
 * - `no` refuses. `run` finds a run of marks one past the limit (the host's `\p{M}` plus the
 *   compatibility non-starters, the class `src/vm/string-reorder.test.ts` holds to the host),
 *   counted in code points. It looks for a run only where one BEGINS, at the start of the text
 *   or after a character that is not a mark, so it reads each character about twice whatever
 *   the text holds: 4 ns a character on Bun and 27 on Node at worst, the same at one and at
 *   two million characters. (A bare `[marks]{31}` starts over at every mark of a run one short
 *   of the limit: 26 and 195 ns.)
 * - `at` is ToIntegerOrInfinity clamped to the string, as the built-ins read a position
 *   (`d` is what NaN and a missing position mean: 0 forwards, the end backwards).
 * - `kmp` is the search for a long needle: forwards from `i`, or backwards from `i` with the
 *   needle reversed (by code unit). Linear in both strings, whatever they hold.
 * - `g` holds the five bounded methods, `nat` the five built-ins in the same order.
 * - `wrap` builds the object a string receiver gets (one method, the one being called), and
 *   the last line builds the one a non-string receiver gets.
 *
 * A needle that is not a string is measured as the text it converts to, converted as the
 * built-in would: `hay.includes(['aaa…'])` searches for the array's text. For `includes` the
 * built-in is first asked on an empty string, so that it, and not this text, refuses a regex;
 * that converts the argument a second time, which only an argument whose conversion has an
 * effect could tell. No method takes more than three arguments, so none is passed by rest.
 */
export const STRING_GUARD_SOURCE =
  `const ${STRING_GUARD}=(()=>{` +
  `const no=(w)=>{throw new RangeError('${PREDICATE_REFUSAL}: '+w)};` +
  `const run=/(?:^|[^${MARK_CLASS}])[${MARK_CLASS}]{${MARK_RUN_MAX + 1}}/u;` +
  `const at=(x,n,d)=>(x=+x,x!==x?d:x<0?0:x>n?n:x-x%1);` +
  `const kmp=(s,p,i,b)=>{` +
  `const n=s.length,k=p.length,f=[0];` +
  `if(k>n)return -1;` +
  `const q=b===true?p.split('').reverse().join(''):p;` +
  `for(let a=1,j=0;a<k;a++){const x=q.charCodeAt(a);while(j>0&&x!==q.charCodeAt(j))j=f[j-1];if(x===q.charCodeAt(j))j++;f[a]=j}` +
  `if(b===true){if(i>n-k)i=n-k;` +
  `for(let a=i+k-1,j=0;a>=0;a--){const x=s.charCodeAt(a);while(j>0&&x!==q.charCodeAt(j))j=f[j-1];if(x===q.charCodeAt(j))j++;if(j===k)return a}` +
  `return -1}` +
  `for(let a=i,j=0;a<n;a++){if(n-a<k-j)return -1;const x=s.charCodeAt(a);while(j>0&&x!==q.charCodeAt(j))j=f[j-1];if(x===q.charCodeAt(j))j++;if(j===k)return a-k+1}` +
  `return -1};` +
  `const g=[` +
  `(s,p,f)=>{if(typeof p!=='string'){''.includes(p);p=\`\${p}\`}return p.length>${NATIVE_NEEDLE_MAX}?kmp(s,p,at(f,s.length,0),false)!==-1:s.includes(p,f)},` +
  `(s,p,f)=>{if(typeof p!=='string')p=\`\${p}\`;return p.length>${NATIVE_NEEDLE_MAX}?kmp(s,p,at(f,s.length,0),false):s.indexOf(p,f)},` +
  `(s,p,f)=>{if(typeof p!=='string')p=\`\${p}\`;return p.length>${NATIVE_NEEDLE_MAX}?kmp(s,p,at(f,s.length,s.length),true):s.lastIndexOf(p,f)},` +
  `(s,f)=>run.test(s)===true?no('normalize takes at most ${MARK_RUN_MAX} combining marks in a row'):s.normalize(f),` +
  `(s,t,l,o)=>{if(typeof t!=='string')t=\`\${t}\`;` +
  `if(s.length>${LOCALE_COMPARE_MAX}||t.length>${LOCALE_COMPARE_MAX})no('localeCompare takes strings of at most ${LOCALE_COMPARE_MAX} characters');` +
  `if(run.test(s)===true||run.test(t)===true)no('localeCompare takes at most ${MARK_RUN_MAX} combining marks in a row');` +
  `return s.localeCompare(t,l,o)}];` +
  `const names=[${GUARDED_STRING_METHODS.map((m) => `'${m}'`).join(',')}];` +
  `const nat=[${GUARDED_STRING_METHODS.map((m) => `''.${m}`).join(',')}];` +
  `const wrap=[${GUARDED_STRING_METHODS.map(
    (m, i) =>
      `(v)=>({${m}:(${WRAPPER_PARAMS[i]})=>g[${i}](v,${WRAPPER_PARAMS[i]})})`
  ).join(',')}];` +
  `return (v,m)=>{` +
  `if(typeof v==='string'){` +
  `const i=names.indexOf(m);` +
  `if(i<3){if(v.length<=${NATIVE_NEEDLE_MAX})return v}` +
  `else if(i===3){if(v.length<=${MARK_RUN_MAX})return v;if(run.test(v)!==true)return v}` +
  `return wrap[i](v)}` +
  `if(v===null||v===undefined)return v;` +
  `const i=nat.indexOf(v[m]);` +
  `return i<0?v:{[m]:(a,b,c)=>g[i](\`\${v}\`,a,b,c)}}` +
  `})();`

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
 * and `` RECV.includes`…` ``, or null. Two receivers are left alone, because the call is an
 * array's own method and nothing can have put another on it: an array LITERAL
 * (`['a', 'b'].includes(x)`), and a name in `arrays`, which the verifier has shown holds an
 * array wherever the source mentions it (a keyword table declared beside the predicates).
 */
function loweredReceiver(
  callee: any,
  arrays: ReadonlySet<string>
): { recv: any; method: string } | null {
  if (callee?.type !== 'MemberExpression' || callee.computed) return null
  const method = callee.property?.name
  if (typeof method !== 'string' || !GUARDED.has(method)) return null
  const recv = callee.object
  if (recv.type === 'ArrayExpression') return null
  if (recv.type === 'Identifier' && arrays.has(recv.name)) return null
  return { recv, method }
}

/**
 * Lower every call of a guarded method in `source` to its receiver-wrapped form (see the top
 * of this file). Edits are by offset, as `injectFuel` makes them. `count` is how many calls
 * were lowered: with none, the output needs no guard.
 */
export function lowerStringCalls(
  source: string,
  arrays: ReadonlySet<string> = new Set()
): {
  source: string
  count: number
} {
  const ast = acorn.parse(source, { ecmaVersion: 'latest' }) as any
  // [offset, text, rank]: at one offset the outer receiver's opening comes first, which is the
  // one that ends last (`s.normalize().includes(x)`: both receivers begin at `s`).
  const edits: Array<[number, string, number]> = []
  let count = 0
  const lower = (callee: any) => {
    const found = loweredReceiver(callee, arrays)
    if (!found) return
    const { recv, method } = found
    // `(a, b).includes(x)`: a sequence would read as two arguments
    const seq = recv.type === 'SequenceExpression'
    edits.push([recv.start, `${STRING_GUARD}(${seq ? '(' : ''}`, -recv.end])
    edits.push([recv.end, `${seq ? ')' : ''},'${method}')`, 0])
    count++
  }
  walk.simple(ast, {
    CallExpression: (n: any) => lower(n.callee),
    TaggedTemplateExpression: (n: any) => lower(n.tag),
  })
  if (!count) return { source, count }
  edits.sort((a, b) => a[0] - b[0] || a[2] - b[2])
  let out = ''
  let from = 0
  for (const [at, text] of edits) {
    out += source.slice(from, at) + text
    from = at
  }
  return { source: out + source.slice(from), count }
}
