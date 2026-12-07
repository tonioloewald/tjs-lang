/**
 * Every guest-callable method declares the work it does (0.14.5 pre-release review M-C).
 *
 * `Sig.work` was optional, and `chargeWork` returned early without one, so a method that scans
 * without allocating cost nothing beyond its step. H6 and M10 priced such methods one at a time;
 * `String#isWellFormed` was missed, and scanned a 30M-character two-byte string at ~63 ms per fuel
 * on Node (Bun's SIMD hid it, 10 times faster). Now every signature says what it does: a priced
 * scan, `output:` (work in step with what the bound charges), `constant:` (with the reason), or
 * `'vm'`. This reads the TABLE, because the groups built with `Object.fromEntries` are `any` to
 * the type checker. What it cannot see: a wrong reason. The rows below measure the case that
 * shipped, on Bun and in a real `node` against dist/.
 */
import { describe, it, expect } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'
import { methodWorkDeclarations } from './runtime'

describe('every method declares its work', () => {
  const decls = methodWorkDeclarations()

  it('the table is read (apparatus)', () => {
    expect(decls.length).toBeGreaterThan(150)
    expect(decls.map((d) => d.where)).toContain('string.isWellFormed')
  })

  it('a priced scan, output:, constant: with a reason, or vm', () => {
    const bad = decls.filter(
      (d) =>
        !(
          d.work === 'priced' ||
          d.work === 'vm' ||
          /^(output|constant): \S.{8,}/.test(d.work)
        )
    )
    expect(bad.map((d) => `${d.where}: ${d.work}`)).toEqual([])
  })

  it("'vm' work exactly where the VM implements the method", () => {
    expect(
      decls.filter((d) => d.vmBound !== (d.work === 'vm')).map((d) => d.where)
    ).toEqual([])
  })

  it('isWellFormed is priced (it scans its receiver and allocates nothing)', () => {
    expect(decls.find((d) => d.where === 'string.isWellFormed')?.work).toBe(
      'priced'
    )
  })
})

const N = 1_000_000
const SRC = (call: string) => `function f() {
  const s = '\\u0100'.repeat(${N})
  ${call}
  return { ok: 1 }
}`
const fuelOf = async (call: string) => {
  const r = await new AgentVM().run(
    transpile(SRC(call)).ast,
    {},
    {
      fuel: 1e6,
      maxHeapBytes: 256 * 1024 * 1024,
    }
  )
  expect(r.error?.message).toBeUndefined()
  return r.fuelUsed
}

describe('isWellFormed pays for its scan', () => {
  it('under Bun: a million two-byte characters cost at least 100 fuel', async () => {
    const base = await fuelOf('')
    const withCall = await fuelOf('const v = s.isWellFormed()')
    expect(withCall - base).toBeGreaterThanOrEqual(N * 0.0001 * 0.99)
  })

  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  it('under Node, against dist/ (where the engine is ~10 times slower)', async () => {
    if (!existsSync(dist)) {
      // dist/ is built before the tests in CI; a skip there would read as a pass
      expect(process.env.CI).toBeUndefined()
      return
    }
    const script = `
      const { transpile } = await import(${JSON.stringify(lang)})
      const { AgentVM } = await import(${JSON.stringify(dist)})
      const run = (call) => new AgentVM().run(transpile(${JSON.stringify(
        SRC('__CALL__')
      )}.replace('__CALL__', call)).ast, {}, { fuel: 1e6, maxHeapBytes: 256 * 1024 * 1024 })
      const base = await run('')
      const withCall = await run('const v = s.isWellFormed()')
      console.log(JSON.stringify({ fuel: withCall.fuelUsed - base.fuelUsed, error: withCall.error?.message }))
    `
    const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const out = await new Response(proc.stdout).text()
    await proc.exited
    const { fuel, error } = JSON.parse(out.trim().split('\n').pop() ?? '{}')
    expect(error).toBeUndefined()
    expect(fuel).toBeGreaterThanOrEqual(N * 0.0001 * 0.99)
  }, 60_000)
})
