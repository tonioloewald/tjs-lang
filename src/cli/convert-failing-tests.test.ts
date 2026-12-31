/**
 * `tjs convert` exits 1 when a test in a converted file fails, and still writes the file (#3842). It printed
 * the failure and exited 0, so a build that converts and checks nothing else was green on it.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'

const dir = mkdtempSync(join(tmpdir(), 'tjs-convert-tests-'))
afterAll(() => rmSync(dir, { recursive: true }))

const convert = (...args: string[]) => {
  const r = spawnSync(
    'bun',
    [join(import.meta.dir, 'tjs.ts'), 'convert', ...args],
    { cwd: dir, encoding: 'utf8', timeout: 60_000 }
  )
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}
const adds = (
  sum: number
) => `export function add(a: number, b: number): number { return a + b }
/*test 'adds' { expect(add(1, 2)).toBe(${sum}) }*/
`
mkdirSync(join(dir, 'src/deep'), { recursive: true })
writeFileSync(join(dir, 'right.ts'), adds(3))
writeFileSync(join(dir, 'wrong.ts'), adds(4))
writeFileSync(join(dir, 'src/right.ts'), adds(3))
writeFileSync(join(dir, 'src/deep/wrong.ts'), adds(4))
writeFileSync(
  join(dir, 'unrunnable.ts'),
  `import { gone } from './gone'
export function f(a: number): number { return gone(a) }
/*test 'needs a file that is not there' { expect(f(1)).toBe(1) }*/
`
)

describe('tjs convert, and the tests in what it converts', () => {
  it('one file whose test passes: exit 0', () => {
    expect(convert('right.ts', '-o', 'right.js').code).toBe(0)
  })

  it('one whose test fails: exit 1, the test named, and the file written', () => {
    const r = convert('wrong.ts', '-o', 'wrong.js')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("'adds'")
    expect(existsSync(join(dir, 'wrong.js'))).toBe(true)
  })

  it('at its line in the TypeScript, not in what it became', () => {
    writeFileSync(
      join(dir, 'lines.ts'),
      `// one\n// two\nclass A {\n  private n: number[] = []\n}\n${adds(4)}`
    )
    const r = convert('lines.ts', '-o', 'lines.js')
    expect(r.stderr).toContain("'adds':7:")
  })

  it('and to stdout, where the JavaScript still comes out', () => {
    const r = convert('wrong.ts')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('add.__tjs')
  })

  it('a directory: exit 1 for one in a folder below, counted as converted', () => {
    const r = convert('src', '-o', 'out')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain(
      'src: 2 converted, 0 failed, 0 skipped; tests fail in 1'
    )
    expect(existsSync(join(dir, 'out/deep/wrong.js'))).toBe(true)
  })

  it('a test that couldn’t be run is no failure', () => {
    expect(convert('unrunnable.ts', '-o', 'unrunnable.js').code).toBe(0)
  })

  it('with --emit-tjs no test is run', () => {
    expect(convert('wrong.ts', '--emit-tjs', '-o', 'wrong.tjs').code).toBe(0)
  })
})

describe('the file tjs convert writes', () => {
  const source = adds(3)
  it('is never the one it reads', () => {
    writeFileSync(join(dir, 'kept.ts'), source)
    for (const flags of [[], ['--emit-tjs']]) {
      const r = convert('kept.ts', '-o', './kept.ts', ...flags)
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('is the file being compiled')
      expect(readFileSync(join(dir, 'kept.ts'), 'utf8')).toBe(source)
    }
  })
  it('by whatever name it is reached', () => {
    mkdirSync(join(dir, 'real'))
    writeFileSync(join(dir, 'real/a.ts'), source)
    symlinkSync(join(dir, 'real'), join(dir, 'linked'))
    const others = ['linked/a.ts', 'linked/../real/a.ts']
    // (a Mac's file system takes another case for the same name)
    if (existsSync(join(dir, 'real/A.ts'))) others.push('real/A.ts')
    for (const other of others) {
      expect(convert('real/a.ts', '-o', other).code).toBe(1)
      expect(readFileSync(join(dir, 'real/a.ts'), 'utf8')).toBe(source)
    }
  })
  it('goes in a directory by its name', () => {
    mkdirSync(join(dir, 'there'))
    expect(convert('right.ts', '-o', 'there').code).toBe(0)
    expect(existsSync(join(dir, 'there/right.js'))).toBe(true)
    expect(convert('right.ts', '-o', 'new/', '--emit-tjs').code).toBe(0)
    expect(existsSync(join(dir, 'new/right.tjs'))).toBe(true)
  })
})
