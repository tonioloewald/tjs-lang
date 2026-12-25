/**
 * A string search costs what it does, whatever the two strings hold (0.14.7).
 *
 * `indexOf`, `includes`, `split`, `replace` and `replaceAll` with a string all search a haystack
 * for a needle, and the VM handed that search to the engine. Both engines' search can take
 * |haystack| × |needle|: their skip tables cover a bounded suffix of the needle, and a needle with
 * its mismatch in the MIDDLE (`a…a b a…a` against a run of `a`) defeats them. Measured on Node 22
 * and Bun 1.4, a 4M-character haystack: 0.5 s for a 1,000-character needle, 8.9 s for a
 * 20,000-character one, in ONE call that nothing can interrupt. The needles `b a…a` and `a…a b`
 * are fast on both, which is how an earlier review measured this and found it linear.
 *
 * The VM priced `indexOf`, `includes` and `split` by the haystack's length alone, and `replace` and
 * `replaceAll` with a string not at all, so through the VM a 1M-character haystack and a
 * 10,001-character needle ran 1.1 s a call for 100 fuel (11 ms per fuel), or for half a unit of
 * fuel (2 s per fuel); the pace the budgets hold fuel to is 100 µs. And the run's deadline did not
 * bound it: the step boundary read the clock every 64 steps, so a run with `timeoutMs: 300` made
 * three such calls, took 3.3 s, and returned no error.
 *
 * Now one search serves all five (`searcher`, string-methods.ts): the engine's for a needle of at
 * most NATIVE_NEEDLE_MAX characters, where it is linear, paid for before it runs; the VM's own
 * (Knuth-Morris-Pratt) for a longer one, charged as it goes. And the step boundary reads the clock
 * by fuel spent as well as by steps taken.
 *
 * What is checked, and how:
 *   - the search agrees with the engine's own (the oracle) over generated strings, both paths;
 *   - its work, COUNTED, is linear in |haystack| + |needle| on the shapes that defeat the engines;
 *   - through the VM, each method's marginal time per fuel is under the pace ceiling, on Bun and
 *     on Node against dist/, for a long needle, one just over the threshold and one just under;
 *   - a run past its deadline stops at the next long step, counted in steps, not timed.
 * Each pace row fails with the old pricing (a long needle: 6 ms to 2 s per fuel).
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import { defineAtom, CLOCK_EVERY_FUEL, CLOCK_EVERY_STEPS } from './runtime'
import { s } from 'tosijs-schema'
import * as sm from './string-methods'
import { PACE_TAG, withinPace } from './pace-verdict.probe'

/** Meters that count, and refuse nothing. */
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

/** The needle shapes that matter: a mismatch at the front, the back, and the middle. */
const needles = (k: number): Record<string, string> => ({
  'mismatch in the middle':
    'a'.repeat(k >> 1) + 'b' + 'a'.repeat(k - (k >> 1) - 1),
  'mismatch at the end': 'a'.repeat(k - 1) + 'b',
  'mismatch at the start': 'b' + 'a'.repeat(k - 1),
  'periodic, then a stranger': 'ab'.repeat(k >> 1).slice(0, k - 1) + 'c',
  'present, at the very end': 'a'.repeat(k - 1) + 'z',
})

describe('the search agrees with the engine', () => {
  /** Strings over a small alphabet in long runs: where a failure table is exercised. */
  function corpus(count: number, seed = 5): Array<[string, string]> {
    let x = seed
    const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const run = (max: number) => {
      let out = ''
      const parts = 1 + Math.floor(rnd() * 6)
      for (let i = 0; i < parts; i++)
        out += 'ab'[Math.floor(rnd() * 2)].repeat(1 + Math.floor(rnd() * max))
      return out
    }
    const out: Array<[string, string]> = []
    for (let i = 0; i < count; i++) {
      const hay = run(120) + run(120)
      // half the needles are cut FROM the haystack, so a match is common
      const cut = rnd() < 0.5
      const from = Math.floor(rnd() * hay.length)
      const len = 1 + Math.floor(rnd() * 200)
      out.push([hay, cut ? hay.slice(from, from + len) || 'a' : run(90)])
    }
    return out
  }

  it('indexOf, from every kind of position, over 4,000 pairs (both paths)', () => {
    let long = 0
    let found = 0
    for (const [hay, needle] of corpus(4_000)) {
      if (needle.length > sm.NATIVE_NEEDLE_MAX) long++
      for (const from of [
        undefined,
        0,
        1,
        -3,
        NaN,
        2.7,
        hay.length - needle.length,
        hay.length,
        hay.length + 9,
        Infinity,
      ]) {
        const got = sm.indexOf(hay, needle, from, free)
        if (got !== -1) found++
        expect({ hay, needle, from, got }).toEqual({
          hay,
          needle,
          from,
          got: hay.indexOf(needle, from),
        })
      }
    }
    // Apparatus: both paths ran, and the search found things
    expect(long).toBeGreaterThan(800)
    expect(found).toBeGreaterThan(4_000)
  })

  it('a near miss that overlaps the match: what the failure table is for', () => {
    // After matching most of the needle and failing, the search has to resume INSIDE what it
    // just matched. A table that falls back too far skips the real occurrence.
    for (const k of [40, 100, 700]) {
      const needle = 'a'.repeat(k) + 'b' + 'a'.repeat(k + 1) + 'c'
      const hay =
        'a'.repeat(k) + 'b' + 'a'.repeat(k + 1) + 'b' + 'a'.repeat(k + 1) + 'c'
      expect(hay.indexOf(needle)).toBe(k + 2)
      expect(sm.indexOf(hay, needle, 0, free)).toBe(k + 2)
    }
  })

  it('periodic needles after a prefix of themselves, 3,000 of them', () => {
    // needle = a unit repeated, a break, the unit repeated again; haystack = a prefix of the
    // needle and then the needle, so a match can start inside the prefix
    let x = 9
    const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    const letter = () => 'ab'[Math.floor(rnd() * 2)]
    let early = 0
    let exact = 0
    for (let i = 0; i < 3_000; i++) {
      let unit = ''
      const period = 1 + Math.floor(rnd() * 7)
      while (unit.length < period) unit += letter()
      const needle =
        unit.repeat(10 + Math.floor(rnd() * 40)) +
        (rnd() < 0.5 ? letter() : '') +
        unit.repeat(Math.floor(rnd() * 40))
      if (needle.length <= sm.NATIVE_NEEDLE_MAX) continue
      const q = Math.floor(rnd() * needle.length)
      const hay = needle.slice(0, q) + needle + 'ab'
      const want = hay.indexOf(needle)
      if (want < q) early++
      else exact++
      expect({ needle, q, got: sm.indexOf(hay, needle, 0, free) }).toEqual({
        needle,
        q,
        got: want,
      })
      expect(sm.split(hay, needle, undefined, free)).toEqual(hay.split(needle))
    }
    // Apparatus: both outcomes occur (a match inside the prefix, and one only after it)
    expect(early).toBeGreaterThan(200)
    expect(exact).toBeGreaterThan(200)
  })

  it('the empty needle, as JavaScript has it', () => {
    for (const from of [undefined, 0, 2, 99, -1, NaN])
      expect(sm.indexOf('abc', '', from, free)).toBe('abc'.indexOf('', from))
    expect(sm.replaceAll('abc', '', '-', free)).toBe('abc'.replaceAll('', '-'))
    expect(sm.replace('abc', '', '-', free)).toBe('abc'.replace('', '-'))
    expect(sm.split('abc', '', undefined, free)).toEqual('abc'.split(''))
    expect(sm.replaceAll('', '', '-', free)).toBe(''.replaceAll('', '-'))
  })

  it('split, replace and replaceAll with a long needle', () => {
    for (const k of [65, 66, 200, 1000])
      for (const [shape, needle] of Object.entries(needles(k))) {
        const hay =
          'a'.repeat(300) + needle + 'a'.repeat(77) + needle + needle + 'tail'
        const tag = { k, shape }
        expect({ tag, got: sm.split(hay, needle, undefined, free) }).toEqual({
          tag,
          got: hay.split(needle),
        })
        expect({ tag, got: sm.split(hay, needle, 2, free) }).toEqual({
          tag,
          got: hay.split(needle, 2),
        })
        expect({ tag, got: sm.replace(hay, needle, '[$&]', free) }).toEqual({
          tag,
          got: hay.replace(needle, '[$&]'),
        })
        expect({ tag, got: sm.replaceAll(hay, needle, '<>', free) }).toEqual({
          tag,
          got: hay.replaceAll(needle, '<>'),
        })
      }
  })
})

describe('its work is linear, counted', () => {
  const HAY = (n: number) => 'a'.repeat(n)
  for (const k of [sm.NATIVE_NEEDLE_MAX, sm.NATIVE_NEEDLE_MAX + 1, 5_001])
    for (const [shape, make] of Object.entries(needles(8)).map(
      ([shape]) => [shape, (kk: number) => needles(kk)[shape]] as const
    ))
      it(`a needle of ${k}, ${shape}`, () => {
        const work = (n: number) => {
          const c = counting()
          sm.indexOf(HAY(n), make(k), 0, c.meters)
          return c.m.steps
        }
        const small = work(100_000)
        const large = work(400_000)
        // paid for: at least the method table's rate for whatever it passed over...
        // (a needle that cannot fit stops at once; these all fit)
        expect(small).toBeGreaterThan(0)
        // ...never more than twice the haystack plus the needle (each character advances the
        // search once and can fall back once)...
        expect(large).toBeLessThanOrEqual(
          (2 * 400_000 + 2 * k + 8192) * sm.SCAN_STEPS_PER_CHAR
        )
        // ...and four times the haystack is about four times the work, not sixteen
        expect(large).toBeLessThan(small * 4.5)
      })

  it('one searcher serves every match: a split pays for the haystack once', () => {
    const piece = 'x'.repeat(50)
    for (const sep of [',', 's'.repeat(sm.NATIVE_NEEDLE_MAX + 6)]) {
      const work = (pieces: number) => {
        const hay = Array(pieces).fill(piece).join(sep)
        const c = counting()
        expect(sm.split(hay, sep, undefined, c.meters).length).toBe(pieces)
        return c.m.steps / hay.length
      }
      // per character, 2,000 pieces cost what 200 do
      expect(work(2_000)).toBeLessThan(work(200) * 1.2 + 1)
    }
  })

  it('the three rates are one rate', () => {
    // SCAN_STEPS_PER_CHAR steps at the step price is the method table's price for a character
    expect(sm.SCAN_STEPS_PER_CHAR * sm.FUEL_PER_METER_STEP).toBeCloseTo(
      0.0001,
      10
    )
  })
})

// ---------------------------------------------------------------- through the VM

/** `step` k times, on a haystack of L `a`s and a needle with its mismatch in the middle. */
const program = (step: string, k: number) =>
  `function f({ L, half }) {
  const hay = 'a'.repeat(L)
  const needle = 'a'.repeat(half) + 'b' + 'a'.repeat(half)
  let t = 0
  let j = 0
  while (j < ${k}) { ${step}; j = j + 1 }
  return { t }
}`

const STEPS: Record<string, string> = {
  indexOf: 't = t + hay.indexOf(needle)',
  includes: 'if (hay.includes(needle)) { t = t + 1 }',
  lastIndexOf: 't = t + hay.lastIndexOf(needle)',
  split: 't = t + hay.split(needle).length',
  replace: "t = t + hay.replace(needle, '').length",
  replaceAll: "t = t + hay.replaceAll(needle, '').length",
}
/** needle length = 2 × half + 1 */
const NEEDLES: Record<string, number> = {
  'a 10,001-character needle': 5_000,
  'a needle just over the threshold (65)': 32,
  'a needle just under it (63)': 31,
  'a one-character needle that is not there': 0,
}
const L = 1_000_000
const RUN = { fuel: 1e8, maxHeapBytes: 512 * 1024 * 1024, timeoutMs: 120_000 }
const [K1, K2] = [3, 23]

const CASES = Object.entries(STEPS).flatMap(([method, step]) =>
  Object.entries(NEEDLES).map(
    ([needle, half]) => [`${method}: ${needle}`, step, half] as const
  )
)

/** The pace the budgets hold a unit of fuel to. The old pricing: 6,000 to 2,000,000. */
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
  // and the scan is paid for at all: at least the table's rate for the haystack, each call
  const fuelPerCall = (r2.fuel - r1.fuel) / (K2 - K1)
  expect({ name, fuelPerCall, paid: fuelPerCall >= L * 0.0001 }).toMatchObject({
    paid: true,
  })
}

describe(`each method is paid for at the pace of fuel (Bun)${PACE_TAG}`, () => {
  for (const [name, step, half] of CASES)
    it(
      name,
      async () => {
        const run = async (k: number) => {
          const ast = transpile(program(step, k)).ast
          const t = performance.now()
          const r = await new AgentVM().run(ast, { L, half }, RUN)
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

describe(`each method is paid for at the pace of fuel (Node, against dist/)${PACE_TAG}`, () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  let results: Record<string, any> = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const cases = Object.fromEntries(
      CASES.map(([name, step, half]) => [
        name,
        { half, k1: program(step, K1), k2: program(step, K2) },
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
          const r = await new AgentVM().run(ast, { L: ${L}, half: c.half }, ${JSON.stringify(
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
  for (const [name] of CASES)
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

describe('a search that cannot be paid for does not run', () => {
  // 4M characters at the table's rate is 400 fuel a call; the setup is about 400 more.
  for (const [method, step] of Object.entries(STEPS))
    it(`${method}: out of fuel, promptly`, async () => {
      const ast = transpile(program(step, 50)).ast
      const r = await new AgentVM().run(
        ast,
        { L: 4_000_000, half: 5_000 },
        { fuel: 1_500, maxHeapBytes: 512 * 1024 * 1024, timeoutMs: 120_000 }
      )
      expect(r.error?.message).toBe('Out of Fuel')
    })
})

describe('a run past its deadline stops at the next long step', () => {
  // COUNTED, not timed: a host atom records when each call starts, and the verdict is how many
  // calls START after the deadline. Each call costs more than CLOCK_EVERY_FUEL, so the clock is
  // read after every one and at most one starts late. Reading it only every CLOCK_EVERY_STEPS
  // steps let through as many calls as fit in 64 steps.
  const starts: number[] = []
  const slow = defineAtom(
    'slowStep',
    s.object({}),
    s.number,
    async () => {
      starts.push(performance.now())
      const until = performance.now() + 2
      while (performance.now() < until) {
        /* two milliseconds of work the run has paid for */
      }
      return 1
    },
    { cost: CLOCK_EVERY_FUEL * 2, effects: 'pure' }
  )
  const src = `function f() {
  let t = 0
  let j = 0
  while (j < 400) { const one = slowStep({}); t = t + one; j = j + 1 }
  return { t }
}`

  it('at most one long step starts after the deadline, at every phase of the step count', async () => {
    const vm = new AgentVM({ slowStep: slow })
    const ast = transpile(src, { atoms: vm.atoms }).ast
    let worst = 0
    // several deadlines, so the deadline falls at different points in the 64-step cycle
    for (const timeoutMs of [11, 14, 17, 23, 29, 31]) {
      starts.length = 0
      const t0 = performance.now()
      const r = await vm.run(ast, {}, { fuel: 1e9, timeoutMs })
      expect(r.error).toBeDefined()
      const late = starts.filter((at) => at > t0 + timeoutMs).length
      worst = Math.max(worst, late)
    }
    expect(worst).toBeLessThanOrEqual(1)
    // Apparatus: the loop is the shape the old rule let through (several steps a pass, far
    // fewer than 64 passes before a read)
    expect(CLOCK_EVERY_STEPS).toBe(64)
  })
})

describe('a search with no needle searches for "undefined", as JavaScript does', () => {
  // 0.14.7's first build threw an engine's TypeError text for these (review, m4); and
  // `lastIndexOf()` had always thrown it. Only a MISSING argument reaches here: an explicit
  // `undefined` is refused by the method table, which takes a string or nothing.
  const RECEIVERS = [
    'abc',
    'undefined x',
    'x undefined',
    '',
    'undefinedundefined',
  ]
  const CALLS: Record<string, (s: string) => unknown> = {
    'indexOf()': (s) => (s as any).indexOf(),
    'includes()': (s) => (s as any).includes(),
    'lastIndexOf()': (s) => (s as any).lastIndexOf(),
    'localeCompare()': (s) => (s as any).localeCompare(),
  }
  for (const [call, native] of Object.entries(CALLS))
    it(call, async () => {
      const ast = transpile(`function f({ s }) { return { r: s.${call} } }`).ast
      for (const s of RECEIVERS) {
        const r = await new AgentVM().run(ast, { s })
        expect([s, r.error?.message, r.result?.r]).toEqual([
          s,
          undefined,
          native(s),
        ])
      }
    })
})

// ---------------------------------------------------------------- a replacement template

/**
 * The scan INSIDE the VM's own code that the first sweep missed (0.14.7 review, B1): parsing a
 * replacement template looked for the `>` that closes each `$<`, to the end of the template,
 * every time. `'$<'.repeat(n)` was n scans of n: 15 s for 641 fuel on Node, with a 300 ms
 * timeout reported afterwards.
 *
 * Since 0.15 the VM's patterns are text, a string pattern has no groups, and `$<` is the two
 * characters it is written as: the VM's parser looks for no closer at all. (The parser that
 * still reads `$<name>` is the predicates', `src/lang/regex-string-methods.ts`; its one pass is
 * held in `regex-string-methods.test.ts`.) These rows stay, on the same templates and two more:
 * they are what "one pass, at the pace of fuel" means for the template the VM does parse.
 */
const TEMPLATES: Record<string, string> = {
  'no closer anywhere': `'$<'.repeat(n)`,
  'one closer, at the very end': `'$<'.repeat(n) + '>'`,
  'every reference closed': `'$<x>'.repeat(n)`,
  'unknown names, each closed': `'$<nope>'.repeat(n)`,
  'a closer early, then none': `'$<x>' + '$<'.repeat(n)`,
  'the match, over and over': `'$&'.repeat(n)`,
  dollars: `'$$'.repeat(n)`,
}
const templateProgram = (template: string, method: string, k: number) =>
  `function f({ n }) {
  const tpl = ${template}
  let t = 0
  let j = 0
  while (j < ${k}) { t = t + 'a'.${method}('a', tpl).length; j = j + 1 }
  return { t }
}`
const TEMPLATE_N = 200_000
const TEMPLATE_CASES = Object.entries(TEMPLATES).flatMap(([name, template]) =>
  ['replace', 'replaceAll'].map(
    (method) => [`${method}: ${name}`, template, method] as const
  )
)
function judgeTemplate(name: string, r1: any, r2: any) {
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

describe('a replacement template is parsed in one pass', () => {
  it('and means what JavaScript says it means', async () => {
    // small ones, against the engine: the looking stops, the meaning does not change
    const cases = [
      '$<',
      '$<$<$<',
      '$<x>',
      '$<x$<x>',
      '$<a$<x>$<',
      '$<$<x>>$<x>',
      'p$<x>q$<nope>r$<',
      '$<>$<x>',
      '$$<x>$<x>',
      '$1$2$0$10',
      "[$&][$`][$'][$$]",
      '$',
      '$$$',
    ]
    for (const tpl of cases) {
      const ast = transpile(
        `function f({ tpl }) { return { r: 'za'.replace('a', tpl), all: 'aza'.replaceAll('a', tpl) } }`
      ).ast
      const r = await new AgentVM().run(ast, { tpl })
      expect([tpl, r.error, r.result]).toEqual([
        tpl,
        undefined,
        {
          r: 'za'.replace('a', tpl),
          all: 'aza'.replaceAll('a', tpl),
        },
      ])
    }
  })

  for (const [name, template, method] of TEMPLATE_CASES)
    it(`${name}: at the pace of fuel (Bun)${PACE_TAG}`, async () => {
      const run = async (k: number) => {
        const ast = transpile(templateProgram(template, method, k)).ast
        const t = performance.now()
        const r = await new AgentVM().run(ast, { n: TEMPLATE_N }, RUN)
        return {
          ms: performance.now() - t,
          fuel: r.fuelUsed,
          error: r.error?.message,
        }
      }
      await run(K1) // warm
      judgeTemplate(name, await run(K1), await run(K2))
    }, 300_000)

  it('what the review measured: a million of them, on default fuel, is over in a moment', async () => {
    const ast = transpile(
      `function f() { return { n: 'a'.replace('a', '$<'.repeat(1000000)).length } }`
    ).ast
    const t = performance.now()
    const r = await new AgentVM().run(ast, {}, { timeoutMs: 300 })
    const ms = performance.now() - t
    // 15 s, and the timeout reported afterwards; now it either finishes or runs out of fuel
    expect(ms).toBeLessThan(2_000)
    expect(r.error?.message ?? 'finished').toMatch(/^(finished|Out of Fuel)$/)
  })
})

describe(`a replacement template is parsed in one pass (Node, against dist/)${PACE_TAG}`, () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  let results: Record<string, any> = {}
  let failure = ''
  beforeAll(async () => {
    if (!existsSync(dist)) return
    const cases = Object.fromEntries(
      TEMPLATE_CASES.map(([name, template, method]) => [
        name,
        {
          k1: templateProgram(template, method, K1),
          k2: templateProgram(template, method, K2),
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
          const r = await new AgentVM().run(ast, { n: ${TEMPLATE_N} }, ${JSON.stringify(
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
  for (const [name] of TEMPLATE_CASES)
    it(name, () => {
      if (!existsSync(dist)) {
        // dist/ is built before the tests in CI; a skip there would read as a pass
        expect(process.env.CI).toBeUndefined()
        return
      }
      expect(failure).toBe('')
      judgeTemplate(name, results[name].r1, results[name].r2)
    })
})
