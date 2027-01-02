/**
 * TJS stands alone: what it brings into somebody's project is `acorn`, for the compiler, and nothing for a program.
 *
 * A VM or a schema library would come in by the back door, as something that a package needs which needs it in turn. So
 * this asks what is installed, what each file imports, and what a compiled rule is: a function, run by JavaScript.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { Glob } from 'bun'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { write } from './write'

const ROOT = join(import.meta.dir, '..')
const folder = mkdtempSync(join(tmpdir(), 'tjs-alone-'))
afterAll(() => rmSync(folder, { recursive: true }))
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const ts = new Bun.Transpiler({ loader: 'ts' })
const importsOf = (file: string) =>
  ts
    .scanImports(readFileSync(file, 'utf8').replace(/^#!.*/, ''))
    .map(({ path }) => path)
const isOwn = (path: string) => /^\.\.?\//.test(path)

/** A file and all that it imports of ours, with what they import of others. */
function reached(file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return []
  seen.add(file)
  return importsOf(file).flatMap((path) =>
    isOwn(path) ? reached(join(dirname(file), `${path}.ts`), seen) : [path]
  )
}

describe('TJS needs nobody else', () => {
  it('has one package under it, which has none', () => {
    const { dependencies, peerDependencies, optionalDependencies } = json(
      join(ROOT, 'package.json')
    )
    expect(Object.keys(dependencies)).toEqual(['acorn'])
    expect([peerDependencies, optionalDependencies]).toEqual([
      undefined,
      undefined,
    ])
    const acorn = json(join(ROOT, 'node_modules/acorn/package.json'))
    expect(Object.keys(acorn.dependencies ?? {})).toEqual([])
  })

  it('imports that one and what Node has, in every file that goes out', () => {
    const files = [...new Glob('*.ts').scanSync(import.meta.dir)].filter(
      (name) => !/\.(test|probe)\.ts$/.test(name)
    )
    expect(files).toContain('run.ts')
    const others = files.flatMap((name) =>
      importsOf(join(import.meta.dir, name))
        .filter((path) => !isOwn(path) && !path.startsWith('node:'))
        .map((path) => `${name}: ${path}`)
    )
    expect(others.filter((one) => !one.endsWith(': acorn'))).toEqual([])
    expect(others.length).toBeGreaterThan(0)
  })

  it('gives a program nothing but its own checks to carry', () => {
    expect(reached(join(import.meta.dir, 'run.ts'))).toEqual([])
    // (it does look: the compiler reaches acorn)
    expect(reached(join(import.meta.dir, 'compile.ts'))).toContain('acorn')
  })
})

it('a rule is a function of JavaScript’s, and whoever calls it calls that', async () => {
  const js = write(
    `export function short?(s: 'ab') { return s.length < 3 && new Error().stack.length > 0 }
export function f(s: 'ab' short?): 'ab' { return s }`,
    { run: join(import.meta.dir, 'run.ts') }
  )
  expect(new Bun.Transpiler().scanImports(js).map(({ path }) => path)).toEqual([
    join(import.meta.dir, 'run.ts'),
  ])
  const file = join(folder, 'rule.mjs')
  writeFileSync(file, js)
  const all = await import(file)
  // What `new Error()` sees is the real thing: no interpreter stands between.
  expect(all['short?']('a')).toBe(true)
  expect(all.f('a')).toBe('a')
  expect(() => all.f('abc')).toThrow(/short\? says no/)
})
