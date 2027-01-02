# TJS in one page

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
| `ages: { ['Ada']: 36 }` | any names, or none, with a number for each: a name in brackets is an example too |
| `percent: 0!!` | empty, and that is the point of the example |

Where there is a `|`, the call is made with what comes first, and gives what comes first. So `): 3 | null` says that
other calls give nothing. Nobody checks that for you, and TypeScript is told what you wrote.

What the first line says holds inside too: with `count: 3`, asking whether `count == 'all'` is refused, since it never is.
Where it may be, the example says so: `count: 3 | 'all'`.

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

- **A function that somebody else may call** checks what it is given: one that is exported, handed to another function,
  or kept in a record, a list or a class. One whose own file only ever calls it, by its name, doesn't.
- **What the world hands you** (`JSON.parse`, `.json()`, `localStorage`, `prompt`) can't be used until it has a type. The
  compiler knows these by their names:

```
const user: { name: 'Ada', age: 36.5 } = JSON.parse(text)
```

A value that doesn't fit throws, and the message says why. For a function it has the first line too, and a call that
works. A parameter without an example takes anything.

What goes **out** is never checked: `input.value = 3` is fine, since the page knows what to do with it.

## Choosing

`given` chooses a value. It asks about one thing, with one or more values to a line:

```
const label = given status {
  'paid', 'sent': 'Done'
  'draft': 'Not sent yet'
  else: 'Unknown'
}
```

or about anything, and then the first line that holds is taken:

```
const size = given {
  width < 600: 'phone'
  width < 1000 || touch: 'tablet'
  else: 'desktop'
}
```

There is always an `else`, so there is always an answer, and one line never runs on into the next.

## What is different from JavaScript

- `==` never converts and never looks inside: `'5' == 5` is false, and so is `[1] == [1]`. `null == undefined`
  is true, and so is `NaN == NaN`.
- `typeof null` is `'null'`.
- `{}` has nothing in it: `'constructor' in {}` is false. One with names in it is JavaScript's, so before you
  look a name from outside up in it, ask `Object.hasOwn(ages, name)`.
- There is no `var` and no `eval`. `Eval`, which reaches only what you hand it, is an import.

Everything else is JavaScript, or an import: `Eval` from tosijs-vm, kernels from tosijs-wasm, patterns from
tosijs-pattern, schemas from tosijs-schema. Tests are your test runner's.

## From JavaScript

A module written in TJS is called like any other, and checks what it is given. What TJS itself is made of can be
imported too: `Equals(a, b)`, which is TJS's `==`; `SameContents(a, b)`, which does look inside; and
`Check(example, value)`, which gives back the value, or throws and says what is wrong with it, where
`Fits(example, value)` only answers true or false. What an example says with `|`, a rule or brackets is there
`Either(3, null)`, `Ruled(3, whole)` or `Each({ Ada: 36 })`. These are the functions that compiled TJS calls: they
are for JavaScript that wants one of the ideas, and nobody needs them to write TJS.
