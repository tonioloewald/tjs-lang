/**
 * Runs one program to its heap limit, or to just short of it, and there measures how many times the limit
 * the engine holds. A probe for `engine-bytes.test.ts` and `memory-search.test.ts` (`readAtLimit`), in a
 * process of its own on Node or Bun: `node --expose-gc probe.mjs <ast.js> <programs.json> <name> [turns]`.
 *
 * Without `turns` it says how many the program takes to reach the limit. With it, the program runs that
 * far, once, and is measured. The two are never one process: what a full run held may still be there when
 * the next begins (Bun), or for good (Node), and a baseline read then hid all of it, or none.
 */
import { readFileSync } from 'node:fs'

const [vmFile, programs, name, turns] = process.argv.slice(2)
const bun = (globalThis as any).Bun
const heap = bun ? await import('bun:jsc' as string) : undefined
/**
 * On Bun `heapSize` leaves out most of what a short text or a name is: its body is a block of the
 * allocator's, 32 bytes for two letters, and only the characters are told to the collector (`extra`). So
 * the pages of small blocks are read too, and the pages of large ones, to tell whose the characters are.
 */
const reading = (): {
  heap: number
  extra: number
  small: number
  large: number
} => {
  for (let i = 0; i < 3; i++)
    if (bun) bun.gc(true)
    else (globalThis as any).gc()
  if (!heap)
    return {
      heap: process.memoryUsage().heapUsed,
      extra: 0,
      small: 0,
      large: 0,
    }
  const stats = heap.heapStats()
  let small = 0
  let large = 0
  for (const bin of stats.mimalloc.page_bins)
    if (bin.block_size <= 1024) small += bin.current * bin.page_size
    else large += bin.current * bin.page_size
  return { heap: stats.heapSize, extra: stats.extraMemorySize, small, large }
}
/** What was added between two readings. Each part has its own baseline, and none hides another. */
function added(from: ReturnType<typeof reading>, to: typeof from): number {
  const more = (part: keyof typeof from) => Math.max(0, to[part] - from[part])
  // characters the large blocks don't account for are in the small ones, and in `heap` already
  const inSmall = Math.max(0, more('extra') - more('large'))
  return to.heap - from.heap + Math.max(0, more('small') - inSmall)
}

const { AgentVM, defineAtom } = await import(vmFile)
const input = { type: 'object', properties: { i: { type: 'number' } } }
const SHORT = 40
let at = 0
let full: ReturnType<typeof reading> | undefined
const atom = (op: string, does: (i: number) => void) =>
  defineAtom(op, input, undefined, async ({ i }: any) => does(i), { cost: 0 })
const vm = new AgentVM(
  {
    // called now and then: the VM notes each call of a host's atom in a WeakMap, whose table of dead
    // entries an engine empties when it likes (128 bytes a call on Node, and none of it the program's)
    tick: atom('tick', (i) => void (at = i)),
    measure: atom('measure', () => void (full = reading())),
  },
  { coreAtoms: 'all' }
)
const { ast, args, fuel, limit, trace } = JSON.parse(
  readFileSync(programs, 'utf8')
)[name]
// (a list with gaps, which JSON can't say and a program in 0.14 can't make)
if (args.h)
  for (const i of args.h.keys()) if (args.h[i] === null) delete args.h[i]
const run = (n: number) =>
  vm.run(
    ast,
    { ...args, n },
    {
      fuel,
      maxHeapBytes: limit,
      trace,
      // (the process has less than this: `readAtLimit`)
      timeoutMs: 600_000,
      capabilities: { random: { next: Math.random } },
    }
  )

if (turns === undefined) {
  const all = await run(1e9)
  console.log(JSON.stringify({ turns: at, stopped: all.error?.message }))
} else {
  // First as many turns in short runs, each letting go of what it held. An engine compiles a program that
  // goes on, about 3 MB of code on Node, once: it is not what the run holds (a loop that keeps nothing
  // has as much after 200,000 turns as after 38,000).
  for (let i = 0; i < SHORT; i++) await run(Math.ceil(Number(turns) / SHORT))
  // (and a few of one turn: Bun may hold on to the last run's value)
  for (let i = 0; i < 5; i++) await run(1)
  await new Promise((f) => setTimeout(f, 20))
  const empty = reading()
  const r = await run(Number(turns))
  console.log(
    JSON.stringify({
      error: r.error?.message,
      times: added(empty, full!) / limit,
    })
  )
}
