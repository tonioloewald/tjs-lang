<!--{"hidden": true}-->

# TJS 0.15, being written

The compiler of [the one page](../docs/tjs-0.15.md), by [the plan](../docs/tjs-0.15-plan.md). It imports nothing from
`../src`, which is 0.14 and gets fixes only, and nothing there imports this.

| File | What it does |
| --- | --- |
| `src/read.ts` | reads a module: acorn's parser, and the few things the page adds |

`cd core && bun test src` runs its whole check.
