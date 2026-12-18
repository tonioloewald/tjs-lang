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
  not is refused when the source is compiled, before anything runs: `text.anchor('x')` fails
  with `Method 'anchor' is not available in AsyncJS`. The rules per receiver type are in
  [Methods](/DOCS-AJS/#methods).
- **Arguments must already have the type the method takes.** AJS refuses where JavaScript would
  quietly convert: `'ab'.repeat('3')` returns `'ababab'` in JavaScript, but in AJS it is an error,
  `repeat()'s argument 1 must be a number`. The error happens when the call runs. It is an
  ordinary AJS error: a `try`/`catch` in the agent can catch it, and otherwise the run ends and
  the host receives it as the run's `error`. See [Error Handling](/ajs-error-handling/).

## A variation

The search methods (`split`, `replace`, `replaceAll`, `includes`, `indexOf`, `startsWith`) take
text and look for it as it is written. Chained, they do most of what an agent needs with text:

```ajs:inline
function textStats({
  text = 'The quick brown fox jumps over the lazy dog. The dog sleeps.',
}) {
  let words = text.toLowerCase().replaceAll('.', '').split(' ')
  let longest = words.reduce((best, w) => (w.length > best.length ? w : best), '')
  let unique = Set(words)
  let slug = words.join('-')
  return { wordCount: words.length, uniqueWords: unique.size, longest, slug }
}
```

With the default text this returns `wordCount: 12`, `uniqueWords: 9`, `longest: 'sleeps'` and
`slug: 'the-quick-brown-fox-jumps-over-the-lazy-dog-the-dog-sleeps'`.

- **`split` always returns at least one piece,** as in JavaScript: `''.split(' ')` is `['']`, so
  empty text counts as one (empty) word here. Where that matters, keep the pieces that have
  something in them: `let words = pieces.filter((w) => w.length > 0)`.
- **Chaining string methods is fine.** AJS allows at most one callback-taking call (`map`,
  `filter`, `find`, `reduce`) per statement, and it must be the whole right-hand side, so
  `words.map(…).filter(…)` has to be split in two (see [Loop & Filter](/loop-filter/)). The
  `reduce` line follows that rule. `toLowerCase().replaceAll(…).split(…)` takes no callback, so
  it chains freely.
- **`Set(words)` makes a set of the unique words.** AJS has no `new`; builtins such as `Set`
  and `Date` are called as functions, and `new Set(words)` is refused at compile time. A set in
  AJS is an array of its unique items that also has a `size` (equal to its `length`) and set
  methods such as `has` and `union`. See [Set](/DOCS-AJS/#set).

## The gotcha

AJS has **no regular expressions**. A regex literal is refused when the source is compiled,
before anything runs, and so are the three methods JavaScript defines as reading their argument
as a pattern (`match`, `matchAll`, `search`). The message says what to write:
`Regular expressions are not part of AJS (since 0.15). For a fixed piece of text, use the string methods: text.includes('abc'), text.indexOf('abc'), … text.replaceAll('a', 'b'). …`

The reason is cost. A carefully built pattern can make a regex engine run for a very long time
on a short input (ReDoS), and even an engine that never backtracks does work that is hard to
price. A search for text is a scan: its time is the length of what it reads, and that is what it
is charged as fuel.

Most of what a regex does in an agent is finding a marker and cutting around it, which
`indexOf` and `slice` do:

```ajs:inline
function price({ text = 'total: 120usd' }) {
  let end = text.indexOf('usd')
  let start = end == -1 ? -1 : text.lastIndexOf(' ', end) + 1
  let amount = end == -1 ? null : text.slice(start, end)
  return { amount }
}
```

This returns `amount: '120'`, and `amount: null` for text with no price.

To search for a SHAPE and not a fixed text (a run of digits wherever it is, a quoted string, a
list), a host can give its agents the pattern atoms of `tjs-lang/pattern`. A pattern is built by
name and passed as data, `let found = patternFindAll({ pattern: pattern.digits(), text })`, and
every step of the search is charged. They are not on this page's VM; see
[Pattern](/pattern/) and [Searching text](/DOCS-AJS/#searching-text).
