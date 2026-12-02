/**
 * `// tjs-ignore <rule>: <reason>` — a per-line lint suppression with a required reason (#4566).
 *
 * Decided by the owner as exactly this and nothing more: no config file, no rule switches.
 * Each property below is a rule of the design, not an implementation detail:
 *
 *   - it sits on the offending line (trailing) or alone on the line directly above it;
 *   - several rules may share one reason, comma-separated;
 *   - the reason is required, the rule must exist, and a suppression that matches nothing is
 *     stale — each of those is itself a counted warning, so suppressions cannot rot silently;
 *   - suppressed diagnostics leave the count but stay visible, with their reasons;
 *   - it is literal-blind: `tjs-ignore` in a string or template is just text.
 *
 * `unsafe` is a different thing: the spelling for a construct TJS REFUSES. It does not touch
 * lint, and `tjs-ignore` does not touch the compiler.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lint, LINT_RULES } from './linter'
import { SUPPRESSIBLE_CODES } from './diagnostics'

const UNUSED = `export function f() {
  const leftover = 1
  return 2
}`

const summary = (src: string) => {
  const r = lint(src)
  return {
    reported: r.diagnostics.map((d) => `${d.line}:${d.rule}`),
    suppressed: (r.suppressed ?? []).map(
      (d) => `${d.line}:${d.rule}:${d.reason}`
    ),
  }
}

describe('tjs-ignore suppresses one rule on one line, with a reason', () => {
  it('the baseline warns', () => {
    expect(summary(UNUSED).reported).toEqual(['2:no-unused-vars'])
  })

  it('trailing, on the offending line', () => {
    expect(
      summary(`export function f() {
  const leftover = 1 // tjs-ignore no-unused-vars: kept for the next commit
  return 2
}`)
    ).toEqual({
      reported: [],
      suppressed: ['2:no-unused-vars:kept for the next commit'],
    })
  })

  it('alone on the line directly above', () => {
    expect(
      summary(`export function f() {
  // tjs-ignore no-unused-vars: documents the shape
  const leftover = 1
  return 2
}`)
    ).toEqual({
      reported: [],
      suppressed: ['3:no-unused-vars:documents the shape'],
    })
  })

  it('several rules share one reason', () => {
    const src = `export function f() {
  // tjs-ignore no-unused-vars, safe-assign-let-needs-type: scratch state for the demo
  let scratch
  return 2
}`
    expect(summary(src)).toEqual({
      reported: [],
      suppressed: [
        '3:no-unused-vars:scratch state for the demo',
        '3:safe-assign-let-needs-type:scratch state for the demo',
      ],
    })
  })

  it('a block comment works the same way', () => {
    expect(
      summary(`export function f() {
  const leftover = 1 /* tjs-ignore no-unused-vars: kept */
  return 2
}`).reported
    ).toEqual([])
  })

  it('it suppresses only the rule it names', () => {
    expect(
      summary(`export function f() {
  let scratch // tjs-ignore no-unused-vars: only this one
  return 2
}`)
    ).toEqual({
      reported: ['2:safe-assign-let-needs-type'],
      suppressed: ['2:no-unused-vars:only this one'],
    })
  })

  it('it does not reach two lines down', () => {
    expect(
      summary(`export function f() {
  // tjs-ignore no-unused-vars: too far away

  const leftover = 1
  return 2
}`).reported
    ).toEqual(['4:no-unused-vars', '2:tjs-ignore'])
  })
})

describe('a bad suppression is itself a counted warning', () => {
  const messages = (src: string) =>
    lint(src)
      .diagnostics.filter((d) => d.rule === 'tjs-ignore')
      .map((d) => `${d.severity}:${d.line}:${d.message}`)

  it('no reason: it does not suppress, and says what to write', () => {
    const r = lint(`export function f() {
  const leftover = 1 // tjs-ignore no-unused-vars
  return 2
}`)
    expect(r.diagnostics.map((d) => d.rule).sort()).toEqual([
      'no-unused-vars',
      'tjs-ignore',
    ])
    const m = r.diagnostics.find((d) => d.rule === 'tjs-ignore')!
    expect(m.severity).toBe('warning')
    expect(m.message).toContain(
      '// tjs-ignore no-unused-vars: <why this is fine>'
    )
  })

  it('an empty reason is no reason', () => {
    expect(
      messages(`export function f() {
  const leftover = 1 // tjs-ignore no-unused-vars:
  return 2
}`)
    ).toHaveLength(1)
  })

  it('an unknown rule is named, with the valid names listed', () => {
    const m = messages(`export function f() {
  const leftover = 1 // tjs-ignore no-explicit-new, no-unused-vars: legacy
  return 2
}`)
    expect(m).toHaveLength(1)
    expect(m[0]).toContain("'no-explicit-new'")
    for (const rule of LINT_RULES) expect(m[0]).toContain(rule)
    // The valid name in the same comment still applies.
    expect(
      lint(`export function f() {
  const leftover = 1 // tjs-ignore no-explicit-new, no-unused-vars: legacy
  return 2
}`).diagnostics.map((d) => d.rule)
    ).toEqual(['tjs-ignore'])
  })

  it('a stale suppression — matching nothing — is reported', () => {
    const m = messages(`export function f() {
  const used = 1 // tjs-ignore no-unused-vars: it used to be unused
  return used
}`)
    expect(m).toHaveLength(1)
    expect(m[0]).toMatch(/^warning:2:.*matches no no-unused-vars/)
  })

  it('the suppression rule cannot suppress itself', () => {
    expect(LINT_RULES).not.toContain('tjs-ignore')
  })
})

describe('tjs-ignore is literal-blind', () => {
  it('inside a string or a template it is text, not a suppression', () => {
    const src = `export function f() {
  const leftover = 1; const s = '// tjs-ignore no-unused-vars: in a string'
  const t = \`// tjs-ignore no-unused-vars: in a template\`
  return [s, t]
}`
    expect(summary(src)).toEqual({
      reported: ['2:no-unused-vars'],
      suppressed: [],
    })
  })
})

describe('tjs check counts suppressions out and says so', () => {
  const roots: string[] = []
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true })
  })
  const check = (body: string) => {
    const root = mkdtempSync(join(tmpdir(), 'tjs-ignore-'))
    roots.push(root)
    const f = join(root, 'a.tjs')
    writeFileSync(f, body)
    const p = Bun.spawnSync([
      'bun',
      join(import.meta.dir, '../cli/tjs.ts'),
      'check',
      f,
      '--max-warnings',
      '0',
    ])
    return { code: p.exitCode, err: p.stderr.toString() }
  }

  it('passes a zero-warning gate and prints a summary', () => {
    const r = check(`export function f() {
  // tjs-ignore no-unused-vars: kept for the next commit
  const leftover = 1
  const other = 2 // tjs-ignore no-unused-vars: likewise
  return 3
}
`)
    expect(r.err).toContain(
      '2 warnings suppressed by tjs-ignore (no-unused-vars ×2)'
    )
    expect(r.code).toBe(0)
  })

  it('--help lists exactly the codes tjs-ignore accepts', () => {
    const help = Bun.spawnSync([
      'bun',
      join(import.meta.dir, '../cli/tjs.ts'),
      '--help',
    ]).stdout.toString()
    const listed = help
      .slice(help.indexOf('Codes:'))
      .split(/Codes:|\n\s*--json/)[1]
      .split(/[,.\s]+/)
      .filter(Boolean)
    expect(listed.sort()).toEqual([...SUPPRESSIBLE_CODES].sort())
    // every lint rule is among them (#4585 widened the list; it did not replace it)
    for (const rule of LINT_RULES) expect(listed).toContain(rule)
  })

  it('a stale suppression fails the gate', () => {
    const r = check(
      `export const used = 1 // tjs-ignore no-unused-vars: stale\n`
    )
    expect(r.err).toContain('tjs-ignore')
    expect(r.code).toBe(1)
  })
})
