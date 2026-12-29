/**
 * The grokkability machine, without a model: a study is checked before it is run, answers are judged and
 * counted as they came, and a difference that could be chance is called that. (#6034)
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compare,
  faults,
  range,
  readerFor,
  recorded,
  rejudge,
  report,
  run,
  tally,
  type Results,
  type Study,
} from './grok'

const study: Study = {
  name: 'Colours',
  question: 'Is `rot` read as red?',
  probes: [
    {
      id: 'rot',
      kind: 'cold-read',
      shown: 'What does `rot` mean?',
      outcomes: {
        red: (a) => /\bred\b/i.test(a),
        decay: (a) => /decay|rotten/i.test(a),
      },
      known: { red: ['It is red.'], decay: ['To decay.'] },
      good: ['red'],
    },
  ],
}
const reader = (name: string, ...says: string[]) => {
  let n = 0
  return { name, ask: async () => says[n++ % says.length] }
}
const of = (good: number, bad: number): Results =>
  recorded(
    'r',
    { rot: [...Array(good).fill('red'), ...Array(bad).fill('decay')] },
    study
  )

describe('a study', () => {
  it('is ready when each outcome has a known answer that comes out as it', () => {
    expect(faults(study)).toEqual([])
  })

  it('is refused, saying why, when its judge is wrong or an outcome has no one to vouch for it', async () => {
    const [probe] = study.probes
    const broken: Study = {
      ...study,
      probes: [
        {
          ...probe,
          known: { red: ['Crimson.'] },
          good: ['red', 'blue'],
        },
        probe,
      ],
    }
    const wrong = faults(broken)
    expect(wrong.join('\n')).toContain("a known 'red' comes out as 'other'")
    expect(wrong.join('\n')).toContain("no known answer comes out as 'decay'")
    expect(wrong.join('\n')).toContain("'blue' is good, and isn't an outcome")
    expect(wrong.join('\n')).toContain('two probes have this id')
    let asked = 0
    const counting = { name: 'x', ask: async () => String(++asked) }
    await expect(
      run(broken, [counting], { samples: 1, maxCalls: 10 })
    ).rejects.toThrow("isn't ready")
    expect(asked).toBe(0)
  })

  it('says it is over its budget before anyone is asked', async () => {
    let asked = 0
    const counting = { name: 'x', ask: async () => String(++asked) }
    await expect(
      run(study, [counting], { samples: 11, maxCalls: 10 })
    ).rejects.toThrow('11 calls, and the limit is 10')
    expect(asked).toBe(0)
  })

  it('needs nothing from outside this repository', () => {
    // one loaded functions from the checkouts beside this one, and passed on every machine that has them
    const home = mkdtempSync(join(tmpdir(), 'nobody-'))
    const dir = join(import.meta.dir, '../../experiments/grok')
    const load = readdirSync(dir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => `await import(${JSON.stringify(join(dir, f))})`)
    const child = Bun.spawnSync([process.execPath, '-e', load.join('\n')], {
      env: { ...process.env, HOME: home },
      stderr: 'pipe',
    })
    rmSync(home, { recursive: true })
    expect(child.stderr.toString()).toBe('')
    expect(child.exitCode).toBe(0)
  })

  it('every one in experiments/grok is ready', async () => {
    const dir = join(import.meta.dir, '../../experiments/grok')
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files)
      expect(faults((await import(join(dir, file))).default)).toEqual([])
  })
})

describe('a run', () => {
  it('keeps every answer as it was given, and counts them', async () => {
    const results = await run(
      study,
      [reader('a', 'red', 'To decay.', 'no idea'), reader('b', 'Red.')],
      { samples: 3, maxCalls: 6 }
    )
    expect(results.answers.map((a) => a.text)).toEqual([
      'red',
      'To decay.',
      'no idea',
      'Red.',
      'Red.',
      'Red.',
    ])
    expect(tally(results.answers)).toEqual({ red: 4, decay: 1, other: 1 })
    const text = report(study, results)
    expect(text).toContain('**4 of 6**')
    expect(text).toContain('| red | 1 | 3 | 4 |')
    expect(text).toContain('| other | 1 | 0 | 1 |')
  })

  it('can be judged again without asking again', () => {
    const [probe] = study.probes
    const kinder: Study = {
      ...study,
      probes: [
        {
          ...probe,
          outcomes: { ...probe.outcomes, red: (a) => /red|scarlet/i.test(a) },
        },
      ],
    }
    const results = recorded('r', { rot: ['Scarlet.', 'To decay.'] }, study)
    expect(tally(results.answers)).toEqual({ other: 1, decay: 1 })
    expect(tally(rejudge(kinder, results).answers)).toEqual({
      red: 1,
      decay: 1,
    })
  })
})

describe('a difference', () => {
  it('that a few answers could give by chance is called that', () => {
    expect(compare(study, of(3, 2), of(5, 0))[0]).toContain('(could be noise)')
    expect(compare(study, of(6, 24), of(27, 3))[0]).toContain('(a difference)')
    expect(compare(study, of(27, 3), of(6, 24))[0]).toContain('(a difference)')
  })

  it('and the range is the one the textbooks give', () => {
    const [low, high] = range(3, 5)
    expect([low.toFixed(3), high.toFixed(3)]).toEqual(['0.231', '0.882'])
    expect(range(10, 10)[1]).toBeCloseTo(1, 6)
    expect(range(0, 0)).toEqual([0, 1])
  })
})

it('a reader is a Claude model or the local server’s, by its name', () => {
  expect(readerFor('claude:haiku').name).toBe('claude haiku')
  expect(readerFor('google/gemma-4-e4b').name).toBe('google/gemma-4-e4b')
})
