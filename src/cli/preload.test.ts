/**
 * `tjs check --preload <module>` and `tjs test --preload <module>` (#4920, tosijs-native).
 *
 * A module importing a web-component library could not have its examples run: the library
 * defines its elements at import, the CLI process has no DOM, and the import failed with
 * `HTMLElement is not defined`. Every example was inconclusive, and `--max-warnings 0` failed
 * the file. A preload runs first and installs what those imports need.
 *
 * Every row runs the real CLI from the project directory, as a CI job would.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const CLI = join(import.meta.dir, 'tjs.ts')
let dir = ''

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tjs-preload-'))
  const files: Record<string, string> = {
    // Stands in for tosijs-ui: defines an element when it loads.
    'dom-lib.js': `export class Badge extends HTMLElement {}
export function shout(s) { return s.toUpperCase() }
`,
    'uses-dom.tjs': `import { shout } from './dom-lib.js'
export function loud(word: 'hi'): 'HI' { return shout(word) }
`,
    'wrong-dom.tjs': `import { shout } from './dom-lib.js'
export function loud(word: 'hi'): 'NO' { return shout(word) }
`,
    'uses-dom.test.tjs': `import { loud } from './uses-dom.tjs'
test 'loud shouts' {
  expect(loud('a')).toBe('A')
}
`,
    // The preload: what happy-dom's GlobalRegistrator.register() would provide, reduced.
    'dom.js': `globalThis.HTMLElement ??= class HTMLElement {}\n`,
    'throws.js': `throw new Error('boom')\n`,
  }
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, name), body)
  // A package whose exports map has only `import`: CommonJS resolution cannot find it.
  const pkg = join(dir, 'node_modules', 'esm-only-dom')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({
      name: 'esm-only-dom',
      type: 'module',
      exports: { '.': { import: './index.js' } },
    })
  )
  writeFileSync(
    join(pkg, 'index.js'),
    `globalThis.HTMLElement ??= class HTMLElement {}\n`
  )
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const tjs = (...args: string[]) => {
  const r = spawnSync('bun', [CLI, ...args], { cwd: dir, encoding: 'utf8' })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

describe('tjs check --preload', () => {
  it('without it, the examples cannot run and a zero-warning gate fails', () => {
    const r = tjs('check', 'uses-dom.tjs', '--max-warnings', '0')
    expect(r.out).toContain('HTMLElement is not defined')
    expect(r.code).toBe(1)
  })

  it('with it, they run and pass', () => {
    const r = tjs(
      'check',
      'uses-dom.tjs',
      '--max-warnings',
      '0',
      '--preload',
      './dom.js'
    )
    expect(r.out).not.toContain('HTMLElement')
    expect(r.code).toBe(0)
  })

  it('with it, a wrong example fails, so the examples really ran', () => {
    const r = tjs('check', 'wrong-dom.tjs', '--preload', './dom.js')
    expect(r.out).toContain('got "HI" (signature-example-failed)')
    expect(r.code).toBe(1)
  })

  it('a package preload resolves as an import does (an ESM-only exports map)', () => {
    const r = tjs(
      'check',
      'uses-dom.tjs',
      '--max-warnings',
      '0',
      '--preload',
      'esm-only-dom'
    )
    expect(r.out).not.toContain('HTMLElement')
    expect(r.code).toBe(0)
  })

  it('a preload that does not resolve is refused, naming it', () => {
    const r = tjs('check', 'uses-dom.tjs', '--preload', './missing.js')
    expect(r.out).toContain('--preload ./missing.js: no such module')
    expect(r.code).toBe(1)
  })

  it('a preload that throws is reported, not swallowed', () => {
    const r = tjs('check', 'uses-dom.tjs', '--preload', './throws.js')
    expect(r.out).toContain(
      '--preload ./throws.js: it threw while loading: boom'
    )
    expect(r.code).toBe(1)
  })

  it('the flag needs a value', () => {
    const r = tjs('check', 'uses-dom.tjs', '--preload')
    expect(r.out).toContain('--preload needs a module')
    expect(r.code).toBe(2)
  })
})

describe('tjs test --preload', () => {
  it('a test block whose imports need a DOM runs with it, and cannot without', () => {
    expect(tjs('test', 'uses-dom.test.tjs').code).toBe(1)
    const r = tjs('test', 'uses-dom.test.tjs', '--preload', './dom.js')
    expect(r.out).not.toContain('HTMLElement')
    expect(r.code).toBe(0)
  })
})
