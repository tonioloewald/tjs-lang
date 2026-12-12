/**
 * `normalize` and `localeCompare` cost what they do, whatever the string holds (0.14.7).
 *
 * Unicode normalization sorts each run of combining marks into canonical order, and the library
 * both engines use (ICU) sorts by insertion: a run of L marks that are out of order costs L².
 * 40,000 acute accents followed by 40,000 graves-below took 2.5 s to normalize on Node 22 and 9 s
 * on Bun 1.4, in ONE call nothing can interrupt, and `localeCompare` normalizes as it compares
 * and took the same. The VM priced `normalize` by its output (18× the receiver) and
 * `localeCompare` by the two lengths, so an 80,000-character string bought seconds for a few
 * hundred fuel, and a longer one minutes.
 *
 * Now both pay, before they run, a flat rate per character plus L² for every run of four or more
 * (`reorderingWork`, string-methods.ts). What is checked:
 *   - the class of characters that can be reordered covers every one the HOST reorders, derived
 *     by asking the host about all 1.1M code points (behaviour, not a table of ours);
 *   - results are the engine's, unchanged;
 *   - the charge, counted, is at least L² for a run and a flat rate otherwise;
 *   - through the VM, marginal time per fuel is under the pace ceiling on Bun and on Node against
 *     dist/, for canonical and compatibility forms. Each of those rows fails on the old pricing.
 *
 * Found by a sweep of every native the method table calls, timed at n and 4n on content chosen
 * against it: these two were the ones that grew sixteenfold. The sweep's other rows are linear.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import * as sm from './string-methods'

const counting = () => {
  const m = { steps: 0, bytes: 0 }
  return {
    m,
    meters: {
      alloc: (b: number) => void (m.bytes += b),
      steps: (n: number) => void (m.steps += n),
    },
  }
}
const free = { alloc: () => {}, steps: () => {} }
const units = (s: string) => {
  const c = counting()
  sm.reorderingWork(s, c.meters)
  return c.m.steps / sm.SCAN_STEPS_PER_CHAR
}

describe('the class covers every character the host reorders', () => {
  // A character is a NON-STARTER if normalization will move it past a mark of higher class.
  // U+0345 has the highest class there is (240), so anything that moves in front of it, written
  // after it, is one. Asked of the host for every code point, in the form that decomposes most.
  const inClass = new RegExp(`^[\\p{M}${sm.COMPAT_NONSTARTERS}]$`, 'u')
  const isMark = /^\p{M}$/u
  let reordered = 0
  const missed: string[] = []
  const uncounted: string[] = []
  const compat: string[] = []
  beforeAll(() => {
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue
      const ch = String.fromCodePoint(cp)
      const own = ch.normalize('NFKD')
      const after = ('aͅ' + ch).normalize('NFKD')
      if (after === 'aͅ' + own) continue
      reordered++
      const name = 'U+' + cp.toString(16).toUpperCase().padStart(4, '0')
      if (!inClass.test(ch)) missed.push(name)
      // ...and the scan that does the charging counts a run of them: the class above is built
      // from the exported constant, and the scan's own pattern is written out beside it
      const run = ch.repeat(4)
      if (
        units(run) !==
        run.length * sm.REORDER_UNITS_PER_CHAR + run.length * run.length
      )
        uncounted.push(name)
      if (!isMark.test(ch)) compat.push(ch)
    }
  })

  it('no character the host reorders is outside it', () => {
    expect(missed).toEqual([])
    expect(uncounted).toEqual([])
    // Apparatus: the probe finds the marks (hundreds of them have a class below 240)
    expect(reordered).toBeGreaterThan(500)
  })

  it('the compatibility members are exactly the ones the host has', () => {
    expect(compat.join('')).toBe(sm.COMPAT_NONSTARTERS)
  })
})

describe('results are the engine own', () => {
  const TEXTS = [
    '',
    'plain ascii',
    'é',
    'é',
    'á̖̖̖́',
    'a' + '́'.repeat(40) + '̖'.repeat(40),
    'ｶﾞﾟ̴',
    'ﷺ ấ 가 각',
    '👍🏽 z̵̡͓',
  ]
  it('normalize, every form', () => {
    for (const s of TEXTS)
      for (const form of [undefined, 'NFC', 'NFD', 'NFKC', 'NFKD'])
        expect([s, form, sm.normalize(s, form, free)]).toEqual([
          s,
          form,
          s.normalize(form),
        ])
  })
  it('localeCompare, every pair', () => {
    for (const a of TEXTS)
      for (const b of TEXTS)
        expect([a, b, sm.localeCompare(a, b, free)]).toEqual([
          a,
          b,
          a.localeCompare(b),
        ])
  })
})

describe('the charge, counted', () => {
  it('a flat rate for text with no long run', () => {
    for (const s of [
      'the quick brown fox '.repeat(50),
      'быстрая лиса '.repeat(50),
      'á̖́'.repeat(200), // runs of three: under the threshold
    ])
      expect(units(s)).toBe(s.length * sm.REORDER_UNITS_PER_CHAR)
  })

  it('the square of every run of four or more, on top', () => {
    const run = (n: number) => 'a' + '́'.repeat(n)
    for (const n of [4, 5, 100, 20_000])
      expect(units(run(n))).toBe((n + 1) * sm.REORDER_UNITS_PER_CHAR + n * n)
    // two runs are two squares, not the square of their sum
    expect(units(run(100) + run(300))).toBe(
      402 * sm.REORDER_UNITS_PER_CHAR + 100 * 100 + 300 * 300
    )
    // the compatibility members count as part of a run
    expect(units('a' + 'ﾞ'.repeat(50) + '̴'.repeat(50))).toBe(
      101 * sm.REORDER_UNITS_PER_CHAR + 100 * 100
    )
  })

  it('a short run is covered by the flat rate (L squared is at most 4L)', () => {
    for (let n = 0; n < 4; n++)
      expect(n * n).toBeLessThanOrEqual(sm.REORDER_UNITS_PER_CHAR * n)
  })

  it('localeCompare pays for both strings; normalize for its output too', () => {
    const a = 'a' + '́'.repeat(500)
    const b = 'b' + '̖'.repeat(700)
    const c = counting()
    sm.localeCompare(a, b, c.meters)
    expect(c.m.steps / sm.SCAN_STEPS_PER_CHAR).toBe(units(a) + units(b))
    const d = counting()
    sm.normalize(a, 'NFKD', d.meters)
    expect(d.m.steps / sm.SCAN_STEPS_PER_CHAR).toBe(units(a))
    expect(d.m.bytes).toBe(18 * a.length * 2 + 64)
  })
})

// ---------------------------------------------------------------- through the VM

/** `step` k times on a string of two runs of `half` marks each, the second sorting first. */
const program = (first: string, second: string, step: string, k: number) =>
  `function f({ half }) {
  const s = 'a' + '${first}'.repeat(half) + '${second}'.repeat(half)
  const other = 'a' + '${second}'.repeat(half) + '${first}'.repeat(half)
  let t = 0
  let j = 0
  while (j < ${k}) { ${step}; j = j + 1 }
  return { t }
}`

/** name -> [first mark, second mark, step] */
const CASES: Record<string, [string, string, string]> = {
  'normalize: marks out of order': [
    '\\u0301',
    '\\u0316',
    't = t + s.normalize().length',
  ],
  'normalize NFD: marks out of order': [
    '\\u0301',
    '\\u0316',
    "t = t + s.normalize('NFD').length",
  ],
  'normalize NFKD: halfwidth marks, then a lower class': [
    '\\uFF9E',
    '\\u0334',
    "t = t + s.normalize('NFKD').length",
  ],
  'normalize NFKC: halfwidth marks, then a lower class': [
    '\\uFF9E',
    '\\u0334',
    "t = t + s.normalize('NFKC').length",
  ],
  'localeCompare: marks out of order': [
    '\\u0301',
    '\\u0316',
    't = t + s.localeCompare(other)',
  ],
}
const HALF = 3_000
const RUN = { fuel: 1e9, maxHeapBytes: 512 * 1024 * 1024, timeoutMs: 120_000 }
const [K1, K2] = [2, 12]

/** The pace the budgets hold a unit of fuel to. The old pricing ran these at 3,000 and up. */
const CEILING_US = 100
function judge(name: string, r1: any, r2: any) {
  expect([r1.error, r2.error]).toEqual([undefined, undefined])
  const usPerFuel = ((r2.ms - r1.ms) * 1000) / (r2.fuel - r1.fuel)
  expect({ name, usPerFuel, ok: usPerFuel < CEILING_US }).toMatchObject({
    ok: true,
  })
  // and the run is paid for by its square: 6,000 marks in one run is 3,600 fuel a call
  const fuelPerCall = (r2.fuel - r1.fuel) / (K2 - K1)
  expect({
    name,
    fuelPerCall,
    paid: fuelPerCall >= (2 * HALF) ** 2 * 0.0001,
  }).toMatchObject({ paid: true })
}

describe('reordering is paid for at the pace of fuel (Bun)', () => {
  for (const [name, [first, second, step]] of Object.entries(CASES))
    it(
      name,
      async () => {
        const run = async (k: number) => {
          const ast = transpile(program(first, second, step, k)).ast
          const t = performance.now()
          const r = await new AgentVM().run(ast, { half: HALF }, RUN)
          return {
            ms: performance.now() - t,
            fuel: r.fuelUsed,
            error: r.error?.message,
          }
        }
        await run(K1) // warm
        judge(name, await run(K1), await run(K2))
      },
      300_000
    )
})

describe('reordering is paid for at the pace of fuel (Node, against dist/)', () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  let results: Record<string, any> = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const cases = Object.fromEntries(
      Object.entries(CASES).map(([name, [first, second, step]]) => [
        name,
        {
          k1: program(first, second, step, K1),
          k2: program(first, second, step, K2),
        },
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
          const r = await new AgentVM().run(ast, { half: ${HALF} }, ${JSON.stringify(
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

describe('a call that cannot be paid for does not run', () => {
  for (const [name, [first, second, step]] of Object.entries(CASES))
    it(`${name}: out of fuel, at once`, async () => {
      // two runs of 100,000 marks: 4e10 units, four million fuel a call
      const ast = transpile(program(first, second, step, 3)).ast
      const t = performance.now()
      const r = await new AgentVM().run(
        ast,
        { half: 100_000 },
        { fuel: 50_000, maxHeapBytes: 512 * 1024 * 1024, timeoutMs: 120_000 }
      )
      expect(r.error?.message).toBe('Out of Fuel')
      // unpaid, this call is a quarter of a minute or more on either engine
      expect(performance.now() - t).toBeLessThan(5_000)
    })
})
