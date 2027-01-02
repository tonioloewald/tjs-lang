<!--{"hidden": true}-->

# The plan for TJS 0.15's compiler

What it compiles is [one page](tjs.md), and the page wins where the two disagree (board #6121). Begun 2027-01-01,
the day 0.14.16 came out.

## Where it lives

Here, by itself, since 2027-01-01. It was written in `core/`, a folder beside 0.14 that imported nothing from it, so that
0.14 stayed releasable all the while.

It depends on `acorn` and on nothing else. The VM and the kernels are imports, by who wants them: nothing is copied
from tosijs-vm or tosijs-wasm (the owner, 2027-01-01; #6276).

Nor do they come in by the back door. A rule is a function of JavaScript's, and never a program for a VM, and no schema
library stands under TJS, since that may one day bring a VM along (the owner, 2027-01-02: "Your own predicates should be
native and not AsyncJS"). `src/alone.test.ts` holds it. tosijs-schema is asked to keep a way without predicates (#6440).

## How it reads

By a parser, all the way. 0.14 rewrites text with some thirty passes before anything parses it, and most of its bugs
were a pass that took a string or a comment for code. Here `acorn`'s own parser is extended at the few places where the page
adds something:

| Where | What is added |
| --- | --- |
| a parameter, a result, a `const` | `: example`, a rule after it, `\| null` |
| an example | `!!` after an empty one |
| a function's name | may end in `?` |
| an expression | `given` |

Everything else is acorn's, so a regular expression, a template or a missing semicolon means what it means in JavaScript.
What comes out is the author's text with edits at known places, so every line keeps its number.

## Steps

Each ends with something that runs, and with a check that can fail.

1. **Read.** Every example on the page parses. So does every JavaScript file of a corpus, to the same tree acorn gives,
   unless it uses what the page takes away, and then it is refused by name, with the line and what to write.
   **Done 2027-01-01** (`src/read.ts`): the page's five programs and its table; 87 hand-made lines of JavaScript and every
   module of the packages installed here; 4,000 generated programs; and 19 ways to break the parser, each of which fails a test.
2. **Examples and rules.** What an example accepts, as a table with a row for each line of the page; `Fits` and its message.
   Small enough to read in one sitting, and the same function whether the compiler or the compiled file calls it.
   **Done 2027-01-01** (`src/fits.ts`): 27 examples against one of everything a value may be; 24 messages; 3,000
   generated examples, each with values that fit and values that are wrong at a known place; 15 ways to break it.
3. **Write.** A module that Node, Bun and a browser load. `==`, `typeof null`, `{}`, `given`, a typed `const`, and the checks of
   an exported function. Held to an interpreter of the page's own tables over generated programs.
   **Done 2027-01-01** (`src/write.ts`): 3,000 generated programs against such an interpreter, in Bun and in Node; 1,000
   generated functions against JavaScript's own; every module of the packages installed here comes out as JavaScript with the
   same lines; 79 ways to break it, each of which fails a test; and, by hand, a module in Chromium and in Firefox. What a
   program carries is 2 KB zipped (0.14's smallest file carries 1.9 KB, and each file its own).
4. **First lines.** Each is called, and the file is refused where the answer is another; what couldn't be called is counted.
   **Done 2027-01-01** (`src/calls.ts`): one file with every kind of first line, in Bun and in Node; 34 pairs of an
   example and an answer; files that don't load, never end, end the process or start another; the trial's file, which passes
   its app's own tests and refuses what the hand-written JavaScript refuses; and 46 ways to break it, each of which fails a
   test. A file of an app takes about 50 ms, most of it the start of a process.
5. **Use.** `tjs check`, `tjs build`, a loader for Bun, and a `.d.ts` for who calls it from TypeScript. Diagnostics as data.
   **Done 2027-01-01** (`src/tjs.ts`, `load.ts`, `declare.ts`): the package is made, put in a project's `node_modules`, and
   used there by Node, Bun, `Bun.build` and TypeScript; TypeScript refuses a caller's 9 wrong calls, and none of the right
   ones; the declarations of every module of the packages installed here are TypeScript; and 60 ways to break it, each of
   which fails a test. Installed, it is 240 KB of JavaScript, and acorn.
6. **Try.** The trial's file, then a second one of an app, with fresh readers, against the numbers on the page. Judged by
   the page's five questions. What doesn't earn its place goes, from the page first. **Done** (2027-01-01). The second is
   tosijs-native's `settings.tjs`. The compiler took it as it was first written, but for one `null!!`, and it does what the
   JavaScript does for every kind of setting, whole and broken. Readers changed both right 16 times of 16, and read the
   TJS wrong where it says `==`. Nothing else was shown to cost, and nothing was shown to help that a comment doesn't.
   Then strangers wrote modules from the page alone: 14 of 24 right the first time, under the 18 that was set, because
   `port = 80 port?` was refused. That is in, and a second round, with new modules, gave 26 of 32, and 31 once each
   refused one was given back (the bar: 24, and 30).
7. **Release** 0.15.0-rc.1, and the site's pages for it.

## What the page doesn't say yet

Found by asking of each sentence what the compiler would do. Each has a default, which goes on the page when its step is
reached; the owner may say otherwise at any time.

| Question | Default |
| --- | --- |
| `:` or `then` in `given` (#6216) | `:`, which every reader wrote when asked to guess |
| Where a line of `given` ends | where the text's line does, with no comma; what could start a line (`-1: …`, `(a): …`) starts one |
| `whole?(n)`, or `whole ? (n) : …` | a rule where the file declares or imports `whole?` and the `?` touches the name, else the ternary |
| "For example this, and anything will do" | a rule of one's own, `'30' \| anything?`. Three functions of the second trial wanted it, because saying whether a value will do is what they are for |
| Why a value doesn't fit, without a throw | not there: `Check` throws the reason, and `Fits` only says no. A form or a page of settings wants to show it |
| A default with a rule | `port = 80 port?`: what is given is asked, and the default has to keep the rule. Of six strangers who had only the page, six wrote it, and it was refused until then |
| `size = 'small' \| 'large'` | refused: `\|` is JavaScript's there, and that is 0. Of two numbers, or of names, it is left alone |
| `{ rating = 3 }` in an example | refused, and told `rating: 3 \| null`: a check never changes what it is given, so nobody would fill it in |
| An example on a `let`, or in a loop | refused: what it holds can become something else |
| What JavaScript calls `whole?` | `'whole?'`: a module may export any text as a name, `import { 'whole?' as whole }` |
| An `async` function's result | the example is what it resolves to |
| Is an ordinary result checked when the function runs? | no: the first line was held to it, and only a rule is asked again |
| `null!!` alone | anything at all, as the owner had it for 0.14 (2026-12-13, #5204); in `3 \| null` it is nothing |
| `NaN`, where the example is a number | refused: it is what JavaScript says when something is *not* a number |
| A list whose example has several items | each item has to be like one of them |
| A record whose names are the caller's own | a name in brackets, `{ ['Ada']: 36 }`, and then all of them: what each holds has to be like one of those in the example. Told of it in a sentence, 8 of 8 readers read it right and 8 of 8 wrote it only where it belongs ([the study](../experiments/grok/names-0.15.report.md)). Untold, 5 of 8 took the names for fixed ones. A record with some names that are fixed and others that aren't is refused |
| A `Map` or a `Response`, where the example is such a record | refused, and so is whatever `for … of` goes through, and whatever has no names and isn't a plain record: what it holds isn't in fields, so it would pass for a record with nothing in it. Somebody who forgets `.json()` has to hear of it |
| A default with some names in brackets, `{ ['x']: 1, y: 2 }` | refused, as after a colon: it looks like an example, and nobody would check it. One with a name that is worked out, `{ [key]: 1 }`, is JavaScript's, and isn't checked |
| An empty example inside a record or a list | needs its `!!` there too: it is after a colon |
| A rule that answers something else than `true` | says no |
| `{ … }` and an object of a class | fits, if it has the fields: an event does, whose fields are on its prototype |
| A field that isn't in the example | passes, and stays |
| A parameter without an example | anything, unchecked, as in JavaScript |
| A comparison that the first line says can never be true (#6284) | refused, wherever a name with an example or a default is compared with something of another kind, and nothing is assigned to it. (A name taken out of something, as in `{ count }: { count: 3 }`, isn't looked at.) So is `name == null` where `null` isn't let in: whoever calls it with nothing was refused before. Of 177 files that readers wrote, it refuses one, which was the one that was wrong, and none of 84 from the three apps |
| Which functions check | each but one whose name its own file only ever calls: `save(x)`, or `this.#save(x)`. So a listener checks, a function handed to `map` or `sort`, each method but a `#private` one, and a constructor. Where a check in a `sort` takes too long, `(a, b) => compare(a, b)` has none. What becomes of a function isn't followed: the first two versions did that, and two reviews each found ways around them |
| A parameter's default, where the body has a name of its own like one that the default reads | reads what it read in JavaScript. The body stands in a block of its own |
| What "can't be used until it has a type" covers | a closed list (`JSON.parse`, `.json()`, what is in `localStorage` and `sessionStorage`, `prompt`), however it is spelled: `window.prompt` and `JSON['parse']` are two. Each must come to a typed `const`, or to `Fits(…)` or `Check(…)`, and may pass through `await`, `? :`, `??`, `given`, a list, a record or `.then((its) => its.json())` on the way. None is handed on as a function. What a file gives a name of its own (`const store = localStorage`) isn't followed. An event isn't on it: nothing in the text says that a value is one |
| `{ a: 1 }` | inherits what JavaScript's does. Without that, Node takes 50 times as long to make one (52 ns for 1), and three times the memory |
| `new String('a') == 'a'`, and a tosijs proxy | true, as in 0.14: `==` looks in such a box, and at what a proxy stands for. A check takes a proxy for what it stands for too, and a box for a record |
| A default, and the parameters before it | they are checked first, so `f(text: 'Ada', size = text.length)` says that `text` is missing, and not that nothing has no `length` |
| A generator | checks when it is first asked for something, which is when JavaScript begins to run it. It has no example of what it gives |
| What a first line's answer has to be | exactly what it shows, where a check asks only for the kind: `3` is 3 there. Where there is a `\|`, what comes first. A rule alone is asked. A field more is a difference, unless it holds nothing, or a class made the record |
| Which functions are called | each with an example of what it gives that can be reached from the top of the file, exported or not. One inside a function, a private method, and one that is handed to another function are counted |
| Rules | each has to accept its own example, and each `3 whole?` its rule. One that the file neither declares nor imports is refused |
| A call that throws | the file is refused where a name isn't there at all (`idd is not defined`), unless it is one that only a page has, by TypeScript's list. A word such as `name` or `status`, which a page has too, is taken for a forgotten one. Anything else is counted, with what it said |
| A file that doesn't load | is refused where that is its own fault: a name that isn't there, a file beside it that isn't there, doesn't have that name or is refused. A package that isn't installed is counted |
| A function that gives a promise, and isn't `async` | is refused, and told to write `async`: its first line would say what the promise brings, and whoever calls it gets a promise |
| Where neither Node 22.15 nor Bun is there to call the examples | `tjs check` says so and ends with 2, and `tjs build` writes nothing |
| What a file may do while it is checked | read, and compute. There is no network. Where Node runs it, it can't write a file or start a program; Bun can't be told that |
| How long a call may take | 2 seconds, and a file 10 to load. Then it is stopped, counted, and the next one is called. It stops itself too, should whoever started it have ended |
| A result that a rule is asked about | checked each time, where the function checks. So is one with a rule inside it, and what a promise brings |
| A rule that is `async`, a generator, or inside something | refused: a rule answers at once, and is declared at the top of a file with `function` |
| Two functions with one name, or a function with a parameter's | refused, where JavaScript takes the last one |
| Files that import each other in a ring | a function that is called before its file has run doesn't check |
| Where compiled code gets `Check` and the others | `tjs-lang`, whose main file is those functions and nothing else (2 KB zipped), so a bundle has them once. The compiler is `tjs-lang/compile` |
| What `tjs build` writes | a `.js` and a `.d.ts` of each `.tjs`, and nothing if one is refused. Imports of `./a.tjs` become `./a.js`. Other files aren't copied. A file that it didn't make itself is never written over. Where `package.json` says `"type": "commonjs"`, as `npm init` writes it, Node can't import them, and it says so |
| What TypeScript is told | the kinds, and the first line in the comment above, where an editor shows it: in the trial of a first call that line was read right more often than a `.d.ts` was (89% and 72%) |
| A rule, in TypeScript | `import { 'whole?' as whole }`, which takes TypeScript 5.6 |
| TypeScript that imports `.tjs` itself | `tjs types` writes `a.d.tjs.ts`, which `allowArbitraryExtensions` reads |
| Diagnostics as data | `--json`: a line of JSON for each thing found (`kind`, `file`, `line`, `column`, `message`), and one for all. No codes: 0.14 has a table of them, and the message says what to write |
| Node before 22.15 | isn't enough to import `.tjs`, or for `tjs check`. What `tjs build` writes runs anywhere |
| `given` without an answer that holds | can't be: `else` is required, by the parser |

## What could go wrong

- **`{}` that inherits nothing** may surprise a library that is handed one: `String({})` throws, `x.hasOwnProperty` isn't there.
  Measured 2027-01-01: tosijs (a model, its elements and their styles), tosijs-schema, JSON, a spread and `structuredClone` take
  them as they are. Those two calls throw, and Node prints `[Object: null prototype] {}`. And where a test compares strictly,
  such an object isn't the same as `{ … }`: `deepStrictEqual` of `node:assert` fails, and `toEqual` passes.
- **Calling first lines runs the file**, and what it imports, while it is checked. In 0.14 that took a loader, mocks and a
  page of rules. Here: in a process of its own, with a time limit, and what fails to load is counted and not explained away.
- **acorn's insides aren't a promise.** One version is pinned, and step 1's corpus says when another reads differently.
- **The page grows.** A feature that needs a paragraph is a sign. The page is counted in words at each step, and the number
  is in this file: 756 after step 3, without the code. It was 680 when the plan
  was written; most of the rest is "From JavaScript".
- **Nobody needs it.** The trials said that the example helps and that the syntax isn't what helps. Step 6 is where that is
  asked again, of a compiler and not of a sketch, and its answer is written down whichever it is.

## Done

The page's every line is a test that runs; one app's file is in use in that app; it has no dependency but acorn; its whole
check takes less than a minute (0.14's takes 70); and a stranger who reads the page can write a module that compiles.
