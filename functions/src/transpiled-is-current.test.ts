/**
 * Each committed `.js` here is what its `.tjs` compiles to today.
 *
 * They are what the deployed functions are built from, and they carry the emitter's inline runtime, so a
 * change to that runtime changes them. Only GitHub looked, half an hour after a push: main went red for
 * it, and a release attested in the meantime had to be tested again (2026-12-29). This runs in the
 * pre-commit hook. To fix a failure: `cd functions && bun run build:transpile`, and commit the result.
 */
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const HERE = import.meta.dir
const ROOT = join(HERE, '..', '..')

describe('the functions, compiled', () => {
  const sources = readdirSync(HERE).filter((f) => f.endsWith('.tjs'))
  it('there are some (apparatus)', () => {
    expect(sources.length).toBeGreaterThan(2)
  })
  for (const source of sources)
    it(source.replace('.tjs', '.js'), async () => {
      // as build:transpile does it: the CLI, from the root, by its relative path
      const p = Bun.spawn(
        ['bun', 'src/cli/tjs.ts', 'emit', `functions/src/${source}`],
        { cwd: ROOT, stdout: 'pipe', stderr: 'ignore' }
      )
      const now = await new Response(p.stdout).text()
      expect(await p.exited).toBe(0)
      const committed = readFileSync(
        join(HERE, source.replace('.tjs', '.js')),
        'utf8'
      )
      expect(now === committed, 'run: cd functions && bun run build:transpile').toBe(true)
    }, 30_000)
})
