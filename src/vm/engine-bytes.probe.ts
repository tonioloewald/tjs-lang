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
const used = () => {
  for (let i = 0; i < 3; i++)
    if (bun) bun.gc(true)
    else (globalThis as any).gc()
  return heap ? heap.heapStats().heapSize : process.memoryUsage().heapUsed
}

const { AgentVM, defineAtom } = await import(vmFile)
const input = { type: 'object', properties: { i: { type: 'number' } } }
const SHORT = 40
let at = 0
let held = 0
const atom = (op: string, does: (i: number) => void) =>
  defineAtom(op, input, undefined, async ({ i }: any) => does(i), { cost: 0 })
const vm = new AgentVM(
  {
    // called now and then: the VM notes each call of a host's atom in a WeakMap, whose table of dead
    // entries an engine empties when it likes (128 bytes a call on Node, and none of it the program's)
    tick: atom('tick', (i) => void (at = i)),
    measure: atom('measure', () => void (held = used())),
  },
  { coreAtoms: 'all' }
)
const { ast, args, fuel, limit } = JSON.parse(readFileSync(programs, 'utf8'))[
  name
]
const run = (n: number) =>
  vm.run(
    ast,
    { ...args, n },
    {
      fuel,
      maxHeapBytes: limit,
      timeoutMs: 60_000,
      capabilities: { random: { next: Math.random } },
    }
  )

if (turns === undefined) {
  const full = await run(1e9)
  console.log(JSON.stringify({ turns: at, stopped: full.error?.message }))
} else {
  // First as many turns in short runs, each letting go of what it held. An engine compiles a program that
  // goes on, about 3 MB of code on Node, once: it is not what the run holds (a loop that keeps nothing
  // has as much after 200,000 turns as after 38,000).
  for (let i = 0; i < SHORT; i++) await run(Math.ceil(Number(turns) / SHORT))
  await new Promise((f) => setTimeout(f, 20))
  const empty = used()
  const r = await run(Number(turns))
  console.log(
    JSON.stringify({ error: r.error?.message, times: (held - empty) / limit })
  )
}
