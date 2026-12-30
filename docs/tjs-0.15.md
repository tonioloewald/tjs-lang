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
line of a function says how to call it and what comes back, and it can't be out of date.

An example gives the kind of thing, and no more: text, a number, true or false, a list of such things, a record
with these names. `3` means any number.

| You write | It means |
| --- | --- |
| `name: 'Ada'` | must be given, and is text |
| `greeting = 'Hello'` | may be left out, and is then this |
| `reply: 'ada@example.com' \| null` | text, or nothing; in a record, it may be left out |
| `sent: true` | true or false. `true \| false` says the same |
| `percent: 0!!` | empty, and that is the point of the example |

Where there is a `|`, the call is made with what comes first.

An empty example (`''`, `0`, `[]`, `{}`, `null`) shows nothing and tests nothing, so it is refused without `!!`.

## Or a predicate

When the kind isn't enough, a rule says which values will do: a function whose name ends in `?`, which takes a
value and answers true or false. It is written after the example.

```
function whole?(n: 3) { return n % 1 == 0 }

export function seats(count: 3 whole?, price: 12.5): 37.5 { … }   ◇
export function newId(): uuid? { … }
```

The example has to keep the rule, and so does the rule's own. A rule is only asked about a value of its example's
kind. Where no one answer is right, as in `newId`, the rule stands alone, and the
result is checked by it.

## Nothing gets in unchecked

What comes from outside is checked once, where it comes in, and is then what you said it was. ◇

- **An exported function** checks what it is given, since anybody may call it. One that isn't exported doesn't.
- **What the world hands you** (`JSON.parse`, `fetch`, `localStorage`, an event) can't be used until it has a type:

```
const user: { name: 'Ada', age: 36.5 } = JSON.parse(text)
```

A value that doesn't fit throws, and the message has the function's first line and a call that works.

What goes **out** is never checked: `input.value = 3` is fine, since the page knows what to do with it. ◇

## What is different from JavaScript

- `==` never converts: `'5' == 5` is false. `null == undefined` is true.
- `typeof null` is `'null'`.
- `{}` has nothing in it. `'constructor' in {}` is false. ◇
- There is no `var` and no `eval`. `Eval`, which is safe, is an import.

Everything else is JavaScript, or an import: `Eval` from tosijs-vm, kernels from tosijs-wasm, patterns from
tosijs-pattern, schemas from tosijs-schema. Docs and tests are written as tosijs-ui has them.

## From JavaScript

A module written in TJS is called like any other, and checks what it is given. What TJS itself is made of can be
imported too: `Equals(a, b)`, which says whether two things hold the same, and `Fits(example, value)`, which says
what is wrong with a value. ◇ These are the functions that compiled TJS calls, and there are no others: they are for
JavaScript that wants one of the ideas, and nobody needs them to write TJS.

---

## How a feature earns its place

Five questions, the owner's: is it **readable**, **writable**, **expressive**, easy to **teach**, easy to **debug**?

Expressive means little cruft: words that are there for the tool and not for the reader, such as TypeScript's
`(e.target as HTMLInputElement).value` and `String(someValue)`. In three of our own TypeScript projects about a
fifth of the code is types, with 3,530 casts, 485 of them only to name a DOM element, 939 `!` and 738 `String(…)`.

Most features trade one for another. `a ? b : c` is less readable and more expressive than `if`; tosijs-pattern
takes more writing than a regular expression and is read and trusted more easily. So a feature here says what
it costs as well as what it gives, and four of the five can be measured (`scripts/grok.ts`).

## What three trials of it showed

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

## To decide

Each came from trying to write the page, or the trial.

1. **An example and a rule together.** `3 whole?`: the `?` is the owner's, and the order is what a test of six ways
   showed (`experiments/grok/example-and-rule.report.md`). Everybody read the example with the rule after it right.
   Wrapped, as in `whole?(3)` or `isWhole(3)`, a small model took it for true or false. To settle: `ok?(1):2`
   without spaces is a ternary in JavaScript, and what JavaScript calls a function named `whole?`.
2. **Which functions check?** "The exported ones" is one line. 0.14 checks by how a function is written, and
   needs a table.
3. **`{}` with nothing inherited**, or a Map. See #6121: JSON writes a Map as `{}`.
4. **An example that can't run**, because it needs the network or a page. Proposed: the compiler tries, and
   counts what it couldn't.
5. **Choosing between cases.** 0.14's `given` was the attempt to better `switch`: no fall-through, several values
   to a case. Nobody used it, or `switch`: 0 of each in the three apps' 122 files. What they have is 1,229
   ternaries, 62 of them chained, and 36 `if … else if` chains. In 9 of those 98 chains every case asks about the
   same thing, which is what `switch` and `given` are for. In the other 89 the first condition that holds wins,
   and mostly it gives a value. So if `given` comes back, it should give a value and take any conditions. To test:
   is it read right more often than a chained ternary, and written right as often?

6. **What `Equals` means.** In 0.14 `==` never looks inside, and `Is(a, b)` does, asking a class's own `Equals` first.
   Proposed: `Equals` is that `Is`. JavaScript has nothing like it, and has `===`, which is nearly TJS's `==`.
7. **What a rule can't see**, such as what an app's config allows, stays code in the function.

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
