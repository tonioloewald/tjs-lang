<!--{"hidden": true}-->

# Two files of an app

The trials for tjs-lang 0.15 (board #6121).

## The first file, three ways

`src/library.tjs` of tosijs-native tells Siri and the car's screen what an
app can play. A page hands it that list, so most of the file is checking what came from outside. It is here in:

1. `library.js`: JavaScript, checking by hand, as the app does.
2. `library-schema.js`: JavaScript with tosijs-schema.
3. `library.tjs.txt`: TJS as [docs/tjs.md](../../docs/tjs.md) has it. `compile.ts` and `examples.js` read
   enough of it to run this one file. They are throwaway, not the start of a compiler.

`library.test.ts` runs the app's tests on all three, and holds them to refusing the same libraries: every field, made
wrong in 15 ways.

## What came out (2026-12-29)

| | JavaScript | with tosijs-schema | TJS |
| --- | --- | --- | --- |
| Words and signs, JSDoc types included | 1,316 | 1,143 | 958 |
| Read right by fresh readers | 8 of 8 | 5 of 8 | 7 of 8 |
| Changed right the first time | 8 of 8 | 8 of 8 | 4 of 8 |
| Changed into something that runs and is wrong | 0 | 0 | 0 |
| `libraryArgs` can be called without the check | yes | yes | no |
| What it says of a wrong icon | `tabs[0].icon is one of: queue, shows, …` | `tabs.0.icon: Enum mismatch` | `library.tabs[0].icon is "rocket", and icon? says no: LIBRARY_ICONS.includes(value)` |
| Checking a full library of 1,400 entries | 0.02 ms | 0.14 ms | about 0.1 ms |

The readers were claude haiku and opus, four answers each, told nothing about TJS. The study, with the bar set before
anyone was asked, is `experiments/grok/trial-0.15.ts`.

**This file doesn't earn a new syntax.** The hand-written JavaScript is the longest, and was read and changed right
every time. What TJS gives here is a shorter file, a check nobody can forget to call, and a message that shows the
rule. What it costs is an example that has to be kept true: haiku made the change it was asked for 4 times of 4, and
each time left the first line saying something else.

**What came after (2026-12-30).** The four wrong changes are all refused by the compiler, and the trial never showed a
reader the refusal. Shown it, readers put such a file right 32 times of 32, with one edit each
(`experiments/grok/repair-0.15.ts`). One of the four wrote `true | false` in the example and `false` in the result, where
the call was made with `true`: the page didn't say which, and does now. And the owner decided that TJS is a language
([#6148](https://virta.tosijs.net/?6148)).

**And by the compiler (2027-01-01).** `library.test.ts` compiles the same file with the compiler itself too. It passes the app's tests, it
refuses the same libraries as the JavaScript written by hand, and its 17 examples and rules are as it says.

## What writing it showed about the page

- A field that may be left out needed a way to be said. `| null` does it, since `null == undefined`.
- `true` was read as only `true`. Haiku wrote `true | false` each time, so that is allowed.
- A rule can have an example of its own (`function part?(value: 0.5)`), which is tested like any other.
- Showing a rule's body makes a good message, and needs nothing written for it.
- One example has two jobs. As the list of what fields there are, it wants all of them. As a tested call, it wants
  few. Here the "first line" is 25 lines.
- What depends on the app's state, such as which pictures its config allows, can't be a rule. It stayed code.

## The second file, two ways (2027-01-01)

`src/settings.tjs` of tosijs-native reads an app's settings from a schema and decides what a stored value means. Much of
it takes whatever it is given, because saying what is wrong with it is the job. It is here as `settings.js` and
`settings.tjs.txt`, and `settings.test.ts` holds the two to each other. This time the compiler is the real one.

| | JavaScript | TJS |
| --- | --- | --- |
| Words and signs, without comments | 2,397 | 2,642 |
| Read right by fresh readers | 8 of 8 | 4 of 8 |
| Changed right the first time | 16 of 16 | 16 of 16 |
| What the file says of itself still true after the change | 8 of 8 | 8 of 8 |

The four that were read wrong are one mistake: haiku reads `raw == 1` as JavaScript does, where `'1' == 1` is true. Told in
a sentence, or with `===` in the file, it reads them right (`experiments/grok/settings-0.15.ts`).

**This file doesn't earn a new syntax either.** It is longer in TJS, by its examples. What a reader of the JavaScript has to
go by is its comments, and they were good, and were kept.

## The second file, in its app (2027-01-02)

`settings.tjs` was put into a copy of tosijs-native in place of the app's own, compiled by 0.15.0-rc.1 from npm, with the
other 13 files still in 0.14. Four of them import it.

| | before | with `settings.tjs` in 0.15 |
| --- | --- | --- |
| The app's tests | 312 pass | 312 pass |
| Its typecheck, with its types written by hand | passes | passes |
| The library, gzipped | 108.0 KB | 110.0 KB |
| `settingsFrom`, with 20 settings | 4 µs | 24 µs |

What it found:

- **A mistake that the app's tests let through.** With the limit of 25 values in a list changed to 2, all 312 pass.
  `tjs check` refuses the file, since a first line has a list of three. A toggle that reads 1 as off gets past both.
- **The types were wrong, and nothing in TJS showed it.** With what `tjs types` writes in place of the types by hand, the
  app's TypeScript complained 9 times of code that is right. `settingValue(…): { value: 30, valid: true }` says that `value`
  is a number, and for other settings it is text. What other calls give can be said with a `|`, and wasn't: the page
  didn't ask for it, and does now. With that said 7 were left, 6 of them the compiler's: of a list of several records,
  TypeScript couldn't ask each for what only one of them has. Mended. The last is a type of the app's that is narrower than "text".
- **A record whose names are the caller's own can't be said.** The settings of an app are `{ volume: …, sound: … }`, with
  names that the app chooses, and so is what is stored of them. `{ volume: 30 }` in a first line means that `volume` has to be
  there. What could be written was `{}!!`, which is any record and shows nothing, or a rule by hand. Since then there is
  `{ ['volume']: 30 }`, whose names are examples too.
- **Two versions in one project** need a few lines: both call their command `tjs`, both want every `.tjs` file, and what 0.15 writes
  imports `tjs-lang`, which is 0.14 there. `write(source, { run: 'tjs-15' })` from `tjs-15/compile`, in a plugin for the
  one file, was enough.

## What the first couldn't ask

The readers had the whole file in front of them. An agent that uses a library sees the lines a search finds, and has
to write the call. That is what the first line is for, and the next thing to measure.
