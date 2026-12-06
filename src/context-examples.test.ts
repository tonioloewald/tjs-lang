/**
 * CONTEXT.md's stored-procedure example RUNS, and prints what its comments say (0.14.4 review,
 * M1). It kept the pre-0.14.4 example, which fails without the `procedures` capability, and
 * `doc-snippets.test.ts` only compiles snippets, so nothing noticed. This extracts the §5 code
 * block, points its imports at this checkout, runs it, and checks each `// →` comment.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const ROOT = join(import.meta.dir, '..')

/** The first ```typescript block under the heading. */
function blockUnder(md: string, heading: string): string {
  const at = md.indexOf(heading)
  if (at < 0) throw new Error(`no heading ${heading}`)
  const open = md.indexOf('```typescript\n', at)
  const close = md.indexOf('\n```', open + 14)
  return md.slice(open + 14, close)
}

describe('CONTEXT.md §5 (stored procedures)', () => {
  const code = blockUnder(
    readFileSync(join(ROOT, 'CONTEXT.md'), 'utf8'),
    '## 5. Stored procedures'
  )

  it('runs and prints what its comments promise', () => {
    // The comments are on the console.log line, or on the line that closes a wrapped call.
    const expected = [...code.matchAll(/\/\/ (\{ .* \})\s*$/gm)].map(
      (m) => m[1]
    )
    expect(expected).toEqual(['{ n: 42 }', '{ answer: 10 }'])
    const dir = mkdtempSync(join(tmpdir(), 'tjs-context-'))
    try {
      const file = join(dir, 'example.ts')
      // Print each logged value as JSON, so it compares exactly.
      const asJson = `console.log = (v) => process.stdout.write(JSON.stringify(v) + '\\n')\n`
      writeFileSync(
        file,
        asJson +
          code
            .replace(
              "'tjs-lang/lang'",
              JSON.stringify(join(ROOT, 'src/lang/index.ts'))
            )
            .replace(
              "'tjs-lang/vm-ast'",
              JSON.stringify(join(ROOT, 'src/vm/ast.ts'))
            )
      )
      const r = spawnSync('bun', [file], { encoding: 'utf8' })
      expect(r.stderr).toBe('')
      const printed = r.stdout.trim().split('\n')
      expect(printed).toEqual(
        expected.map((e) => JSON.stringify(new Function(`return (${e})`)()))
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
