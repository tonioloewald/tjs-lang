/**
 * WHAT OUR REGEX ENGINE AND THE METHODS OVER IT HOLD IS WHAT THEY ASK FOR.
 *
 * A short pattern on a long text is a hundred thousand matches. `replace` listed them all, twice, before it
 * wrote anything, and held up to seven times what it had asked the run for; a compiled pattern of one letter
 * held four times what it counted; and a match kept the text it was found in, which nothing counted. Each is
 * read here in a process of its own, on Bun and on Node. The answers are held to JavaScript's by
 * `string-methods.test.ts`. Not timed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'
import { MATCH_INPUT_MAX } from './runtime'

const MB = 1 << 20

/** One call each, over a text of 300,000 matches or more, as the source of an expression. */
const CALLS: Record<string, string> = {
  'match, every one': "sm.match(t, re('a', 'g'), m)",
  'match, with groups': "sm.match(t, re('(a)(b)(x)?', 'g'), m)",
  replace: "sm.replace(t, re('a', 'g'), 'c', m)",
  'replace, with groups': "sm.replace(t, re('(a)(b)', 'g'), '$2$1', m)",
  'replaceAll, of text': "sm.replaceAll(t, 'a', 'c', m)",
  'replaceAll, of nothing': "sm.replaceAll(t, '', 'c', m)",
  'split, by a pattern': "sm.split(t, re('b'), undefined, m)",
  'split, with groups': "sm.split(t, re('(b)(x)?'), undefined, m)",
  'split, by text': "sm.split(t, 'b', undefined, m)",
  'a template of references': "sm.replace('a', 'a', '$&'.repeat(300000), m)",
  'a template of dollars': "sm.replace('a', 'a', '$$'.repeat(300000), m)",
  'a template of text': "sm.replace('a', 'a', 'abcd'.repeat(300000), m)",
  'a template of names':
    "sm.replace('a', re('(?<n>a)'), Array.from({ length: 50000 }, (_, i) => '$<x' + i + '>').join('') + 'b', m)",
}

/** Patterns a program may hold, each compiled many times over. */
const PATTERNS: Record<string, string> = {
  'one letter': 'a',
  'a hundred letters': 'abcdefghij'.repeat(10),
  'a wide class': `[${Array.from({ length: 200 }, (_, i) =>
    String.fromCharCode(0x400 + 3 * i)
  ).join('')}]`,
  'groups, repeated': '(a)(b)(c)'.repeat(20),
  'optional, nested': '(?:'.repeat(15) + 'a' + ')?'.repeat(15),
  'words and spaces': '\\w+\\W+\\S',
  'one of sixty': Array.from({ length: 60 }, (_, i) => 'x' + i).join('|'),
  'named groups': Array.from({ length: 40 }, (_, i) => `(?<n${i}>a)`).join(''),
  'a counted repeat': '(a?){0,200}',
}

const probe = () => `
  import * as sm from ${JSON.stringify(
    join(import.meta.dir, 'string-methods.ts')
  )}
  import { compileRegex as re, regexBytes } from ${JSON.stringify(
    join(import.meta.dir, 'regex.ts')
  )}
  import { peakMB } from ${JSON.stringify(
    join(import.meta.dir, 'own-process.probe.ts')
  )}
  const [, , what, given] = process.argv
  const heap = process.versions.bun ? await import('bun:jsc') : undefined
  if (what === 'call') {
    const t = 'ab'.repeat(300000)
    let asked = 0
    const m = { alloc: (n) => { asked += n }, steps: () => {} }
    const call = new Function('sm', 're', 't', 'm', 'return ' + given)
    const before = peakMB()
    const out = call(sm, re, t, m)
    console.log(JSON.stringify({ asked, took: (peakMB() - before) * 1048576, made: out.length }))
  } else {
    const used = () => {
      for (let i = 0; i < 3; i++) if (heap) Bun.gc(true); else gc()
      if (!heap) return process.memoryUsage().heapUsed
      const { heapSize, extraMemorySize } = heap.heapStats()
      return heapSize + extraMemorySize
    }
    const n = Math.max(40, Math.floor(3e6 / regexBytes(re(given))))
    const held = Array(n).fill(0)
    const before = used()
    for (let i = 0; i < n; i++) held[i] = re(given, i % 2 ? 'g' : '')
    console.log(JSON.stringify({ took: used() - before, asked: held.reduce((sum, r) => sum + regexBytes(r), 0) }))
  }`

const dir = mkdtempSync(join(tmpdir(), 'regex-memory-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeAll(async () => {
  writeFileSync(join(dir, 'probe.ts'), probe())
  const built = await Bun.build({
    entrypoints: [join(dir, 'probe.ts')],
    external: ['bun:jsc'],
    target: 'node',
  })
  if (!built.success) throw new Error('the probe does not build')
  writeFileSync(join(dir, 'probe.mjs'), await built.outputs[0].text())
})

const read = async (engine: string[], what: string, given: string) => {
  const proc = Bun.spawn([...engine, join(dir, 'probe.mjs'), what, given], {
    stdout: 'pipe',
    stderr: 'inherit',
    timeout: 60_000,
  })
  const out = await new Response(proc.stdout).text()
  return JSON.parse(out) as { asked: number; took: number; made?: number }
}
// (a peak is read in Node with little room for new objects, so that garbage is not taken for what is held)
const ENGINES = {
  Bun: [process.execPath],
  Node: ['node', '--expose-gc', '--max-semi-space-size=2'],
}

for (const [engine, command] of Object.entries(ENGINES)) {
  describe(`a call takes what it asked (${engine})`, () => {
    for (const [name, call] of Object.entries(CALLS))
      it(
        name,
        async () => {
          const r = await read(command, 'call', call)
          expect(r.made).toBeGreaterThan(0)
          // the engine's own few megabytes come on top, and garbage it has not collected
          expect({
            ...r,
            held: r.took <= 2 * r.asked + 16 * MB,
          }).toMatchObject({
            held: true,
          })
        },
        90_000
      )
  })

  describe(`a pattern counts for what it keeps (${engine})`, () => {
    for (const [name, pattern] of Object.entries(PATTERNS))
      it(
        name,
        async () => {
          const r = await read(command, 'pattern', pattern)
          expect({ ...r, times: r.took / r.asked < 1.2 }).toMatchObject({
            times: true,
          })
          // and it does read something
          expect(r.took).toBeGreaterThan(0.2 * r.asked)
        },
        90_000
      )
  })
}

describe('a match counts for the text it keeps', () => {
  const run = (body: string, t: string, maxHeapBytes = 64 * MB) =>
    new AgentVM().run(
      transpile(`function f(t: 'x') { ${body} }`).ast,
      { t },
      { fuel: 1e6, maxHeapBytes }
    )
  /** Keeps a match of a new text each turn, and nothing else of it. */
  const keeping = `const all = []
    let i = 0
    while (i < 2000) { all.push((t + i).match(/x(?<n>x)?/)); i = i + 1 }
    return { n: all.length }`

  it('kept, up to a length', async () => {
    const short = 'xx' + '-'.repeat(MATCH_INPUT_MAX - 100)
    const r = await run(
      'const m = t.match(/x(?<n>x)/); return { m, at: m.index, input: m.input, n: m.groups.n }',
      short
    )
    expect(r.error).toBeUndefined()
    expect(r.result as any).toMatchObject({ at: 0, input: short, n: 'x' })
    // 2,000 of them are 16 MB of text
    expect(String((await run(keeping, short, 8 * MB)).error?.message)).toMatch(
      /Heap limit exceeded/
    )
    expect((await run(keeping, short)).result).toEqual({ n: 2000 })
  })

  it('and not past it, which reading it says', async () => {
    const long = 'xx' + '-'.repeat(MATCH_INPUT_MAX)
    expect((await run(keeping, long, 8 * MB)).result).toEqual({ n: 2000 })
    const r = await run(
      'const m = t.match(/x(x)/); return { input: m.input }',
      long
    )
    expect(String(r.error?.message)).toMatch(/does not keep it as 'input'/)
    // everything else is there
    const m = await run(
      'const m = t.match(/x(x)/); return { a: m[1], at: m.index, n: m.length }',
      long
    )
    expect(m.result).toEqual({ a: 'x', at: 0, n: 2 })
  })

  it('the version 1 reading of a path says so too', async () => {
    const ast = {
      op: 'seq',
      steps: [
        {
          op: 'varSet',
          key: 'm',
          value: {
            $expr: 'methodCall',
            object: {
              $expr: 'literal',
              value: 'x'.repeat(MATCH_INPUT_MAX + 1),
            },
            method: 'match',
            arguments: [{ $expr: 'literal', value: 'x' }],
          },
        },
        { op: 'varSet', key: 'i', value: 'm.input' },
        { op: 'return', schema: { type: 'object', properties: { i: {} } } },
      ],
    }
    const r = await new AgentVM().run(ast as any, {})
    expect(String(r.error?.message)).toMatch(/does not keep it as 'input'/)
  })
})
