/**
 * Code that hasn't changed since the last release has no new warnings (#4550). Why, and what is recorded, is
 * in `scripts/warning-counts.ts`.
 *
 * Red after a change to the compiler or the linter: is the new warning worth it to somebody whose code
 * worked and who runs `--max-warnings 0`? In a patch, no. In a minor, say so in the CHANGELOG and put the
 * code in `NEW`, which has to be empty again after the release.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  RECORD,
  countsOf,
  line,
  measureAlone,
  sources,
  type Record_,
} from '../scripts/warning-counts'

/** Codes that unchanged code may newly have in the next release, each with why. */
const NEW: Record<string, string> = {}

describe('warnings in unchanged code', () => {
  const record: Record_ = JSON.parse(readFileSync(RECORD, 'utf8'))
  const now = sources()
  const unchanged = now.filter((s) => record.sources[s.hash])

  it('the record is of this version, and most sources are in it (apparatus)', () => {
    const { version } = JSON.parse(
      readFileSync(join(import.meta.dir, '../package.json'), 'utf8')
    )
    expect(record.version).toBe(version)
    expect(now.length).toBeGreaterThan(400)
    expect(unchanged.length).toBeGreaterThan(now.length / 2)
    const warned = Object.values(record.sources).map(countsOf)
    expect(
      warned.filter((by) => Object.keys(by).length).length
    ).toBeGreaterThan(20)
  })

  it('reads back what it writes (apparatus)', () => {
    const by = { 'no-undef': 2, 'asi-hazard': 1 }
    expect(countsOf(line('guides/x.md block 3', by))).toEqual(by)
    expect(countsOf(line('examples/hello.tjs', {}))).toEqual({})
  })

  it('are no more than at the last release', async () => {
    const counts = await measureAlone(unchanged)
    const more: string[] = []
    const used = new Set<string>()
    for (const s of unchanged) {
      const was = countsOf(record.sources[s.hash])
      for (const [code, n] of Object.entries(counts.get(s.hash)!)) {
        if (n <= (was[code] ?? 0)) continue
        if (NEW[code]) used.add(code)
        else more.push(`${s.name}: ${code}, ${was[code] ?? 0} then, ${n} now`)
      }
    }
    expect(more).toEqual([])
    expect(Object.keys(NEW).filter((code) => !used.has(code))).toEqual([])
  }, 120_000)
})
