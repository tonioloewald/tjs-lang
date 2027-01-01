/**
 * Whether a file does what it says, in Bun and in Node.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { otherwise } from './answer'
import { tryCalls } from './calls'
import { Either, Ruled } from './fits'
import { Refused } from './read'

const folder = mkdtempSync(join(tmpdir(), 'tjs-calls-'))
const built = join(folder, 'built')
beforeAll(async () => {
  const { success } = await Bun.build({
    entrypoints: ['calls-child.ts', 'run.ts'].map((one) =>
      join(import.meta.dir, one)
    ),
    outdir: built,
    target: 'node',
  })
  expect(success).toBe(true)
})
afterAll(() => rmSync(folder, { recursive: true }))

let files = 0
/** What is found in a file: what is wrong by its line, and why the rest couldn't be tried. */
async function found(source: string, where: 'bun' | 'node', limit = 1000) {
  const file = join(folder, `f${files++}.tjs`)
  writeFileSync(file, source)
  const how =
    where === 'bun' ? { runtime: 'bun' } : { runtime: 'node', folder: built }
  const { right, wrong, untried } = await tryCalls(file, {
    ...how,
    limit,
  })
  return {
    right,
    wrong: wrong.map(({ line, message }) => `${line} ${message}`),
    untried: untried.map(({ line, text, why }) => `${line} ${text}: ${why}`),
  }
}

const SAYS = `import { half } from './b.tjs'
import { writeFileSync } from 'node:fs'
function whole?(n: 3) { return n % 1 == 0 }
function small?(n: 30) { return n < 10 }
export function seats(count: 3 whole?, price: 12.5): 37.5 { return count * price }
export function wrong(a: 1, b: 2): 4 { return a + b }
export const deep = (a: 'x'): { a: { b: [1, 'y'] } } => ({ a: { b: [1, 'z'] } })
export const page = (id: 'x'): 'X' => document.getElementById(id).textContent
export const net = async (id: 'x'): 'X' => (await fetch('https://example.com/' + id)).status
export const typo = (id: 'x'): 'X' => idd
export const forever = (id: 'x'): 'X' => { while (true) id += '' }
export const late = (id: 'x'): 'X' => new Promise(() => {})
export const quits = (id: 'x'): 'X' => process.exit(3)
export const halved = async (n: 4, by = 2): 2 => half(n)
export const odd = (n: 3.5 whole?): 1 => 1
export class Box {
  constructor(w: 3) { this.w = w }
  get area(): 9 { return this.w ** 2 }
  grow(by: 2): { w: 5 } { this.w += by; return this }
  static of(...w: [4, 5]): { w: 4 } { return new Box(w[0]) }
  #p(a: 1): 2 { return a }
}
const own = (text: 'a', go): 'b' => go(text)
export function save(text: 'a'): true { writeFileSync(new URL('./out.txt', import.meta.url), text); return true }
export const saved = Object.assign((a: 1): 1 => a)
export const api = { "it's": (a: 1): 1 | 'x' => a, more: { f(a: 2): null!! { } } }
function inner() { return (a: 1): 2 => a }
export default ({ a }: { a: 1 }): [1] => [a]
export const alone = async (id: 'x'): 'X' => { try { return await (await fetch('https://example.com/' + id)).text() } catch { return null } }
const its = (a: 1): 1 => a
console.log('noise {"n":0}\\n{"n":0,"is":"wrong"}')
function any?(n) { return true }
function two?(all) { return all.length == 2 }
const pair: [{ id: 'a' any? | null }, { id: 'b' }] two? | null = [{}, {}]
const three: [{ id: 'a' any? | null }, { id: 'b', title: 'x' }, { id: 'c' }] two? = [{}, {}]
const some: [any?] two? = [1, 2]
export const part = (n = 1.5 whole?): 1 => 1
export const fine = (n = 2 whole?): 2 => n
`

// Side by side, since most of the time is spent waiting for what never ends.
describe.concurrent.each(['bun', 'node'] as const)('in %s', (where) => {
  it('each thing that a file says is right, wrong, or couldn’t be tried', async () => {
    writeFileSync(
      join(folder, 'b.tjs'),
      "export function half(n: 4): 'wrong, and not asked about here' { return n / 2 }"
    )
    const { right, wrong, untried } = await found(SAYS, where)
    expect(wrong).toEqual([
      '4 `small?(30)` is a rule that refuses its own example: the answer is false, and not true.',
      "6 `wrong(1, 2)` doesn't give what its first line says: the answer is 3, and not 4.",
      "7 `deep('x')` doesn't give what its first line says: a.b[1] is 'z', and not 'y'.",
      "10 `typo('x')` doesn't give what its first line says: idd is not defined.",
      "15 `3.5 whole?` doesn't keep its own rule: it is 3.5, and whole? says no: n % 1 == 0.",
      "35 `[{ id: 'a' any? | null }, { id… 'x' }, { id: 'c' }] two?` doesn't keep its own rule: it is a list of 3, and two? says no: all.length == 2.",
      "37 `1.5 whole?` doesn't keep its own rule: it is 1.5, and whole? says no: n % 1 == 0.",
    ])
    const writes = "24 save('a'): it writes a file, or starts a program"
    expect(untried).toEqual([
      "8 page('x'): it needs a page (`document`)",
      "9 net('x'): it needs the network",
      "11 forever('x'): it took more than 1 s",
      "12 late('x'): it took more than 1 s",
      "13 quits('x'): it ended the process",
      '15 odd(3.5): n is 3.5, and whole? says no: n % 1 == 0',
      '21 #p(1): it is private',
      '23 own(…): not every parameter has an example',
      // Only Node can be told not to.
      ...(where === 'node' ? [writes] : []),
      '25 saved(1): it is handed to `Object.assign`',
      '27 (a: 1): 2: it is inside something',
      "29 alone('x'): it needs the network",
      '36 [any?] two?: not everything in it has an example',
      '37 part(): n is 1.5, and whole? says no: n % 1 == 0',
    ])
    expect(existsSync(join(folder, 'out.txt'))).toBe(where === 'bun')
    rmSync(join(folder, 'out.txt'), { force: true })
    // whole?, the example in seats that keeps it, seats, halved, area, grow, of, it's, f, the default, its, both rules in
    // pair, the inner one in three, and fine with its default. In Bun, save too.
    expect(right).toBe(where === 'node' ? 16 : 17)
  })

  it.each<[string, string, string]>([
    ['throws', "throw new Error('not yet.')", 'not yet'],
    ['ends the process', 'process.exit()', 'it ended the process'],
    ['needs a page', "document.title = ''", 'it needs a page (`document`)'],
    [
      'needs the network',
      "await fetch('https://example.com')",
      'it needs the network',
    ],
    [
      'never ends',
      'await new Promise(() => setInterval(() => {}, 1e3))',
      'it took more than 1.5 s',
    ],
  ])('a file that %s when it is loaded', async (what, line, why) => {
    const { right, wrong, untried } = await found(
      `export const f = (a: 1): 1 => a\n${line}`,
      where,
      what === 'never ends' ? 300 : 1000
    )
    expect([right, wrong]).toEqual([0, []])
    expect(untried).toEqual([`1 f(1): the file doesn't load: ${why}`])
  })
})

it('starts nothing where there is nothing to try', async () => {
  const file = join(folder, 'none.tjs')
  writeFileSync(file, 'export const f = (a: 1) => (b: 2): 2 => b')
  const started = join(folder, 'started')
  const runtime = join(folder, 'starts')
  writeFileSync(runtime, `#!/bin/sh\ntouch '${started}'\n`, { mode: 0o755 })
  const { right, untried } = await tryCalls(file, { runtime })
  expect([right, untried.length]).toEqual([0, 1])
  expect(existsSync(started)).toBe(false)
})

it('throws what is wrong with the file itself', () => {
  const file = join(folder, 'bad.tjs')
  writeFileSync(file, '\nvar a')
  expect(tryCalls(file)).rejects.toBeInstanceOf(Refused)
})

it('leaves out what a project has Bun load first', async () => {
  const project = join(folder, 'project')
  mkdirSync(project)
  const files = {
    'bunfig.toml': "preload = ['./first.ts']",
    'first.ts': `Bun.plugin({ name: 'other', setup(build) {
      build.onLoad({ filter: /\\.tjs$/ }, () => ({ contents: 'export {}', loader: 'js' }))
    } })`,
    'a.tjs': 'export const f = (a: 1): 1 => a',
    'go.ts': `import { tryCalls } from '${join(import.meta.dir, 'calls.ts')}'
      console.log((await tryCalls('a.tjs', { runtime: 'bun' })).right)`,
  }
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(project, name), text)
  const { stdout } = Bun.spawnSync(['bun', 'go.ts'], { cwd: project })
  expect(stdout.toString()).toBe('1\n')
})

it('doesn’t wait for a program that the file started', async () => {
  const file = join(folder, 'starts.tjs')
  writeFileSync(
    file,
    `import { spawn } from 'node:child_process'
export const f = (a: 1): 1 => {
  spawn('sleep', ['4'], { stdio: 'inherit' })
  process.exit()
}`
  )
  const start = performance.now()
  const { untried } = await tryCalls(file, { runtime: 'bun' })
  expect(untried.map((one) => one.why)).toEqual(['it ended the process'])
  expect(performance.now() - start).toBeLessThan(3500)
})

// `tjs check` ends when nothing is left to wait for, and it used to wait for each of these.
it.each<[string, string, string]>([
  ['all is right', '', 'a'],
  ['it ends the process', '', '(process.exit(), a)'],
  [
    'a program that it started goes on',
    "import { spawn } from 'node:child_process'\nspawn('sleep', ['8'], { stdio: 'inherit' }).unref()\n",
    'a',
  ],
])('leaves nothing to wait for, where %s', async (what, first, answer) => {
  const name = join(folder, `${what.replaceAll(' ', '-')}.tjs`)
  writeFileSync(name, `${first}export const f = (a: 1): 1 => ${answer}`)
  const start = performance.now()
  const program = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const { setTimeout: set, clearTimeout: clear } = globalThis
const waits = new Set()
globalThis.setTimeout = (...given) => { const one = set(...given); waits.add(one); return one }
globalThis.clearTimeout = (one) => { waits.delete(one); clear(one) }
const { tryCalls } = await import(${JSON.stringify(
        join(import.meta.dir, 'calls.ts')
      )})
await tryCalls(${JSON.stringify(name)}, { runtime: process.execPath })
// The program that tried the calls has ended by then.
await new Promise((go) => set(go, 300))
console.log([...waits].filter((one) => !one._destroyed).length)`,
    ],
    { stdout: 'pipe', stderr: 'inherit' }
  )
  expect(await new Response(program.stdout).text()).toBe('0\n')
  expect(await program.exited).toBe(0)
  expect(performance.now() - start).toBeLessThan(6000)
})

it('says so where nothing runs it', async () => {
  const file = join(folder, 'old.tjs')
  writeFileSync(file, 'export const f = (a: 1): 1 => a')
  const old = join(folder, 'node')
  writeFileSync(old, '#!/bin/sh\nexit 9\n', { mode: 0o755 })
  const why = async (runtime: string) =>
    (await tryCalls(file, { runtime, folder: built })).untried[0].why
  expect(await why(old)).toBe(
    "the file doesn't load: it takes Node 22.15 or newer"
  )
  expect(await why('/no/where')).toBe(
    "the file doesn't load: /no/where didn't start"
  )
  // And with nothing said, what is there is found.
  expect((await tryCalls(file, { folder: built })).right).toBe(1)
})

describe('an answer', () => {
  const whole = Object.defineProperty((n: number) => n % 1 === 0, 'name', {
    value: 'whole?',
  })
  class Point {
    constructor(readonly x: number, readonly y = 2) {}
  }
  const ANSWERS: [unknown, unknown, string?][] = [
    [3, 3],
    [3, 4, 'the answer is 4, and not 3'],
    [3, '3', "the answer is '3', and not 3"],
    [0.3, 0.1 + 0.2, 'the answer is 0.30000000000000004, and not 0.3'],
    ['a', 'b', "the answer is 'b', and not 'a'"],
    ['a', undefined, "the answer is nothing, and not 'a'"],
    [null, undefined],
    [null, 3, 'the answer is 3, and not null'],
    [Either('a', null), 'a'],
    [Either('a', null), null, "the answer is null, and not 'a'"],
    [Ruled(3, whole), 3],
    [Ruled(3.5, whole), 3.5, 'the answer is 3.5, and whole? says no'],
    [whole, 12],
    [whole, 1.5, 'the answer is 1.5, and whole? says no'],
    [
      [1, 2],
      [1, 2],
    ],
    [[1, 2], [1, 3], '[1] is 3, and not 2'],
    [[1, 2], [1], 'the answer has 1 in it, and not 2'],
    [[], [1], 'the answer has 1 in it, and not 0'],
    [[1], [], 'the answer has 0 in it, and not 1'],
    [[1], 1, 'the answer is 1, and not a list of 1'],
    [1, [], 'the answer is an empty list, and not 1'],
    [{ a: 1 }, { a: 1 }],
    [{ a: 1 }, { a: 1, b: null }],
    [{ a: 1 }, { a: 1, b: 2 }, 'the answer has `b` too'],
    [{ a: 1 }, {}, 'a is nothing, and not 1'],
    [{ a: 1 }, null, 'the answer is null, and not a record with a'],
    [{ a: 1 }, [], 'the answer is an empty list, and not a record with a'],
    [
      { a: [{ 'b c': 1 }] },
      { a: [{ 'b c': 2 }] },
      "a[0]['b c'] is 2, and not 1",
    ],
    [
      { id: whole, a: 1 },
      { id: 7, a: 1 },
    ],
    [{ id: whole, a: 1 }, { id: 'x', a: 1 }, 'id is '],
    [{ x: 1 }, new Point(1)],
    [{ x: 1 }, new Point(3), 'x is 3, and not 1'],
    [
      { a: 1 },
      Object.assign(Object.create(null), { a: 1, b: 2 }),
      'the answer has `b` too',
    ],
    [
      'The quick brown fox jumps over the lazy dog',
      'The quick brown fox jumped over the lazy dog',
      "the answer is '…own fox jumped over the lazy dog', and not '…own fox jumps over the lazy dog'",
    ],
  ]
  it('is the one that the line shows, or parts from it at a place', () => {
    for (const [example, answer, says] of ANSWERS) {
      const told = otherwise(example, answer, 'the answer')
      expect([example, answer, told?.slice(0, says?.length)]).toEqual([
        example,
        answer,
        says,
      ])
    }
  })
})
