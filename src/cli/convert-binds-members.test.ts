/**
 * `tjs convert` output binds what the TypeScript bound (0.14.7 review, M6), through the CLI.
 *
 * `function f({ map }: { map: Record<string, number> }) { return map }` converted to
 * `function f({ map: {} })`, which in a converted file is JavaScript's nested pattern and
 * binds nothing. The module loaded, and `f` read `map` from wherever else that name reached:
 * an outer `map` when the file had one, a ReferenceError when it did not. `tjs convert` printed
 * its tick and `tjs check` passed the converted file, listing `f()` as taking no parameter.
 *
 * The rows run the commands a person runs, then IMPORT the result and call it. The rule and
 * its other shapes are in `src/lang/from-ts-destructured-members.test.ts`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

let dir: string
const CLI = join(import.meta.dir, 'tjs.ts')

const run = (args: string[]) => {
  const r = spawnSync('bun', [CLI, ...args], { cwd: dir, encoding: 'utf8' })
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

const SOURCE = `const map = 'OUTER'
export function shadowed({ map }: { map: Record<string, number> }) { return map }
export function alone({ zap }: { zap: Record<string, number> }) { return zap }
export const beside = ({ n, list }: { n: number; list: [] }) => [n, list]
export class Service {
  run({ options }: { options: object }) { return options }
}
`

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tjs-convert-binds-'))
  writeFileSync(join(dir, 'in.ts'), SOURCE)
})
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('tjs convert: a destructured parameter with an object-typed member', () => {
  it('the converted module returns its own argument, not an outer binding', async () => {
    const { code, out } = run(['convert', 'in.ts', '-o', 'out.js'])
    expect(out).toContain('✓')
    expect(code).toBe(0)
    const m = await import(join(dir, 'out.js'))
    const value = { a: 1 }
    expect(m.shadowed({ map: value })).toBe(value)
    expect(m.alone({ zap: value })).toBe(value)
    const list: unknown[] = []
    const [n, got] = m.beside({ n: 2, list })
    expect(n).toBe(2)
    expect(got).toBe(list)
    expect(new m.Service().run({ options: value })).toBe(value)
  })

  it('--emit-tjs keeps the pattern, and `tjs check` lists the member it binds', () => {
    const converted = run(['convert', 'in.ts', '--emit-tjs', '-o', 'out.tjs'])
    expect(converted.code).toBe(0)
    const tjsSource = readFileSync(join(dir, 'out.tjs'), 'utf8')
    expect(tjsSource).toContain('shadowed({ map }: { map: {} })')
    expect(tjsSource).toContain('alone({ zap }: { zap: {} })')
    const checked = run(['check', 'out.tjs'])
    expect(checked.code).toBe(0)
    // It printed `shadowed() -> void`: a function of no parameters, which was what it had.
    expect(checked.out).toContain('shadowed(map: object)')
    expect(checked.out).toContain('alone(zap: object)')
  })
})
