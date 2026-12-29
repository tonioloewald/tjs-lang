/**
 * Guardrail: the README's bundle-size table must match reality.
 *
 * A published size claim is a **rot-prone claim** — it was honest when written and
 * silently drifts with every dependency and feature. Ours did: the table said the VM
 * was 66 KB gzipped while it had grown to 74 KB (the 0.12.0 security work), and the
 * "full" row was off by 19 KB. That matters more than the 12%: when a reader can
 * disprove a checkable claim in thirty seconds, they discount the *unverifiable* ones
 * too — and the load-bearing claims here are about security.
 *
 * So the numbers are measured, not remembered. This test re-measures the built bundles
 * and fails when the table drifts past TOLERANCE. It runs against `dist/`, which is a
 * build artifact, so it **self-skips when dist/ is absent** (a fresh clone / the fast
 * loop) — and bites where it counts: after `bun run make`, which is part of the
 * pre-tag/publish flow.
 *
 * The general practice: any claim that can rot gets an "as of vX" qualifier AND either
 * self-updates or is tracked by a test. Prefer the test — a qualifier ages honestly but
 * still ages.
 */
import { describe, it, expect } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { tjs } from './lang'

const ROOT = join(import.meta.dir, '..')
const DIST = join(ROOT, 'dist')

/** Allowed drift before the table is considered stale. */
const TOLERANCE = 0.03 // 3% (0.14.5: at 10% the VM grew 6% between releases unremarked)

const kb = (bytes: number) => Math.round(bytes / 1024)

function measure(file: string): { raw: number; gz: number } | null {
  const p = join(DIST, file)
  if (!existsSync(p)) return null
  const buf = readFileSync(p)
  return { raw: kb(statSync(p).size), gz: kb(gzipSync(buf).length) }
}

/** Parse the README table rows: | … | <bundle>.js | <n> KB | **<n> KB** | */
function readmeClaims(): Array<{ file: string; raw: number; gz: number }> {
  const md = readFileSync(join(ROOT, 'README.md'), 'utf8')
  const rows: Array<{ file: string; raw: number; gz: number }> = []
  const re =
    /\|[^|\n]*\|\s*([\w.-]+\.js)\s*\|\s*\*{0,2}(\d+)\s*KB\*{0,2}\s*\|\s*\*{0,2}(\d+)\s*KB\*{0,2}\s*\|/g
  for (const m of md.matchAll(re)) {
    rows.push({ file: m[1], raw: Number(m[2]), gz: Number(m[3]) })
  }
  return rows
}

const distBuilt = existsSync(DIST)

describe('README bundle-size table matches the built bundles', () => {
  it('CI actually built dist/ before running this', () => {
    // These guards are `skipIf(!distBuilt)`, which is right locally — most people have
    // not run `bun run make`, and failing them for that would be noise. In CI it is not
    // right: the workflow used to run the tests BEFORE the build, so on a fresh clone
    // these two and `resolve.test.ts`'s built-worker smoke silently skipped — 25 pass /
    // 3 skip where a local run gets 28. A guard that skips reports exactly the same
    // green as a guard that passes, which is how the README bundle-size drift reached
    // the pre-push hook before anything noticed.
    //
    // The workflow was reordered. This is what makes the reorder stick: put the tests
    // back in front of the build and this fails by name, in CI only.
    if (!process.env.CI) return
    expect(
      distBuilt
        ? 'built'
        : `dist/ is missing in CI — run the build before test:fast`
    ).toBe('built')
  })

  it.skipIf(!distBuilt)('every claimed size is within tolerance', () => {
    const claims = readmeClaims()
    // If this fails, the table's shape changed — fix the regex or the table.
    expect(claims.length).toBeGreaterThan(0)

    const drifted: string[] = []
    for (const c of claims) {
      const actual = measure(c.file)
      if (!actual) {
        drifted.push(`${c.file}: claimed in README but not present in dist/`)
        continue
      }
      for (const [what, claimed, real] of [
        ['raw', c.raw, actual.raw],
        ['gzip', c.gz, actual.gz],
      ] as const) {
        const off = Math.abs(real - claimed) / Math.max(claimed, 1)
        // The table is written in whole KB, so its own resolution is 1 KB: a bundle
        // moving 3.4→3.6 KB rounds 3→4 and reads as "33% off" while nothing meaningful
        // changed. Require BOTH a relative drift and a delta the table can actually
        // express, or small bundles produce noise that trains people to ignore this.
        if (off > TOLERANCE && Math.abs(real - claimed) > 1) {
          drifted.push(
            `${
              c.file
            } ${what}: README says ${claimed} KB, actual ${real} KB (${(
              off * 100
            ).toFixed(0)}% off)`
          )
        }
      }
    }

    if (drifted.length) {
      throw new Error(
        'README bundle-size table has drifted — re-measure and update it ' +
          '(and bump the "Measured at vX" qualifier):\n  ' +
          drifted.join('\n  ')
      )
    }
  })

  it.skipIf(!distBuilt)(
    'the table carries an "as of version" qualifier',
    () => {
      // A size claim without a version is unfalsifiable-by-inspection: a reader can't
      // tell whether it's current. Require the qualifier so staleness is legible even
      // between runs of this test.
      const md = readFileSync(join(ROOT, 'README.md'), 'utf8')
      expect(md).toMatch(/Measured at v\d+\.\d+\.\d+/)
    }
  )
})

describe('dist-sizes.json: what each bundle weighed at the last release', () => {
  const { version, gzip } = JSON.parse(
    readFileSync(join(ROOT, 'dist-sizes.json'), 'utf8')
  ) as { version: string; gzip: Record<string, number> }

  // `bun run make` records it when package.json's version moves on, and prints each bundle's change
  // against it until then. A baseline from an older release would add several releases' growth up.
  it('is for the version in package.json: a release commits it', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    expect(version).toBe(pkg.version)
  })

  it.skipIf(!distBuilt)('has every bundle there is, and no other', () => {
    const built = readdirSync(DIST)
      .filter((f) => f.endsWith('.js'))
      .map((f) => f.slice(0, -3))
    expect(Object.keys(gzip).sort()).toEqual(built.sort())
  })
})

/**
 * Bundles that are published but deliberately have no row, each with the reason.
 * The table only checks rows that EXIST, so a new published bundle was invisible to it by
 * construction (#2246: `tjs-vm-ast` shipped with no row). This list is the only way out, and a
 * stale entry (one that has a row, or is no longer published) fails too.
 */
const NO_ROW: Record<string, string> = {
  'import-resolver-worker.js':
    'a service-worker ASSET a site copies to its root (`tjs-lang/import-resolver/worker`), never imported by code, so it is not a cost an importer pays',
}

/** Every `./dist/*.js` file `package.json`'s exports publish. */
function publishedBundles(): string[] {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const out = new Set<string>()
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      const m = v.match(/^\.\/dist\/([\w.-]+\.js)$/)
      if (m) out.add(m[1]!)
    } else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(pkg.exports)
  return [...out].sort()
}

describe('every published bundle is in the table (#2246)', () => {
  it('has a README row, or a reason it does not', () => {
    const rows = new Set(readmeClaims().map((r) => r.file))
    const published = publishedBundles()
    expect(published.length).toBeGreaterThan(5) // apparatus: the exports were read
    const missing = published.filter((f) => !rows.has(f) && !(f in NO_ROW))
    expect(
      missing,
      `published with no README row: add one (measured), or a reason to NO_ROW`
    ).toEqual([])
  })

  it('every NO_ROW entry is still published and still has no row', () => {
    const rows = new Set(readmeClaims().map((r) => r.file))
    const published = new Set(publishedBundles())
    const stale = Object.keys(NO_ROW).filter(
      (f) => rows.has(f) || !published.has(f)
    )
    expect(stale).toEqual([])
  })
})

describe('no bundle carries package.json (0.14.1 review M8)', () => {
  // `require('../../package.json')` in src/lang/runtime.ts inlined the whole manifest
  // (every script, the overrides commentary, devDependencies) into each bundle that carries
  // the runtime: about 5 KB gzipped apiece, 29% of tjs-runtime.js. Only `version` is needed.
  // These two strings exist only in package.json: a script name and a comment key.
  it.skipIf(!distBuilt)('tjs-runtime, tjs-lang, tjs-browser and index', () => {
    const carriers = [
      'tjs-runtime.js',
      'tjs-lang.js',
      'tjs-browser.js',
      'index.js',
    ].filter((f) => {
      const text = readFileSync(join(DIST, f), 'utf8')
      return text.includes('test:dogfood') || text.includes('comment:overrides')
    })
    expect(carriers).toEqual([])
  })
})

/**
 * The other size claim: what ONE emitted file costs, stated in CLAUDE.md ("Standalone JS
 * Output"). It read 3.7KB / 1.5KB "measured 2026-11-14" while the emitter had grown it to
 * 4.0KB / 1.6KB: a dated figure ages honestly and still ages (0.14.2 review, #4697). So it
 * is measured here, from a fresh transpile, and the sentence must agree.
 */
describe('the emitted size CLAUDE.md states for one validated function', () => {
  const ONE_FUNCTION =
    'export function add(a: 0, b: 0): 0 {\n  return a + b\n}\n'
  /** Allowed drift before the sentence is stale. */
  const DRIFT = 0.05

  it('matches a fresh transpile, raw and gzipped', () => {
    const md = readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8')
    const claim = md.match(
      /one basic validated function is about ([\d.]+)KB, ([\d.]+)KB gzipped/
    )
    // apparatus: the sentence is there to be checked
    expect(claim?.length).toBe(3)
    const code = tjs(ONE_FUNCTION).code
    const measured = {
      raw: code.length / 1000,
      gz: gzipSync(code).length / 1000,
    }
    const off = (stated: string, actual: number) =>
      Math.abs(Number(stated) - actual) / actual
    expect({
      stated: `${claim![1]}KB, ${claim![2]}KB gzipped`,
      measured: `${measured.raw.toFixed(2)}KB, ${measured.gz.toFixed(
        2
      )}KB gzipped`,
      current:
        off(claim![1], measured.raw) <= DRIFT &&
        off(claim![2], measured.gz) <= DRIFT,
    }).toMatchObject({ current: true })
  })
})
