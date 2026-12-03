/**
 * When stdout IS the artifact (`tjs emit file.tjs > out.js`, `tjs types`, `tjs convert` with
 * no `-o`), nothing the checked code prints may reach it. These commands run the file's tests,
 * and since 0.14.1 load the modules it imports, so a `console.log` at the file's top level, in
 * a test block or in an import went into the emitted JavaScript, which then did not parse
 * (found while fixing `check --json`, 0.14.1 review M3). The output goes to stderr instead.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'acorn'

const CLI = join(import.meta.dir, 'tjs.ts')
const root = mkdtempSync(join(tmpdir(), 'tjs-stdout-artifact-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

writeFileSync(
  join(root, 'noisy.tjs'),
  `console.log('IMPORT TOP LEVEL')\nexport function double(n: 2): 4 { return n * 2 }\n`
)
writeFileSync(
  join(root, 'main.tjs'),
  `import { double } from './noisy.tjs'
console.log('MAIN TOP LEVEL')
export function quad(n: 1): 4 { return double(double(n)) }
test 'quad' {
  console.log('IN A TEST BLOCK')
  expect(quad(2)).toBe(8)
}
`
)
writeFileSync(
  join(root, 'noisy.ts'),
  `console.log('TS IMPORT TOP LEVEL')\nexport function triple(n: number): number { return n * 3 }\n`
)
writeFileSync(
  join(root, 'main.ts'),
  `import { triple } from './noisy.ts'\nconsole.log('TS MAIN')\nexport function nine(n: number): number { return triple(triple(n)) }\n`
)

const run = (...args: string[]) => {
  const p = Bun.spawnSync(['bun', CLI, ...args], {
    cwd: root,
    timeout: 30_000,
    killSignal: 'SIGKILL',
  })
  return {
    out: p.stdout.toString(),
    err: p.stderr.toString(),
    code: p.exitCode,
  }
}
const LOGS = ['IMPORT TOP LEVEL', 'MAIN TOP LEVEL', 'IN A TEST BLOCK']
/** A printed log is a LINE of its own; the emitted program may contain the call as code. */
const printed = (out: string, log: string) =>
  out.split('\n').some((line) => line.trim() === log)

describe('stdout carries only the artifact', () => {
  it('tjs emit file.tjs: stdout parses as a module; the logs are on stderr', () => {
    const { out, err, code } = run('emit', 'main.tjs')
    expect(code).toBe(0)
    for (const l of LOGS) expect(printed(out, l)).toBe(false)
    expect(() =>
      parse(out, { ecmaVersion: 'latest', sourceType: 'module' })
    ).not.toThrow()
    for (const l of ['IMPORT TOP LEVEL', 'IN A TEST BLOCK'])
      expect(err).toContain(l)
  })

  it('tjs types: stdout parses as JSON', () => {
    const { out, code } = run('types', 'main.tjs')
    expect(code).toBe(0)
    for (const l of LOGS) expect(printed(out, l)).toBe(false)
    expect(() => JSON.parse(out)).not.toThrow()
  })

  it('tjs convert file.ts: stdout parses as a module', () => {
    const { out, code } = run('convert', 'main.ts')
    expect(code).toBe(0)
    expect(printed(out, 'TS IMPORT TOP LEVEL')).toBe(false)
    expect(printed(out, 'TS MAIN')).toBe(false)
    expect(() =>
      parse(out, { ecmaVersion: 'latest', sourceType: 'module' })
    ).not.toThrow()
  })

  it('with -o the logs still show (on whichever stream they used)', () => {
    const { out, err, code } = run(
      'emit',
      'main.tjs',
      '-o',
      join(root, 'out.js')
    )
    expect(code).toBe(0)
    expect(out + err).toContain('IN A TEST BLOCK')
  })
})
