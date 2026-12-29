<!--{"parent": "the-tjs-language.md", "order": 8.5, "book": ["default"]}-->
<!-- TODO review -->

# The `$predicate` Source Format

`$predicate` is a JSON Schema keyword for the checks JSON Schema cannot express: a grammar
for a string, a rule that relates two fields, a recursive shape. Its value is the source code
of a function, as a string, so the check travels with the schema. A validator that does not
know the keyword ignores it and checks only the structure. A validator that does know it runs
the function.

This page specifies that string. It is the canonical format: tosijs-schema treats the source
as opaque and leaves its format to whichever evaluator is registered, and tjs-lang's
`createPredicateEvaluator` is that evaluator. The page covers what a source looks like, what
the body may do, how regular expressions and eight string methods run, what a host must do
before a source runs, and what every API does when it cannot run one. Every example on this
page is run by `src/lang/predicate-source-format.test.ts`; the `// →` comments are the results
it checks.

## Summary

A `$predicate` is JavaScript source in one of two forms:

- **A single arrow function**, which is the entry: `(cart) => cart.length >= 3`.
- **A cluster** of function declarations, optionally with constant declarations beside them.
  The **last** function declared is the entry. The others are helpers it can call by name.

The entry is called with one argument, the value at the schema node, and accepts the value by
returning `true`. The body must be pure and synchronous: its answer depends only on its
argument and the source's constants, it has no effects, and it always finishes. A host runs a
source only after registering it as trusted.

## The grammar

The source is parsed as an ECMAScript **script** (the latest edition), not a module, so it
cannot contain `import` or `export`.

```text
source   :=  arrow  |  cluster
arrow    :=  ArrowFunction  ';'*                  -- the whole source; the arrow is the entry
cluster  :=  ( FunctionDeclaration
             | VariableDeclaration
             | ';' )*                              -- at least one FunctionDeclaration
entry    :=  the arrow  |  the LAST FunctionDeclaration of the cluster
```

Comments may appear anywhere.

**The arrow form.** The source is exactly one arrow function, with an expression body or a
block body. It cannot be `async`. When it is compiled, the arrow is bound to the name
`$predicate` (or `$predicate1`, `$predicate2`, … if the source already uses that name), and
that name is the `entry` that `verifyPredicate` reports and that appears in diagnostics. The
arrow cannot call itself, because it has no name it can see. Write a cluster when you need
recursion or helpers.

**The cluster form.** Three kinds of statement may appear at the top level:

- **Function declarations** are the predicates. They cannot be `async` or generators. Any of
  them may call any other by name, including itself. The last one declared is the entry, even
  if an earlier one is called more.
- **Variable declarations** (`var`, `let` or `const`) hold constant data the functions read,
  such as a keyword table. Their initializers are verified like a function body. A binding
  that is assigned anywhere in the source cannot be read by a predicate, whatever keyword
  declared it.
- **Empty statements** (stray semicolons).

Anything else at the top level is refused, because it would run when the source is
compiled, and nothing would have checked it: an expression statement, an `if`, a `class`, and
also an arrow written after the functions. The last of these deserves a note: an arrow after
helper functions is not the entry, and before 0.14.1 it was silently ignored while the last
helper became the entry. It is now refused with a message that says to declare the entry as
`function name(value) { … }`.

**The entry.** Called as `entry(value)`. Declare one parameter. A second parameter receives
`undefined`, and a default value applies as usual. Return `true` to accept. What a non-boolean
return does depends on the API (see [Failing closed](#failing-closed-api-by-api)), so return a
real boolean.

## What the body may do

Ordinary expression code is allowed: operators, local `const`/`let`/`var`, destructuring,
default and rest parameters, template literals, optional chaining (`?.`, `??`), `if`/`else`,
`switch`, `try`/`catch`/`finally` (the error itself cannot be read: the name in `catch (e)` is
not one the body may use), `throw` (of a value; `new Error` is refused because `new` is), nested
arrow and function expressions, and recursion. A predicate may rebind variables it declared
itself, such as a local counter, and write properties of an object or array literal it created
(`const o = {}; o.k = v`), but no other object.

**Names.** Every name a predicate uses is one it declares (a parameter, a local, a function or
constant of the source), a name the host vouches for (`knownPredicates`, and `constants`, below),
or a pure built-in: `undefined`, `NaN`, `Infinity`, the pure globals and namespaces listed under
**Calls**, and the standard constructors on the right of `instanceof` (`v instanceof Map`). Any
other name is refused, whether it is called, read or passed (0.14.2; before, a name was checked
only against the effectful list, so `[['x']].map(Bun.spawnSync)` verified). `Math` and `JSON`
are used only as `Math.max(…)`, `JSON.parse(…)`; `Object`, `Array`, `String`, `Number` and
`Boolean` may also be passed as the callback of a pure method (`[v].map(String)`), but not held
as a value, which would hand over their statics through a name the checks do not follow.

**`constants`** is a `Set` of names, for a compiler that places the verified output beside the
bindings those names refer to. It is how a TJS `Type` predicate reads a module constant: a TJS
predicate is verified on its own, so to the verifier the module's bindings are names it did not
declare. TJS vouches for a top-level `const`, declared once, holding a flat JSON literal (strings,
numbers, booleans, `null`, or a flat array or object of them; not a call such as
`Object.freeze([…])`, not a regex, nothing nested), and only for a `Type` or `Generic` declared at
the top level, where the name cannot mean another binding. The verified guard reads its OWN copy
of that literal, bound around it, not the module's binding, so nothing the module (or a module
that imports the constant) does to it changes what the predicate reads (0.14.2). So that the copy
does not silently differ from what the author sees, a constant the module visibly changes or hands
on (an alias, an argument) is not vouched for, and the warning names the line; reads such as
`NAMES.x`, `NAMES[k]`, `k in NAMES`, `for (… of NAMES)` and `[...NAMES]` keep the vouch. A
`$predicate` source has no such binding to read: it declares its constants itself
(`const LIMIT = 5`), and `compilePredicate` refuses `constants`, because its output runs in its
own scope, where a vouched name would read a host global. `constantArrays` names the constants
that are bound to array literals, so that `NAMES.includes(x)` is emitted as the array's own
call (see [Built-ins with a bound](#built-ins-with-a-bound)).

These are refused, with a diagnostic naming the line and column:

| Refused | Why | Write instead |
| --- | --- | --- |
| `for`, `for…in`, `for…of`, `while`, `do…while` | fuel is charged per function call, so a loop would be unbounded work | recursion, or `every` / `some` / `map` / `filter` / `reduce` with a callback |
| `async` functions, `await`, generators, `yield` | the result must be a boolean now, not a Promise or an iterator | |
| `new`, and classes | construction is not a pure operation, and a class body runs code (static blocks, field initializers) | a literal, or a pure global such as `Array(n)` |
| `this`, `arguments`, `new.target`, `super` | they read the calling context: an arrow sees the `this` and `arguments` of the code that compiled it | name your parameters |
| `import()`, `with`, `debugger` | `import()` loads a module and runs it; `with` makes every name dynamic, so nothing inside can be checked | |
| assigning to, `++`/`--` on, or `delete` of anything not declared inside the predicate (a global, a module binding, a property of either, or a property of a call's result), including through destructuring (`[count] = [1]`) | a side effect | a local copy |
| writing a property of anything but an object or array literal the predicate created: its argument (`v.seen = true`), a local holding an outside object (`const p = Object.getPrototypeOf({}); p.x = 1`), a local that was rebound, or a property of a property (`o.t.x = 1`) | it changes the caller's value, a constant, or a host object | `const o = { ...v }; o.seen = true` |
| writing an ARRAY the predicate created by a computed index (`a[i] = x`, `a[i]++`), setting its `length`, or `Object.assign` onto an array literal | an array is as long as its highest index, so a number in the value decides how long it is, and every built-in that reads it walks that length (a 33-byte value held a predicate for 11.8 s) | build the array from what goes in it: `map`, `concat`, a spread (`[...a, x]`); or use an object when the keys come from the value (`const o = {}; o[key] = x`). A write at a literal index (`a[0] = x`) is fine |
| a name the source does not declare that is not a pure built-in (`Bun`, `Reflect`, `Deno`, `RegExp`, a host's own globals) | it reaches whatever the host put there | declare it in the source (`const LIMIT = 5`) |
| `Math.random`, or an `Object` static that changes its argument, used as a value (`[0].map(Math.random)`, `[T].map(Object.freeze)`, `const { assign } = Object`), and a namespace member chosen at run time (`Object[k]`) | the method it is passed to calls it all the same | call it directly, where the call rules apply |
| a `thisArg` (`[1].map(f, x)`, `Array.from(xs, f, x)`) | a predicate has no `this`, and a builtin passed as the callback can read it: `[1].map(Array.of, C)` constructs `new C(1)` | |
| reading a module binding that is assigned anywhere in the source | the answer would depend on when it is asked | a `const` that nothing writes |
| reading `constructor`, `__proto__` or `prototype`, by `.`, by `['…']` or by destructuring | they reach the host's constructors: `[].constructor.constructor` is `Function` | `Array.isArray`, `typeof`, `Object.getPrototypeOf(v) === Object.getPrototypeOf({})` |
| naming an effectful global or atom (the list below) as a value, not only calling it: `[v].map(eval)`, `globalThis.x` | the value is the effect, wherever it is passed | (`Date` and `Function` are allowed on the right of `instanceof`: `v instanceof Date`) |
| a call outside the lists below, including a tagged template whose tag is not on them | it could do anything | |
| `includes`, `indexOf`, `lastIndexOf`, `split`, `replace`, `replaceAll`, `normalize`, `localeCompare`, `repeat`, `padStart`, `padEnd` or `join` called without `?.` on a receiver that an earlier `?.` can skip (`a?.b.split(',')`) | these are compiled onto bounded forms, and the compiled call cannot keep that short-circuit (see [Built-ins with a bound](#built-ins-with-a-bound)) | `a?.b?.split(',')` |
| `String.raw` called as a function or passed as a value (`String.raw({ raw: v })`) | it reads a `raw` list of whatever `length` the value claims, so it builds from a number | the tag: `` String.raw`…` `` |
| `JSON.stringify` with a third argument, or with a spread | an indent grows the text with the square of how deep the value nests: 4,000 nested arrays, 8 KB of JSON, came out as 160 MB | `JSON.stringify(v)`, `JSON.stringify(v, replacer)` |
| `Array.fromAsync`, called or passed | it answers a Promise at once and does its work afterwards, a step per microtask, where no fuel counts it | `Array.from` |
| the names `__fuel`, `__watch`, `__rx`, `__sr` and `__pay` | the compiled form uses them for its meter, its note that the predicate was stopped, its regex engine, its bounded built-ins and what those spend fuel through | |
| any other syntax | the verifier lists every kind of syntax node as analyzed or refused, and refuses one it does not know rather than certifying it unread | |

**Calls.** A call is allowed when its callee is one of these. A tagged template,
`` tag`…` ``, calls `tag` with the template's strings array, so its tag follows the same rules:
`` String.raw`…` `` is allowed, `` Math.random`` `` is not.

- A function declared in the same source, or a name the host passes in `knownPredicates`.
- A pure global: `parseInt`, `parseFloat`, `isNaN`, `isFinite`, `encodeURIComponent`,
  `decodeURIComponent`, `String`, `Number`, `Boolean`, `Array`, `Object`. Also `Eq`, `NotEq`,
  `Is`, `IsNot` and `TypeOf`, which TJS writes for `==`, `!=` and `typeof` when a predicate
  comes from a `.tjs` file.
- A static method of `Math`, `JSON`, `Object`, `Array`, `String` or `Number`, except
  `Math.random`, `Array.fromAsync`, `String.raw` other than as a tag, a third argument to
  `JSON.stringify`, and the ones that change an argument: `Object.assign` (allowed onto an object
  literal, as in `Object.assign({}, v)`), `Object.defineProperty`,
  `Object.defineProperties`, `Object.setPrototypeOf`, `Object.freeze`, `Object.seal` and
  `Object.preventExtensions`.
- A method called by one of these names, whatever the receiver. Strings: `startsWith`,
  `endsWith`, `includes`, `indexOf`, `lastIndexOf`, `slice`, `substring`, `substr`,
  `toLowerCase`, `toUpperCase`, `trim`, `trimStart`, `trimEnd`, `split`, `replace`,
  `replaceAll`, `match`, `matchAll`, `charAt`, `charCodeAt`, `codePointAt`, `padStart`,
  `padEnd`, `repeat`, `concat`, `at`, `normalize`, `search`, `localeCompare`. Arrays: `every`,
  `some`, `map`, `filter`, `reduce`, `reduceRight`, `find`, `findIndex`, `findLast`,
  `findLastIndex`, `flat`, `flatMap`, `join`, `keys`, `entries`, `values`, `forEach`. Regular
  expressions: `test`, `exec`. Any value: `toFixed`, `toPrecision`, `toString`, `valueOf`,
  `hasOwnProperty`. Twelve of these run in a bounded form, as do `Array(n)` and
  `Array.from`: `includes`, `indexOf`, `lastIndexOf`, `split`, `replace`, `replaceAll`,
  `normalize`, `localeCompare`, `repeat`, `padStart`, `padEnd` and `join`
  (see [Built-ins with a bound](#built-ins-with-a-bound)).

Everything else is refused: effectful globals (`fetch`, `XMLHttpRequest`, `WebSocket`, `Date`,
`console`, `setTimeout`, `setInterval`, `requestAnimationFrame`, `queueMicrotask`,
`localStorage`, `sessionStorage`, `indexedDB`, `document`, `window`, `globalThis`, `self`,
`process`, `require`, `eval`, `Function`, `crypto`, `performance`, `navigator`), any name the
host marks effectful (`effectfulFromAtoms` adds every VM atom tagged `effects: 'io'`; the
built-in list is always included), `import()`, unknown names, mutating methods such as `push`,
and call shapes the verifier does not analyze: a computed callee (`obj[name]()`), a call of a
call (`f()()`), or `(0, f)()`. An effectful name is refused wherever it appears as a value, not
only when it is called, unless the source declares that name itself (a parameter called
`document` is the caller's document, not the global).

The checks work on names and syntax, not on values. Every name is declared or listed, and every
write lands on an object the predicate created, so a predicate reaches no NAME the host did not
put in its source or hand it (0.14.2). That is not the same as reaching nothing: property reads
other than `constructor`, `__proto__` and `prototype` are not checked. A function the VALUE
carries can be passed to a pure method as a callback and called (JSON data carries none), and a
key built at run time reaches what `constructor` names:
`const k = ['constr', 'uctor'].join(''); ({})[k][k]` verifies, and is `Function`. That is
enough to catch an author's mistakes, and it is not enough to contain an author who is trying to
get out, which is why only registered sources run (see [Trust](#trust)).
`src/lang/predicate-source-format.test.ts` pins that route as documented and not refused, so it
fails, and this paragraph has to change, the day it is closed.

## Regular expressions

A regex literal in a predicate runs on tjs-lang's own regex engine (the one the AJS VM uses),
never on the host's. Its work is linear in the size of the input times the size of the
pattern, and every step is charged to the predicate's fuel, so a pathological input either
gets an answer or runs out of fuel. It cannot hang. `/^(a+)+$/` against five thousand `a`s and
a `!` answers `false` in milliseconds.

- **Flags**: `g`, `i`, `m`, `s`, `u` and `y`. The `d` and `v` flags are refused.
- **Refused at verification**: backreferences (`\1`), lookahead and lookbehind (`(?=`,
  `(?!`, `(?<=`, `(?<!`), and Unicode property escapes (`\p{…}`). Named groups are fine.
- **`match`, `matchAll` and `search`** compile their argument as a pattern, so the argument
  must be a regex literal, a string literal (compiled on the same engine), or a `const`
  declared once in the source as a regex literal. Any other argument could be a string that
  the host's engine would compile, so it is refused. (`replace`, `replaceAll` and `split`
  treat a string argument as plain text, so they take any argument.)
- `RegExp(…)` and `new RegExp(…)` are refused: `RegExp` is not a pure global, and `new` is
  refused anyway.

One exception: a `Type` predicate that TJS compiles into standalone output
(`emitVerifiedPredicate`) cannot carry the engine with it, so a regex literal there is not
certified. See [Predicate Types](/predicate-types/).

## Built-ins with a bound

Fuel is charged per function call, so every built-in a predicate calls has to cost, in time
and in what it builds, in proportion to what it was handed. As the engines ship them, these do
not:

- `normalize` and `localeCompare` hand text to the engine's Unicode library, whose work is
  not in proportion to it. 40,000 acute accents and 40,000 graves-below took nine seconds to
  normalize. So did text with no run of accents at all: 100,000 of U+16D67, a letter, took
  3.5 seconds. `localeCompare` also takes a list of locales and an options object: a list
  `{ length: 100000000 }` is a loop of that many steps, from 21 bytes of JSON.
- `includes`, `indexOf`, `lastIndexOf`, and `split`, `replace` and `replaceAll` with a string
  pattern, can take the length of the haystack times the length of the needle.
- `repeat`, `padStart`, `padEnd`, an array's `join`, `replace` and `replaceAll` BUILD, and
  what they build is a product: a string times a number, a list times a separator, a count of
  matches times a replacement. `(v) => v.s.repeat(v.n).length > 0` built 268 million
  characters from a 37-byte value, for one unit of fuel. `Array(n)` and
  `Array.from({ length: n })` build from a number alone.

So a predicate does not call these as the engine ships them. Each is bounded in one of three
ways, and none of the three is a guess about what a library does with a text.

**A length limit, and the worst case paid for.** `normalize` and `localeCompare` take at most
1,024 characters, and pay before they run what the slowest text of that length was measured
to cost:

- **`normalize`**: text over 1,024 characters is refused, unless it is all ASCII. Other text
  costs 0.04 units of fuel times the SQUARE of its length, and 0.45 a character: 42,404 units
  at the limit. What the text holds changes nothing, with one exception that is a fact about
  Unicode and not about a library: text that is all ASCII is its own normal form in every
  form, so it is answered without the library, at any length, for nothing.
- **`localeCompare`**: refused when either string is longer than 1,024 characters, or has
  more than 30 combining marks in a row (the host's `\p{M}` and the two halfwidth sound marks,
  U+FF9E and U+FF9F). It costs 6.05 units for each character of the two strings together,
  or 0.45 when both are ASCII. A locale is a tag of at most 64 characters or a real array of
  at most eight of them, and costs 40 units and 8 a character; any other object with a
  `length` is refused. An options object costs 64 units, and its `usage`, `localeMatcher`,
  `collation`, `caseFirst` and `sensitivity` are at most 64 characters each. Compare long
  strings with `<` and `===`.

**Its own search.** For `includes`, `indexOf`, `lastIndexOf`, `split`, `replace` and
`replaceAll`, a needle longer than 64 characters is found by tjs-lang's own search
(Knuth-Morris-Pratt), which takes time in proportion to the two strings whatever they hold.
The answer is the same. An argument that is not a string is measured as the text JavaScript
converts it to. A regex is still the regex engine's business
([Regular expressions](#regular-expressions)).

**Fuel for what is built.** Whatever builds pays for the size of its result before any of it
is built: a unit of fuel for every 32 characters, or every 8 array slots (64 bytes). The
default budget of 1,000,000 units builds 32 million characters, 64 MB. A predicate whose fuel
cannot pay stops as one that has run out of fuel does.

- **`repeat`, `padStart`, `padEnd`**: the length of the result.
- **`join`**: 0.05 units for each slot of the list, and the length of the result. A number
  among the elements is counted at its longest, 25 characters.
- **`replace`, `replaceAll`** with a string pattern: the length of the result, worked out
  exactly from where the matches are and what the replacement says, and 0.05 units for each
  piece of the replacement at each match. A replacement FUNCTION is called for every match
  first, and what its answers add up to is paid for before they are joined. With a regex, the
  regex engine charges what it builds at the same rate.
- **`Array(n)`**, and **`Array.from`** of something with a `length` and no iterator: 8 bytes
  a slot. `Array.from` of a string, an array or any other iterable costs what it holds, and a
  mapping function is a call for each element.

A refusal counts exactly as running out of fuel does: the value is not valid.
`compilePredicate` throws `PredicateFuelExhausted`, whose `refused` property says which limit
it was (it is undefined when fuel ran out); the evaluator answers `false`;
`compilePredicateSchema` reports a validation error; an emitted guard returns `false`. The
refusal is raised inside the predicate, so a predicate's own `try`/`catch` around the call
sees it, and can answer. A schema does not take that answer (0.14.8): a predicate that was
stopped has [not judged the value](#no-answer-is-not-no). Catching "out of fuel" does not buy
more: the budget stays spent, and the next function entry stops the predicate.

These are bounded wherever a predicate CALLS them: on a string, on a String object
(`Object(s)`), on an array, a typed array or a list with only a `length`, and on any object
they were copied onto. An array's own `includes`, `indexOf` and `lastIndexOf`, and a method of
your own that has one of these names, are called as written. A predicate carries the bounded
forms of the calls it makes; one of these built-ins reached through an object under ANOTHER
method's name, in a predicate that never calls that one by its own name, is refused rather
than run.

One call shape is refused at verification, because the compiled call cannot keep its meaning:
one of the twelve methods called without `?.` on a receiver that an earlier `?.` can skip, as
in `a?.b.split(',')`. Make the last link optional too: `a?.b?.split(',')`. A receiver with no
earlier `?.` (`s?.split(',')`), and a parenthesised one (`(a?.b).split(',')`), compile
exactly as written.

```js
import { compilePredicate, compilePredicateSchema, trustPredicate, verifyPredicate } from 'tjs-lang/lang'

const { has, parts, isNFC, spaced, padded, listed } = compilePredicate(`
function has(v) { return v.text.includes(v.word) }
function parts(v) { return v.text.split(v.word).length }
function isNFC(s) { return s.normalize('NFC') === s }
function spaced(v) { return v.text.replaceAll(v.word, v.by).length }
function padded(v) { return v.text.padStart(v.width, v.fill).length }
function listed(v) { return v.items.join(v.between).length }
`, ['has', 'parts', 'isNFC', 'spaced', 'padded', 'listed'])

// A needle over 64 characters is found by tjs-lang's search, with JavaScript's answer.
const word = 'ab'.repeat(40) + 'c'
has({ text: 'x' + word + 'y', word }) // → true
has({ text: 'x' + word.slice(1), word }) // → false
has({ text: ['a', 'b'], word: 'b' }) // → true
parts({ text: word + '-' + word + '-', word }) // → 3

// normalize: 1,024 characters of text that is not ASCII, and ASCII of any length.
const accented = (n) => ('e' + String.fromCharCode(0x301)).repeat(n / 2)
isNFC(accented(1024)) // → false
isNFC(accented(1024).normalize('NFC')) // → true
isNFC('plain text, '.repeat(100000)) // → true
let refused = ''
try { isNFC(accented(1026)) } catch (e) { refused = e.name + ': ' + e.refused }
refused // → 'PredicateFuelExhausted: normalize takes text of at most 1024 characters, unless it is all ASCII'

// What builds, builds what JavaScript builds, and pays for it first.
spaced({ text: 'a,b,c', word: ',', by: ' , ' }) // → 9
spaced({ text: 'aaa', word: 'a', by: "[$&|$']" }) // → 15
padded({ text: '7', width: 3, fill: '0' }) // → 3
listed({ items: ['a', 'b', 'c'], between: ', ' }) // → 7
const outOfFuel = (f) => { try { return f() } catch (e) { return e.message } }
outOfFuel(() => padded({ text: '7', width: 1e9, fill: '0' })) // → 'predicate exceeded its fuel budget (1000000)'
outOfFuel(() => spaced({ text: 'a'.repeat(10000), word: 'a', by: "$'" })) // → 'predicate exceeded its fuel budget (1000000)'
outOfFuel(() => listed({ items: Array(20000).fill('a'), between: 'x'.repeat(20000) })) // → 'predicate exceeded its fuel budget (1000000)'

// In a schema the value is invalid, and the error says why.
const Text = { type: 'string', $predicate: trustPredicate("(s) => s.normalize('NFC') === s") }
compilePredicateSchema(Text)(accented(1026)).errors[0].message // → 'failed predicate at / (it refused the value: normalize takes text of at most 1024 characters, unless it is all ASCII)'
const Wide = { $predicate: trustPredicate('(v) => v.s.repeat(v.n).length > 0') }
compilePredicateSchema(Wide, { fuel: 10 })({ s: 'ab', n: 3 }).valid // → true
compilePredicateSchema(Wide, { fuel: 10 })({ s: 'a', n: 268435456 }).errors[0].message // → 'failed predicate at / (it ran out of fuel)'

// The one refused call shape, and the spelling that compiles.
verifyPredicate('(v) => v.user?.name.split(" ").length === 2').safe // → false
verifyPredicate('(v) => v.user?.name?.split(" ").length === 2').safe // → true
```

The limits are on what goes in and what comes out, not on a model of the library: nothing
here estimates what the engine's Unicode library does with a text, it only declines to hand
it a long one, and charges for the worst a short one was measured to cost (every code point
the host has, in six arrangements, on Bun and on Node; the test suite measures it again on
every run).

**What a bound does not cover.** These hold for every built-in:

- What is bounded is a CALL the predicate writes. A built-in read as a value and handed to
  the engine to call (as an object's `valueOf` or `toJSON`, as `JSON.parse`'s reviver, or as
  the callback of `reduce`) is called by the engine as it is. That is the limit described
  under [What the body may do](#what-the-body-may-do): the checks catch an author's mistakes,
  and no author installs `''.normalize` as a `valueOf` by mistake.
- Every other built-in costs what it is handed, each time it is called. A predicate that
  calls `v.text.includes(x)` once for each of ten thousand items reads `v.text` ten thousand
  times, for ten thousand units of fuel. Fuel bounds a predicate to a multiple of the size of
  what it holds, not to a time: give a predicate that loops a budget to match the values you
  expect.
- What is charged by size is what a built-in builds. `s + s`, `xs.concat(xs)` and
  `[...xs, ...xs]` build the sum of what they are handed and cost nothing, so a predicate
  that hands the result back to itself in a recursion doubles it at every call, a unit of
  fuel a time: 25 calls made a gigabyte from a 17-byte value. That takes a predicate written
  to grow what it holds. Do not write one over a count that comes from the value.
- A value is taken to be a tree, as JSON is. A value in which one object is reachable by
  many paths is walked once for each path by `flat`, `join`, `toString` and
  `JSON.stringify`, and an array whose `length` is larger than what it holds (a sparse array)
  is walked to its length. JSON cannot write one, and a predicate cannot make one from a
  number in the value: `Array(n)` pays for its length, and a write by a computed index, a
  write to `length` and `Object.assign` onto an array are refused when it is verified.
## Fuel

Each top-level call gets a fresh budget, 1,000,000 by default (the `fuel` option on every
API). Fuel pays for three things:

- every function entry, callbacks included: one unit;
- the regex engine's work: 0.01 a step of its meter, which is 0.1 for an instruction it runs;
- what a [bounded built-in](#built-ins-with-a-bound) builds, at a unit for every 32
  characters or 8 array slots, and what `normalize` and `localeCompare` cost at their worst.

A unit is held to about 200 nanoseconds of work wherever fuel is charged by amount (a function
entry is far less), so a predicate that spends the default budget on such work ends within a
fraction of a second. A call that runs out throws `PredicateFuelExhausted` from the direct
APIs and counts as a refusal in the evaluator; a stack overflow counts the same way, and so
does a [built-in refusing a value](#built-ins-with-a-bound).

## Trust

A verified predicate is compiled to native JavaScript, and a check of the source's syntax
cannot make native JavaScript safe against an author who is trying to escape. So the
`$predicate` paths run a source only if the host trusts it:

- `createPredicateEvaluator()`, and so tosijs-schema's `validate` once `tjs-lang/schema` has
  installed it (importing `tjs-lang/schema` installs it);
- `compilePredicateSchema` and `validatePredicateSchema`.

There are two ways to trust a source:

- **`trustPredicate(source)`** registers that exact string: whitespace and comments count. It
  returns the string, so a schema can register and use it in one expression:
  `{ $predicate: trustPredicate('(n) => n % 2 === 0') }`. The registry is global and shared by
  every tjs-lang bundle on the page (`tjs-lang/css` registers its own sources when imported),
  and it is exported from both `tjs-lang/lang` and `tjs-lang/schema`.
- **`trustAllPredicates: true`**, an option of `createPredicateEvaluator`,
  `compilePredicateSchema` and `validatePredicateSchema`, trusts every source. Use it only
  when no source that evaluator sees can come from data.

Never call `trustPredicate` on a source that arrived as data: in a request, a file, a database
row, or the schema you are about to validate with. Trust what your own code contains.

The direct APIs, `verifyPredicate`, `compilePredicate`, `emitVerifiedPredicate`, `suggest` and
`canonicalizePredicate`, do not consult the registry. They are for source you wrote.

## Failing closed, API by API

| API | source not trusted | source not verifiable | throws or runs out of fuel on a value | returns a non-boolean |
| --- | --- | --- | --- | --- |
| `createPredicateEvaluator()`, and tosijs-schema's `validate` through it | `false`, reported once; [not judged](#no-answer-is-not-no) | the same | `false`; not judged | `false`: only `true` passes. A truthy value that is not `true` is not judged |
| `compilePredicateSchema`, `validatePredicateSchema` | throws when the schema is compiled | throws when the schema is compiled | a validation error at that path, saying it ran out of fuel or threw; the validator call does not throw | a validation error: only `true` passes |
| `compilePredicate` | not checked | throws | throws | returned unchanged |
| `emitVerifiedPredicate` | not checked | `{ safe: false, diagnostics }` | the emitted guard returns `false` when fuel or stack runs out; other errors propagate | coerced with `!!` |

"Reported once" means the evaluator calls its `onUnsafe(source, error)` option for each
failing source the first time it sees it, or `console.warn` if `onUnsafe` was not given. The
evaluator never throws.

A [bounded built-in](#built-ins-with-a-bound) refusing a value is treated in every
row as running out of fuel is. `compilePredicateSchema` words its error differently, so the
reason can be read: `failed predicate at / (it refused the value: …)`.

tosijs-schema adds two rules of its own. It runs a `$predicate` last, and only on a value that
matched the node's other keywords (since 1.15.0; before, only `type`, `const`, `enum` and the
unions came first), and never on `null` or `undefined`: a null check inside a predicate never runs
there, and a node with no `type` accepts both without asking. So **give every node that carries a
`$predicate` a `type`**. And with no evaluator registered, `validate` ignores `$predicate`, while its contract gate
refuses writes to a contracted schema that carries one.

### No answer is not "no"

`oneOf` counts the branches that match, so a schema can say "exactly one of these, and the first
is what we refuse". If the first branch's predicate is stopped before it answers, `false` would
count as "did not match", and the value would be valid. So the evaluator says that it did not
judge the value, and why, and that makes the whole validation false (0.14.8). A value is not
judged when its predicate:

- is not trusted, or does not verify;
- runs out of fuel, is refused a [bounded built-in](#built-ins-with-a-bound), or meets a limit of
  the engine, even if it answers all the same, from a `catch` or a `finally`;
- throws anything, `TypeError` on a value of an unexpected shape included;
- answers with something truthy that is not `true`. (`(o) => o.banned` answers `1` for
  `{ banned: 1 }`.) Something falsy that is not `false` is a no.

A `TypeError` a predicate catches is its own business, and so is a value it throws itself. A
`RangeError` is not, because it is how engines report their own limits: a predicate that catches
one for a bad argument, as in `v.price.toFixed(v.digits)` with 101 digits, has not judged the value
either. Check the argument first (`v.digits <= 100 && …`).

Two things follow for a schema with a union. **Give a branch that carries a `$predicate` a `type`**
and whatever else tells it apart: its predicate is then never asked about another branch's
values, on which it might throw. And **write a predicate that answers `true` or `false`** for every
value its node admits.

```js
import { validate, trustPredicate } from 'tjs-lang/schema'

const isAdmin = trustPredicate("(u) => u.roles.some((r) => r.toLowerCase() === 'admin')")
const notAdmin = { oneOf: [{ type: 'object', $predicate: isAdmin }, { type: 'object' }] }
validate({ roles: ['editor'] }, notAdmin) // → true
validate({ roles: ['admin'] }, notAdmin) // → false
let why = ''
validate({ roles: [1, 'admin'] }, notAdmin, (path, message) => { why = message }) // → false
why // → 'Not judged by its $predicate: the predicate threw, and gave no answer'

// A `type` keeps a predicate from being asked about another branch's values.
const longList = trustPredicate('(v) => v.items.length > 2')
validate(7, { anyOf: [{ type: 'object', $predicate: longList }, { type: 'number' }] }) // → true
validate(7, { anyOf: [{ $predicate: longList }, { type: 'number' }] }) // → false
```

This needs tosijs-schema 1.15.0, which tells the evaluator which validation it is part of. With an
older one everything answers as it did before 0.14.8, and `tjs-lang/schema` says so with
`console.warn` when it is imported. `npm ls tosijs-schema tjs-lang` (or `bun pm ls --all`) shows
which versions a project has; have one of each, tosijs-schema 1.15.0 or later. Each copy of
tosijs-schema keeps its own evaluator, `tjs-lang/schema` installs one in the copy it uses, and an
older tjs-lang loaded later puts its own in that place.

## Worked examples

**The arrow form, through tosijs-schema.** This is the example tosijs-schema's own
documentation uses.

```js
import { validate, trustPredicate } from 'tjs-lang/schema'

const Cart = {
  type: 'array',
  $predicate: trustPredicate('(cart) => cart.length >= 3'),
}
validate([1, 2, 3], Cart) // → true
validate([1, 2], Cart) // → false
validate('abc', Cart) // → false
```

**A cluster with constant data and a helper.** `isOrder` is the entry because it is declared
last. `isLine` is a helper it passes to `every`.

```js
import { createPredicateEvaluator, trustPredicate } from 'tjs-lang/lang'

const ORDER = trustPredicate(`
const SIZES = ['S', 'M', 'L', 'XL']

function isLine(line) {
  return SIZES.includes(line.size) && Number.isInteger(line.qty) && line.qty > 0
}

function isOrder(order) {
  return Array.isArray(order.lines) && order.lines.length > 0 && order.lines.every(isLine)
}
`)
const evaluate = createPredicateEvaluator()
evaluate(ORDER, { lines: [{ size: 'M', qty: 2 }] }) // → true
evaluate(ORDER, { lines: [{ size: 'XXL', qty: 2 }] }) // → false
evaluate(ORDER, { lines: [] }) // → false
```

**A regular expression**, run on the linear engine:

```js
import { createPredicateEvaluator, trustPredicate } from 'tjs-lang/lang'

const SKU = trustPredicate('(s) => /^[A-Z]{3}-[0-9]{4}$/.test(s)')
const evaluate = createPredicateEvaluator()
evaluate(SKU, 'ABC-1234') // → true
evaluate(SKU, 'abc-1234') // → false
```

**Checking a source before you ship it.** `verifyPredicate` reports what is wrong and where,
and names the entry:

```js
import { verifyPredicate } from 'tjs-lang/lang'

verifyPredicate('(cart) => cart.length >= 3').safe // → true
verifyPredicate('function a(n) { return n > 0 }\nfunction b(n) { return a(n) && n < 10 }').entry // → 'b'

const loop = verifyPredicate('(xs) => { for (const x of xs) if (x < 0) return false; return true }')
loop.safe // → false
loop.diagnostics[0].message.startsWith('loops are not allowed') // → true

const clock = verifyPredicate('const now = Date.now()\nfunction fresh(t) { return t > now }')
clock.diagnostics[0].message // → "'Date.now' is effectful"

const mixed = verifyPredicate('function isEven(n) { return n % 2 === 0 }\n(xs) => xs.every(isEven)')
mixed.diagnostics[0].message.includes('function name(value)') // → true

// A tag is a callee, and the calling context is not the predicate's.
verifyPredicate('(v) => Math.random`` > v').diagnostics[0].message // → "'Math.random' is nondeterministic"
verifyPredicate('(v) => arguments.length > 1').safe // → false
verifyPredicate('(v) => [].constructor === v').diagnostics[0].message.startsWith("'constructor' cannot be read") // → true
verifyPredicate('(v) => Object.getPrototypeOf(v) === Object.getPrototypeOf({})').safe // → true
```

**Failing closed in the evaluator.** Every refusal is `false`, and the reason goes to
`onUnsafe`:

```js
import { createPredicateEvaluator, trustPredicate } from 'tjs-lang/lang'

const reasons = []
const evaluate = createPredicateEvaluator({
  onUnsafe: (source, error) => reasons.push(error.message),
})

// Not registered: refused without being compiled.
evaluate('(n) => n > 100', 500) // → false
reasons[0].startsWith('untrusted $predicate source') // → true

// Registered, but not verifiable.
const SUM = trustPredicate('(xs) => { let t = 0; for (const x of xs) t += x; return t > 0 }')
evaluate(SUM, [1, 2]) // → false
reasons[1].includes('loops are not allowed') // → true

// Verifiable, but this input exhausts a small budget.
const ALL = trustPredicate('(xs) => xs.every((x) => x >= 0)')
const tight = createPredicateEvaluator({ fuel: 100 })
tight(ALL, Array.from({ length: 1000 }, (_, i) => i)) // → false
evaluate(ALL, [1, 2, 3]) // → true

// Only `true` passes.
evaluate(trustPredicate('(s) => s.length'), 'abc') // → false
```

**Failing closed in `compilePredicateSchema`.** It refuses an untrusted or unverifiable source
when the schema is compiled, not on the first value. On a value, only `true` passes, and a
predicate that throws or runs out of fuel fails that value with a validation error.

It reads four keywords, `type`, `properties`, `required` and `items`, and it will not compile a
schema with a rule it would never run: a `$predicate` under any other keyword, or a `$ref` in a
schema that has a `$predicate`. For a predicate under `oneOf`, `anyOf`, `additionalProperties` or a
tuple's `items`, use `validate` from `tjs-lang/schema`, which runs it. Under `allOf`, `not`, `if`,
`patternProperties`, `prefixItems`, `contains` or `$defs`, neither validator does, so write the
rule on a node that is read. The two differ on one more point: this one asks a predicate about
`null` when the node has no `type`, and `validate` never does.

```js
import { compilePredicateSchema, trustPredicate } from 'tjs-lang/lang'

const Even = { type: 'integer', $predicate: trustPredicate('(n) => n % 2 === 0') }
const check = compilePredicateSchema(Even)
check(4).valid // → true
check(3).errors[0].message // → 'failed predicate at /'
check(2.5).errors[0].message // → 'expected integer, got number'

let refused = ''
try { compilePredicateSchema({ $predicate: '(n) => n > 1000' }) } catch (e) { refused = e.message }
refused.startsWith('untrusted $predicate source') // → true

// A truthy result is not `true`.
compilePredicateSchema({ $predicate: trustPredicate('(s) => s.length') })('abc').valid // → false

// Running out of fuel is an error in the result, not a throw.
const AllPositive = { $predicate: trustPredicate('(xs) => xs.every((x) => x >= 0)') }
const tight = compilePredicateSchema(AllPositive, { fuel: 100 })
tight(Array.from({ length: 1000 }, (_, i) => i)).errors[0].message // → 'failed predicate at / (it ran out of fuel)'
```

## For other evaluators

An evaluator that follows this page accepts the same strings as tjs-lang's: parse the source
as a script, find the entry by the two rules above, call it with the value, and accept only
`true`. An evaluator that simply runs the source (a test stand-in built on `new Function`, for
example) accepts more than this page allows, so check a schema with `verifyPredicate` before
you publish it.

An evaluator is called with a third argument, `scope`: one object for one validation. Set
`scope.refused` to a reason when you did not judge the value
([No answer is not "no"](#no-answer-is-not-no)), and pass it on if you wrap another evaluator. A
wrapper of two arguments drops it, and a `oneOf` then counts a predicate that never answered.

```js
import { setPredicateEvaluator, createPredicateEvaluator, installPredicateSupport, validate } from 'tjs-lang/schema'

const known = new Map([['positive', (v) => v > 0]]) // not an object: 'toString' is `in` every one
const inner = createPredicateEvaluator({ onUnsafe: () => {} })
setPredicateEvaluator((source, value, scope) => {
  if (known.has(source)) return known.get(source)(value)
  return inner(source, value, scope)
})
validate(1, { oneOf: [{ $predicate: 'positive' }, { type: 'string' }] }) // → true
// `inner` does not trust this source, and says so.
validate(1, { oneOf: [{ $predicate: '(v) => v === 1' }, { type: 'number' }] }) // → false
installPredicateSupport()
```

Two predicates that differ only in formatting, comments or the names of their parameters and
locals have the same canonical form, which makes a usable cache key:

```js
import { predicateKey } from 'tjs-lang/lang'

predicateKey('(cart) => cart.length >= 3') === predicateKey('(items) => items.length >= 3') // → true
predicateKey('(cart) => cart.length >= 3') === predicateKey('(cart) => cart.length >= 4') // → false
```

The key is the SHA-256 of `canonicalizePredicate(source).canonical`, as 64 hex digits, so two
different predicates do not share one (before 0.14.2 it was a 32-bit hash that an offline
search could collide). It identifies a predicate and vouches for nothing: a canonical predicate
that reaches a store through the AJS VM (`storeQueryWhere`) is the agent's data, so the store
must not trust the `key` it was sent, and recomputes it from a `canonical` it recognizes: see
[Capabilities](/ajs-capabilities/#store).

Where this is going: running untrusted predicates on the AJS VM, which would lift the trust
requirement, and carrying predicates as a serialized AST rather than source. See the
[type-system north star](/type-system-north-star/).

## Changes

- **0.14.8**: a predicate that gave no answer makes the whole validation false (see
  [No answer is not "no"](#no-answer-is-not-no)). Before, the evaluator answered `false` for it, and a
  `oneOf` counted that as a branch that did not match, so the value could be valid.
  `compilePredicateSchema` stops at the first error, a hole in a list is one where `items` is
  checked, and what a predicate throws is reported by its kind when it is not a text or an Error.
  It reads `properties` and `items` whether or not `type` stands beside them, and `required`
  whether or not `properties` does, and throws, when the schema is compiled, for a `$predicate`
  under a keyword it does not read (`oneOf`, `additionalProperties`, …) and for a `$ref` beside a
  predicate, both of which it used to ignore.
- **0.14.7**: the built-ins whose cost is not in proportion to what they are handed run in a
  bounded form (see [Built-ins with a bound](#built-ins-with-a-bound)). Before, a predicate
  called the engine's own, and fuel is charged per function call:
  `(v) => v.normalize('NFC') === v` on 40,000 acute accents followed by 40,000 graves-below
  ran for 9 s on Bun and 2.5 s on Node, a `localeCompare` of that string for 3 s, and an
  `includes` or a `split` of a 10,001-character needle in a million characters for over a
  second, none of them running out of fuel; `replaceAll('a', "$'")` made 20,000 characters
  into 200 million; and `(v) => v.s.repeat(v.n)` built 268 million characters from a 37-byte
  value. Now `normalize` and `localeCompare` take at most 1,024 characters (ASCII of any
  length, for `normalize`) and pay for the worst case at their length; a needle over 64
  characters is found by tjs-lang's own linear search; and `repeat`, `padStart`, `padEnd`,
  `join`, `replace`, `replaceAll`, `Array(n)` and `Array.from` pay fuel for the size of what
  they build before they build it, a unit for every 32 characters. A refusal counts as
  running out of fuel; `PredicateFuelExhausted` has a `refused` property that says which
  limit it was. Newly refused at verification: one of the twelve bounded methods after an
  optional link that does not guard it, `a?.b.split(',')` (write `a?.b?.split(',')`);
  `String.raw` other than as a tag; a third argument to `JSON.stringify`; and
  `Array.fromAsync`. The names `__sr` and `__pay` are reserved. `emitVerifiedPredicate` takes
  `constantArrays`. An array the predicate made may no longer be written by a computed index, have its `length` set, or be the target of `Object.assign` (BREAKING): its length would come from a number in the value.
- **0.14.2**: `predicateKey` and `canonicalizePredicate(…).key` are the SHA-256 of the canonical
  text (64 hex digits). Before, they were a 32-bit FNV-1a, which an offline search could
  collide. A store that saved keys must recompute them.
- **0.14.2**: every name a predicate uses must be declared in the source, vouched for by the
  host (`knownPredicates`, `constants`), or a pure built-in. Before, a name was checked only
  against the effectful list, so `(v) => [['x']].map(Bun.spawnSync).length > 0` verified and ran
  `Bun.spawnSync` on data (GHSA-q4jm-6mqc-w3g2). A property write must land on an object or array
  literal the predicate created: changing its argument, or an outside object through a local,
  is refused. `Math.random` and the `Object` statics that change their argument are refused as
  values, not only as calls; `Math` and `JSON` are refused as values; and a `thisArg` is refused.
  `constants` must be a `Set` of names, and `compilePredicate` refuses it. `v instanceof Date`
  and `v instanceof Function` compile and answer; before, they verified and then threw on every
  call.
- **0.14.1**: the arrow form is accepted. Top-level statements other than declarations are
  refused, and top-level initializers are verified (before, only function declarations were
  checked, so `const t = Math.random()` beside them passed). `async` functions and generators
  are refused even without `await`.
- **0.14.1**: the verifier is an allowlist of syntax: every kind of node is analyzed or
  refused, and an unknown one is refused. Before, a construct nobody had listed was certified:
  a tagged template skipped the call check (`` Math.random`` ``, `` console.log`x` `` and
  ``[].constructor.constructor`…` ``, which ran host code, all verified), and so did `import()`,
  `this`, `arguments`, `new.target`, classes, `with` and `debugger`. Reading `constructor`,
  `__proto__` or `prototype` is refused, an effectful name is refused as a value as well as a
  callee (`[v].map(eval)`), writes through destructuring, through a call's result and by
  `delete` are checked, and the `Object` statics that change an argument are refused. A host's
  own `effectful` set now adds to the built-in list instead of replacing it.
- **0.14.1**: a cluster's constant declarations are part of its canonical form. Before, they
  were left out, so `const MIN = 18` and `const MIN = 21` beside the same function had the same
  canonical text and key. A cluster without constants keeps its canonical form and key.
- **0.14.1**: `compilePredicateSchema` and `validatePredicateSchema` pass a value only when the
  predicate returns `true`, and a predicate that throws or runs out of fuel fails the value
  instead of throwing out of the validator. Before, any truthy result passed.
- **0.14.0**: the `$predicate` paths run only trusted sources.
