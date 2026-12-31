/** A test may read what a module sets after a top-level await (#4614): the CLI said it isn't defined. */
import { afterAll, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { tjs as compile } from '../lang'
import { moduleLoaderFor } from '../lang/module-loader'
import { settledResults } from './async-tests'

const dir = mkdtempSync(join(tmpdir(), 'tjs-tla-'))
afterAll(() => rmSync(dir, { recursive: true }))
const tjs = (...args: string[]) => {
  const r = spawnSync('bun', [join(import.meta.dir, 'tjs.ts'), ...args], {
    cwd: dir,
    encoding: 'utf8',
    // (the test's own time limit can't stop a synchronous call)
    timeout: 60_000,
  })
  return { code: r.status, out: r.stdout + r.stderr }
}
const module = (sum: number) =>
  `const v = await Promise.resolve(3)\nconst k = 4\ntest 'reads both' { expect(v + k).toBe(${sum}) }\n`

it('one that passes, and one that fails, in test and in check', () => {
  writeFileSync(join(dir, 'right.tjs'), module(7))
  writeFileSync(join(dir, 'wrong.tjs'), module(8))
  expect(tjs('test', 'right.tjs').out).toContain('1 passed, 0 failed')
  expect(tjs('check', '--max-warnings', '0', 'right.tjs').code).toBe(0)
  for (const command of ['test', 'check']) {
    const r = tjs(command, 'wrong.tjs')
    expect(r.code).toBe(1)
    expect(r.out).toContain('Expected 8 but got 7')
  }
})

/** What a page does that can't be done here, each beside a test that fails, or a signature example that does. */
const STOPS: Record<string, string> = {
  rejects: "const v = await Promise.reject(new Error('no such thing'))",
  'loads a file that is not there': "const { v } = await import('./gone.mjs')",
  'never happens': 'const v = await new Promise(() => {})',
  'never happens, with a server running':
    "const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })\nconst v = await new Promise(() => {})",
}
const FAILS: Record<string, [source: string, says: string]> = {
  'a test': [
    "test 'a real failure' { expect(1 + 1).toBe(3) }",
    'Expected 3 but got 2',
  ],
  'a signature example': [
    'function add(a: 2, b: 3): 0 { return a + b }',
    'Expected',
  ],
}
for (const [what, stops] of Object.entries(STOPS))
  for (const [which, [fails, says]] of Object.entries(FAILS))
    it.skipIf(what.includes('server') && which !== 'a test')(
      `a top-level await that ${what} hides no failure of ${which}`,
      () => {
        writeFileSync(
          join(dir, 'stops.tjs'),
          `${stops}\ntest 'reads it' { expect(v).toBe(1) }\n${fails}\n`
        )
        // (a server keeps the process alive, so that one takes the whole limit)
        const commands = what.includes('server') ? ['check'] : ['test', 'check']
        for (const command of commands) {
          const r = tjs(command, 'stops.tjs')
          expect(r.code).toBe(1)
          expect(r.out).toContain(says)
        }
      },
      90_000
    )

it('and every file after one that stops is still checked', () => {
  mkdirSync(join(dir, 'many'))
  writeFileSync(join(dir, 'many/a.tjs'), 'function (\n')
  writeFileSync(
    join(dir, 'many/b.tjs'),
    "const v = await new Promise(() => {})\ntest 'b' { expect(v).toBe(1) }\n"
  )
  writeFileSync(join(dir, 'many/c.tjs'), FAILS['a test'][0])
  const r = tjs('check', 'many')
  expect(r.code).toBe(1)
  expect(r.out).toContain('many/a.tjs')
  expect(r.out).toContain('Expected 3 but got 2')
  const last = tjs('check', 'many', '--json')
    .out.split('\n')
    .find((line) => line.startsWith('{"type":"summary"'))!
  expect(JSON.parse(last)).toMatchObject({ type: 'summary', files: 3 })
})

it('a command that is ended before it has finished says so, and fails', () => {
  writeFileSync(join(dir, 'fine.tjs'), 'export const a = 1\n')
  writeFileSync(join(dir, 'never.ts'), 'await new Promise(() => {})\n')
  for (const command of ['test', 'check']) {
    const r = tjs(command, 'fine.tjs', '--preload', './never.ts')
    expect(r.code).toBe(1)
    expect(r.out).toContain(`tjs ${command} stopped before it had finished`)
  }
  // a program that ends so is another matter
  writeFileSync(
    join(dir, 'ends.tjs'),
    "console.log('ends')\nnew Promise(() => {})\n"
  )
  expect(tjs('run', 'ends.tjs')).toEqual({ code: 0, out: 'ends\n' })
})

it("import('./x') is from where the module is", () => {
  mkdirSync(join(dir, 'deep'))
  writeFileSync(join(dir, 'deep/m.mjs'), 'export const q = 5\n')
  const uses = (n: number) =>
    `const { q } = await import('./m.mjs')\ntest 'uses q' { expect(q).toBe(${n}) }\n`
  writeFileSync(join(dir, 'deep/right.tjs'), uses(5))
  writeFileSync(join(dir, 'deep/wrong.tjs'), uses(6))
  expect(tjs('test', 'deep/right.tjs').out).toContain('1 passed, 0 failed')
  expect(tjs('check', 'deep/right.tjs', '--max-warnings', '0').code).toBe(0)
  expect(tjs('check', 'deep/wrong.tjs').out).toContain('Expected 6 but got 5')
})

it('a variable that is set after an await is read after it', () => {
  const sets = (n: number) =>
    `export let v = 0\nv = await Promise.resolve(5)\ntest 'v is set' { expect(v).toBe(${n}) }\n`
  writeFileSync(join(dir, 'set.tjs'), sets(5))

  for (const command of ['test', 'check']) {
    expect(tjs(command, 'set.tjs').code).toBe(0)
  }
})

it('emit and convert say the same of it', () => {
  const sets = (n: number, type = '') =>
    `export let v${type} = 0\nv = await Promise.resolve(5)\n`
  const test = (n: number) => `test 'v is set' { expect(v).toBe(${n}) }`
  writeFileSync(join(dir, 'e.tjs'), sets(5) + test(5))
  writeFileSync(join(dir, 'c.ts'), `${sets(5, ': number')}/*${test(5)}*/`)
  expect(tjs('emit', 'e.tjs', '-o', 'e.js').code).toBe(0)
  expect(tjs('convert', 'c.ts', '-o', 'c.js').code).toBe(0)
  writeFileSync(join(dir, 'e.tjs'), sets(5) + test(6))
  writeFileSync(join(dir, 'c.ts'), `${sets(5, ': number')}/*${test(6)}*/`)
  const says = "'v is set':3: Expected 6 but got 5"
  for (const args of [
    ['emit', 'e.tjs', '-o', 'e.js'],
    ['convert', 'c.ts', '-o', 'c.js'],
  ]) {
    const r = tjs(...args)
    expect(r.code).toBe(1)
    expect(r.out).toContain(says)
  }
})

it('a test that failed before another never ended has failed', () => {
  writeFileSync(
    join(dir, 'hangs.tjs'),
    `test 'bad' { expect(1 + 1).toBe(3) }\ntest 'hangs' { await new Promise(() => {}) }\n`
  )
  for (const command of ['test', 'check']) {
    const r = tjs(command, 'hangs.tjs')
    expect(r.code).toBe(1)
    expect(r.out).toContain('Expected 3 but got 2')
    expect(r.out).toContain(
      'to its end: it awaits something that never happens'
    )
  }
})

it('and so has one that failed before the time was up', async () => {
  const source = `const v = await Promise.resolve(3)
test 'reads it' { expect(v).toBe(3) }
test 'bad' { expect(v).toBe(4) }
test 'slow' { await new Promise((r) => setTimeout(r, 3000)) }`
  const path = join(dir, 'slow.tjs')
  const moduleLoader = moduleLoaderFor(path, source, path)
  const result = compile(source, {
    filename: path,
    moduleLoader,
    runTests: 'report',
  })
  const at = { filename: path, moduleLoader, path }
  const said = async (limit?: number) =>
    (await settledResults(result.testResults ?? [], result, at, limit)).map(
      (r) => [
        r.description,
        r.passed ? 'passed' : r.inconclusive ? '?' : r.error,
      ]
    )
  const some = [
    ['reads it', 'passed'],
    ['bad', 'Expected 4 but got 3'],
  ]
  expect(await said(500)).toEqual([...some, ['module', '?']])
  // (its bodies await, so there was nothing to fall back on, and it is waited for)
  expect(await said()).toEqual([...some, ['slow', 'passed']])
}, 20_000)

it('import() of a .tjs module works where a plugin loads them, and says so where none does', () => {
  writeFileSync(join(dir, 'n.tjs'), 'export const q = 5\n')
  writeFileSync(
    join(dir, 'imports.tjs'),
    "test 'imp' { const m = await import('./n.tjs'); expect(m.q).toBe(5) }\n"
  )
  const plugin = join(import.meta.dir, '../bun-plugin/tjs-plugin.ts')
  for (const command of ['test', 'check'])
    expect(tjs(command, 'imports.tjs', '--preload', plugin).code).toBe(0)
  const r = tjs('test', 'imports.tjs')
  expect(r.code).toBe(1)
  expect(r.out).toContain('needs tjs-lang/bun-plugin')
})

it('a name that is nowhere still could not run', () => {
  writeFileSync(
    join(dir, 'typo.tjs'),
    `const v = await Promise.resolve(3)\ntest 'typo' { expect(w).toBe(3) }\n`
  )
  const r = tjs('test', 'typo.tjs')
  expect(r.code).toBe(1)
  expect(r.out).toContain('could not run: w is not defined')
})
