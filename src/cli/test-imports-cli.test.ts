/**
 * The shipped tools run a module's tests WITH its imports (#40, #4583).
 *
 * `color.tjs` imports `clamp` from `./more-math`. The transpile-time harness ran the module
 * without the binding, so `tjs check` reported every test as "could not run: clamp is not
 * defined" and a WRONG signature example passed with exit 0. The CLI and the Bun plugin hand
 * the transpiler a loader (`moduleLoaderFor`); these rows go through each of them, from
 * another working directory, so a relative import must resolve from the FILE.
 *
 * #4583 (tosijs-native) is the `.test.tjs` half: test blocks importing a `.tjs` module and a
 * `.ts` helper. `tjs check` passed the failing one as "could not run", and `tjs test` sent the
 * file to `bun test`, which ran nothing: "0 pass, 0 fail", exit 0.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tjsPlugin } from '../bun-plugin/build-plugin'

const CLI = join(import.meta.dir, 'tjs.ts')
let dir: string

const COLOR = `import { clamp } from './more-math'

export function channel(v: 300): 255 {
  return clamp(v, 0, 255)
}

test 'channel clamps low values' {
  expect(channel(-4)).toBe(0)
}
`

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tjs-test-imports-'))
  const files: Record<string, string> = {
    'more-math.tjs': `export function clamp(x: 5, lo: 0, hi: 10): 5 {
  return Math.min(Math.max(x, lo), hi)
}
`,
    'color.tjs': COLOR,
    'wrong.tjs': COLOR.replace('): 255', '): 300'),
    // TypeScript, through `tjs convert`. The sibling is `.ts` too, converted the same way.
    'more-math.ts': `export function clamp(min: number, v: number, max: number): number {
  return v < min ? min : v > max ? max : v
}
`,
    // The use of the import sits inside the author's own try/catch. Unbound, the
    // ReferenceError was swallowed there and the test reported a FAILURE ("expected 50, got
    // -1"), not even an inconclusive one.
    'widget.ts': `import { clamp } from './more-math'

export class Widget {
  value = 0
  settle(): number {
    try {
      this.value = clamp(0, 99, 50)
    } catch (e) {
      this.value = -1
    }
    return this.value
  }
}

/*test 'settle clamps' {
  expect(new Widget().settle()).toBe(50)
}*/
`,
  }
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, name), body)
})
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const cli = (...args: string[]) => cliIn(tmpdir(), ...args)
const cliIn = (cwd: string, ...args: string[]) => {
  const r = spawnSync('bun', [CLI, ...args], { encoding: 'utf8', cwd })
  return { status: r.status, text: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

describe('the CLI provides relative imports to the tests', () => {
  it('tjs check runs them: no "could not run", and a wrong example fails', () => {
    const ok = cli('check', join(dir, 'color.tjs'))
    expect(ok.status).toBe(0)
    expect(ok.text).not.toContain('could not run')
    const wrong = cli('check', join(dir, 'wrong.tjs'))
    expect(wrong.status).toBe(1)
    expect(wrong.text).toContain("Expected 300 at 'channel', got 255")
  })

  it('tjs test reports them passed', () => {
    const r = cli('test', join(dir, 'color.tjs'))
    expect(r.status).toBe(0)
    expect(r.text).toContain('2 passed, 0 failed')
    expect(r.text).not.toContain('inconclusive')
  })

  it('tjs emit refuses a wrong example', () => {
    expect(cli('emit', join(dir, 'color.tjs')).status).toBe(0)
    const wrong = cli('emit', join(dir, 'wrong.tjs'))
    expect(wrong.status).toBe(1)
    expect(wrong.text).toContain('1 failed')
  })

  it('tjs convert converts the imported .ts module and runs the tests', () => {
    const r = cli('convert', join(dir, 'widget.ts'), '--verbose')
    expect(r.status).toBe(0)
    expect(r.text).toContain('1 tests passed')
    expect(r.text).not.toMatch(/failed|inconclusive/)
  })
})

describe('the Bun plugin provides them under runTests', () => {
  const build = (entry: string) =>
    Bun.build({
      entrypoints: [join(dir, entry)],
      outdir: join(dir, 'out'),
      plugins: [tjsPlugin({ runTests: true })],
      target: 'bun',
      throw: false,
    } as any)

  it('a correct module builds and a wrong example fails the build', async () => {
    expect((await build('color.tjs')).success).toBe(true)
    const wrong = await build('wrong.tjs')
    expect(wrong.success).toBe(false)
    expect(String(wrong.logs.map((l: any) => l.message ?? l))).toContain(
      "Expected 300 at 'channel', got 255"
    )
  })
})

describe('#4583: .test.tjs blocks run with their .tjs and .ts imports', () => {
  let proj: string
  const LIB_TEST = `import { double } from './lib.tjs'
import { fakeHost } from './host.ts'
test 'a TS helper is importable' {
  expect(fakeHost().online).toBe(true)
  expect(double(5)).toBe(10)
}
test 'a failing case fails' {
  expect(double(1)).toBe(3)
}
`
  beforeAll(() => {
    proj = mkdtempSync(join(tmpdir(), 'tjs-4583-'))
    const files: Record<string, string> = {
      'lib.tjs': 'export function double(n: 2): 4 { return n * 2 }\n',
      'host.ts': 'export const fakeHost = () => ({ online: true })\n',
      'lib.test.tjs': LIB_TEST,
      'ok/lib.tjs': 'export function double(n: 2): 4 { return n * 2 }\n',
      'ok/host.ts': 'export const fakeHost = () => ({ online: true })\n',
      'ok/lib.test.tjs': LIB_TEST.slice(0, LIB_TEST.indexOf("test 'a failing")),
      'async/lib.tjs': 'export function double(n: 2): 4 { return n * 2 }\n',
      'async/a.test.tjs': `import { double } from './lib.tjs'
test 'awaits' { expect(await Promise.resolve(double(4))).toBe(8) }
test 'an awaited failure fails' { expect(await Promise.resolve(double(1))).toBe(3) }
`,
      'missing/m.test.tjs': `import { gone } from './gone.ts'
test 'needs a missing file' { expect(gone()).toBe(1) }
test 'needs nothing' { expect(1 + 1).toBe(2) }
`,
      'empty/nothing.test.tjs': 'export const x = 1\n',
      'bun/b.test.tjs': `import { test, expect } from 'bun:test'
test('a bun:test test', () => { expect(1).toBe(1) })
`,
    }
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(proj, name, '..'), { recursive: true })
      writeFileSync(join(proj, name), body)
    }
  })
  afterAll(() => {
    if (proj) rmSync(proj, { recursive: true, force: true })
  })

  it('tjs check: the helper test passes and the failing one FAILS', () => {
    const r = cli('check', join(proj, 'lib.test.tjs'))
    expect(r.status).toBe(1)
    expect(r.text).toContain("line 7: Test 'a failing case fails' failed")
    expect(r.text).not.toContain('could not run')
    expect(cli('check', join(proj, 'ok/lib.test.tjs')).status).toBe(0)
  })

  it('tjs test <file> and bare tjs test run the blocks: 1 passed, 1 failed, exit 1', () => {
    for (const r of [
      cli('test', join(proj, 'lib.test.tjs')),
      cliIn(proj, 'test', 'lib.test.tjs'),
    ]) {
      expect(r.status).toBe(1)
      expect(r.text).toContain("✓ 'a TS helper is importable'")
      expect(r.text).toContain(
        "✗ 'a failing case fails':7 — Expected 3 but got 2"
      )
      expect(r.text).toContain('1 passed, 1 failed')
    }
    const ok = cli('test', join(proj, 'ok'))
    expect(ok.status).toBe(0)
    expect(ok.text).toContain('1 passed, 0 failed')
  })

  it('a test block that awaits runs with the imports too', () => {
    const r = cli('test', join(proj, 'async/a.test.tjs'))
    expect(r.status).toBe(1)
    expect(r.text).toContain("✓ 'awaits'")
    expect(r.text).toContain('Expected 3 but got 2')
  })

  it('a block that cannot run: a counted warning under check, a failure under test, naming the import', () => {
    const file = join(proj, 'missing/m.test.tjs')
    const why =
      "gone is not defined — imported from './gone.ts', which could not be loaded"
    const c = cli('check', file)
    expect(c.status).toBe(0)
    expect(c.text).toContain(
      `line 2: Test 'needs a missing file' could not run: ${why}`
    )
    expect(cli('check', file, '--max-warnings', '0').status).toBe(1)
    const t = cli('test', file)
    expect(t.status).toBe(1)
    expect(t.text).toContain(
      `✗ 'needs a missing file':2 — could not run: ${why}`
    )
    expect(t.text).toContain('1 passed, 1 failed (1 could not run)')
  })

  it('tjs test fails a file with nothing to run, and still runs bun:test files under bun test', () => {
    const e = cli('test', join(proj, 'empty/nothing.test.tjs'))
    expect(e.status).toBe(1)
    expect(e.text).toContain('no tests')
    const b = cliIn(join(proj, 'bun'), 'test')
    expect(b.status).toBe(0)
    expect(b.text).toContain('1 pass')
    // the wrapper directory is removed afterwards (it was always left behind)
    expect(existsSync(join(proj, 'bun', '.tjs-test-temp'))).toBe(false)
  })
})
