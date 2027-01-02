# Changelog

What changed in **tjs-lang**, in the manner of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions are
[semantic](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.15.0-rc.2] — 2027-01-02

### Added

- **A record whose names are the caller's own**: `ages: { ['Ada']: 36 }` takes any names, or none, and checks that each has
  a number. A name in brackets is an example too, in a default as well: `ages = { ['Ada']: 36 }`. JavaScript has `Each`
  for it. Until now only `{}!!` could be written, which checks nothing of what is inside. (A default with such a name was
  not checked at all. One that relied on that is refused now if what it is given doesn't fit, and so is a default that has
  only some of its names in brackets.) A `Map`, a `Response` or anything else that holds what it has somewhere else than in
  names is no such record, so a forgotten `.json()` is heard of.

- **A comparison that the first line says can never be true is refused**: with `value: 3`, `value == 'low'` is a mistake in
  one of the two, and until now only a caller who passed `'low'` heard of it. The message says what to write:
  `value: 3 | 'low'`, or how to keep a default that there was. It looks at names with an example or a default that nothing
  is assigned to, in `==`, `===`, `!=`, `!==`, `given`, `switch` and after `typeof`.

### Fixed

- `tjs build` says so where Node can't import what it wrote: in a folder whose `package.json` has `"type": "commonjs"`,
  which is what `npm init` writes.
- What TypeScript is told of several records, in a result or a list: what only some of them have can be asked of each, as
  in TypeScript's own lists. `): { value: 3 } | { error: 'no' }` had no `error` to read.
- `SameContents` goes through two values once, however long their names are and however deep they go. In rc.1 it could take
  much longer. Two `DataView`s aren't the same to it any more unless they are one: it can't look inside.
- A record with a getter and a setter of one name had that name twice in its `.d.ts`, which TypeScript refuses.
- A file can't wait for connections while it is checked either.

### Changed

- **For TypeScript**: of `{ value: 3 } | { error: 'no' }`, `'error' in result` doesn't tell any more which it is, since each
  may now be asked for both. `result.error === undefined` does.
- A check of a long list is two to four times as quick, since nothing is written down about what fits. A message shows 40
  letters of a name that is longer than 80.
- tosijs-vm has a release, so the page and the message about `eval` no longer say `tosijs-vm@rc`.
- The page says what a `|` in a result is for: what other calls give. TypeScript is told it, and nobody checks it.

## [0.15.0-rc.1] — 2027-01-01

**BREAKING: a new start.** TJS is now a language and nothing else, small enough for [one page](docs/tjs.md), with a
compiler written for that page. A file of 0.14 isn't a file of 0.15, and nothing converts it. 0.14 stays `latest` and
gets fixes. What became of each of its parts is in [the README](README.md#from-014).

### Added

- **A type is an example**, and the compiler calls each function with its own: a file whose first line says something else
  than what comes back is refused.
- **A rule** says more than an example can: `count: 3 whole?`, where `whole?` is a function of your own.
- **What comes from outside** (`JSON.parse`, `.json()`, `localStorage`, `prompt`) can't be used until it has a type, and
  every function that somebody else may call checks what it is given. What doesn't fit throws, with a call that works.
- **`given`** chooses a value, by one thing or by conditions, and always has an `else`.
- **`tjs check`, `tjs build` and `tjs types`**, and `tjs-lang/load`, with which Node, Bun and `Bun.build` import `.tjs`.
- `Equals`, `SameContents`, `Check`, `Fits`, `Either` and `Ruled` for JavaScript, and `tjs-lang/compile` for a program.

### Removed

- Everything that isn't the language: the VM (now tosijs-vm), WebAssembly kernels (tosijs-wasm), schemas (tosijs-schema),
  the converter from TypeScript, the CSS validators, RBAC, the batteries, the import resolver, the editors and the
  playground.

## [0.14.17] — 2027-01-02

This version and every one before it are in
[the changelog of 0.14](https://github.com/tonioloewald/tjs-lang/blob/v0.14.17/CHANGELOG.md).
