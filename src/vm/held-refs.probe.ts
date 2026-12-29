/**
 * Run by `held-refs.test.ts` in a process of its own, on Bun and, bundled, in a real `node`: which values are
 * alive, in calls inside each other, that no heap root reaches. Prints one JSON line a program.
 */
import { AgentVM, defineAtom } from './ast'

declare const gc: (() => void) | undefined
const collect = (globalThis as any).Bun
  ? () => (globalThis as any).Bun.gc(true)
  : gc!

const ANY = { type: 'object', properties: {} } as any
/** What a program marked (`v`, in its scope), and what a host's atom threw. */
let refs: WeakRef<object>[] = []
let found: { alive: number; loose: number; marked: number }

const mark = defineAtom('mark', ANY, undefined, async (_: any, ctx: any) => {
  refs.push(new WeakRef(ctx.state.v))
})
const fail = defineAtom('fail', ANY, undefined, async () => {
  const thrown = Object.assign(new Error('failed'), { config: [1, 2, 3] })
  refs.push(new WeakRef(thrown))
  throw thrown
})
const look = defineAtom(
  'look',
  ANY,
  undefined,
  async (_: any, ctx: any) => {
    // (a WeakRef keeps what it was made with until the job ends)
    for (let i = 0; i < 4; i++) {
      await new Promise((done) => setTimeout(done, 0))
      collect()
    }
    const alive = refs.map((r) => r.deref()).filter((v) => v !== undefined)
    const rooted = new Set<unknown>()
    const walk = (v: any) => {
      if (!v || typeof v !== 'object' || rooted.has(v)) return
      rooted.add(v)
      if (v instanceof Map) for (const e of v) walk(e)
      // (a scope's names, and what the VM keeps a stand-in for)
      for (const k of Object.keys(v)) walk(v[k])
    }
    for (const root of ctx.heapRoots) walk(root)
    found = {
      alive: alive.length,
      loose: alive.filter((v) => !rooted.has(v)).length,
      marked: refs.length,
    }
  },
  { cost: 0, timeoutMs: 0 }
)
for (const [name, ast, trace, args] of JSON.parse(process.argv[2])) {
  refs = []
  found = { alive: -1, loose: -1, marked: 0 }
  const vm = new AgentVM(
    { mark, look, fail } as any,
    { coreAtoms: 'all' } as any
  )
  const r = await vm.run(ast, args ?? {}, {
    fuel: 1e7,
    timeoutMs: 60_000,
    trace,
    // (each program that runs starts another copy of itself)
    capabilities: { code: { transpile: () => structuredClone(ast) } },
  } as any)
  console.log(
    JSON.stringify({ name, trace, ...found, error: r.error?.message })
  )
}
