/** `tjs test` on a TypeScript file it can't read says what to do about it (#3994). */
import { afterAll, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'

const dir = mkdtempSync(join(tmpdir(), 'tjs-test-ts-'))
afterAll(() => rmSync(dir, { recursive: true }))

it('names the command that runs its tests, and that command does', () => {
  writeFileSync(
    join(dir, 'a.ts'),
    `class A {\n  private n: number[] = []\n}\n/*test 'one' { expect(1).toBe(2) }*/\n`
  )
  const run = (command: string) =>
    spawnSync('bun', [join(import.meta.dir, 'tjs.ts'), command, 'a.ts'], {
      cwd: dir,
      encoding: 'utf8',
    })
  const tested = run('test')
  expect(tested.status).toBe(1)
  expect(tested.stderr).toContain('tjs convert a.ts')
  expect(run('convert').stderr).toContain("'one':4:")
})
