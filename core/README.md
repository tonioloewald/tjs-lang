<!--{"hidden": true}-->

# TJS 0.15, being written

The compiler of [the one page](../docs/tjs-0.15.md), by [the plan](../docs/tjs-0.15-plan.md). It imports nothing from
`../src`, which is 0.14 and gets fixes only, and nothing there imports this.

| File | What it does |
| --- | --- |
| `src/tjs.ts` | the command: `tjs check`, `tjs build`, `tjs types` |
| `src/load.ts` | `tjs-lang/load`: Node and Bun import `.tjs`, and so does a bundle |
| `src/compile.ts` | `tjs-lang/compile`: the compiler, for a program |
| `src/read.ts` | reads a module: acorn's parser, and the few things the page adds |
| `src/outside.ts` | refuses what comes from outside and has no example |
| `src/write.ts` | writes the JavaScript: the author's text, changed where TJS means something else |
| `src/calls.ts` | calls each first line, and says where the answer is another |
| `src/calls-child.ts` | the process that does it, since that runs the file |
| `src/answer.ts` | where an answer parts from what a first line shows |
| `src/declare.ts` | the `.d.ts` of a module |
| `src/loader.ts` | what `load.ts` is made of |
| `src/run.ts` | what that JavaScript imports, and what JavaScript may import too |
| `src/fits.ts` | what an example accepts, and what is wrong with a value that it doesn't |
| `src/same.ts` | `==`, and its relative that looks inside |
| `src/place.ts` | how a message names a value and quotes it |

`cd core && bun run test` runs its whole check. `bun make.ts` makes `dist/`, which is what a project installs:

```
tjs check src          # is every file TJS, and does every first line give what it shows?
tjs build src dist     # the same, and then a .js and a .d.ts of each
tjs types src          # only a .d.tjs.ts beside each, where TypeScript imports the .tjs files
node --import tjs-lang/load app.tjs
```
