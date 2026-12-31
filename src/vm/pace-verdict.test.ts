/**
 * A PACE IS JUDGED WHERE IT WAS MEASURED, and every pace verdict goes through one function.
 *
 * The pace rows hold a clock to a ceiling fixed on the release machine. On GitHub's shared
 * runner the same rows read 101 to 118 against 100, a different handful on every run (board
 * #5931). Leaving them out by name did not converge: a sweep and two rows were skipped, and the
 * next three runs, all of one commit, were red on 2026-12-25, each on a different set of rows.
 * So it is a rule: a comparison of a time per unit of work with a ceiling is
 * made by `withinPace` (`pace-verdict.probe.ts`), which makes it everywhere but on that runner,
 * and a row that relies on it says so in its title there.
 *
 * This file holds the switch both ways and PARSES every test file for a pace comparison made
 * any other way, so a new pace row copied from an old one cannot turn push CI red at random.
 *
 * It also holds such files to one more rule: a helper that runs another program throws when that
 * fails, and makes no check of its own. A slow reading is taken again, so a check in the helper is made
 * once more, and the dogfood lane, which compares the number of checks two runs make, fails for a
 * busy machine (it stopped a release: 2026-12-29).
 *
 * What the scan cannot see: a verdict made inside script text that runs in another process
 * (`hostile-pace.test.ts`, which is not run on the runner at all, by the same switch); a
 * comparison whose operands are named otherwise (`t < limit`); and an absolute duration
 * (`ms < 250`), which is held by a wide margin and, where a busy machine reached it, by taking
 * the quickest of three readings.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'
import {
  PACE_JUDGED,
  PACE_TAG,
  overInEverySweep,
  paceJudgedIn,
  paceTagIn,
  stopwatch,
  withinPace,
} from './pace-verdict.probe'

const ROOT = join(import.meta.dir, '..', '..')

describe('where a pace is judged', () => {
  it('everywhere but on a GitHub runner, and in the dogfood lane', () => {
    expect([
      paceJudgedIn({}),
      paceJudgedIn({ CI: 'true' }),
      paceJudgedIn({ GITHUB_ACTIONS: 'true' }),
      paceJudgedIn({ PACE_UNJUDGED: '1' }),
    ]).toEqual([true, true, false, false])
    expect(PACE_JUDGED).toBe(
      !process.env.GITHUB_ACTIONS && !process.env.PACE_UNJUDGED
    )
  })

  it('and no other lane can say it is not judged', () => {
    // where `PACE_UNJUDGED` is written: the rule, this test, and the dogfood runner, which sets it for
    // the suites it runs. In a script or a workflow it would take the judging out of a release.
    const { stdout } = Bun.spawnSync(['git', 'grep', '-l', 'PACE_UNJUDGED'], {
      cwd: ROOT,
    })
    const files = stdout.toString().trim().split('\n')
    expect(files.filter((f) => !f.endsWith('CLAUDE.md')).sort()).toEqual([
      'src/lang/dogfood-tests.test.ts',
      'src/vm/pace-verdict.probe.ts',
      'src/vm/pace-verdict.test.ts',
    ])
  })

  it('where it is judged, a reading at or over its ceiling is over, and so is one that is not a number', () => {
    expect(
      [99.9, 100, 118, NaN, Infinity].map((reading) =>
        withinPace(reading, 100, true)
      )
    ).toEqual([true, false, false, false, false])
  })

  it('where it is not, no reading is over, and the title says the pace is not judged', () => {
    expect(withinPace(118, 100, false)).toBe(true)
    expect(paceTagIn(false)).toContain('pace not judged')
    expect(paceTagIn(true)).toBe('')
    expect(PACE_TAG).toBe(paceTagIn(PACE_JUDGED))
  })
})

describe('the stopwatch reads work, not waiting', () => {
  it('a program that sleeps has done almost nothing', async () => {
    // (the quickest of three: what this process collects, or another test left behind, is work too)
    let least = Infinity
    for (let i = 0; i < 3 && least >= 150; i++) {
      const worked = stopwatch()
      await Bun.sleep(300)
      least = Math.min(least, worked())
    }
    expect(least).toBeLessThan(150)
  })
  it('and one that computes is charged for it', () => {
    const worked = stopwatch()
    const began = process.cpuUsage()
    let n = 0
    while (process.cpuUsage(began).user < 200_000) n++
    expect(n).toBeGreaterThan(0)
    expect(worked()).toBeGreaterThan(100)
  })
})

describe('a sweep of many rows is judged row by row', () => {
  /** Sweeps written out: the readings of each row, against 100. */
  const taken = async (...sweeps: number[][]) => {
    let n = 0
    const { slow, rows } = await overInEverySweep(
      () => sweeps[n++] ?? sweeps[sweeps.length - 1],
      (us) => (withinPace(us, 100, true) ? undefined : `${us}`)
    )
    return { slow, rows, sweeps: n }
  }

  it('one sweep, where no row is over', async () => {
    expect(await taken([5, 66])).toEqual({ slow: [], rows: [5, 66], sweeps: 1 })
  })
  it('a different row over in each sweep: none of them is slow', async () => {
    const { slow, sweeps } = await taken([150, 5, 5], [5, 150, 5], [5, 5, 150])
    expect({ slow, sweeps }).toEqual({ slow: [], sweeps: 2 })
    expect((await taken([150, 5, 150], [150, 150, 5], [5, 5, 5])).slow).toEqual(
      []
    )
  })
  it('a row over in every sweep is slow, whatever the others do', async () => {
    const { slow, sweeps } = await taken([150, 5], [140, 150], [130, 5])
    expect({ slow, sweeps }).toEqual({ slow: ['130'], sweeps: 6 })
  })
  it('a sweep that loses a row is an error, not a pass', async () => {
    let said = ''
    await taken([150, 5], [5]).catch((e) => (said = e.message))
    expect(said).toBe('a sweep of 1 rows, and the first of 2')
  })
})

// ---------------------------------------------------------------- the scan

/** A name that holds a time per unit of work, or the ceiling such a time is held to. */
const PACE_NAME =
  /^((us|ns|ms)Per[A-Z]\w*|perFuel|CEILING_US|NS_PER_FUEL|NS_PER_UNIT)$/

const RELATIONAL = new Set([
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
])

const namesAPace = (node: ts.Node): boolean => {
  let found = false
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && PACE_NAME.test(n.text)) found = true
    else if (!found) ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}
const isZero = (n: ts.Node) => ts.isNumericLiteral(n) && Number(n.text) === 0

/**
 * Every comparison of a pace in the text, as written: `a < b` and its three siblings where
 * either side names a pace (but not `pace > 0`, which asks only whether anything was measured),
 * and `expect(pace).toBeLessThan(...)`. A lower bound (`toBeGreaterThan`) is not one: a slower
 * machine cannot fail it.
 */
function paceComparisons(text: string, name = 'x.ts'): string[] {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const say = (n: ts.Node) => found.push(n.getText(sf).replace(/\s+/g, ' '))
  const visit = (n: ts.Node) => {
    if (
      ts.isBinaryExpression(n) &&
      RELATIONAL.has(n.operatorToken.kind) &&
      (namesAPace(n.left) || namesAPace(n.right)) &&
      !isZero(n.left) &&
      !isZero(n.right)
    )
      say(n)
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      /^toBeLessThan(OrEqual)?$/.test(n.expression.name.text) &&
      namesAPace(n.expression.expression)
    )
      say(n)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found
}

/** The named functions that start a process and make a check. */
function checkingHelpers(text: string): string[] {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
  const calls = (n: ts.Node, name: RegExp): boolean => {
    let found = false
    const visit = (c: ts.Node) => {
      if (ts.isCallExpression(c) && name.test(c.expression.getText(sf)))
        found = true
      else if (!found) ts.forEachChild(c, visit)
    }
    visit(n)
    return found
  }
  const helpers: string[] = []
  const visit = (n: ts.Node) => {
    const body = ts.isFunctionDeclaration(n)
      ? n.body
      : ts.isVariableDeclaration(n) &&
        n.initializer &&
        (ts.isArrowFunction(n.initializer) ||
          ts.isFunctionExpression(n.initializer))
      ? n.initializer.body
      : undefined
    if (
      body &&
      calls(body, /^(Bun\.)?spawn(Sync)?$/) &&
      calls(body, /^expect$/)
    )
      helpers.push((n as ts.FunctionDeclaration).name!.getText(sf))
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return helpers
}

/** Every test file in the repository's own trees. */
function testFiles(): string[] {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue
      const path = join(dir, e.name)
      if (e.isDirectory()) walk(path)
      else if (e.name.endsWith('.test.ts')) files.push(path)
    }
  }
  for (const tree of ['src', 'editors', 'functions', 'demo', 'experiments'])
    walk(join(ROOT, tree))
  return files
}

/** A pace comparison made without `withinPace`, and why the machine's speed cannot fail it. */
const ALLOWED: Record<string, string> = {
  'src/vm/guest-key-map.test.ts: perFuel(long) < 5 * perFuel(short)':
    'against a control timed in the same process, so the speed of the machine cancels',
  'src/vm/guest-key-map.test.ts: perFuel(long) * 1000 < 150':
    'the other half of that verdict, joined by OR: it can only pass a row the control fails',
}

describe('every pace verdict in a test goes through withinPace', () => {
  it('apparatus: the scan sees a pace comparison in each form, and not what is not one', () => {
    expect(
      paceComparisons(`
        expect({ ok: usPerFuel < CEILING_US }).toMatchObject({ ok: true })
        const over = NS_PER_UNIT <= r.worst[op].nsPerUnit
        expect(r.nsPerFuel).toBeLessThan(NS_PER_FUEL)
        expect(perFuel(long) * 1000).toBeLessThanOrEqual(150)
        const measured = r.worst[op].nsPerFuel > 0
        expect({ ok: withinPace(usPerFuel, CEILING_US) }).toMatchObject({ ok: true })
        expect(r.nsPerChar).toBeGreaterThan(100)
        const paid = fuelPerCall >= units * FUEL_PER_UNIT
      `)
    ).toEqual([
      'usPerFuel < CEILING_US',
      'NS_PER_UNIT <= r.worst[op].nsPerUnit',
      'expect(r.nsPerFuel).toBeLessThan(NS_PER_FUEL)',
      'expect(perFuel(long) * 1000).toBeLessThanOrEqual(150)',
    ])
  })

  const files = testFiles()
  const texts = new Map(files.map((f) => [f, readFileSync(f, 'utf8')]))

  it('no test compares a pace with a ceiling itself', () => {
    expect(files.length).toBeGreaterThan(400) // apparatus: the trees were read
    const found: string[] = []
    for (const [file, text] of texts) {
      // this file's own apparatus is the one place the forms are written out
      if (file === join(import.meta.dir, 'pace-verdict.test.ts')) continue
      for (const c of paceComparisons(text, file))
        found.push(`${relative(ROOT, file)}: ${c}`)
    }
    expect(found.filter((f) => !(f in ALLOWED))).toEqual([])
    // and an entry that names nothing is stale
    expect(Object.keys(ALLOWED).filter((k) => !found.includes(k))).toEqual([])
  })

  it('a helper that runs a program makes no check of its own', () => {
    expect(
      checkingHelpers(`
        const run = async () => { const p = Bun.spawn(['x']); expect(await p.exited).toBe(0) }
        function again() { return spawnSync('x') && expect(1).toBe(1) }
        const fine = async () => { const p = Bun.spawn(['x']); if (await p.exited) throw 1 }
        const counts = () => expect(1).toBe(1)
        it('a test', async () => { const p = Bun.spawn(['x']); expect(await p.exited).toBe(0) })
      `)
    ).toEqual(['run', 'again'])
    const found = [...texts]
      .filter(([, text]) => /\bwithinPace\(/.test(text))
      .flatMap(([file, text]) =>
        checkingHelpers(text).map((name) => `${relative(ROOT, file)}: ${name}`)
      )
    expect(found).toEqual([])
  })

  it('a file that relies on the switch says so in a title', () => {
    const users = [...texts].filter(
      ([file, text]) =>
        /\bwithinPace\(/.test(text) &&
        file !== join(import.meta.dir, 'pace-verdict.test.ts')
    )
    expect(users.length).toBeGreaterThanOrEqual(7) // apparatus: the pace files were found
    expect(
      users
        .filter(([, text]) => !text.includes('${PACE_TAG}`'))
        .map(([file]) => relative(ROOT, file))
    ).toEqual([])
  })
})
