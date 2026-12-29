/**
 * A VALUE THAT HOLDS ITSELF ENDS THE RUN, NOT THE HOST.
 *
 * Native `flat` looks for no cycle and doubles at each level of `a = [a, a]`; a host atom's cost
 * function reads its input before the atom runs. Both are one synchronous call, which neither the
 * fuel nor the timeout can stop, so what each reads has to be bounded first.
 *
 * Each program runs in a process of its own, killed after ten seconds: if this breaks, the test
 * fails and doesn't hang. This can't see a native method nobody has listed here.
 */
import { describe, it, expect } from 'bun:test'
import { join } from 'node:path'
import { transpile } from '../lang/core'

const VM = join(import.meta.dir, 'index.ts')
const SCHEMA = join(import.meta.dir, '../schema/index.ts')

/** A host's atom, priced by the size of its input, which it counts as a host would: every path. */
const COUNTED = `
    const { s } = await import(${JSON.stringify(SCHEMA)})
    const size = (v) => {
      let n = 0
      const stack = [v]
      while (stack.length) {
        const x = stack.pop()
        n++
        if (x !== null && typeof x === 'object')
          for (const k of Object.keys(x)) stack.push(x[k])
      }
      return n
    }
    const counted = defineAtom(
      'counted',
      s.object({ tree: s.any }),
      s.number,
      async ({ tree }) => size(tree),
      { cost: ({ tree }) => size(tree) / 100 }
    )
    const atoms = { counted }`

async function runs(source: string, opts = {}, counted = false) {
  const { ast } = transpile(source)
  const code = `
    const { AgentVM, defineAtom } = await import(${JSON.stringify(VM)})
    ${counted ? COUNTED : 'const atoms = {}'}
    const vm = new AgentVM(atoms)
    const r = await vm.run(${JSON.stringify(ast)}, {}, ${JSON.stringify(opts)})
    // Bun gives it in kilobytes on every system
    const peakMB = process.resourceUsage().maxRSS / 1024
    console.log(JSON.stringify({ result: r.result, error: r.error?.message, peakMB }))`
  const child = Bun.spawn(['bun', '-e', code], { stdout: 'pipe' })
  const timer = setTimeout(() => child.kill(), 10_000)
  const out = await new Response(child.stdout).text()
  await child.exited
  clearTimeout(timer)
  if (!out) throw new Error('no answer in ten seconds')
  return JSON.parse(out) as { result: any; error?: string; peakMB: number }
}

const flat = (build: string, depth: string) => `function f() {
  const a = []
  ${build}
  return { n: a.flat(${depth}).length }
}`

/** `start` in `levels` lists of two, each holding the last twice. */
const doubled = (start: string, levels: number, end: string) => `function f() {
  let a = ${start}
  let i = 0
  while (i < ${levels}) {
    a = [a, a]
    i = i + 1
  }
  ${end}
}`

describe('flat of a list that holds itself', () => {
  for (const depth of ['35', '1000000000', 'Infinity'])
    it(`is refused at depth ${depth}`, async () => {
      const r = await runs(flat('a.push(a, a)', depth))
      expect(r.error).toMatch(/Heap limit exceeded|Out of Fuel/)
    }, 20_000)

  it('is refused when it holds itself once', async () => {
    const r = await runs(flat('a.push(a)', 'Infinity'))
    expect(r.error).toMatch(/Heap limit exceeded|Out of Fuel/)
  }, 20_000)

  it('and the walk that finds out holds little itself', async () => {
    // 64 MB is the ceiling; a program that does nothing is measured too, for the engine's own share
    const quiet = await runs(flat('a.push(1)', '1'), { fuel: 1e6 })
    const r = await runs(flat('a.push(a)', 'Infinity'), { fuel: 1e6 })
    expect(r.error).toMatch(/Heap limit exceeded/)
    expect(r.peakMB - quiet.peakMB).toBeLessThan(150)
  }, 20_000)

  it('still answers as JavaScript does where that is small', async () => {
    const js: any[] = []
    js.push(js, js, 1)
    for (const depth of [1, 2, 5]) {
      const r = await runs(flat('a.push(a, a, 1)', String(depth)))
      expect(r.error).toBeUndefined()
      expect(r.result).toEqual({ n: (js as any).flat(depth).length })
    }
  }, 20_000)

  it('and a list shared many times over is counted for each', async () => {
    const r = await runs(
      doubled('[1]', 24, 'return { n: a.flat(30).length }'),
      { maxHeapBytes: 1 << 20 }
    )
    expect(r.error).toMatch(/Heap limit exceeded/)
  }, 20_000)
})

describe("a host atom's cost function reads the copy the boundary made", () => {
  const ask = `const n = counted({ tree: a })
  return { n }`

  it('so a value that holds itself is refused', async () => {
    const r = await runs(
      `function f() {
  const a = []
  a.push(a)
  ${ask}
}`,
      {},
      true
    )
    expect(r.error).toMatch(/cycl|circular/i)
  }, 20_000)

  it('one that holds no cycle is priced and answered', async () => {
    const r = await runs(doubled('{}', 4, ask), {}, true)
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ n: 31 })
  }, 20_000)

  it('and so is one shared more times than could cross', async () => {
    const r = await runs(doubled('{}', 40, ask), {}, true)
    expect(r.error).toBeDefined()
  }, 20_000)
})
