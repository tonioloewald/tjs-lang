/**
 * The Pattern battery (`tjs-lang/pattern`): text search for agents, on a VM that has no regex.
 *
 * What is held here:
 *   - each atom answers as tosijs-pattern does (the atoms add a budget, not a meaning);
 *   - the bill: every engine step is charged, a call takes no more steps than the fuel left
 *     can pay for, and running out ends the run even inside a `try`;
 *   - what is not a pattern is refused as an ordinary error, never thrown out of `vm.run`;
 *   - the pace: the costliest search stays under the VM's own ceiling of work per fuel;
 *   - the battery is written the way a host writes its own atoms: on the VM's public surface.
 *
 * Rows run transpile() output on a VM built with nothing but the pattern atoms.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pattern } from 'tosijs-pattern'
import { transpile } from '../lang/index'
import { AgentVM } from '../vm/index'
import { PACE_TAG, withinPace } from '../vm/pace-verdict.probe'
import {
  patternAtoms,
  counted,
  FUEL_PER_PATTERN_STEP,
  FUEL_PER_PATTERN_NODE,
  MAX_STEPS_PER_CALL,
} from './index'

const vm = new AgentVM(patternAtoms)
const compile = (source: string) =>
  transpile(source, { atoms: vm.atoms as any }).ast

/** One agent per atom: the pattern and the text come in as arguments. */
const AGENTS = {
  matches: compile(
    `function f({ p = null, t = '' }) { const r = patternMatches({ pattern: p, text: t })\n return { r } }`
  ),
  occursIn: compile(
    `function f({ p = null, t = '' }) { const r = patternOccursIn({ pattern: p, text: t })\n return { r } }`
  ),
  find: compile(
    `function f({ p = null, t = '' }) { const r = patternFind({ pattern: p, text: t })\n return { r } }`
  ),
  findFrom: compile(
    `function f({ p = null, t = '', from = 0 }) { const r = patternFind({ pattern: p, text: t, from })\n return { r } }`
  ),
  findAll: compile(
    `function f({ p = null, t = '' }) { const r = patternFindAll({ pattern: p, text: t })\n return { r } }`
  ),
  replaceAll: compile(
    `function f({ p = null, t = '', w = '' }) { const r = patternReplaceAll({ pattern: p, text: t, with: w })\n return { r } }`
  ),
  split: compile(
    `function f({ p = null, t = '' }) { const r = patternSplit({ pattern: p, text: t })\n return { r } }`
  ),
  parse: compile(
    `function f({ p = null, t = '' }) { const r = patternParse({ pattern: p, text: t })\n return { r } }`
  ),
}
const run = (
  agent: keyof typeof AGENTS,
  args: Record<string, unknown>,
  fuel = 100_000
) => vm.run(AGENTS[agent], args, { fuel })
const plain = (x: unknown) => JSON.parse(JSON.stringify(x ?? null))
const match = (m: any) =>
  m && {
    text: m.text,
    start: m.start,
    end: m.end,
    captures: m.captures,
    texts: m.texts,
    value: m.value,
  }

const price = pattern.text('$').number().as('amount')
const word = pattern.letters()
const date = pattern
  .digits(4)
  .as('y')
  .text('-')
  .digits(2)
  .as('m')
  .text('-')
  .digits(2)
  .as('d')
const TEXT = 'Tea $3.50, cake $12, on 2026-12-10 and 2027-01-02; nothing else.'

describe('each atom answers as tosijs-pattern does', () => {
  for (const [name, p] of Object.entries({ price, word, date })) {
    const json = p.toJSON()
    it(`${name}: matches, occursIn, find, findAll, split, parse`, async () => {
      for (const t of [TEXT, '$7', 'word', '2026-12-10', '', '   ']) {
        expect((await run('matches', { p: json, t })).result).toEqual({
          r: p.matches(t),
        })
        expect((await run('occursIn', { p: json, t })).result).toEqual({
          r: p.occursIn(t),
        })
        expect(plain((await run('find', { p: json, t })).result)).toEqual({
          r: plain(match(p.find(t))),
        })
        expect(plain((await run('findAll', { p: json, t })).result)).toEqual({
          r: plain(p.findAll(t).map(match)),
        })
        expect((await run('split', { p: json, t })).result).toEqual({
          r: p.split(t),
        })
        const parsed: any = p.parse(t)
        const got: any = plain(
          ((await run('parse', { p: json, t })).result as any).r
        )
        expect(got.ok).toBe(parsed.ok)
        if (parsed.ok)
          expect(got).toEqual(
            plain({ ok: true, value: parsed.value, captures: parsed.captures })
          )
        else
          expect(got.error).toEqual(
            plain({
              at: parsed.error.at,
              line: parsed.error.line,
              column: parsed.error.column,
              expected: parsed.error.expected,
              message: parsed.error.message,
            })
          )
      }
    })
  }

  it('find from an offset, and replaceAll with a template', async () => {
    expect(
      plain(
        (await run('findFrom', { p: price.toJSON(), t: TEXT, from: 10 })).result
      )
    ).toEqual({
      r: plain(match(price.find(TEXT, { from: 10 }))),
    })
    expect(
      (await run('replaceAll', { p: date.toJSON(), t: TEXT, w: '{d}/{m}/{y}' }))
        .result
    ).toEqual({
      r: date.replaceAll(TEXT, '{d}/{m}/{y}'),
    })
    expect(
      (await run('replaceAll', { p: word.toJSON(), t: 'a b', w: '<{0}>' }))
        .error
    ).toBeDefined()
  })

  it('the transpiler knows the atoms: a misspelled input is refused where it is written', () => {
    expect(() =>
      compile(
        `function f({ p = null }) { const r = patternFind({ pattern: p, txt: 'x' })\n return { r } }`
      )
    ).toThrow(/'patternFind' has no input 'txt'/)
  })

  it('a VM without the battery has no such atom', async () => {
    const bare = await new AgentVM().run(
      AGENTS.find,
      { p: word.toJSON(), t: 'x' },
      { fuel: 100 }
    )
    expect(String(bare.error?.message)).toMatch(/Unknown Atom: patternFind/)
  })
})

describe('the bill', () => {
  const text = 'ab 12 '.repeat(2_000)

  it('every engine step is charged, with the reading of the pattern', async () => {
    const meter = { steps: 0 }
    word.findAll(text, { meter })
    const nodes = (function count(v: unknown): number {
      if (v === null || typeof v !== 'object') return 0
      return 1 + Object.values(v).reduce((n: number, x) => n + count(x), 0)
    })(word.toJSON())
    const r = await run('findAll', { p: word.toJSON(), t: text }, 1_000_000)
    expect(r.error).toBeUndefined()
    const engine = meter.steps * FUEL_PER_PATTERN_STEP
    const reading = nodes * FUEL_PER_PATTERN_NODE
    // the rest of the run (arguments, the copy of the result, the return) is charged too, so
    // the bill is at least the engine's and the reading's
    expect(r.fuelUsed).toBeGreaterThan(engine + reading)
    // and the engine's part is really in it: the same arguments, with no search made, cost
    // that much less
    const idle = compile(
      `function f({ p = null, t = '' }) { return { r: t.length } }`
    )
    const without = await vm.run(
      idle,
      { p: word.toJSON(), t: text },
      { fuel: 1_000_000 }
    )
    expect(without.error).toBeUndefined()
    expect(r.fuelUsed - without.fuelUsed).toBeGreaterThan(engine + reading)
  })

  it('a call takes no more steps than the fuel left can pay for', async () => {
    const meter = { steps: 0 }
    word.findAll(text, { meter })
    const need = meter.steps * FUEL_PER_PATTERN_STEP
    const before = counted.steps
    const short = await run('findAll', { p: word.toJSON(), t: text }, need / 4)
    expect(String(short.error?.message)).toMatch(/Out of Fuel/)
    // all of it and no more (a run may overshoot by its last charge, as any run may)
    expect(short.fuelUsed).toBeGreaterThanOrEqual(need / 4)
    expect(short.fuelUsed).toBeLessThan(need / 4 + 1)
    // COUNTED, since the bill cannot show work done past the budget: the engine stopped at
    // what the fuel could pay for, a quarter of what the search needs
    const took = counted.steps - before
    expect(took).toBeGreaterThan(0)
    expect(took).toBeLessThanOrEqual(
      Math.floor(need / 4 / FUEL_PER_PATTERN_STEP) + 1
    )
    expect(took).toBeLessThan(meter.steps / 2)
  })

  it('reading a pattern is charged by its size, before it is read', () => {
    const cost = (p: unknown) =>
      (patternAtoms.patternFind as any).cost({ pattern: p, text: '' })
    const small = word.toJSON()
    let big: any = small
    for (let i = 0; i < 100; i++) big = { kind: 'sequence', items: [big] }
    // a hundred more objects and a hundred more arrays
    expect(cost(big) - cost(small)).toBeCloseTo(200 * FUEL_PER_PATTERN_NODE, 6)
    expect(cost(small)).toBeGreaterThan(0.1)
    // what is not a pattern at all still costs the base, and counting it cannot hang
    expect(cost(null)).toBeCloseTo(0.1, 6)
    expect(cost('digits')).toBeCloseTo(0.1, 6)
  })

  it('running out ends the run, even inside a try', async () => {
    const agent = compile(`function f({ p = null, t = '' }) {
  let tries = 0
  while (tries < 1000) {
    try { const r = patternFindAll({ pattern: p, text: t }) } catch (e) { tries = tries + 1 }
  }
  return { tries }
}`)
    const r = await vm.run(agent, { p: word.toJSON(), t: text }, { fuel: 5 })
    expect(String(r.error?.message)).toMatch(/Out of Fuel/)
    expect(r.fuelUsed).toBeLessThan(5 + 1)
  })

  it('one call is capped, whatever the fuel', async () => {
    const long = 'ab '.repeat(900_000)
    const meter = { steps: 0 }
    try {
      word.findAll(long, { maxSteps: MAX_STEPS_PER_CALL * 2, meter })
    } catch {
      /* the direct call may hit its own ceiling; what matters is that it needs more */
    }
    expect(meter.steps).toBeGreaterThan(MAX_STEPS_PER_CALL)
    const r = await vm.run(
      AGENTS.findAll,
      { p: word.toJSON(), t: long },
      {
        fuel: 1e9,
        argsMaxBytes: 64 * 1024 * 1024,
        membraneMaxBytes: 64 * 1024 * 1024,
      }
    )
    expect(String(r.error?.message)).toMatch(/took more than 2000000 steps/)
    // charged for the steps it took before it was stopped, and not for more
    expect(r.fuelUsed).toBeGreaterThan(
      MAX_STEPS_PER_CALL * FUEL_PER_PATTERN_STEP * 0.99
    )
    expect(r.fuelUsed).toBeLessThan(
      MAX_STEPS_PER_CALL * FUEL_PER_PATTERN_STEP * 3
    )
  })
})

describe('what is not a pattern', () => {
  it('is an ordinary error the agent can catch, and never a throw from vm.run', async () => {
    for (const bad of [
      null,
      1,
      'digits',
      {},
      { kind: 'nope' },
      { kind: 'text' },
      [word.toJSON()],
      { kind: 'chars', ranges: [[9, 1]] },
    ]) {
      const r = await run('find', { p: bad, t: 'abc' })
      expect(r.error).toBeDefined()
      expect(String(r.error?.message).length).toBeLessThan(600)
    }
    const caught = compile(`function f({ p = null }) {
  let said = ''
  try { const r = patternFind({ pattern: p, text: 'abc' }) } catch (e) { said = 'refused' }
  return { said }
}`)
    expect(
      (await vm.run(caught, { p: { kind: 'nope' } }, { fuel: 1000 })).result
    ).toEqual({ said: 'refused' })
  })

  it('a pattern too deep or too large for tosijs-pattern is refused, and paid for', async () => {
    let deep: any = { kind: 'text', value: 'a' }
    for (let i = 0; i < 400; i++) deep = { kind: 'optional', item: deep }
    const r = await run('find', { p: deep, t: 'abc' })
    expect(r.error).toBeDefined()
    expect(r.fuelUsed).toBeGreaterThan(400 * FUEL_PER_PATTERN_NODE)
    // a reused piece counts each time it is written out: 2^30 texts in sixty objects
    let wide: any = { kind: 'text', value: 'a' }
    for (let i = 0; i < 30; i++)
      wide = { kind: 'sequence', items: [wide, wide] }
    const t = performance.now()
    const w = await run('find', { p: wide, t: 'abc' })
    expect(w.error).toBeDefined()
    expect(performance.now() - t).toBeLessThan(2_000)
  })
})

describe(`the pace: work per fuel stays under the ceiling the VM holds itself to${PACE_TAG}`, () => {
  /** µs of wall time per fuel for one call, the median of five. */
  const usPerFuel = async (p: any, t: string) => {
    const samples: number[] = []
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      const r = await vm.run(
        AGENTS.occursIn,
        { p, t },
        {
          fuel: 1e9,
          argsMaxBytes: 64 * 1024 * 1024,
          membraneMaxBytes: 64 * 1024 * 1024,
        }
      )
      samples.push(((performance.now() - start) * 1000) / r.fuelUsed)
    }
    return samples.sort((a, b) => a - b)[2]
  }
  /** The VM's string scans are held to 100 µs a fuel (`string-compare-work.test.ts`). */
  const CEILING_US = 100
  const text = 'lorem ipsum dolor sit amet '.repeat(8_000)
  // built inside a test, never while the file loads: a mistake in a shape must fail a test,
  // not vanish as an error between tests with every row below it unregistered
  const SHAPES: Record<string, () => any> = {
    'a class that never matches': () => pattern.digits(),
    'a choice of words, none there': () =>
      pattern.oneOf('alpha', 'beta', 'gamma', 'delta'),
    'a 64-character delimiter': () => pattern.until('x'.repeat(64)),
    'a nested span with eight quote characters': () =>
      pattern.balanced('(', ')', { quotes: '"\'`«‹“‘„' }),
    'a quoted string that never opens': () =>
      pattern.quoted('"', { escape: '\\' }),
    'a look-behind at every position': () =>
      pattern.letter().ifPrecededBy(pattern.text('zz')),
    'nested optional pieces': () =>
      pattern
        .optional(pattern.optional(pattern.optional(pattern.text('q'))))
        .text('!'),
  }
  for (const [name, shape] of Object.entries(SHAPES))
    it(name, async () => {
      const pace = await usPerFuel(shape().toJSON(), text)
      expect({
        name,
        pace: Math.round(pace),
        ok: withinPace(pace, CEILING_US),
      }).toMatchObject({ ok: true })
    })
})

/**
 * The pace on patterns and text CHOSEN AGAINST THE ENGINE (0.15, after 0.14.7).
 *
 * The rows above time seven shapes on one ordinary text with one atom. 0.14.7 is the record of
 * what that kind of row misses: every under-priced call it fixed had a row like those, green.
 * So each row here is a pattern and a text picked to make the engine or the atom do the most
 * for its fuel (a near miss at every position, a match at every character, a shape whose step
 * count is quadratic), on every atom that returns what it found, judged by MARGINAL time over
 * marginal fuel between two sizes (a whole-run figure is diluted by what admitting the
 * arguments costs), the quickest of three, on Bun and in a real `node` against dist/.
 *
 * Two lines, because the rows are two kinds:
 *   - `engine`: the answer is one value. Held to the ceiling the VM holds its own string work
 *     to. Measured under 20 µs a fuel.
 *   - `results`: the answer is an array with an entry for every character or line. Measured
 *     alone, 20 to 150 µs a fuel on both engines (2026-12-18): over the ceiling, by the same
 *     cause as the first family in hostile-pace.test.ts's KNOWN_OVERSHOOTS. What the engine
 *     counts is steps, and building a result takes none, though it costs what 30 to 180 steps
 *     do; then the array crosses back from the atom with its STRUCTURE priced as its bytes.
 *     Held to THREE times the ceiling: inside the whole suite a row reads up to 1.7 times
 *     what it does alone (the match-per-character row read 215 there), and a line a loaded
 *     machine crosses teaches people to ignore it. Lower the line when results are counted
 *     (an ask on tosijs-pattern's board) or structure is priced (0.15's budget work).
 * A shape whose steps are quadratic is charged for every one and stopped at
 * MAX_STEPS_PER_CALL: the `capped` rows hold that the refusal arrives at the pace too.
 */
type PaceRow = {
  name: string
  kind: 'engine' | 'results' | 'capped'
  atom: 'occursIn' | 'find' | 'findAll' | 'replaceAll' | 'split' | 'parse'
  shape: () => any
  /** the text is this, repeated to the size */
  unit: string
}
const NEAR_MISS = 'a'.repeat(63) + 'b'
const HOSTILE_ROWS: PaceRow[] = [
  // --- the engine: a near miss at every position, classes, and characters outside the BMP
  {
    name: 'a 64-character literal that almost matches everywhere',
    kind: 'engine',
    atom: 'occursIn',
    shape: () => pattern.text(NEAR_MISS),
    unit: 'a',
  },
  {
    name: 'the same literal, any case',
    kind: 'engine',
    atom: 'findAll',
    shape: () => pattern.anyCase(NEAR_MISS),
    unit: 'A',
  },
  {
    name: 'a look-behind for a 64-character near miss',
    kind: 'engine',
    atom: 'occursIn',
    shape: () =>
      pattern.letter().ifPrecededBy(pattern.text('b' + 'a'.repeat(63))),
    unit: 'a',
  },
  {
    name: 'a look-ahead refusing a 64-character near miss, replaced',
    kind: 'engine',
    atom: 'replaceAll',
    shape: () => pattern.letter().ifNotFollowedBy(pattern.text(NEAR_MISS)),
    unit: 'a',
  },
  {
    name: 'a class of 200 characters, none there',
    kind: 'engine',
    atom: 'occursIn',
    shape: () =>
      pattern.charsIn(
        Array.from({ length: 200 }, (_, i) =>
          String.fromCharCode(0x400 + i)
        ).join('')
      ),
    unit: 'a',
  },
  {
    name: 'letters, on lone surrogates',
    kind: 'engine',
    atom: 'occursIn',
    shape: () => pattern.letters(),
    unit: String.fromCharCode(0xd800),
  },
  {
    name: 'word boundaries, on text outside the BMP',
    kind: 'engine',
    atom: 'split',
    shape: () => pattern.wordBoundary().letters(),
    unit: String.fromCodePoint(0x1f600) + 'a ',
  },
  {
    name: 'a list of digits, parsed',
    kind: 'engine',
    atom: 'parse',
    shape: () => pattern.listOf(pattern.digits(), { separatedBy: ',' }),
    unit: '1,',
  },
  // --- many small results
  {
    name: 'a match at every character',
    kind: 'results',
    atom: 'findAll',
    shape: () => pattern.letter(),
    unit: 'a',
  },
  {
    name: 'a capture at every character',
    kind: 'results',
    atom: 'findAll',
    shape: () => pattern.digit().as('d'),
    unit: '7',
  },
  {
    name: 'a match at every line end',
    kind: 'results',
    atom: 'findAll',
    shape: () => pattern.restOfLine(),
    unit: '\n',
  },
  {
    name: 'a piece between every two characters',
    kind: 'results',
    atom: 'split',
    shape: () => pattern.letter(),
    unit: 'a ',
  },
  // --- quadratic in steps: charged, and stopped
  {
    name: 'everything up to a delimiter that never comes, from every position',
    kind: 'capped',
    atom: 'occursIn',
    shape: () => pattern.until(NEAR_MISS),
    unit: 'a',
  },
  {
    name: 'a quoted string of escapes that never closes',
    kind: 'capped',
    atom: 'occursIn',
    shape: () => pattern.quoted('"', { escape: '\\' }),
    unit: '\\"',
  },
  {
    name: 'nested optional repetition before a character that never comes',
    kind: 'capped',
    atom: 'occursIn',
    shape: () =>
      pattern.zeroOrMore(pattern.optional(pattern.letter())).text('!'),
    unit: 'a',
  },
]
/**
 * Sizes: the first for `engine` and `results` rows (and four times it); one for `capped`. The
 * look-behind row takes about 130 steps a character, so 12,000 characters is what stays under
 * MAX_STEPS_PER_CALL.
 */
const PACE_N = 3_000
const CAPPED_N = 40_000
/**
 * The measure, as source text, so that it is the same code here and in `node`: for each row
 * `[kind, atom, pattern JSON, unit]`, µs per fuel (marginal between n and 4n; for a capped
 * row, of the one refused call) and the error of the larger call.
 *
 * And HOW SLOW THE MACHINE IS, as hostile-pace.test.ts asks it: the pace of the VM's own bare
 * loop, before and after the rows. The verdicts are times, and a CI runner is two or three
 * times slower than the machine the lines were set on, so each line is scaled by how far over
 * its reference that loop runs (never under: a fast machine tightens nothing).
 */
const LOOP_AST = compile(
  `function f({ k = 0 }) { let j = 0\n while (j < k) { j = j + 1 }\n return { j } }`
)
/** The bare loop's pace where the lines were set, µs a fuel (hostile-pace.test.ts's own). */
const LOOP_REFERENCE_US: Record<string, number> = { bun: 3.5, node: 8 }
const PACE_MEASURE = `async (vm, agents, rows, n, cappedN, loopAst) => {
  const loopPace = async () => {
    const run = async (k) => {
      const start = performance.now()
      const r = await vm.run(loopAst, { k }, { fuel: 1e7 })
      return { ms: performance.now() - start, fuel: r.fuelUsed }
    }
    let pace = Infinity
    for (let i = 0; i < 3; i++) {
      const a = await run(2000)
      const b = await run(22000)
      const us = ((b.ms - a.ms) * 1000) / (b.fuel - a.fuel)
      // a pause in the short run makes the difference negative: that pair says nothing
      if (us > 0) pace = Math.min(pace, us)
    }
    return pace
  }
  const loopBefore = await loopPace()
  const flat = (s) => JSON.parse(JSON.stringify(s))
  const text = (unit, size) =>
    flat(unit.repeat(Math.ceil(size / unit.length)).slice(0, size))
  const once = async (atom, p, t) => {
    let ms = Infinity
    let r
    for (let i = 0; i < 3; i++) {
      const start = performance.now()
      r = await vm.run(agents[atom], atom === 'replaceAll' ? { p, t, w: 'x' } : { p, t }, {
        fuel: 1e9,
        timeoutMs: 120000,
        argsMaxBytes: 64 * 1024 * 1024,
        membraneMaxBytes: 64 * 1024 * 1024,
      })
      ms = Math.min(ms, performance.now() - start)
    }
    return { ms, fuel: r.fuelUsed, error: r.error ? String(r.error.message) : '' }
  }
  const out = []
  for (const [kind, atom, p, unit] of rows) {
    if (kind === 'capped') {
      const c = await once(atom, p, text(unit, cappedN))
      out.push({ us: (c.ms * 1000) / c.fuel, fuel: c.fuel, error: c.error })
      continue
    }
    const a = await once(atom, p, text(unit, n))
    const b = await once(atom, p, text(unit, 4 * n))
    out.push({
      us: ((b.ms - a.ms) * 1000) / (b.fuel - a.fuel),
      fuel: b.fuel - a.fuel,
      error: b.error,
    })
  }
  return { rows: out, loop: Math.max(loopBefore, await loopPace()) }
}`
const paceRows = () =>
  HOSTILE_ROWS.map((r) => [r.kind, r.atom, r.shape().toJSON(), r.unit])
/** A row's verdict: what it measured against the line for its kind. */
function judgePace(
  engine: string,
  measured: {
    rows: Array<{ us: number; fuel: number; error: string }>
    loop: number
  }
) {
  const CEILING_US = 100
  // a loop that could not be timed (Infinity) scales nothing: the lines stand as written
  const slow = Number.isFinite(measured.loop)
    ? Math.max(1, measured.loop / LOOP_REFERENCE_US[engine])
    : 1
  const verdicts = HOSTILE_ROWS.map((row, i) => {
    const m = measured.rows[i]
    const line = (row.kind === 'results' ? 3 : 1) * CEILING_US * slow
    const stopped = /more than \d+ steps/.test(m.error)
    return {
      engine,
      row: `${row.name} (${row.atom})`,
      us: Math.round(m.us),
      line: Math.round(line),
      // a row that measured nothing (no fuel between the two sizes) proves nothing
      ok:
        m.fuel > 20 &&
        withinPace(m.us, line) &&
        (row.kind === 'capped' ? stopped : m.error === ''),
      error: m.error.slice(0, 80),
    }
  })
  expect(verdicts.filter((v) => !v.ok)).toEqual([])
  return verdicts
}

describe(`the pace on patterns and text chosen against the engine${PACE_TAG}`, () => {
  it('every atom that returns what it found has a row, and each kind has rows (apparatus)', () => {
    const atoms = new Set(HOSTILE_ROWS.map((r) => r.atom))
    for (const atom of ['occursIn', 'findAll', 'replaceAll', 'split', 'parse'])
      expect([atom, atoms.has(atom as any)]).toEqual([atom, true])
    for (const kind of ['engine', 'results', 'capped'])
      expect(
        HOSTILE_ROWS.filter((r) => r.kind === kind).length
      ).toBeGreaterThanOrEqual(3)
  })

  it('on Bun', async () => {
    const measure = new Function(`return ${PACE_MEASURE}`)()
    const measured = await measure(
      vm,
      AGENTS,
      paceRows(),
      PACE_N,
      CAPPED_N,
      LOOP_AST
    )
    const verdicts = judgePace('bun', measured)
    if (process.env.PATTERN_PACE_STATS)
      console.log(
        verdicts
          .map((v) => `${v.us} µs/fuel (line ${v.line})  ${v.row}`)
          .join('\n')
      )
  }, 120_000)

  const ROOT = join(import.meta.dir, '..', '..')
  const built = existsSync(join(ROOT, 'dist', 'tjs-pattern.js'))
  const hasNode = Bun.spawnSync(['node', '--version']).exitCode === 0
  // dist/ is built before the tests in CI; the rows above it say so by name there
  it.skipIf(!built || !hasNode)(
    'on Node, against dist/',
    () => {
      const r = Bun.spawnSync(
        [
          'node',
          '--input-type=module',
          '-e',
          `
          import { AgentVM } from 'tjs-lang/vm-ast'
          import { patternAtoms } from 'tjs-lang/pattern'
          const vm = new AgentVM(patternAtoms)
          const measure = ${PACE_MEASURE}
          const out = await measure(vm, ${JSON.stringify(
            AGENTS
          )}, ${JSON.stringify(
            paceRows()
          )}, ${PACE_N}, ${CAPPED_N}, ${JSON.stringify(LOOP_AST)})
          console.log(JSON.stringify(out))
          `,
        ],
        { cwd: ROOT }
      )
      const line = r.stdout.toString().trim().split('\n').pop() ?? ''
      expect([line.startsWith('{'), r.stderr.toString().slice(0, 400)]).toEqual(
        [true, '']
      )
      const verdicts = judgePace('node', JSON.parse(line))
      if (process.env.PATTERN_PACE_STATS)
        console.log(
          verdicts
            .map((v) => `${v.us} µs/fuel (line ${v.line})  ${v.row}`)
            .join('\n')
        )
    },
    120_000
  )
})

describe('the published bundle, in real node', () => {
  // The bundle keeps the VM external, by its package name. What that buys is checked where it
  // is true: in `node`, against dist/, where `tjs-lang/vm`, `tjs-lang/vm-ast` and the VM the
  // battery's atoms were defined by are one module.
  const ROOT = join(import.meta.dir, '..', '..')
  const built = existsSync(join(ROOT, 'dist', 'tjs-pattern.js'))
  const hasNode = Bun.spawnSync(['node', '--version']).exitCode === 0
  if (process.env.CI)
    it('the bundle and node exist in CI', () => {
      expect(built).toBe(true)
      expect(hasNode).toBe(true)
    })
  if (!built || !hasNode) return

  const node = (body: string) => {
    const r = Bun.spawnSync(['node', '--input-type=module', '-e', body], {
      cwd: ROOT,
    })
    return (r.stdout.toString() + r.stderr.toString()).trim()
  }

  it('one VM: the atoms run on an AgentVM from either entry name', () => {
    const out = node(`
      import { AgentVM } from 'tjs-lang/vm'
      import { AgentVM as SameVM } from 'tjs-lang/vm-ast'
      import { patternAtoms } from 'tjs-lang/pattern'
      import { pattern } from 'tosijs-pattern'
      const r = await new AgentVM(patternAtoms).run(
        ${JSON.stringify(AGENTS.findAll)},
        { p: pattern.digits().toJSON(), t: 'ab 12 cd 345' },
        { fuel: 1000 }
      )
      console.log(JSON.stringify({ same: AgentVM === SameVM, found: r.result?.r?.map((m) => m.text), error: r.error?.message }))
    `)
    expect(out).toBe(JSON.stringify({ same: true, found: ['12', '345'] }))
  })

  it(`the pace holds on V8 too${PACE_TAG}`, () => {
    const SHAPES = {
      'a class that never matches': pattern.digits(),
      'a choice of words, none there': pattern.oneOf(
        'alpha',
        'beta',
        'gamma',
        'delta'
      ),
      'a 64-character delimiter': pattern.until('x'.repeat(64)),
      'a look-behind at every position': pattern
        .letter()
        .ifPrecededBy(pattern.text('zz')),
    }
    const out = node(`
      import { AgentVM } from 'tjs-lang/vm-ast'
      import { patternAtoms } from 'tjs-lang/pattern'
      const vm = new AgentVM(patternAtoms)
      const ast = ${JSON.stringify(AGENTS.occursIn)}
      const shapes = ${JSON.stringify(
        Object.fromEntries(
          Object.entries(SHAPES).map(([k, p]) => [k, p.toJSON()])
        )
      )}
      const text = 'lorem ipsum dolor sit amet '.repeat(8000)
      const worst = {}
      for (const [name, p] of Object.entries(shapes)) {
        const samples = []
        for (let i = 0; i < 5; i++) {
          const start = performance.now()
          const r = await vm.run(ast, { p, t: text }, { fuel: 1e9 })
          samples.push(((performance.now() - start) * 1000) / r.fuelUsed)
        }
        worst[name] = Math.round(samples.sort((a, b) => a - b)[2])
      }
      console.log(JSON.stringify(worst))
    `)
    const pace = JSON.parse(out) as Record<string, number>
    expect(Object.keys(pace).length).toBe(4)
    for (const [name, us] of Object.entries(pace))
      expect({ name, us, ok: withinPace(us, 100) }).toMatchObject({ ok: true })
  })
})

describe('the battery is written the way a host writes its own atoms', () => {
  it('it imports the VM only by its public entry', () => {
    const DIR = join(import.meta.dir)
    const files = readdirSync(DIR).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts')
    )
    expect(files.length).toBeGreaterThan(0)
    const imports: string[] = []
    for (const f of files) {
      const source = ts.createSourceFile(
        f,
        readFileSync(join(DIR, f), 'utf8'),
        ts.ScriptTarget.Latest,
        true
      )
      const visit = (node: ts.Node): void => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        )
          imports.push(node.moduleSpecifier.text)
        if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])
        )
          imports.push(node.arguments[0].text)
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    // the VM by its package name, never a relative path into it
    expect([...new Set(imports)].sort()).toEqual([
      'tjs-lang/vm-ast',
      'tosijs-pattern',
    ])
  })

  it('every atom is tagged pure, declares both schemas, and is not a core atom', () => {
    for (const [name, atom] of Object.entries(patternAtoms) as Array<
      [string, any]
    >) {
      expect([name, atom.op, atom.effects]).toEqual([name, name, 'pure'])
      expect(atom.inputSchema).toBeDefined()
      expect(atom.outputSchema).toBeDefined()
    }
    expect(Object.keys(patternAtoms).sort()).toEqual([
      'patternFind',
      'patternFindAll',
      'patternMatches',
      'patternOccursIn',
      'patternParse',
      'patternReplaceAll',
      'patternSplit',
    ])
  })
})
