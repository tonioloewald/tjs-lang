/**
 * A SEARCH FOR MEMORY THE LIMIT DOES NOT SEE.
 *
 * `engine-bytes.test.ts` holds the kinds of value we have thought of. This makes random programs that
 * mix them, keeps what each makes until the run is at `maxHeapBytes`, and asks the engine what it
 * holds. It found that Bun keeps a list beside the table that replaces it (40 times its count), and
 * leaves twice the room in a list that grew from its front.
 *
 * A failure is a price to correct in `held-bytes.ts`: find the kind, add its row to `engine-bytes`.
 * `MEMORY_SEED=<n> MEMORY_N=1 bun test src/vm/memory-search.test.ts` runs one again and prints it;
 * a large `MEMORY_N` searches further. It can't see what a run holds for a moment and lets go of, or
 * helpers and sub-agents. Not timed; Node reads `dist/`, so build first.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, rmSync } from 'fs'
import { transpile } from '../lang/core'
import {
  DIST,
  ENGINES,
  probeFolder,
  readAtLimit,
  type AtLimit,
} from './read-at-limit.probe'
import { IN_DOGFOOD } from './pace-verdict.probe'

const N = Number(process.env.MEMORY_N ?? 60)
const SEED = Number(process.env.MEMORY_SEED ?? 1)
/** What we promise: a run holds no more than this many times its limit. */
const TIMES = 2.5
const PARTS = 2
const LIMITS = { node: 4, Bun: 12 }

function rng(seed: number) {
  let a = (seed * 2654435761) >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  return {
    int,
    pick: <T>(x: readonly T[]) => x[int(x.length)],
    chance: (p: number) => next() < p,
  }
}
function body(seed: number) {
  const r = rng(seed)
  let n = 0
  const lines: string[] = []
  const fresh = () => `t${n++}`
  const name = (e: string) => {
    const t = fresh()
    lines.push(`const ${t} = ${e}`)
    return t
  }
  const key = (j: number) =>
    r.pick([
      `'a${j}'`,
      `'k${j}_' + i`,
      `'n' + ((i * ${2 * j + 1}) % 37)`,
      `'${r.int(3000)}'`,
      `\`\${(i * ${j + 1}) % ${10 + r.int(5000)}}\``,
      `'${'long'.repeat(1 + r.int(12))}${j}'`,
    ])
  const text = () =>
    r.pick([
      `'k' + i`,
      `'é' + i`,
      `\`\${i}-\${i}\``,
      `'${'x'.repeat(r.int(60))}' + i`,
      `text.slice(i % 50, i % 50 + ${r.int(40)})`,
      `(i${" + 'a'".repeat(1 + r.int(40))})`,
      `('b' + i)${".concat('c')".repeat(1 + r.int(20))}`,
      `('a' + (i % 10))`,
      `String.fromCharCode(900 + (i % 99))`,
      `'A'.toLowerCase()`,
      `'ab'.replace('b', '')`,
      `('a' + i).padEnd(${r.int(80)}, 'yz')`,
      `('q' + i).repeat(${1 + r.int(5)})`,
      `('A' + i).toLowerCase()`,
      `i.toFixed(${r.int(5)})`,
      `JSON.stringify([i, i])`,
    ])
  const val = (d: number): string => {
    if (d <= 0)
      return r.pick(['i', 'i + 0.5', 'true', 'null', text(), '[]', '{}'])
    const v = () => val(d - 1 - r.int(2))
    const many = () => 1 + (r.chance(0.2) ? r.int(40) : r.int(4))
    return r.pick<() => string>([
      () => 'i + 0.25',
      text,
      () => `[${Array.from({ length: many() }, v).join(', ')}]`,
      () =>
        `{ ${Array.from({ length: many() }, (_, j) => `p${j}: ${v()}`).join(
          ', '
        )} }`,
      () =>
        `Object.fromEntries([${Array.from(
          { length: many() },
          (_, j) => `[${key(j)}, ${v()}]`
        ).join(', ')}])`,
      () => `{ ...${name(v2obj(d))}, z${r.int(9)}: ${v()} }`,
      () => {
        const o = name(v2obj(d))
        lines.push(
          `Object.assign(${o}, Object.fromEntries([[${key(1)}, ${v()}]]))`
        )
        return o
      },
      () => {
        const l = name(`nums.slice(0, ${r.int(200)})`)
        lines.push(
          r.pick([
            `${l}.splice(0, ${r.int(200)})`,
            `${l}.push(${v()})`,
            `${l}.fill(${v()})`,
            `${l}.reverse()`,
            `${l}.unshift(${v()})`,
            `${l}.pop()`,
            `${l}.push(0.5)\n ${l}.push('a')`,
            `${l}.fill(0.5)\n ${l}.push('a')`,
          ])
        )
        return l
      },
      () => `nums.slice(${r.int(100)}, ${r.int(200)})`,
      () => `(${text()}).split('${r.pick(['', '-', ',', 'x'])}')`,
      () => `Set([${Array.from({ length: many() }, v).join(', ')}])`,
      () => {
        const s = name(`Set([${v()}])`)
        lines.push(`${s}.add(${v()})`)
        if (r.chance(0.3)) lines.push(`${s}.clear()`)
        return s
      },
      () => `Date(i * 1000)`,
      () =>
        `JSON.parse(${r.pick([
          'text2',
          'JSON.stringify({ a: i, b: [i] })',
          `'[' + i + ',{"${r.int(3000)}":1.5}]'`,
        ])})`,
      () => {
        const t = fresh()
        lines.push(
          `const ${t} = nums.slice(0, ${r.int(
            20
          )}).map((x) => ({ x, y: ${r.pick([
            'i',
            '[x]',
            "'m' + i",
            'x + 0.5',
          ])} }))`
        )
        return t
      },
      () => {
        const t = fresh()
        lines.push(
          `const ${t} = nums.slice(0, ${r.int(60)}).filter((x) => x % 2 === 0)`
        )
        return t
      },
      () => `[${v()}, ${v()}].concat(${`[${v()}]`})`,
      () => `Object.entries(${name(v2obj(d))})`,
      () => `Object.keys(${name(v2obj(d))})`,
      () => `[[${v()}], [${v()}]].flat()`,
      () => `Array.from({ length: ${r.int(50)} })`,
    ])()
  }
  const v2obj = (d: number) =>
    `{ ${Array.from(
      { length: 1 + r.int(20) },
      (_, j) => `w${j}: ${d > 1 ? val(0) : 'i'}`
    ).join(', ')} }`
  // (Bun gives a list room for the longest its line of the VM has made)
  if (r.chance(0.3)) name(`[${Array(25).fill('i').join(', ')}]`)
  const e = val(3)
  lines.push(`const o = ${e.startsWith('{') ? e : e}`)
  const [init, hold] = r.pick([
    ['[]', 'all.push(o)'],
    ['[]', 'all.push(o)'],
    ['[]', 'all.unshift(o)'],
    ['[]', 'all.push([o, i])'],
    ['{}', "Object.assign(all, Object.fromEntries([['h' + i, o]]))"],
    ['{}', 'Object.assign(all, Object.fromEntries([[`${i * 3}`, o]]))'],
    ['null', 'all = { next: all, o }'],
    ['[]', 'all = [all, o]'],
    ['Set([])', 'all.add(o)'],
    ['Set([])', "all.add('s' + i)\n all.add(o)"],
  ])
  return { init, lines: [...lines, hold] }
}
const source = (seed: number) => {
  const { init, lines } = body(seed)
  return `function f({ n, text, text2, nums }) {\n let all = ${init}\n let i = 0\n while (i < n) {\n ${lines.join(
    '\n '
  )}\n i = i + 1\n if (i % 8 === 0) tick({ i })\n }\n measure({ i })\n return { n: 1 }\n}`
}

let dir = ''
beforeAll(async () => {
  const args = {
    text: 'lorem ipsum dolor '.repeat(20),
    text2: '{"1000":1,"b":[1.5,{"77":2}]}',
    nums: Array.from({ length: 200 }, (_, i) => i),
  }
  const programs: Record<string, AtLimit> = {}
  for (let seed = SEED; seed < SEED + N; seed++) {
    const { ast } = transpile(source(seed)) as any
    ast.inputSchema = undefined
    // An engine's own slack is a fixed few megabytes, more on Bun, and must not be much of the reading.
    // fuel for the programs that reach the limit, which most do in a tenth of it
    for (const [engine] of ENGINES) {
      const megabytes = LIMITS[engine]
      programs[`${engine} ${seed}`] = {
        ast,
        args,
        fuel: 2e4 * megabytes,
        limit: megabytes << 20,
      }
    }
  }
  dir = await probeFolder(programs)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe(`${N} random programs from ${SEED}, at their limit`, () => {
  for (const [engine, command] of ENGINES)
    it.concurrent(
      `hold what they counted (${engine})${
        IN_DOGFOOD ? ' [not read in the dogfood lane]' : ''
      }`,
      async () => {
        if (IN_DOGFOOD) return
        if (!existsSync(DIST)) {
          expect(process.env.CI).toBeUndefined()
          return
        }
        const readings: Array<{
          seed: number
          times: number
          empty: boolean
        }> = []
        let next = SEED
        await Promise.all(
          Array.from({ length: PARTS }, async () => {
            while (next < SEED + N) {
              const seed = next++
              const { times, empty } = await readAtLimit(
                command,
                dir,
                `${engine} ${seed}`,
                TIMES
              )
              if (!Number.isNaN(times)) readings.push({ seed, times, empty })
            }
          })
        )
        readings.sort((a, b) => b.times - a.times)
        if (process.env.MEMORY_N)
          console.log(
            engine,
            readings.length,
            readings.slice(0, 5),
            readings.slice(-3)
          )
        if (N === 1) console.log(source(SEED))
        expect(readings.filter((r) => r.times > TIMES)).toEqual([])
        expect(readings.filter((r) => r.empty)).toEqual([])
        // apparatus: most programs reach the limit and are measured
        if (N >= 50) expect(readings.length).toBeGreaterThan(N / 2)
      },
      // (not timed: 4 seconds a program was not enough on GitHub)
      Math.max(120_000, N * 15_000)
    )
})
