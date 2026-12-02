/**
 * The shipped tools run a module's tests WITH its relative imports (#40).
 *
 * `color.tjs` imports `clamp` from `./more-math`. The transpile-time harness ran the module
 * without the binding, so `tjs check` reported every test as "could not run: clamp is not
 * defined" and a WRONG signature example passed with exit 0. The CLI and the Bun plugin hand
 * the transpiler a loader (`moduleLoaderFor`); these rows go through each of them, from
 * another working directory, so a relative import must resolve from the FILE.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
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

const cli = (...args: string[]) => {
  const r = spawnSync('bun', [CLI, ...args], {
    encoding: 'utf8',
    cwd: tmpdir(),
  })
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
