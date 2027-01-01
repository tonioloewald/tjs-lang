<!--{"section": "ajs", "type": "example", "group": "basics", "order": 4, "parent": "ajs-basics.md"}-->
<!-- TODO review -->

# String Processing

Text is what agents mostly move around: a user's question, a page they fetched, a model's
answer. AJS (short for AsyncJS) has JavaScript's everyday string methods, but only those whose
cost the VM can bound, and it checks their argument types strictly.

```ajs:inline
function processText({ text = '  Hello World  ' }) {
  let clean = text.trim()
  let upper = clean.toUpperCase()
  let lower = clean.toLowerCase()
  let words = clean.split(' ')
  let initials = words[0].slice(0, 1) + words[1].slice(0, 1)
  return { clean, upper, lower, words, wordCount: words.length, initials }
}
```

An agent takes one object of named inputs. The host supplies it when it runs the agent; the
`= '  Hello World  '` default is used when the caller passes no `text`, and is what the live
example on this page runs with. With it, the agent returns `clean: 'Hello World'`,
`upper: 'HELLO WORLD'`, `lower: 'hello world'`, `words: ['Hello', 'World']`, `wordCount: 2`
and `initials: 'HW'`.

## What to notice

- **A method may be called only if the VM knows its cost.** Every operation costs fuel, the
  run's work budget; when it runs out, the run stops (see [Fuel Limits](/fuel-limits/)). Each
  callable method has an entry in the VM's method table that bounds what one call can allocate,
  so the call is paid for before it runs. `trim`, `slice`, `split`, `replace`, `padStart`,
  `includes`, `startsWith` and most other string methods are in the table. A method that is
  not is refused when the source is compiled, before anything runs: `text.toLocaleUpperCase()` fails
  with `Method 'toLocaleUpperCase' is not available in AsyncJS`. The rules per receiver type are in
  [Methods](/DOCS-AJS/#methods).
- **Arguments must already have the type the method takes.** AJS refuses where JavaScript would
  quietly convert: `'ab'.repeat('3')` returns `'ababab'` in JavaScript, but in AJS it is an error,
  `repeat()'s argument 1 must be a number`. The error happens when the call runs. It is an
  ordinary AJS error: a `try`/`catch` in the agent can catch it, and otherwise the run ends and
  the host receives it as the run's `error`. See [Error Handling](/ajs-error-handling/).

## A variation

AJS has no regular expressions. Most of what one is used for, picking out words or tidying text, is a
loop over the characters:

```ajs:inline
function textStats({
  text = 'The quick brown fox jumps over the lazy dog. The dog sleeps.',
}) {
  let letters = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let clean = ''
  for (const c of text.toLowerCase().split('')) {
    clean += letters.includes(c) ? c : ' '
  }
  let words = clean.split(' ').filter((w) => w != '')
  let longest = words.reduce((best, w) => (w.length > best.length ? w : best), '')
  let unique = Set(words)
  return { wordCount: words.length, uniqueWords: unique.size, longest, slug: words.join('-') }
}
```

With the default text this returns `wordCount: 12`, `uniqueWords: 9`, `longest: 'sleeps'` and
`slug: 'the-quick-brown-fox-jumps-over-the-lazy-dog-the-dog-sleeps'`.

- **`text.split('')` gives the characters,** and `text.split(' ')` leaves an empty string between two spaces,
  which the `filter` drops.
- **One callback in a statement.** AJS allows at most one callback-taking call (`map`,
  `filter`, `find`, `reduce`) per statement, and it must come last, so `words.map(…).filter(…)` has
  to be split in two (see [Loop & Filter](/loop-filter/)). `clean.split(' ')` takes no callback, so
  it chains freely.
- **`Set(words)` makes a set of the unique words.** AJS has no `new`; builtins such as `Set`
  and `Date` are called as functions, and `new Set(words)` is refused at compile time. A set in
  AJS is an array of its unique items that also has a `size` (equal to its `length`) and set
  methods such as `has` and `union`. See [Set](/DOCS-AJS/#set).

## The gotcha

`match`, `matchAll` and `search` are not available, even with a string: in JavaScript they turn it
into a regular expression. Find where the text is with `indexOf`, and take it with `slice`:

```ajs:inline
function price({ text = 'total: 120usd' }) {
  let end = text.indexOf('usd')
  if (end == -1) return { amount: null }
  let words = text.slice(0, end).split(' ')
  return { amount: words.at(-1) }
}
```

This returns `amount: '120'`, and `amount: null` for text with no price.

Agents that search a lot of text can be given atoms for it: see
[Regular expressions](/DOCS-AJS/#regular-expressions).
