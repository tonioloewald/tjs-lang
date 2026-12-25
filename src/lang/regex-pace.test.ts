/**
 * A regex costs fuel at the pace its work takes time.
 *
 * The engine counts its work in its own units, and until 0.14.7 a unit was charged as one step
 * of a meter: 2 ns. A unit takes 4 to 10 ns matching and 6 to 40 ns compiling. So every regex
 * over a long string ran ahead of its fuel, in the AJS VM where the engine then lived: a search
 * for one letter in 16,000 characters took 250 µs per fuel on Bun and 400 on Node against the
 * 100 the VM holds itself to. Nothing was superlinear; the price was low. It was found by
 * `hostile-pace.test.ts`, the first test to call everything a guest can call and compare time
 * with fuel, and fixed with the weights below.
 *
 * Since 0.15 the VM has no regex and the engine's one caller is a compiled PREDICATE
 * (`predicate-regex.ts`). So the pace is held where it is now spent: a predicate's fuel, a
 * unit of which is held to 200 ns (a hundred steps of the meter, `PREDICATE_FUEL_PER_REGEX_STEP`).
 * The cases are the ones the VM's rows had, as predicates.
 *
 * The weights (`REGEX_MATCH_STEPS_PER_WORK`, `REGEX_COMPILE_STEPS_PER_WORK`) are applied where
 * a caller hands its meter to the engine, never inside it, because the engine's caps and the
 * verifier's compile budget count work. So this file checks three things: the pace, on Bun and
 * on Node against dist/; that what is charged is the engine's work times the weight; and, by
 * parsing, that no call into the engine passes an unweighted meter.
 *
 * The third weight, `REGEX_STEPS_PER_CALL`, is what the VM charged for each call into the
 * engine (300 ns the engine's count does not see). A predicate does not charge it: at its rate
 * the work weights leave room for it, which the `split` and `matchAll` rows measure (a call a
 * character; 65 to 120 ns a unit of fuel, 2026-12-18). If one of those rows fails, charge it
 * (`Meters.call`).
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import ts from 'typescript'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { compilePredicate } from './predicate'
import { PREDICATE_FUEL_PER_REGEX_STEP } from './predicate-regex'
import {
  compileRegex,
  execRegex,
  REGEX_COMPILE_STEPS_PER_WORK,
  REGEX_MATCH_STEPS_PER_WORK,
  REGEX_STEPS_PER_CALL,
} from './regex'
import * as sm from './regex-string-methods'
import { PACE_TAG, withinPace } from '../vm/pace-verdict.probe'

const ROOT = join(import.meta.dir, '..', '..')
/** Nanoseconds a unit of predicate fuel is held to: a hundred steps of 2 ns. */
const CEILING_NS = 2 / PREDICATE_FUEL_PER_REGEX_STEP
const LONG = 'a'.repeat(16_000)

/** name -> [the predicate's body, one unit of the text it is given, the smaller size] */
const CASES: Record<string, [string, string, number]> = {
  'search for one letter that is not there': [
    'return s.search(/b/) === -1',
    'a',
    16_000,
  ],
  'test for one letter that is not there': ['return /b/.test(s)', 'a', 16_000],
  'every line end': ['return s.match(/$/gm) !== null', 'a', 16_000],
  'nested repetition that cannot match': [
    'return s.search(/(a+)+$/) === -1',
    'a',
    16_000,
  ],
  'replace every character': [
    "return s.replace(/a/g, 'b').length > 0",
    'a',
    16_000,
  ],
  'split at every character (a call a character)': [
    'return s.split(/a/).length > 0',
    'a',
    4_000,
  ],
  'matchAll at every character (a call a character)': [
    'return [...s.matchAll(/a/g)].length > 0',
    'a',
    4_000,
  ],
  'a class and a digit, ignoring case': [
    'return s.search(/[a-z]+\\d/i) === -1',
    'a',
    16_000,
  ],
  'a lazy run to a letter that is not there': [
    'return s.search(/.*?x/s) === -1',
    'a',
    2_000,
  ],
  'a slug': ['return /^(?:[a-z0-9]+-)*[a-z0-9]+$/.test(s)', 'ab-', 3_000],
}

/**
 * The measure, as source text, so that it is the same code here and in `node`: for each case,
 * the fuel a call NEEDS (the least budget it completes under, by bisection: a predicate does
 * not report what it spent) and the quickest of seven calls, at the size and at four times it.
 */
const MEASURE = `(compilePredicate, cases) => {
  const flat = (s) => JSON.parse(JSON.stringify(s))
  const out = {}
  for (const [name, [body, unit, n]] of Object.entries(cases)) {
    const source = 'function entry(s) { ' + body + ' }'
    const at = (size) => {
      const s = flat(unit.repeat(Math.ceil(size / unit.length)).slice(0, size))
      const fits = (budget) => {
        try {
          compilePredicate(source, ['entry'], { fuel: budget }).entry(s)
          return true
        } catch (e) {
          if (/fuel/.test(String(e && e.message))) return false
          throw e
        }
      }
      let lo = 1
      let hi = 1e9
      while (hi / lo > 1.01) {
        const mid = Math.sqrt(lo * hi)
        if (fits(mid)) hi = mid
        else lo = mid
      }
      const p = compilePredicate(source, ['entry'], { fuel: 1e12 }).entry
      let ms = Infinity
      for (let i = 0; i < 7; i++) {
        const t = performance.now()
        p(s)
        ms = Math.min(ms, performance.now() - t)
      }
      return { fuel: hi, ms }
    }
    try {
      out[name] = { r1: at(n), r2: at(4 * n) }
    } catch (e) {
      out[name] = { error: String(e && e.message).slice(0, 300) }
    }
  }
  return out
}`

function judge(name: string, r: any) {
  expect([name, r.error]).toEqual([name, undefined])
  const nsPerFuel = ((r.r2.ms - r.r1.ms) * 1e6) / (r.r2.fuel - r.r1.fuel)
  // REGEX_PACE_STATS=1 prints every row's figure, passing or not
  if (process.env.REGEX_PACE_STATS)
    console.log(`  ${nsPerFuel.toFixed(0).padStart(4)} ns/fuel  ${name}`)
  // the row measured something: four times the text is about four times the fuel
  expect(r.r2.fuel / r.r1.fuel).toBeGreaterThan(3)
  expect({
    name,
    nsPerFuel,
    ok: withinPace(nsPerFuel, CEILING_NS),
  }).toMatchObject({
    ok: true,
  })
}

describe(`a predicate's regex is paid for at the pace of its fuel (Bun)${PACE_TAG}`, () => {
  let results: Record<string, any> = {}
  beforeAll(() => {
    results = new Function(`return ${MEASURE}`)()(compilePredicate, CASES)
  }, 180_000)
  it('a unit of predicate fuel is held to 200 ns', () => {
    expect(CEILING_NS).toBe(200)
  })
  for (const name of Object.keys(CASES))
    it(name, () => judge(name, results[name]))
})

describe(`a predicate's regex is paid for at the pace of its fuel (Node, against dist/)${PACE_TAG}`, () => {
  const lang = join(ROOT, 'dist', 'tjs-lang.js')
  let results: Record<string, any> = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(lang)) return
    const script = `
      const { compilePredicate } = await import(${JSON.stringify(lang)})
      const measure = ${MEASURE}
      console.log(JSON.stringify(measure(compilePredicate, ${JSON.stringify(
        CASES
      )})))
    `
    const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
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
      if (!existsSync(lang)) {
        // dist/ is built before the tests in CI; a skip there would read as a pass
        expect(process.env.CI).toBeUndefined()
        return
      }
      expect(failure).toBe('')
      judge(name, results[name])
    })
})

describe("what is charged is the engine's work, times the weight", () => {
  const counting = () => {
    const m = { steps: 0, bytes: 0, calls: 0 }
    return {
      m,
      meters: {
        alloc: (b: number) => void (m.bytes += b),
        steps: (n: number) => void (m.steps += n),
        call: () => void m.calls++,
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

  it('each call into the engine is reported to a meter that asks, once', () => {
    // a split at every character is one call a character
    const c = counting()
    const pieces = sm.split(
      'a'.repeat(500),
      compileRegex('a', ''),
      undefined,
      c.meters
    )
    expect(pieces.length).toBe(501)
    expect(c.m.calls).toBeGreaterThanOrEqual(500)
    expect(c.m.calls).toBeLessThan(520)
  })

  it('a predicate pays for the weighted work, at its own rate', () => {
    // the least budget `/(a+)+$/.test(s)` completes under is the engine's work, weighted, at
    // PREDICATE_FUEL_PER_REGEX_STEP a step (and a little: the function's entry, the engine's
    // working memory)
    const s = LONG + 'b'
    let work = 0
    execRegex(compileRegex('(a+)+$', ''), s, 0, (n) => void (work += n))
    const source = 'function entry(s) { return /(a+)+$/.test(s) }'
    const fits = (budget: number) => {
      try {
        compilePredicate(source, ['entry'], { fuel: budget }).entry(s)
        return true
      } catch (e: any) {
        if (/fuel/.test(String(e?.message))) return false
        throw e
      }
    }
    let lo = 1
    let hi = 1e9
    while (hi / lo > 1.001) {
      const mid = Math.sqrt(lo * hi)
      if (fits(mid)) hi = mid
      else lo = mid
    }
    const weighted =
      work * REGEX_MATCH_STEPS_PER_WORK * PREDICATE_FUEL_PER_REGEX_STEP
    expect(hi).toBeGreaterThan(weighted * 0.98)
    expect(hi).toBeLessThan(weighted * 1.1)
  })
})

describe('no call into the engine passes an unweighted meter', () => {
  // every shipped file that could call it: the language tools, and (to show there is none
  // left) the VM and the batteries
  const FILES = ['src/lang', 'src/vm', 'src/batteries'].flatMap((dir) =>
    (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
      .filter(
        (f) =>
          f.endsWith('.ts') &&
          !f.endsWith('.d.ts') &&
          !/\.(test|probe|bench)\.ts$/.test(f) &&
          // the engine itself (its own compiler budget counts work, unweighted, on purpose)
          !(dir === 'src/lang' && f === 'regex.ts')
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

  it('the scan sees the calls, and none is in the VM (apparatus)', () => {
    expect(FILES).toContain('src/vm/runtime.ts')
    expect(FILES).toContain('src/lang/predicate-regex.ts')
    expect(calls.map((c) => c.where).sort()).toEqual([
      'src/lang/regex-string-methods.ts › compileRegex',
      'src/lang/regex-string-methods.ts › execRegex',
    ])
  })

  it('each passes its meter through the weight', () => {
    const source = readFileSync(
      join(ROOT, 'src/lang/regex-string-methods.ts'),
      'utf8'
    )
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
