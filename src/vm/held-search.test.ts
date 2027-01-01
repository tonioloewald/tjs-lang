/**
 * A SEARCH FOR WHAT THE VM KEEPS AFTER THE PROGRAM LET GO OF IT.
 *
 * Eight reviews in a row found a value in one of the VM's own variables, or its records, that no measurement
 * reached: calls inside calls held one each, up to eighteen times `maxHeapBytes`. `held-refs.test.ts` and
 * `held-memory.test.ts` have the ways we know. This makes random programs of the same shape. A call makes large
 * values, goes through loops, callbacks, `try` blocks and helpers with them, has some refused, lets go of most of
 * their names, and in the innermost of those calls itself. In the innermost call the garbage is collected, and the
 * engine is asked two things: is no more than two and a half ceilings held, and is every value still alive one
 * that a root reaches? Each runs twice: with small values and room for all of them, so that nearly every program
 * gets that deep, and with values of a tenth of the ceiling, where one that holds too much is refused.
 *
 * `HELD_SEED=<n> HELD_N=1 bun test src/vm/held-search.test.ts` runs one again and prints it; a large `HELD_N`
 * searches further. It makes no sub-agents, which go ten deep at most, and it hardly ever
 * sets one name several times on one scope: `held-memory.test.ts` has those by hand. Not timed.
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { transpile } from '../lang/core'
import { AgentVM, defineAtom } from './ast'

const N = Number(process.env.HELD_N ?? 150)
const SEED = Number(process.env.HELD_SEED ?? 1)
const LIMIT = 4 << 20
const DEEP = 40
/** A list or a text of this is about a tenth of the ceiling. */
const LEN = 100_000
const TIMES = 2.5
/** Values alive that no root reaches: the innermost calls may still have theirs. */
const LOOSE = DEEP / 4
/** Processes an engine, at once. */
const PARTS = 2

/**
 * Programs that held too much before a refused value left the ledger, and before `reduce` let go of its value so
 * far. Any change to what is generated renumbers them: find new ones, against that code.
 */
const KNOWN = [25, 41, 257, 281, 299]
const SEEDS = [
  ...new Set([
    ...(process.env.HELD_N ? [] : KNOWN),
    ...Array.from({ length: N }, (_, i) => SEED + i),
  ]),
]

function random(seed: number) {
  let a = (seed * 2654435761) >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  return { int, pick: <T>(x: readonly T[]) => x[int(x.length)] }
}

function source(seed: number): string {
  const r = random(seed)
  let names = 0
  const fresh = () => `v${names++}`
  const LIST = 'Array.from({ length: len / 2 }).fill(n)'
  const TEXT = `('中' + n).repeat(len / 2)`
  /** Something large and new. */
  const large = () => r.pick([LIST, LIST, LIST, TEXT, `[${LIST}, n]`])
  // (version 1 reads a bare word that names a variable as the variable)
  const mark = (v: string) => `mark({ k: '#${v}' })`
  // Made, and refused where it is bound: a text counts at each place it stands, and takes no room to put there
  const refused = `[${'o.t, '.repeat(10)}${LIST}, ${LIST}]`

  /** The way to the place that calls the function again, through `room` constructs; `seen` are the names there. */
  const way = (seen: string[], room: number, turns: number): string => {
    const mine = [...seen]
    const lines: string[] = []
    const letGo = (of: number) => {
      for (const v of mine)
        if (r.int(of) > 0)
          // (an equal text, made anew: the one before is let go of too)
          lines.push(`${v} = ${r.int(8) === 0 ? TEXT : '0'}`)
    }
    if (r.int(2)) {
      const v = fresh()
      lines.push(`let ${v} = ${large()}`, mark(v))
      mine.push(v)
    }
    if (room === 0) {
      letGo(8)
      const deeper = r.pick([
        'hold(n - 1, len, o)',
        'hold(n - 1, len, o)',
        `given(${large()}, n, len, o)`,
      ])
      lines.push(
        turns > 1
          ? `turns = turns + 1\nif (turns === ${
              1 + r.int(turns)
            }) { ${deeper} }`
          : deeper
      )
      return lines.join('\n')
    }
    if (r.int(2)) letGo(2)
    const x = fresh()
    const a = fresh()
    const on = (more: string[], times = 1) =>
      way([...mine, ...more], room - 1, turns * times)
    const list = `[${large()}, ${r.pick([large(), '1'])}]`
    lines.push(
      r.pick<() => string>([
        () => `if (n > 0) { ${on([])} }`,
        () =>
          `let ${x} = ${large()}\n${mark(x)}\nif (${x}) { ${x} = 0\n${on([
            x,
          ])} }`,
        () =>
          `let ${x} = ${large()}\n${mark(x)}\nwhile (${x}) { ${x} = 0\n${on([
            x,
          ])}
${x} = 0 }`,
        () =>
          `const ${a} = ${list}\nfor (let ${x} of ${a}) { ${mark(x)}\n${r.pick([
            '',
            `${a}.fill(0)`,
          ])}\n${on([x], 2)} }`,
        () =>
          `const ${a} = ${list}\nconst ${fresh()} = ${a}.map((${x}) => { ${mark(
            x
          )}\n${r.pick(['', `${a}.fill(0)`])}\n${on([x], 2)}\nreturn ${r.pick([
            x,
            '0',
          ])} })`,
        // the value so far: given, replaced, let go of, or made anew
        ...Array.from({ length: 3 }, () => () => {
          const first = r.pick([large(), '0', ...mine])
          const own = r.pick(['', `${a} = ${large()}`])
          return `const ${fresh()} = [n, n].reduce((${a}, ${x}) => { ${own}\n${mark(
            a
          )}\n${on([a], 2)}\nreturn ${r.pick([a, '0', large()])} }, ${first})`
        }),
        () =>
          `try { ${on([])} } finally { ${r.pick(['', `mark({ k: '#o' })`])} }`,
        () => {
          const v = fresh()
          return `try { let ${v} = ${large()}\n${mark(v)}\n${r.pick([
            '',
            `${v} = 0`,
          ])} } finally { ${on([])} }`
        },
        () =>
          `try { try { ${r.pick([
            `fail({ t: ${TEXT} })`,
            `Error(${TEXT})`,
          ])} } finally { ${on([])} } } catch (${x}) { ${x} = 0 }`,
        () =>
          `try { ${r.pick([
            `fail({ t: ${TEXT} })`,
            `Error(${TEXT})`,
          ])} } catch (${x}) { ${on([x])} }`,
        ...Array.from(
          { length: 2 },
          () => () =>
            `let ${x} = 0\ntry { ${x} = ${refused} } catch (e) { e = 0 }\n${on([
              x,
            ])}`
        ),
        () =>
          `try { const ${x} = ${refused}\n${mark(
            x
          )} } catch (e) { e = 0 }\n${on([])}`,
        () =>
          `const ${x} = ${r.pick([
            'returned',
            'filtered',
          ])}(${large()}, n)\n${on([])}`,
      ])()
    )
    return lines.join('\n')
  }
  return `function given(v, n, len, o) { mark({ k: '#v' })
  v = 0
  return hold(n - 1, len, o) }
function returned(v, n) { try { return v } finally { mark({ k: '#v' })
  v = 0 } }
function filtered(v, n) { const xs = [v, 0, 1]
  v = 0
  const ys = xs.filter((x) => x)
  xs.fill(0)
  return ys.length }
function hold(n, len, o) {
  let turns = 0
  if (n <= 0) { look({}) } else { ${way([], 1 + r.int(3), 1)} }
  return 0
}
function f({ n, len }) {
  let said = ''
  const o = { t: '中'.repeat(len) }
  try { const r = hold(n, len, o) } catch (e) { said = e.slice(0, 60) }
  return { said }
}`
}

const TAKES = (name: string) => ({
  type: 'object',
  properties: { [name]: { type: 'string' } },
})
const listed = new AgentVM(
  Object.fromEntries(
    ['mark', 'fail', 'look'].map((op) => [
      op,
      defineAtom(op, TAKES('k') as any, undefined, async () => 1),
    ])
  ) as any,
  { coreAtoms: 'all' } as any
).atoms

const compiled = (seed: number) => {
  const { ast } = transpile(source(seed), { atoms: listed as any }) as any
  delete ast.inputSchema
  delete ast.outputSchema
  // (every fourth as version 1, whose blocks have no scope of their own)
  if (seed % 4 === 1) ast.$ajs = 1
  return ast
}

interface Reading {
  seed: number
  times: number
  loose: number
  marked: number
  /** the small one got to the innermost call; the large one did */
  deep: boolean
  inside: boolean
  ended?: string
}
async function search(
  command: string[],
  target: 'node' | 'bun',
  seeds: number[]
): Promise<Reading[]> {
  const dir = mkdtempSync(join(tmpdir(), 'held-search-'))
  try {
    // (every third one traced)
    const programs = seeds.map((seed) => [seed, compiled(seed), seed % 3 === 0])
    writeFileSync(
      join(dir, 'in.json'),
      JSON.stringify({ limit: LIMIT, deep: DEEP, len: LEN, programs })
    )
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, 'held-search.probe.ts')],
      target,
      outdir: dir,
      naming: 'probe.mjs',
    })
    expect(built.success).toBe(true)
    const proc = Bun.spawn(
      [...command, join(dir, 'probe.mjs'), join(dir, 'in.json')],
      { stdout: 'pipe', stderr: 'inherit', timeout: 100_000 + N * 1000 }
    )
    const lines = (await new Response(proc.stdout).text()).trim().split('\n')
    expect(await proc.exited).toBe(0)
    return lines.map((line) => JSON.parse(line))
  } finally {
    rmSync(dir, { recursive: true })
  }
}

const over = (r: Reading) => r.times > TIMES || r.loose > LOOSE

describe(`${N} random programs from ${SEED}, forty calls deep`, () => {
  for (const [engine, command, target] of [
    ['node', ['node', '--expose-gc'], 'node'],
    ['Bun', [process.execPath], 'bun'],
  ] as const)
    it.concurrent(
      `hold what the ceiling allows (${engine})`,
      async () => {
        const all = (
          await Promise.all(
            Array.from({ length: N < PARTS ? 1 : PARTS }, (_, part) =>
              search(
                [...command],
                target,
                SEEDS.filter((_, i) => i % PARTS === part)
              )
            )
          )
        ).flat()
        // A program that keeps what it let go of does so every time it is run. On GitHub's machine one reading of
        // some seventy was over in `loose` alone, and nothing brought it back (2027-01-01, #3712); what is seen is
        // that `loose` isn't 0 only while Bun's compiler works beside the program. So one that reads over is read
        // twice more, and the log keeps what it read.
        for (let again = 0; again < 2 && all.some(over); again++) {
          const first = all.filter(over)
          console.log(`${engine}: over its limit, read again`, first)
          for (const r of await search(
            [...command],
            target,
            first.map((r) => r.seed)
          ))
            all[all.findIndex((a) => a.seed === r.seed)] = r
        }
        if (N === 1) console.log(source(SEED))
        if (process.env.HELD_N)
          console.log(
            engine,
            `of ${all.length}, ${
              all.filter((r) => r.deep).length
            } got to the end, ` +
              `${all.filter((r) => r.inside).length} with large values`,
            [...all].sort((a, b) => b.times - a.times).slice(0, 4),
            [...all].sort((a, b) => b.loose - a.loose).slice(0, 2)
          )
        expect(all.length).toBe(SEEDS.length)
        expect(all.filter((r) => r.times > TIMES)).toEqual([])
        expect(all.filter((r) => r.loose > LOOSE)).toEqual([])
        // apparatus: each ended by itself, was refused, or ran the innermost call; and enough of them ran it
        expect(
          all.filter(
            (r) => !r.inside && r.ended && !/^Heap limit exceeded/.test(r.ended)
          )
        ).toEqual([])
        if (N >= 50) {
          expect(all.filter((r) => r.deep).length).toBeGreaterThan(N / 2)
          expect(all.filter((r) => r.inside).length).toBeGreaterThan(N / 12)
        }
      },
      120_000 + N * 1000
    )
})
