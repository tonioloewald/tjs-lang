/**
 * A string comparison is charged for the characters it can read (0.14.5 re-review 9, M2).
 *
 * Two long strings that differ only at the end are compared character by character. The operators
 * (`===`, `<`, …), an array's `includes`/`indexOf`/`lastIndexOf` and a guest Set's `remove` were
 * priced as constants (the array scans per element), so 2,000 strings of 16,000 characters ran 0.7
 * to 1.1 ms per fuel on both engines: 7 to 19 s of CPU for a 10,000-fuel hosted run. The CLASS is
 * every string comparison the VM performs for a guest outside what is priced elsewhere (`sort`'s
 * comparisons, a Schema `const`/`enum` check), so every such site is a row, on Bun and on Node
 * against dist/.
 *
 * How the rows measure, because the first version passed with the old pricing:
 *   - the strings are FLAT and distinct (`toUpperCase` builds each one): `base + suffix` strings
 *     share one `base` object, and the engines skip the shared part by pointer, reading nothing;
 *   - the verdict is the MARGINAL cost: time per fuel between k1 and k2 comparisons. Building the
 *     strings costs fuel per character, so a whole-run figure is mostly the build; an attacker
 *     builds once and compares many times, and the margin is what that costs.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import { PACE_TAG, withinPace } from './pace-verdict.probe'

/** n flat strings of length L that differ only in their last characters, a probe of that length
 * not among them, then `step` k times. */
const scan =
  (n: number, step: string, setup = '') =>
  (k: number) =>
    `function f(L) {
  const arr = []
  let i = 0
  while (i < ${n}) { arr.push(('x'.repeat(L - 6) + (100000 + i)).toUpperCase()); i = i + 1 }
  const probe = ('x'.repeat(L - 6) + '999999').toUpperCase()
  ${setup}
  let j = 0
  while (j < ${k}) { ${step}; j = j + 1 }
  return { ok: 1 }
}`
/** Two flat strings of length L + 1 that differ only at the end, compared k times. A loop step
 * costs ~3 fuel in atom steps, which absorbs a 1M-character compare (17 to 63 µs on Node and Bun),
 * so the operator rows compare 30M characters: what the default heap admits, and what an attacker
 * would pick. */
const operator = (op: string) => (k: number) =>
  `function f(L) {
  const a = ('y'.repeat(L) + 'a').toUpperCase()
  const b = ('y'.repeat(L) + 'b').toUpperCase()
  let j = 0
  while (j < ${k}) { const e = a ${op} b; j = j + 1 }
  return { ok: 1 }
}`

/** name -> [program for k comparisons, L, k1, k2] */
const CASES: Record<string, [(k: number) => string, number, number, number]> = {
  '=== on two long strings': [operator('==='), 30_000_000, 10, 210],
  '< on two long strings': [operator('<'), 30_000_000, 10, 210],
  'array includes': [
    scan(500, 'const e = arr.includes(probe)'),
    16000,
    20,
    120,
  ],
  'array indexOf': [scan(500, 'const e = arr.indexOf(probe)'), 16000, 20, 120],
  'array lastIndexOf': [
    scan(500, 'const e = arr.lastIndexOf(probe)'),
    16000,
    20,
    120,
  ],
  // past V8 hashing length (under it, both engines answer from cached hashes). This row guards the
  // overall rate; it does not tell the old pricing from the new: the index work (hashing the member
  // twice) was already priced and outweighs the scan on both engines (re-review 9 found it milder)
  'Set remove (the last member: the whole scan)': [
    scan(
      3000,
      's.remove(last); s.add(last)',
      `const s = Set(arr)
  const last = arr[arr.length - 1]`
    ),
    16400,
    5,
    45,
  ],
}

const RUN = { fuel: 1e8, maxHeapBytes: 512 * 1024 * 1024, timeoutMs: 120_000 }

/** The old pricing ran these at 1 to 3 ms per marginal fuel; the fuel's pace is ~34 µs. */
const CEILING_US = 100
function judge(name: string, r1: any, r2: any) {
  expect([r1.error, r2.error]).toEqual([undefined, undefined])
  const usPerFuel = ((r2.ms - r1.ms) * 1000) / (r2.fuel - r1.fuel)
  expect({
    name,
    usPerFuel,
    ok: withinPace(usPerFuel, CEILING_US),
  }).toMatchObject({
    ok: true,
  })
}

describe(`string comparisons are charged by what they read (Bun)${PACE_TAG}`, () => {
  for (const [name, [src, L, k1, k2]] of Object.entries(CASES))
    it(
      name,
      async () => {
        const run = async (k: number) => {
          const ast = transpile(src(k)).ast
          const t = performance.now()
          const r = await new AgentVM().run(ast, { L }, RUN)
          return {
            ms: performance.now() - t,
            fuel: r.fuelUsed,
            error: r.error?.message,
          }
        }
        await run(k1) // warm
        judge(name, await run(k1), await run(k2))
      },
      120_000
    )
})

describe(`string comparisons are charged by what they read (Node, against dist/)${PACE_TAG}`, () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  let results: Record<string, any> = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const cases = Object.fromEntries(
      Object.entries(CASES).map(([name, [src, L, k1, k2]]) => [
        name,
        { L, k1: src(k1), k2: src(k2) },
      ])
    )
    const script = `
      const { transpile } = await import(${JSON.stringify(lang)})
      const { AgentVM } = await import(${JSON.stringify(dist)})
      const cases = ${JSON.stringify(cases)}
      const out = {}
      for (const [name, c] of Object.entries(cases)) {
        const run = async (src) => {
          const ast = transpile(src).ast
          const t = performance.now()
          const r = await new AgentVM().run(ast, { L: c.L }, ${JSON.stringify(
            RUN
          )})
          return { ms: performance.now() - t, fuel: r.fuelUsed, error: r.error?.message }
        }
        await run(c.k1)
        out[name] = { r1: await run(c.k1), r2: await run(c.k2) }
      }
      console.log(JSON.stringify(out))
    `
    const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 300_000,
      killSignal: 'SIGKILL',
    })
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    if (line.startsWith('{')) results = JSON.parse(line)
    else failure = err.slice(0, 800)
  }, 600_000)
  for (const name of Object.keys(CASES))
    it(name, () => {
      if (!existsSync(dist)) {
        // dist/ is built before the tests in CI; a skip there would read as a pass
        expect(process.env.CI).toBeUndefined()
        return
      }
      expect(failure).toBe('')
      judge(name, results[name].r1, results[name].r2)
    })
})
