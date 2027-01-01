<!--{"hidden": true}-->

# TJS in one page

> **A draft of the page tjs-lang 0.15 will be written from** (board #6121). The page comes first: what can't be
> said simply here doesn't go in the compiler. Lines marked ◇ are proposals, and "To decide" is at the end.

TJS is JavaScript with a few of its mistakes fixed, and with types that run. A `.tjs` file compiles to an
ordinary JavaScript module, and JavaScript can call it like any other.

## A type is an example

```
export function timeAgo(date: '2027-01-12', today: '2027-01-15'): '3 days ago' {
  …
}
```

After a colon comes **an example of what to pass**. After the parentheses comes **what that call returns**. The
compiler makes the call, and refuses the file if the answer is another, saying where the two part. So the first
line of a function says how to call it and what comes back, and it can't be out of date. A call that can't be made
there, because it needs the network or a page, is counted, and the compiler says how many there were.

An example gives the kind of thing, and no more: text, a number, true or false, a list of such things, a record
with these names. `3` means any number.

| You write | It means |
| --- | --- |
| `name: 'Ada'` | must be given, and is text |
| `greeting = 'Hello'` | a parameter that may be left out, and is then this |
| `reply: 'ada@example.com' \| null` | text, or nothing; in a record, it may be left out |
| `sent: true` | true or false. `true \| false` says the same |
| `percent: 0!!` | empty, and that is the point of the example |

Where there is a `|`, the call is made with what comes first.

An empty example (`''`, `0`, `[]`, `{}`, `null`) shows nothing and tests nothing, so it is refused without `!!`.

## Or a predicate

When the kind isn't enough, a rule says which values will do: a function whose name ends in `?`, which takes a
value and answers true or false. It is written after the example, or after a default: `count = 1 whole?`.

```
function whole?(n: 3) { return n % 1 == 0 }

export function seats(count: 3 whole?, price: 12.5): 37.5 { … }
export function newId(): uuid? { … }
```

The example has to keep the rule, and so does the rule's own. A rule is only asked about a value of its example's
kind. Where no one answer is right, as in `newId`, the rule stands alone, and the
result is checked by it.

## Nothing gets in unchecked

What comes from outside is checked once, where it comes in, and is then what you said it was.

- **An exported function** checks what it is given, since anybody may call it. One that isn't exported doesn't.
- **What the world hands you** (`JSON.parse`, `.json()`, `localStorage`, `prompt`) can't be used until it has a type:

```
const user: { name: 'Ada', age: 36.5 } = JSON.parse(text)
```

A value that doesn't fit throws, and the message has the function's first line and a call that works.

What goes **out** is never checked: `input.value = 3` is fine, since the page knows what to do with it. ◇

## Choosing

`given` chooses a value. It asks about one thing, with one or more values to a line:

```
const label = given status {          ◇
  'paid', 'sent': 'Done'
  'draft': 'Not sent yet'
  else: 'Unknown'
}
```

or about anything, and then the first line that holds is taken:

```
const size = given {                  ◇
  width < 600: 'phone'
  width < 1000 || touch: 'tablet'
  else: 'desktop'
}
```

There is always an `else`, so there is always an answer, and one line never runs on into the next.

## What is different from JavaScript

- `==` never converts and never looks inside: `'5' == 5` is false, and so is `[1] == [1]`. `null == undefined`
  is true.
- `typeof null` is `'null'`.
- `{}` has nothing in it: `'constructor' in {}` is false. One with names in it is JavaScript's.
- There is no `var` and no `eval`. `Eval`, which is safe, is an import.

Everything else is JavaScript, or an import: `Eval` from tosijs-vm, kernels from tosijs-wasm, patterns from
tosijs-pattern, schemas from tosijs-schema. Docs and tests are written as tosijs-ui has them.

## From JavaScript

A module written in TJS is called like any other, and checks what it is given. What TJS itself is made of can be
imported too: `Equals(a, b)`, which is TJS's `==`; `SameContents(a, b)`, which does look inside ◇; and
`Check(example, value)`, which gives back the value, or throws and says what is wrong with it ◇, where
`Fits(example, value)` only answers true or false. What an example says with `|` or a rule is there
`Either(3, null)` and `Ruled(3, whole)`. These are the functions that compiled TJS calls: they are for JavaScript
that wants one of the ideas, and nobody needs them to write TJS.

---

## How a feature earns its place

Five questions, the owner's: is it **readable**, **writable**, **expressive**, easy to **teach**, easy to **debug**?

Expressive means little cruft: words that are there for the tool and not for the reader, such as TypeScript's
`(e.target as HTMLInputElement).value` and `String(someValue)`. In three of our own TypeScript projects about a
fifth of the code is types, with 3,530 casts, 485 of them only to name a DOM element, 939 `!` and 738 `String(…)`.

Most features trade one for another. `a ? b : c` is less readable and more expressive than `if`; tosijs-pattern
takes more writing than a regular expression and is read and trusted more easily. So a feature here says what
it costs as well as what it gives, and four of the five can be measured (`scripts/grok.ts`).

## What five trials of it showed

**One file of an app**, written in JavaScript, in JavaScript with tosijs-schema, and in this
(`experiments/trial-0.15`). TJS is the shortest, and in it a check can't be forgotten. But fresh readers understood the
JavaScript, and changed it, right every time, and changed the TJS right half the time.

**The first call** to a function somebody else wrote, seeing only what a search shows (`experiments/grok/first-call.ts`).
Twelve functions from our own libraries, picked by a seed:

| The search shows | The first call is right |
| --- | --- |
| a line of JavaScript | 68% |
| a line of its type declarations | 72% |
| a line of TJS | 89% |
| the line of JavaScript, with the same example in a comment | 91% |
| the declarations, and every type they name | 99% |

So the **example** is worth having. It says names and shapes well, and can't say a convention: everybody who had
only the example aimed up when asked for down. A sentence says that.

**The changes that went wrong** in the first trial (`experiments/grok/repair-0.15.ts`). All four did what was asked and
left the first line saying something else, so the compiler refuses them, and that trial stopped there. Shown the refusal,
readers put the file right 32 times of 32, with one edit each, and never by taking out what they had added. So the
first line costs a round now and then, and can't be left behind. A comment can.

**A second file of an app**, which decides what a stored setting means (`experiments/grok/settings-0.15.ts`). Two readers
made two changes to it, in JavaScript and in TJS: all 32 were right the first time. In JavaScript the comments were kept
true as well, 8 times of 8. So neither file shows that TJS is changed more safely, and this one is a tenth longer in it.
And a reader who isn't told what `==` does reads JavaScript's: haiku took `'1' == 1` for true 4 times of 4. With `===` in
the file, or one sentence about `==`, it was right each time.

**Writing a module from this page**, with nothing else to go by (`experiments/grok/stranger-0.15.ts`). Two readers wrote
four modules, three times each, and the page fell short: 14 of 24 were right the first time. All six who needed a default
and a rule wrote `port = 80 port?`, as the page seemed to allow, and the compiler refused it. Now it takes that. With the
page mended, and four modules more that it wasn't mended for, 26 of 32 were right the first time (opus 16 of 16, haiku
10), and the five that were refused were right once the compiler had said why. Three of those had their own example wrong,
and two wrote `{ count = 1 }` for a field that may be left out. One compiled and was wrong: a rule whose example is a
number, asked about `'low'`, says no, whatever its body says.

## To decide

Each came from trying to write the page, or the trial.

1. **`:` in a line of `given`**, where this page had `then`. Fresh readers read and wrote both right every time, and `=>`,
   `->` and a chained ternary as well (`experiments/grok/given.report.md`), so the test doesn't decide it. Asked to guess,
   all of them wrote `'draft': 'Not sent yet'` and `else: 'Unknown'` (board #6216), so nobody has to be told. Against it:
   `:` after a name means an example follows, though in `{ name: 'Ada' }` it has a value after it already. The compiler
   reads `:` until the owner says otherwise.
2. **What JavaScript calls `whole?`.** Proposed: that. `import { 'whole?' as whole }` is JavaScript, and works in Node, Bun and
   a bundle. (`ok?(1):2` without spaces stays a ternary, unless the file has a rule named `ok?`.)
3. **The name `SameContents`.** The compiler needs it, to hold a function's answer against its first line.
4. **`==`, which JavaScript has too, and which means something else there** ([#6283](https://virta.tosijs.net/?6283)).
   Whoever reads a file without being told gets it wrong, and nothing in the file says so. Proposed: it stays, since one
   sentence is enough, and that sentence comes first in whatever teaches TJS. The other way is that only `===` compares,
   and `==` is for `null` alone.
5. **What a rule can't see**, such as what an app's config allows, stays code in the function.

Decided (the owner, 2026-12-31):

- **The rule comes after the example**, `3 whole?`. Of six ways it is the one everybody read right
  (`experiments/grok/example-and-rule.report.md`); wrapped, as in `whole?(3)`, a small model took it for true or false.
- **Exported functions check**, and others don't. 0.14 checks by how a function is written, and needs a table.
- **`{}` inherits nothing**, and is not a Map, which JSON writes as `{}`.
- **An example that can't run is tried, and counted.**
- **`given` is in from the start.** 0.14's asks about one value and gives none, and nobody used it, or `switch`: 0 of
  each in three apps' 122 files. Those have 1,229 ternaries, 62 of them chained, and 36 `if … else if` chains. In 9 of
  the 98 chains every case asks about the same thing. In the other 89 the first condition that holds wins, and mostly
  it gives a value. So `given` does both, and gives a value.
- **`Equals` is `==`**, exactly. It is there to give TypeScript and JavaScript what TJS has: "If it doesn't do what ==
  does then it isn't doing that."

Decided (the owner, 2026-12-30): TJS is **a language**, and not a library of examples and rules for JavaScript, which
the trials could be read as asking for. "Making it something you use in typescript or JavaScript simply means you inherit
what's bad and add more rules to remember." It has been tried: b8r's `exemplar.js` made a check from an example, and
its `childproof` wrapped a function in them. Nothing else in b8r calls it, and it never returns the function's result.

Decided (the owner, 2026-12-29): a refusal **throws**. "It throws" took two words. TJS 0.14 returns an error as a
value, and that took a page, several ways to test for one, and a rule about where one may go. In the apps
such an error was saved as data twice.

Withdrawn, a proposal of this draft: that a function which takes a big record is tested by a test and not by its first
line. An example says which fields there may be, which wants all of them, and is a call that is tested, which wants
few, and for `libraryArgs` that made 25 lines. The third trial shows that keeping them true is cheap.

Left out because they wouldn't go in a sentence: `switch` that doesn't fall through, overloads,
`extend`, calling a class without `new`, `x!.y`, and the three return markers `:`, `:?` and `:!`.
