/**
 * `Date.now()`, `Date.parse()` and `Date.UTC()` compile without a diagnostic (#4237).
 *
 * The rule is about the Date OBJECT (`new Date()` is refused). The numeric statics return a
 * plain number, and the compiler said so — "Date.now() is safe (it returns a number)" — while
 * the same message counted as a warning, so `tjs check --max-warnings 0` failed on code the
 * compiler had just called safe. The remedies it offered did not hold up either:
 *
 *   - `Timestamp.now()` needs `import { Timestamp } from 'tjs-lang'`, which took a library
 *     bundle from 121KB to 704KB, to call a function whose body is `return Date.now()`.
 *   - "`performance.now()` is better for elapsed time" is not true in general: a monotonic
 *     clock may not advance while the device sleeps, so it is the wrong clock for measuring
 *     how long an app was suspended.
 *   - `Timestamp.parse()` calls `Date.parse()`, so it has the same implementation-defined
 *     handling of non-ISO text the `Date.parse` warning complained about.
 *
 * There is no non-counting severity for transpile warnings (they are plain strings), so the
 * three diagnostics were dropped rather than demoted.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tjs } from './index'

const warningsFor = (source: string) =>
  tjs(source, { filename: 'clock.tjs', runTests: false }).warnings ?? []

describe('the numeric Date statics compile without a warning (#4237)', () => {
  it('Date.now()', () => {
    expect(warningsFor('export const now = () => Date.now()')).toEqual([])
  })

  it('Date.parse()', () => {
    expect(warningsFor(`export const at = (s: '') => Date.parse(s)`)).toEqual(
      []
    )
  })

  it('Date.UTC()', () => {
    expect(
      warningsFor('export const epoch = () => Date.UTC(1970, 0, 1)')
    ).toEqual([])
  })

  it('the Date OBJECT is still refused', () => {
    expect(() => warningsFor('export const d = () => new Date()')).toThrow(
      /`new Date\(\)` is not allowed/
    )
  })
})

describe('the `new Date()` remedy is advice that works', () => {
  const message = () => {
    try {
      warningsFor('export const d = () => new Date()')
    } catch (e: any) {
      return String(e.message)
    }
    return ''
  }

  it('parses with Timestamp.parse, not Timestamp.from (which takes numbers)', () => {
    // `Timestamp.from(iso)` is `Date.UTC(iso, NaN, …)`: NaN, silently.
    expect(message()).toContain('Timestamp.parse(')
    expect(message()).not.toContain('Timestamp.from(iso)')
  })

  it('does not sell performance.now() as a clock for elapsed time in general', () => {
    // A monotonic clock may stop while the device sleeps, so it cannot measure suspension.
    expect(message()).not.toMatch(/better for elapsed time/)
    expect(message()).toMatch(/performance\.now\(\)[^.]*sleep/)
  })
})

/**
 * #4584: `new Date(0)` was refused while `Date(0)` and `Date()` passed silently. Called as a
 * function, JavaScript's Date IGNORES its arguments and returns the current time as a string,
 * so it is the one spelling of raw Date that is wrong in every way. The retired
 * `no-explicit-new` lint even steered people onto it ("Date(...) instead of new Date(...)").
 */
describe('Date called as a function is flagged too (#4584)', () => {
  const refusal = (source: string) => {
    try {
      tjs(source, { filename: 'clock.tjs', runTests: false })
    } catch (e: any) {
      return String(e.message)
    }
    return null
  }
  const dateWarnings = (source: string) =>
    warningsFor(source).filter((w) => w.includes('`Date(…)`'))

  for (const [label, src] of [
    ['new Date(x)', 'export const a = (x: 0) => new Date(x)'],
    [
      'new globalThis.Date(x)',
      'export const e = (x: 0) => new globalThis.Date(x)',
    ],
  ])
    it(`refuses ${label}`, () => {
      expect(refusal(src)).toMatch(/is not allowed in TJS/)
    })

  // A counted WARNING rather than a refusal: in AJS `Date(x)` is the date factory, and every
  // legal AJS source must stay legal TJS (PRINCIPLES.md, hard invariant 2).
  for (const [label, src] of [
    ['Date(x)', 'export const b = (x: 0) => Date(x)'],
    ['Date()', 'export const c = () => Date()'],
    ['globalThis.Date(x)', 'export const d = (x: 0) => globalThis.Date(x)'],
  ])
    it(`warns on ${label}`, () => {
      expect(refusal(src)).toBeNull()
      expect(dateWarnings(src)).toHaveLength(1)
    })

  it('says where and why, and offers remedies', () => {
    const [m] = dateWarnings(
      'export const a = 1\nexport const b = () => Date(0)'
    )
    expect(m).toStartWith('Line 2:')
    expect(m).toContain('current time')
    expect(m).toContain('Timestamp.now()')
    expect(m).toContain('LegacyDate(x)')
    expect(m).toContain('LegacyDate().toString()')
  })

  it('fails a zero-warning gate', () => {
    const root = mkdtempSync(join(tmpdir(), 'tjs-date-call-'))
    try {
      const file = join(root, 'clock.tjs')
      writeFileSync(file, 'export const b = () => Date(0)\n')
      const p = Bun.spawnSync([
        'bun',
        join(import.meta.dir, '../cli/tjs.ts'),
        'check',
        file,
        '--max-warnings',
        '0',
      ])
      expect(p.exitCode).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('the remedies it names work', async () => {
    const { Timestamp } = await import('../types/Timestamp')
    expect(Timestamp.parse('1970-01-01T00:00:00Z')).toBe(0)
    const { code } = tjs(
      `export const epoch = () => LegacyDate(0).getTime()
export const text = () => LegacyDate().toString()`,
      { filename: 'clock.tjs', runTests: false }
    )
    const { epoch, text } = new Function(
      `${code.replace(/^export /gm, '')}\nreturn { epoch, text }`
    )()
    expect(epoch()).toBe(0)
    // JavaScript's `Date()`, the behaviour being refused, is this same string of "now".
    const shape = /^\w{3} \w{3} \d{2} \d{4} \d\d:\d\d:\d\d GMT[+-]\d{4}/
    expect(text()).toMatch(shape)
    expect(Date()).toMatch(shape)
  })

  it('leaves the names that merely contain Date alone', () => {
    const src = `export const a = (x: 0) => LegacyDate(x)
export const b = (o) => o.Date(1)
export const c = (x) => x instanceof Date
export const d = () => Date.now()
export const e = () => 'Date(0)'
function toDate(s: '') { return s }
export const f = () => toDate('x')`
    expect(refusal(src)).toBeNull()
    expect(dateWarnings(src)).toEqual([])
  })

  it('plain JavaScript keeps JavaScript’s Date, without comment (TJS ⊇ JS)', () => {
    const r = tjs('export const b = () => Date(0)', {
      dialect: 'js',
      runTests: false,
    })
    expect(r.warnings ?? []).toEqual([])
  })

  it('an alias is NOT caught (a documented limit of a static check)', () => {
    // `const D = Date; D(0)` is the same call by another name. Catching it needs the value
    // flow, which this rule does not have; DOCS-TJS says so rather than implying otherwise.
    const src = 'const D = Date\nexport const b = () => D(0)'
    expect(refusal(src)).toBeNull()
    expect(dateWarnings(src)).toEqual([])
  })
})

describe('tjs check --max-warnings 0 accepts Date.now() (#4237)', () => {
  const roots: string[] = []
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true })
  })

  it('the reported file passes a zero-warning gate', () => {
    const root = mkdtempSync(join(tmpdir(), 'tjs-date-now-'))
    roots.push(root)
    const file = join(root, 'clock.tjs')
    writeFileSync(file, 'export const now = () => Date.now()\n')
    const p = Bun.spawnSync([
      'bun',
      join(import.meta.dir, '../cli/tjs.ts'),
      'check',
      file,
      '--max-warnings',
      '0',
    ])
    const err = p.stderr.toString()
    expect(err).not.toContain('Date.now()')
    expect(p.exitCode).toBe(0)
  })
})
