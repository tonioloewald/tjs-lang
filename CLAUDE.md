# CLAUDE.md

> The practices that all tosijs projects share are at https://github.com/tonioloewald/tosijs-coding-practices, and beside
> this repo if it is checked out there (`../tosijs-coding-practices/README.md`). Read its index first. This file says what
> is particular to tjs-lang, and wins where the two disagree.

**tjs-lang** is the compiler of TJS: JavaScript with a few of its mistakes fixed, and with types that run.
[One page](docs/tjs.md) has the whole language. [Decisions](docs/decisions.md) says why it is so, and what was tried on
readers. [The plan](docs/plan.md) says how the compiler is made, and what it does where the page is silent.

0.14 is a different program under the same name. It gets fixes only, on its own branch. Nothing is copied from it, or from
tosijs-vm or tosijs-wasm, which were parts of it: a `.tjs` file imports them as packages.

## Rules

- **The page comes first.** A feature is a sentence on the page before it is code. What can't be said simply there
  doesn't go in, and the page may not grow by much: [the plan](docs/plan.md) has its count of words.
- **Five questions decide on a feature**, the owner's: is it readable, writable, expressive, easy to teach, easy to debug?
  Four of them can be measured, by asking readers who know nothing of it (`bun scripts/grok.ts`, at most 100 calls a run
  unless the owner says more).
- **A language, and not a library.** Examples and rules for JavaScript or TypeScript alone were considered and refused.
- **A type says something that runs.** An example or a rule, and nothing that is only for the compiler. If the two
  disagree, the type is wrong.
- **Nothing is accepted and then ignored.** What someone would expect to be checked is checked, or refused with what to
  write instead, or counted as not tried.
- **Each refusal says what to write.** People meet the language through its messages. So do agents.
- **One dependency**, acorn, pinned to a version: its insides are used, and aren't a promise.

## Working here

```sh
bun install          # sets up the hook that runs `bun run check` before each commit
bun run check        # types, lint, format and every test: 20 seconds
bun run format       # mends what can be mended
bun run make         # dist/, which is the package
bun src/tjs.ts check <path>
```

Never skip the hook with `--no-verify`. Fix what fails.

| File | What it does |
| --- | --- |
| `src/tjs.ts` | the command: `tjs check`, `tjs build`, `tjs types` |
| `src/load.ts`, `loader.ts` | `tjs-lang/load`: Node and Bun import `.tjs`, and so does a bundle |
| `src/compile.ts` | `tjs-lang/compile`: the compiler, for a program |
| `src/read.ts` | reads a module: acorn's parser, and the few things the page adds |
| `src/outside.ts` | refuses what comes from outside and has no example |
| `src/never.ts` | refuses a comparison that the first line says can never be true |
| `src/write.ts` | writes the JavaScript: the author's text, changed where TJS means something else |
| `src/calls.ts` | calls each first line, and says where the answer is another |
| `src/calls-child.ts` | the process that does it, since that runs the file |
| `src/answer.ts` | where an answer parts from what a first line shows |
| `src/declare.ts` | the `.d.ts` of a module |
| `src/run.ts` | `tjs-lang`: what that JavaScript imports, and what JavaScript may import too |
| `src/fits.ts` | what an example accepts, and what is wrong with a value that it doesn't |
| `src/same.ts` | `==`, and its relative that looks inside |
| `src/place.ts` | how a message names a value and quotes it |
| `experiments/` | what was tried on readers: a study, its answers and its report |

What comes out is the author's text with edits at known places, so every line keeps its number. Keep it that way: it is
what makes an error in the output point at the source, without a map.

### Tests

- A bug gets a test that fails before it is fixed.
- **Break it.** A new part of the compiler is done when each of its lines has been taken out or turned round and a test
  failed each time. That found more holes in the tests than reading them did.
- Generated programs are held to an interpreter of the page (`write.test.ts`), and JavaScript to acorn's own tree and to
  every module in `node_modules` (`read.test.ts`). When one of those disagrees, the page decides which is wrong.
- What a document shows is run (`docs.test.ts`, and the page in `read.test.ts`). Change the two together.
- No test may need the network, a model or a clock that is quick.

## Releases

By `.github/workflows/publish.yml`, a copy of the shared template: change it there and not here. It runs every check on the
tag, makes the package, and waits for the owner's approval at npm. Nothing is published from a laptop.

1. The version in `package.json`, and what changed in `CHANGELOG.md`. Push.
2. `gh workflow run publish.yml -f tag=<branch> -f dry_run=true`: everything but publishing.
3. **With the owner's go, each time:** `git tag -a v<version>`, push the tag, and
   `gh workflow run publish.yml -f tag=v<version>`.
4. Start `bun ../tosijs-coding-practices/tools/publish-watch.ts --tag v<version> --project tjs-lang` in the background. It
   asks the owner when npm is ready for the approval. Don't ask before.

A release has every earlier one in its history (`bun run test:release`), so a fix to 0.14 that applies here is merged or
made again first.

## Work

On [the Virta board](https://virta.tosijs.net/host/#?virta.scope=tjs-lang): `virta brief`, `virta show #n`, `virta work #n`,
`virta new "…" --project tjs-lang`. What we need of another tosijs project goes on that project's board. Commits end
with `(board #n)`. GitHub's issues are for people who use the package.

This repo is public. What is wrong with a released version and could be used against somebody stays out of commits, cards and
documents until the fix is out.

Work isn't finished until it is pushed.
