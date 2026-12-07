/**
 * No native collection is keyed by a long guest string (0.14.5 re-review 7, M4).
 *
 * V8 hashes a string over 16,383 characters by its length alone, so equal-length long strings
 * share one chain in a native Map or Set and each lookup compares contents. Bun does not, so a
 * row run only on Bun cannot see the hazard: deleting the guard kept the suite green. The Node
 * rows here run the shipped bundle and compare time per fuel at 16,400 characters (past V8's
 * hashing length) against 16,000 (under it): the collision chains were ~30 to 90 times slower.
 */
import { describe, it, expect } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import {
  GuestKeyMap,
  GuestKeySet,
  V8_HASHED_LENGTH,
  guestKeyWork,
} from './guest-key-map'

const long = (i: number, len = V8_HASHED_LENGTH + 17) =>
  'k'.repeat(len - 8) + String(i).padStart(8, '0')

describe('GuestKeyMap behaves as a Map', () => {
  it('a differential over short, long, numeric, object, NaN and -0 keys', () => {
    const obj = {}
    const keys: unknown[] = [
      'a',
      '',
      long(1),
      long(2),
      long(1, 20_000),
      0,
      -0,
      NaN,
      1,
      obj,
      'x'.repeat(V8_HASHED_LENGTH),
      'x'.repeat(V8_HASHED_LENGTH + 1),
    ]
    const ours = new GuestKeyMap<unknown, number>()
    const native = new Map<unknown, number>()
    const ops: Array<[string, unknown, number?]> = []
    keys.forEach((k, i) => ops.push(['set', k, i]))
    keys.forEach((k) => ops.push(['has', k]))
    ops.push(['set', long(1), 99], ['delete', long(2)], ['delete', 'a'])
    // the same content as a different string object
    ops.push(
      ['has', long(1).slice(0)],
      ['get', 'k'.repeat(V8_HASHED_LENGTH + 9) + '00000001']
    )
    for (const [op, k, v] of ops) {
      const a = (ours as any)[op](k, v)
      const b = (native as any)[op](k, v)
      if (op !== 'set') expect([op, k, a]).toEqual([op, k, b])
      expect(ours.size).toBe(native.size)
    }
    for (const k of keys) expect(ours.get(k)).toBe(native.get(k))
    expect([...ours.values()].sort()).toEqual([...native.values()].sort())
  })
  it('GuestKeySet keeps membership like a Set', () => {
    const set = new GuestKeySet([long(1), long(1), 'a', NaN, NaN])
    expect(set.size).toBe(3)
    expect(set.has(long(1).slice(0))).toBe(true)
    expect(set.has(long(2))).toBe(false)
    set.delete(long(1))
    expect(set.size).toBe(2)
  })
  it('a long key costs its hashing; a short one nothing', () => {
    expect(guestKeyWork('short')).toBe(0)
    expect(guestKeyWork(1)).toBe(0)
    expect(guestKeyWork(long(1))).toBeGreaterThan(long(1).length)
  })
})

describe('under Node, against dist/, fuel tracks time for long keys', () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  /** 900 distinct strings of length L, then `body` repeated `reps` times. */
  const program = (body: string, reps: number) => `function f(L) {
  const base = 'x'.repeat(L - 4)
  const a = []
  let i = 0
  while (i < 900) { a.push(base + (1000 + i)); i = i + 1 }
  let j = 0
  while (j < ${reps}) { ${body}; j = j + 1 }
  return { n: a.length }
}`
  const CASES: Record<string, string> = {
    'a guest Set built from them': program('const s = Set(a)', 20),
    'Set intersection': program('const s = Set(a).intersection(a)', 10),
    'memoize keyed by each': program(
      `let k = 0
  while (k < 900) { const v = memoize({ key: a[k], steps: [] }); k = k + 1 }`,
      3
    ),
    'returned through the result door': `function f(L) {
  const base = 'x'.repeat(L - 4)
  const a = []
  let i = 0
  while (i < 1500) { a.push(base + (1000 + i)); i = i + 1 }
  return { a }
}`,
  }
  for (const [name, src] of Object.entries(CASES))
    it(
      name,
      async () => {
        if (!existsSync(dist)) {
          // dist/ is built before the tests in CI; a skip there would read as a pass
          expect(process.env.CI).toBeUndefined()
          return
        }
        const script = `
        const { transpile } = await import(${JSON.stringify(lang)})
        const { AgentVM } = await import(${JSON.stringify(dist)})
        const ast = transpile(${JSON.stringify(src)}).ast
        const run = async (L) => {
          const t = performance.now()
          const r = await new AgentVM().run(ast, { L }, { fuel: 1e7, maxHeapBytes: 512 * 1024 * 1024, timeoutMs: 120000 })
          return { ms: performance.now() - t, fuel: r.fuelUsed, error: r.error?.message }
        }
        await run(16000) // warm
        const short = await run(16000)
        const long = await run(16400)
        console.log(JSON.stringify({ short, long }))
      `
        const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const out = await new Response(proc.stdout).text()
        const err = await new Response(proc.stderr).text()
        await proc.exited
        const line = out.trim().split('\n').pop() ?? ''
        expect(line.startsWith('{') ? '' : err.slice(0, 500)).toBe('')
        const { short, long: lng } = JSON.parse(line)
        expect(short.error).toBeUndefined()
        expect(lng.error).toBeUndefined()
        const perFuel = (x: any) => x.ms / x.fuel
        // native collision chains made this 30 to 90 times; hashing by content keeps it near 1
        expect(perFuel(lng) / perFuel(short)).toBeLessThan(5)
      },
      240_000
    )
})
