/** A test may read what a module sets after a top-level await (#4614): the CLI said it isn't defined. */
import { afterAll, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'

const dir = mkdtempSync(join(tmpdir(), 'tjs-tla-'))
afterAll(() => rmSync(dir, { recursive: true }))
const tjs = (...args: string[]) => {
  const r = spawnSync('bun', [join(import.meta.dir, 'tjs.ts'), ...args], {
    cwd: dir,
    encoding: 'utf8',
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

it('a name that is nowhere still could not run', () => {
  writeFileSync(
    join(dir, 'typo.tjs'),
    `const v = await Promise.resolve(3)\ntest 'typo' { expect(w).toBe(3) }\n`
  )
  const r = tjs('test', 'typo.tjs')
  expect(r.code).toBe(1)
  expect(r.out).toContain('could not run: w is not defined')
})
