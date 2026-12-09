/**
 * The VM contains no parser, through either of its entries: asserted structurally.
 *
 * The VM's value here is a negative claim: *there is no parser in this bundle*, so no parser
 * defect is reachable from guest input. A negative claim needs a guard that fails when it stops
 * being true, or it decays into a comment. Until 0.15 the claim was `tjs-lang/vm-ast`'s alone
 * (`tjs-lang/vm` wired a transpiler in and took source); now it is the VM's, whichever entry
 * it is imported through.
 *
 * Three independent checks, because each can pass while another fails:
 *
 *   1. **The import graph** — walk it from each entry with acorn and assert nothing under
 *      `lang/` is reachable. PARSED, not grepped: a regex looking for `from '../lang/core'`
 *      sees neither `import('../lang/core')` nor a re-export, and the repo has already been
 *      bitten by a pin blind to its own first import (`eval-no-transpile-execution.test.ts`).
 *   2. **The behaviour** — source is refused, with a message that teaches the fix.
 *   3. **The built bundles** — no acorn in either. The graph could be clean while the build
 *      config quietly points a target at the wrong entry.
 *
 * And the controls that keep the file honest, since every assertion above is satisfied by a
 * walker that finds nothing and a VM that does nothing: the same walk FINDS the parser from
 * `lang/eval.ts`, the eval bundle DOES contain acorn, and the VM still runs an AST.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import * as acornLoose from 'acorn-loose'

const VM_DIR = import.meta.dir
const ROOT = join(VM_DIR, '..', '..')

/** Resolve a relative specifier to a real file on disk, trying the usual suffixes. */
function resolveModule(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  const base = resolve(dirname(fromFile), spec)
  for (const cand of [
    base,
    `${base}.ts`,
    `${base}.tjs`,
    `${base}.js`,
    join(base, 'index.ts'),
    join(base, 'index.js'),
  ]) {
    if (existsSync(cand) && !cand.endsWith('/')) {
      try {
        if (readFileSync(cand)) return cand
      } catch {
        /* a directory — keep looking */
      }
    }
  }
  return null
}

/** Every module reachable from `entry`, plus every bare specifier seen along the way. */
function importGraph(entry: string): { files: Set<string>; bare: Set<string> } {
  const files = new Set<string>()
  const bare = new Set<string>()
  const queue = [entry]
  while (queue.length) {
    const file = queue.pop()!
    if (files.has(file)) continue
    files.add(file)
    const src = readFileSync(file, 'utf8')
    // `import type` is erased at compile time and cannot pull code into a bundle; stripping
    // it keeps a types-only reference from reading as a dependency.
    const ast: any = acornLoose.parse(
      src.replace(/^import type[^\n]*\n/gm, ''),
      { ecmaVersion: 'latest', sourceType: 'module' }
    )
    for (const node of ast.body) {
      const specs: string[] = []
      if (node.type === 'ImportDeclaration' && node.source?.value)
        specs.push(node.source.value)
      if (
        (node.type === 'ExportNamedDeclaration' ||
          node.type === 'ExportAllDeclaration') &&
        node.source?.value
      )
        specs.push(node.source.value)
      for (const spec of specs) {
        const resolved = resolveModule(file, spec)
        if (resolved) queue.push(resolved)
        else if (!spec.startsWith('.')) bare.add(spec)
      }
    }
  }
  return { files, bare }
}

for (const entry of ['ast.ts', 'index.ts'])
  describe(`the VM entry ${entry} reaches no parser`, () => {
    const { files, bare } = importGraph(join(VM_DIR, entry))

    it('imports nothing under lang/', () => {
      const langReaches = [...files]
        .map((f) => f.slice(ROOT.length + 1))
        .filter((f) => f.startsWith('src/lang/'))
        .sort()
      expect(langReaches).toEqual([])
    })

    it('does not depend on acorn, in any import form', () => {
      const parsers = [...bare].filter((b) => b.startsWith('acorn')).sort()
      expect(parsers).toEqual([])
    })

    it('the graph is non-trivial — apparatus check', () => {
      // Every assertion above is satisfied by an entry that imports nothing, including one
      // broken by a bad path. Assert we actually walked the VM.
      expect(files.size).toBeGreaterThan(3)
      const names = [...files].map((f) => f.slice(ROOT.length + 1))
      expect(names).toContain('src/vm/vm.ts')
      expect(names).toContain('src/vm/runtime.ts')
    })
  })

describe('CONTROL: the walk finds a parser where there is one', () => {
  it('lang/eval.ts reaches lang/ and acorn', () => {
    const { files, bare } = importGraph(join(VM_DIR, '..', 'lang', 'eval.ts'))
    const names = [...files].map((f) => f.slice(ROOT.length + 1))
    expect(names).toContain('src/lang/core.ts')
    expect([...bare].some((b) => b.startsWith('acorn'))).toBe(true)
    // and it reaches the VM too: eval is the transpiler plus the VM
    expect(names).toContain('src/vm/vm.ts')
  })
})

describe('behaviour: AST accepted, source refused with a teaching error', () => {
  for (const entry of ['ast.ts', 'index.ts'])
    it(`${entry}: refuses source, and the message says what to do instead`, () => {
      // In a SUBPROCESS, where only this entry is loaded: the claim is about what the entry
      // brings with it, and another test file's imports are no part of that.
      const proc = Bun.spawnSync([
        'bun',
        '-e',
        `import { AgentVM } from '${join(VM_DIR, entry)}'
         try {
           await new AgentVM().run('function f() { return { a: 1 } }', {})
           console.log('NO_ERROR')
         } catch (e) { console.log(JSON.stringify(String(e.message))) }`,
      ])
      const message = new TextDecoder().decode(proc.stdout).trim()
      expect(message).not.toBe('NO_ERROR')
      expect(message).toContain('AgentVM runs an AST, not source')
      // Errors-as-curriculum: naming the replacement is the point, not decoration.
      expect(message).toContain('tjs-lang/lang')
      expect(message).toContain('transpile')
    })

  it('runs an AST perfectly well — the capability is intact', async () => {
    // The point of the whole entry: removing the parser must not remove the VM. Without
    // this, every assertion in the file is satisfied by a build that cannot execute either.
    const { AgentVM } = await import('./ast')
    const vm = new AgentVM()
    const result = await vm.run(
      { op: 'seq', steps: [{ op: 'return', value: { answer: 42 } }] } as any,
      {}
    )
    expect(result.error).toBeFalsy()
    expect(result.result).toEqual({ answer: 42 })
  })
})

describe('the built bundle contains no parser, and there is one of it', () => {
  const dist = (n: string) => join(ROOT, 'dist', n)
  const built =
    existsSync(dist('tjs-vm-ast.js')) && existsSync(dist('tjs-eval.js'))
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

  it('`tjs-lang/vm` and `tjs-lang/vm-ast` resolve to the same file', () => {
    // Two files with the same contents are two VMs: an atom defined through one name would
    // be registered on a VM built through the other.
    expect(pkg.exports['./vm'].default).toBe('./dist/tjs-vm-ast.js')
    expect(pkg.exports['./vm-ast'].default).toBe('./dist/tjs-vm-ast.js')
    if (built) expect(existsSync(dist('tjs-vm.js'))).toBe(false)
  })

  it('the VM bundle contains no acorn, and the eval bundle does', () => {
    if (!built) {
      // Absent is unknown, not passing — but CI builds before it tests (ci.yml step 2).
      expect(process.env.CI).toBeFalsy()
      return
    }
    expect(readFileSync(dist('tjs-vm-ast.js'), 'utf8').includes('acorn')).toBe(
      false
    )
    // The control: if no bundle mentioned acorn, the check above would prove nothing.
    expect(readFileSync(dist('tjs-eval.js'), 'utf8').includes('acorn')).toBe(
      true
    )
  })

  it('it is far smaller than a bundle with a parser', () => {
    if (!built) {
      expect(process.env.CI).toBeFalsy()
      return
    }
    const vm = readFileSync(dist('tjs-vm-ast.js')).length
    const withParser = readFileSync(dist('tjs-eval.js')).length
    // `tjs-lang/vm` was 2.1 times this size while it carried the transpiler
    expect(vm).toBeLessThan(withParser * 0.8)
  })
})
