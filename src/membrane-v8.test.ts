/**
 * Membrane copies stay in V8's FAST mode (cumulative review 17, M2).
 *
 * Round 41 built object copies with a null prototype and switched it at the end; V8 leaves such
 * objects in dictionary mode, so every host that read an egress input, a copied argument or a
 * returned result paid for slow property access (measured 1.6–12×). Bun runs JavaScriptCore, so
 * only a real `node` subprocess against the BUILT bundle can see it.
 */
import { describe, it, expect } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { transpile } from './lang/index'

const ROOT = join(import.meta.dir, '..')
const BUNDLE = join(ROOT, 'dist', 'tjs-vm-ast.js')
const hasNode = Bun.spawnSync(['node', '--version']).exitCode === 0

const probe = (body: string) => {
  const r = Bun.spawnSync([
    'node',
    '--allow-natives-syntax',
    '--input-type=module',
    '-e',
    `const m = await import(${JSON.stringify(BUNDLE)}); ${body}`,
  ])
  return (r.stdout.toString() + r.stderr.toString()).trim()
}

describe('membrane copies are fast-mode objects in V8', () => {
  if (process.env.CI)
    it('the bundle and node exist in CI', () => {
      expect(existsSync(BUNDLE)).toBe(true)
      expect(hasNode).toBe(true)
    })
  if (!existsSync(BUNDLE) || !hasNode) return

  it('the apparatus sees dictionary mode when it exists', () => {
    expect(
      probe(
        `const o = { a: 1, b: 2 }; delete o.a; console.log(%HasFastProperties(o))`
      )
    ).toBe('false')
  })

  it('object and array copies, nested, are fast', () => {
    // Through the VM's PUBLIC surface (the membrane itself is not exported, 0.15): the copy a
    // host atom is handed, and the copy that comes back as the run's result. The AST is
    // compiled here; the bundle under test has no parser.
    const inputSchema = {
      type: 'object',
      properties: { v: {} },
      required: ['v'],
    }
    const { ast } = transpile(
      `function f(input: { x: { a: 1, b: { c: 2 }, list: [{ d: 3 }] } }) { const r = look({ v: input.x })\n return { out: input.x, r } }`,
      { atoms: { look: { op: 'look', inputSchema } } as any }
    )
    expect(
      probe(`
        const seen = []
        const fast = (v) => [%HasFastProperties(v), %HasFastProperties(v.b), %HasFastProperties(v.list), %HasFastProperties(v.list[1])]
        const look = m.defineAtom('look', ${JSON.stringify(
          inputSchema
        )}, undefined, async ({ v }) => { seen.push(...fast(v)); return 1 }, { effects: 'pure' })
        const run = await new m.AgentVM({ look }).run(
          ${JSON.stringify(ast)},
          { input: { x: { a: 1, b: { c: 2 }, list: [{ d: 3 }, { d: 4 }] } } },
          { fuel: 1000 }
        )
        if (run.error) console.log('the run failed: ' + run.error.message)
        else console.log(['ok', seen.length, ...seen, %HasFastProperties(run.result), ...fast(run.result.out)].join(','))
      `)
    ).toBe('ok,4,true,true,true,true,true,true,true,true,true')
  })
})
