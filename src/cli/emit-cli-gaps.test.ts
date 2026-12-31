/**
 * Two `tjs emit` gaps (#4126).
 *
 * 1. `tjs emit f.tjs -o outdir/` took `outdir/` as the file to write: ENOENT when it was
 *    missing, EISDIR when it existed. A trailing separator, or an existing directory, now means
 *    `outdir/f.js`.
 * 2. A directory emit with `--verbose` printed each file's output line on stdout and its test
 *    line on stderr, so the next file's test line could land between a file's output line and
 *    its own. All narration is on stderr now, and a file's test line follows its output line.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const CLI = join(import.meta.dir, 'tjs.ts')
let dir: string
const cli = (...args: string[]) =>
  spawnSync('bun', [CLI, ...args], {
    encoding: 'utf8',
    cwd: dir,
    timeout: 60_000,
  })

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tjs-emit-gaps-'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(
    join(dir, 'src', 'main.tjs'),
    'export function add(a: 1, b: 2): 3 { return a + b }\n'
  )
  writeFileSync(
    join(dir, 'src', 'cart.tjs'),
    "export function mul(a: 2, b: 3): 6 { return a * b }\ntest 'm' { expect(mul(2, 2)).toBe(4) }\n"
  )
})
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('tjs emit', () => {
  it('-o dir/ writes dir/<name>.js, creating dir', () => {
    expect(cli('emit', 'src/main.tjs', '-o', 'fresh/').status).toBe(0)
    expect(existsSync(join(dir, 'fresh', 'main.js'))).toBe(true)
  })
  it('-o naming an existing directory writes into it', () => {
    mkdirSync(join(dir, 'exists'))
    expect(cli('emit', 'src/main.tjs', '-o', 'exists').status).toBe(0)
    expect(existsSync(join(dir, 'exists', 'main.js'))).toBe(true)
  })
  it('-o naming a file still writes that file (the other direction)', () => {
    expect(cli('emit', 'src/main.tjs', '-o', 'named.js').status).toBe(0)
    expect(existsSync(join(dir, 'named.js'))).toBe(true)
  })
  it('-o dir/ keeps the name of a file that is JavaScript already (#4164)', () => {
    for (const name of ['plain.js', 'plain.mjs']) {
      writeFileSync(join(dir, name), 'export const a = 1\n')
      expect(cli('emit', name, '-o', 'js/').status).toBe(0)
      expect(existsSync(join(dir, 'js', name))).toBe(true)
      expect(existsSync(join(dir, 'js', `${name}.js`))).toBe(false)
    }
  })
  it('and never writes over the file it reads', () => {
    for (const to of ['.', './', 'plain.js']) {
      const r = cli('emit', 'plain.js', '-o', to)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('is the file being compiled')
      expect(readFileSync(join(dir, 'plain.js'), 'utf8')).toBe(
        'export const a = 1\n'
      )
    }
  })
  it('a verbose directory emit reads file by file, on one stream', () => {
    const r = cli('emit', 'src', '-o', 'out', '--verbose')
    const lines = r.stderr.split('\n').filter((l) => /^✓ /.test(l))
    // each file's output line is followed by its own test line
    for (let i = 0; i < lines.length; i += 2) {
      const file = lines[i].match(/^✓ (\S+) ->/)?.[1]
      expect(file).toBeDefined()
      expect(lines[i + 1].startsWith(`✓ ${file}:`)).toBe(true)
    }
    expect(r.stdout).not.toContain('->')
  })
})

describe('a build that writes its .js beside its .tjs (#4623)', () => {
  it('is checked by its sources, and says what it left out', () => {
    expect(cli('emit', 'src', '-o', 'src').status).toBe(0)
    const r = cli('check', 'src')
    expect(r.status).toBe(0)
    expect(r.stderr).toContain(
      '(2 files are JavaScript that tjs compiled, and not checked)'
    )
    expect(r.stdout.match(/✓ /g)).toHaveLength(2)
    const json = cli('check', 'src', '--json').stdout.trim().split('\n')
    expect(JSON.parse(json.at(-1)!)).toMatchObject({ files: 2, compiled: 2 })
  })
  it('and one with nothing else in it has nothing to check, which is a failure', () => {
    expect(cli('emit', 'src', '-o', 'built').status).toBe(0)
    for (const more of [[], ['src']]) {
      const r = cli('check', 'built', ...more)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('Nothing to check in built')
    }
    // a `.tjs` is a source, whatever it has in it
    writeFileSync(
      join(dir, 'built', 'odd.tjs'),
      'const __tjs_rt = 1\nfunction bad(a: 2, b: 3): 0 { return a + b }\n'
    )
    const r = cli('check', 'built')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('odd.tjs')
  })
  it('and one that is named is told what it is', () => {
    const r = cli('check', 'src/main.js')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('JavaScript that tjs has already compiled')
    expect(r.stderr).not.toContain('internal error')
  })
})
