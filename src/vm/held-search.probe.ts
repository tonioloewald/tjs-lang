/**
 * Run by `held-search.test.ts` in a process of its own, on Bun and, bundled, in a real `node`. Each program calls
 * itself; in the innermost call, what is held, and which marked values are alive that no root reaches.
 * Prints one JSON line a program.
 */
import { readFileSync } from 'fs'
import { AgentVM, defineAtom } from './ast'

declare const gc: (() => void) | undefined
const bun = (globalThis as any).Bun
const collect = bun ? () => bun.gc(true) : gc!
const { limit, deep, len, programs } = JSON.parse(
  readFileSync(process.argv[2], 'utf8')
)
const heap = bun ? (await import('bun:jsc')).heapStats : undefined
/** (a WeakRef keeps what it was made with until the job ends) */
async function settled(): Promise<number> {
  for (let i = 0; i < 3; i++) {
    await new Promise((done) => setTimeout(done, 0))
    collect()
  }
  return heap ? heap().heapSize : process.memoryUsage().heapUsed
}

const ANY = { type: 'object', properties: {} } as any
let refs: WeakRef<object>[] = []
let inside: { held: number; loose: number } | undefined

const atoms = {
  mark: defineAtom(
    'mark',
    { type: 'object', properties: { k: { type: 'string' } } } as any,
    undefined,
    async ({ k }: any, ctx: any) => {
      if (ctx.state[k] && typeof ctx.state[k] === 'object')
        refs.push(new WeakRef(ctx.state[k]))
    },
    { cost: 0 }
  ),
  fail: defineAtom(
    'fail',
    { type: 'object', properties: { t: { type: 'string' } } } as any,
    undefined,
    async ({ t }: any) => {
      throw Object.assign(new Error('failed: ' + t), { config: { t } })
    },
    { cost: 0 }
  ),
  look: defineAtom(
    'look',
    ANY,
    undefined,
    async (_: any, ctx: any) => {
      if (inside) return
      const held = await settled()
      const rooted = new Set<unknown>()
      const walk = (v: any) => {
        if (!v || typeof v !== 'object' || rooted.has(v)) return
        rooted.add(v)
        for (const k of Object.keys(v)) if (typeof v[k] !== 'number') walk(v[k])
      }
      for (const root of ctx.heapRoots) walk(root)
      inside = {
        held,
        loose: refs.filter((r) => {
          const v = r.deref()
          return v !== undefined && !rooted.has(v)
        }).length,
      }
    },
    { cost: 0, timeoutMs: 0 }
  ),
}
for (const [seed, ast, trace] of programs) {
  const vm = new AgentVM(atoms as any, { coreAtoms: 'all' } as any)
  const run = (n: number, size: number, maxHeapBytes = limit) => {
    refs = []
    inside = undefined
    return vm.run(ast, { n, len: size }, {
      fuel: 1e8,
      timeoutMs: 60_000,
      maxHeapBytes,
      membraneMaxBytes: maxHeapBytes,
      trace,
    } as any)
  }
  // small values and all the room there is: nearly every program gets to the innermost call
  await run(deep, 8, 1 << 28)
  const small = inside as { loose: number } | undefined
  const made = refs.length
  refs = []
  const before = await settled()
  const r = await run(deep, len)
  const end = inside as { held: number; loose: number } | undefined
  console.log(
    JSON.stringify({
      seed,
      times: end ? (end.held - before) / limit : 0,
      loose: Math.max(small?.loose ?? 0, end?.loose ?? 0),
      marked: made,
      deep: !!small,
      inside: !!end,
      ended: r.error?.message ?? (r.result as any)?.said,
    })
  )
}
