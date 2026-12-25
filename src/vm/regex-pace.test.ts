/**
 * A regex costs fuel at the pace its work takes time (0.14.7).
 *
 * The VM's regex engine counts its work in its own units, and until 0.14.7 the VM charged a
 * unit as one step of the run's meter: 2 ns. A unit takes 4 to 10 ns matching and 6 to 40 ns
 * compiling. So every regex over a long string ran ahead of its fuel: a search for one letter
 * in 16,000 characters took 250 µs per fuel on Bun and 400 on Node, against the 100 the VM
 * holds itself to, and one `match` of a 16,000-character string against itself ran 2 s on
 * fuel that paid for half of it. Nothing was superlinear; the price was low. It was found by
 * `hostile-pace.test.ts`, the first test to call everything a guest can call and compare time
 * with fuel.
 *
 * The weights (`REGEX_MATCH_STEPS_PER_WORK`, `REGEX_COMPILE_STEPS_PER_WORK`) are applied where
 * the VM hands its meter to the engine, never inside it, because the engine's caps and the
 * transpiler's compile budget count work. So this file checks three things: the pace, on Bun
 * and on Node against dist/; that what is charged is the engine's work times the weight; and,
 * by parsing, that no call into the engine from the VM passes an unweighted meter.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import ts from 'typescript'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import {
  compileRegex,
  execRegex,
  REGEX_COMPILE_STEPS_PER_WORK,
  REGEX_MATCH_STEPS_PER_WORK,
  REGEX_STEPS_PER_CALL,
} from './regex'
import * as sm from './string-methods'
import { PACE_TAG, withinPace } from './pace-verdict.probe'

const ROOT = join(import.meta.dir, '..', '..')
const CEILING_US = 100
const LONG = 'a'.repeat(16_000)

/** name -> [the call, the string it is made on] */
const CASES: Record<string, [string, string]> = {
  'search for one letter that is not there, 16,000': ['r0.search(/b/)', LONG],
  'every line end, 16,000': ['r0.match(/$/gm)', LONG],
  'nested repetition that cannot match, 16,001': [
    'r0.search(/(a+)+$/)',
    LONG + 'b',
  ],
  'replace every character, 16,000': ["r0.replaceAll(/a/g, 'b')", LONG],
  'split at every character, 4,000': ['r0.split(/a/)', 'a'.repeat(4_000)],
  'a class and a digit, ignoring case, 16,000': [
    'r0.search(/[a-z]+\\d/i)',
    LONG,
  ],
  'a lazy run to a letter that is not there, 2,000': [
    'r0.search(/.*?x/s)',
    'a'.repeat(2_000),
  ],
  'a string of 2,000 compiled as a pattern and matched on itself': [
    'r0.match(r0)',
    'a'.repeat(2_000),
  ],
  'a short string, a short pattern': ['r0.search(/b/)', 'aaa'],
  'a slug, 40 characters': [
    'r0.match(/^(?:[a-z0-9]+-)*[a-z0-9]+$/)',
    'this-is-a-slug-of-about-forty-characters',
  ],
}
const program = (step: string, k: number) =>
  `function f({ r0 }) { let j = 0; while (j < ${k}) { ${step}; j = j + 1 } return { j } }`
const loops = (r0: string): [number, number] =>
  r0.length > 1_000 ? [10, 60] : [200, 2_200]
const RUN = { fuel: 1e9, timeoutMs: 120_000 }

function judge(name: string, r1: any, r2: any) {
  expect([name, r1.error, r2.error]).toEqual([name, undefined, undefined])
  const usPerFuel = ((r2.ms - r1.ms) * 1000) / (r2.fuel - r1.fuel)
  // REGEX_PACE_STATS=1 prints every row's figure, passing or not
  if (process.env.REGEX_PACE_STATS)
    console.log(`  ${usPerFuel.toFixed(0).padStart(4)} us/fuel  ${name}`)
  expect({
    name,
    usPerFuel,
    ok: withinPace(usPerFuel, CEILING_US),
  }).toMatchObject({
    ok: true,
  })
}

describe(`a regex is paid for at the pace of fuel (Bun)${PACE_TAG}`, () => {
  for (const [name, [step, r0]] of Object.entries(CASES))
    it(
      name,
      async () => {
        const [k1, k2] = loops(r0)
        const run = async (k: number) => {
          const ast = transpile(program(step, k)).ast
          const t = performance.now()
          const r = await new AgentVM().run(ast, { r0 }, RUN)
          return {
            ms: performance.now() - t,
            fuel: r.fuelUsed,
            error: r.error?.message,
          }
        }
        await run(k1) // warm
        // the quickest of three: one garbage collection or a busy machine is not the price
        const best = async (k: number) => {
          let b = await run(k)
          for (let i = 0; i < 2; i++) {
            const r = await run(k)
            if (r.ms < b.ms) b = r
          }
          return b
        }
        judge(name, await best(k1), await best(k2))
      },
      120_000
    )
})

describe(`a regex is paid for at the pace of fuel (Node, against dist/)${PACE_TAG}`, () => {
  const dist = join(ROOT, 'dist', 'tjs-vm-ast.js')
  const lang = join(ROOT, 'dist', 'tjs-lang.js')
  let results: Record<string, any> = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const cases = Object.fromEntries(
      Object.entries(CASES).map(([name, [step, r0]]) => {
        const [k1, k2] = loops(r0)
        return [name, { r0, k1: program(step, k1), k2: program(step, k2) }]
      })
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
          const r = await new AgentVM().run(ast, { r0: c.r0 }, ${JSON.stringify(
            RUN
          )})
          return { ms: performance.now() - t, fuel: r.fuelUsed, error: r.error?.message }
        }
        await run(c.k1)
        const best = async (src) => { let b = await run(src); for (let i = 0; i < 2; i++) { const r = await run(src); if (r.ms < b.ms) b = r } return b }
        out[name] = { r1: await best(c.k1), r2: await best(c.k2) }
      }
      console.log(JSON.stringify(out))
    `
    // The script goes in on stdin: Linux refuses a single argument over 128 KB (E2BIG), which
    // macOS does not. This one is 92 KB and grows with its cases; two others were already over.
    const proc = Bun.spawn(['node', '--input-type=module', '-'], {
      stdin: new Blob([script]),
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 120_000,
      killSignal: 'SIGKILL',
    })
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    if (line.startsWith('{')) results = JSON.parse(line)
    else failure = err.slice(0, 800)
  }, 180_000)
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

describe("what is charged is the engine's work, times the weight", () => {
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

  it('the weights are the ones the docs name', () => {
    expect([
      REGEX_MATCH_STEPS_PER_WORK,
      REGEX_COMPILE_STEPS_PER_WORK,
      REGEX_STEPS_PER_CALL,
    ]).toEqual([10, 20, 150])
  })

  it('each call into the engine is charged, through the VM', async () => {
    // a split at every character is one call a character: with a pattern that costs the
    // engine almost nothing to match, the calls are most of what it does
    const fuelOf = async (n: number) =>
      (
        await new AgentVM().run(
          transpile(`function f({ r0 }) { return { n: r0.split(/a/).length } }`)
            .ast,
          { r0: 'a'.repeat(n) }
        )
      ).fuelUsed
    const perCall = ((await fuelOf(4_000)) - (await fuelOf(2_000))) / 2_000
    expect(perCall).toBeGreaterThan(REGEX_STEPS_PER_CALL * 0.00002)
  })

  it('matching', () => {
    const re = compileRegex('(a+)+$', '')
    let work = 0
    execRegex(re, LONG + 'b', 0, (n) => void (work += n))
    const c = counting()
    sm.prepare(re, c.meters).exec(LONG + 'b', 0)
    // the scratch table is the operation's, not the call's: the direct call above paid a
    // little work for its own, so the weighted charge is within that of ten times the work
    expect(work).toBeGreaterThan(100_000)
    expect(c.m.steps).toBeGreaterThan(
      (work - 1_000) * REGEX_MATCH_STEPS_PER_WORK
    )
    expect(c.m.steps).toBeLessThanOrEqual(work * REGEX_MATCH_STEPS_PER_WORK)
  })

  it('compiling a string given as a pattern', () => {
    const source = 'a'.repeat(2_000)
    let work = 0
    compileRegex(source, '', (n) => void (work += n))
    const c = counting()
    sm.prepare(source, c.meters)
    expect(work).toBeGreaterThan(10_000)
    expect(c.m.steps).toBe(work * REGEX_COMPILE_STEPS_PER_WORK)
  })

  it('compiling a literal, through the VM', async () => {
    // the same pattern as a literal: compiled once per evaluation, charged at the weight
    const source = 'a'.repeat(2_000)
    let work = 0
    compileRegex(source, '', (n) => void (work += n))
    const fuelOf = async (body: string) =>
      (await new AgentVM().run(transpile(`function f() { ${body} }`).ast, {}))
        .fuelUsed
    const withLiteral = await fuelOf(`const re = /${source}/; return { n: 1 }`)
    const without = await fuelOf(`const re = 1; return { n: 1 }`)
    const stepFuel = 0.00002
    expect(withLiteral - without).toBeGreaterThan(
      work * REGEX_COMPILE_STEPS_PER_WORK * stepFuel
    )
  })
})

describe('no call into the engine from the VM passes an unweighted meter', () => {
  const FILES = ['src/vm', 'src/batteries'].flatMap((dir) =>
    (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
      .filter(
        (f) =>
          f.endsWith('.ts') &&
          !f.endsWith('.d.ts') &&
          !/\.(test|probe|bench)\.ts$/.test(f) &&
          // the engine itself (its own compiler budget counts work, unweighted, on purpose)
          f !== 'regex.ts'
      )
      .map((f) => `${dir}/${f}`)
  )
  const calls: { where: string; charge: string }[] = []
  for (const f of FILES) {
    const sf = ts.createSourceFile(
      f,
      readFileSync(join(ROOT, f), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        const name = n.expression.text
        // the meter is compileRegex's third argument and execRegex's fourth
        const at = name === 'compileRegex' ? 2 : name === 'execRegex' ? 3 : -1
        if (at >= 0)
          calls.push({
            where: `${f} › ${name}`,
            charge: n.arguments[at]?.getText(sf).replace(/\s+/g, ' ') ?? '',
          })
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }

  it('the scan sees the calls (apparatus)', () => {
    expect(calls.map((c) => c.where).sort()).toEqual([
      'src/vm/runtime.ts › compileRegex',
      'src/vm/string-methods.ts › compileRegex',
      'src/vm/string-methods.ts › execRegex',
    ])
  })

  it('each passes its meter through the weight', () => {
    const source = readFileSync(join(ROOT, 'src/vm/string-methods.ts'), 'utf8')
    for (const { where, charge } of calls) {
      if (where.endsWith('compileRegex'))
        expect([where, charge.startsWith('compileCharge(')]).toEqual([
          where,
          true,
        ])
      else {
        // a name, bound once to the weighted charge
        expect([where, charge]).toEqual([where, 'matching'])
        expect(source).toContain('const matching = matchCharge(m.steps)')
      }
    }
  })
})
