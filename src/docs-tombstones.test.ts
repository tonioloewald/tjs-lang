/**
 * The nine abolished mode directives must not be *taught* anywhere.
 *
 * 0.13.0 made `TjsEquals`, `TjsClass`, `TjsDate`, `TjsNoeval`, `TjsNoVar`,
 * `TjsStandard`, `TjsDictDefaults`, `TjsSafeEval` and `TjsSafeAssign` hard
 * errors — the file extension is the gate now. But `PLAN.md` still carried a
 * section headed "Death to Semicolons (`TjsStandard`)", and `PLAN.md` is served
 * in the live playground, so the docs were handing people a construct the
 * compiler rejects on sight. Removing a feature is only half the job; the other
 * half is that nothing keeps recommending it.
 *
 * History is exempt — a changelog that couldn't name what it removed would be
 * useless. The rule is about **live guidance**, so the allowlist is documents
 * whose job is to record the past.
 *
 * If you abolish something else, add it here. A guard that only knows about the
 * last removal is a guard for exactly one release.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { globSync } from 'fs'

const ROOT = join(import.meta.dir, '..')

/** Directives abolished in 0.13.0, and what replaced each. */
const ABOLISHED: Record<string, string> = {
  TjsEquals: 'always on in .tjs; per-site escape is DangerousLegacyEquals',
  TjsClass:
    'always on in .tjs; `X()` does what `new X()` does, so no escape is needed',
  TjsDate: 'always on in .tjs; per-site escape is `LegacyDate(x)`',
  TjsNoeval: 'always on in .tjs; no escape — `Eval()` for sandboxed evaluation',
  TjsNoVar: 'always on in .tjs; no escape — `let`/`const`',
  TjsStandard: 'always on in .tjs; no escape — newlines are meaningful',
  TjsDictDefaults: 'always on in .tjs; per-param escape is LegacyDefault(…)',
  TjsSafeEval: 'always on in .tjs',
  TjsSafeAssign: 'always on in .tjs',
}

/** Documents whose job is to record history, and why each is exempt. */
const HISTORICAL: Record<string, string> = {
  'CHANGELOG.md': 'the release record — it must name what it removed',
  'TODO.md': 'backlog, including completed items that shipped the abolition',
  'TODO-ARCHIVE.md': 'completed-work history',
  'ASSUMPTIONS.md': 'the ledger — entries are dated claims, not guidance',
  'experiments/agent-legibility/FINDINGS.md':
    'a measurement report on messages produced at the time',
}

describe('abolished directives are not taught anywhere', () => {
  const pattern = new RegExp(`\\b(${Object.keys(ABOLISHED).join('|')})\\b`)

  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p])
    // Review records (docs/reviews/) quote what they found, abolished names included; like
    // the CHANGELOG they record history, and they are not published.
    .filter((p) => !p.startsWith('docs/reviews/'))

  it('scans a plausible number of documents', () => {
    // An empty glob would make every assertion below vacuously true.
    expect(docs.length).toBeGreaterThan(20)
  })

  for (const doc of docs) {
    it(`${doc} teaches no abolished directive`, () => {
      const hit = readFileSync(join(ROOT, doc), 'utf8').match(pattern)
      const remedy = hit ? `${hit[1]} → ${ABOLISHED[hit[1]]}` : ''
      expect(remedy).toBe('')
    })
  }
})

/**
 * The capability membrane no longer uses `structuredClone` (0.14.0-rc.2 round 39): it builds its
 * own copy of JSON data plus Date, and refuses Map, Set, typed arrays, ArrayBuffer, RegExp and
 * Error. Docs that still promised "a structuredClone membrane" or "structured-cloneable" returns
 * told consumers those types were fine (cumulative review 14). History is exempt.
 */
describe('the structuredClone membrane is not taught anywhere', () => {
  const pattern =
    /structured-?clone(able)?\s+(membrane|boundary)|cross(es)?\s+(a\s+)?`?structuredClone|structured-cloneable/i
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
    'llms.txt',
    'src/lang/eval.ts',
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p] && !p.startsWith('docs/reviews/'))

  it('the pattern catches the retired phrasing (apparatus)', () => {
    for (const old of [
      'every capability return crosses a `structuredClone` membrane',
      'Return structured-cloneable data only',
      'the capability-boundary structured-clone membrane',
    ])
      expect(old).toMatch(pattern)
  })

  for (const doc of docs) {
    it(`${doc} does not teach the structuredClone membrane`, () => {
      const hit = readFileSync(join(ROOT, doc), 'utf8').match(pattern)
      expect(hit?.[0] ?? '').toBe('')
    })
  }
})

describe('`predicate => …` is not taught anywhere (removed before 0.14.0 final)', () => {
  // A LINE OF CODE that begins `predicate =>`; prose naming the removed form is fine.
  const pattern = /^\s*predicate\s*=>\s*\S/m
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
    'llms.txt',
    'editors/codemirror/ajs-language.ts',
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p] && !p.startsWith('docs/reviews/'))

  it('the pattern catches the form and spares prose about it (apparatus)', () => {
    expect(
      'Type Even {\n  example: 2\n  predicate => Even % 2 === 0\n}'
    ).toMatch(pattern)
    expect('(There is no `predicate => …` one-liner.)').not.toMatch(pattern)
  })

  for (const doc of docs) {
    it(`${doc} does not teach \`predicate =>\``, () => {
      const hit = readFileSync(join(ROOT, doc), 'utf8').match(pattern)
      expect(hit?.[0] ?? '').toBe('')
    })
  }
})

describe('the deprecated `unsafe` prefix is not taught anywhere (deprecated in 0.14.0)', () => {
  // `unsafe new Date(x)` → `LegacyDate(x)`; `unsafe new X()` → `X()`; `unsafe var`/`unsafe eval`
  // are refused outright. A line that SAYS it is deprecated/refused/historical is prose about
  // the form, not teaching it.
  const pattern = /\bunsafe\s+(new|var|eval)\b/
  const aboutIt = /deprecat|refused|used to|older spelling/i
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
    'llms.txt',
    'editors/codemirror/ajs-language.ts',
    'editors/tjs-syntax.ts',
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p] && !p.startsWith('docs/reviews/'))

  const teaching = (text: string) =>
    text
      .split('\n')
      .filter((l) => pattern.test(l) && !aboutIt.test(l))
      .map((l) => l.trim())

  it('the filter catches teaching and spares prose about the form (apparatus)', () => {
    expect(teaching('const d = unsafe new Date(0)')).toHaveLength(1)
    expect(
      teaching('| `Timestamp.now()` | `unsafe new Date()` |')
    ).toHaveLength(1)
    expect(
      teaching('The prefix (`unsafe new Date(ts)`) is deprecated.')
    ).toEqual([])
    expect(teaching('wait for the unsafe variant')).toEqual([])
  })

  for (const doc of docs) {
    it(`${doc} does not teach \`unsafe new\`/\`var\`/\`eval\``, () => {
      expect(teaching(readFileSync(join(ROOT, doc), 'utf8'))).toEqual([])
    })
  }
})

describe('a wasm{} block that cannot compile is not taught to fall back (0.14.0)', () => {
  // Since 0.14 an uncompilable block is a compile error; `fallback {}` is for a RUNTIME with no
  // WebAssembly. Prose about a runtime without WASM is fine; "unsupported → falls back" is not.
  const pattern =
    /runs its fallback,? with a warning|fall back to its `?fallback ?\{\}`?|block (using one )?falls back|anything else falls back/i
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
    'llms.txt',
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p] && !p.startsWith('docs/reviews/'))

  it('the pattern catches the retired phrasing (apparatus)', () => {
    for (const old of [
      'compile and runs its fallback, with a warning naming the operator.',
      'outside it makes an inline block fall back to its `fallback{}`',
      'so a block using one falls back (see § Purity).',
      'the supported subset and that anything else falls back.',
    ])
      expect(old).toMatch(pattern)
  })

  for (const doc of docs) {
    it(`${doc} does not teach the compile-time wasm fallback`, () => {
      const hit = readFileSync(join(ROOT, doc), 'utf8').match(pattern)
      expect(hit?.[0] ?? '').toBe('')
    })
  }
})

describe('`||` is not taught as union syntax (#3148, a compile error since 0.14.0-rc.6)', () => {
  // `x: '' || null` was taught as "string or null" in three docs and never meant it: the
  // type was `string` and null was REJECTED. It is now a compile error naming `|`.
  // Lines explaining that it is NOT a union are prose about the form and are allowed.
  const pattern =
    /`\|\| ?null`|\w\s*\)?\s*:\s*[^`\n=?]*\|\|\s*(null|undefined)\b/
  const aboutIt = /not a union|is an error|compile error|one bar/i
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
    'llms.txt',
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p] && !p.startsWith('docs/reviews/'))

  const teaching = (text: string) =>
    text
      .split('\n')
      .filter((l) => pattern.test(l) && !aboutIt.test(l))
      .map((l) => l.trim())

  it('the filter catches the taught forms and spares prose about the error (apparatus)', () => {
    expect(teaching("function f(code: '' || null) {}")).toHaveLength(1)
    expect(
      teaching("function find(id: 0): { name: '' } || null {}")
    ).toHaveLength(1)
    expect(
      teaching('Writing `|| null` means the value can be null')
    ).toHaveLength(1)
    expect(teaching('`||` is not a union in a type: write `| null`')).toEqual(
      []
    )
    expect(teaching('const v = x || null')).toEqual([])
  })

  for (const doc of docs) {
    it(`${doc} does not teach \`||\` as a union`, () => {
      expect(teaching(readFileSync(join(ROOT, doc), 'utf8'))).toEqual([])
    })
  }
})

describe('removed VM exports are not taught anywhere (0.14.4, #4897)', () => {
  // The procedure store became the host's `procedures` capability; the module-level map and its
  // entry type left the package. CONTEXT.md kept teaching `procedureStore` (and an example that
  // fails without the capability) after the release that removed it (0.14.4 review, M1).
  const REMOVED: Record<string, string> = {
    procedureStore:
      "capabilities: { procedures: createProcedureStore() }, from 'tjs-lang/vm'",
    StoredProcedure: 'ProcedureStore / ProcedurePut',
  }
  const pattern = new RegExp(`\\b(${Object.keys(REMOVED).join('|')})\\b`)
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
    'llms.txt',
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p] && !p.startsWith('docs/reviews/'))

  it('the pattern catches the removed names (apparatus)', () => {
    expect('The store is `procedureStore`, a `Map`').toMatch(pattern)
    expect('createProcedureStore()').not.toMatch(pattern)
  })

  for (const doc of docs) {
    it(`${doc} teaches no removed VM export`, () => {
      const hit = readFileSync(join(ROOT, doc), 'utf8').match(pattern)
      expect(hit ? `${hit[1]} → ${REMOVED[hit[1]]}` : '').toBe('')
    })
  }
})

describe('"a pure atom skips the membrane" is not taught anywhere (retired in 0.14.5)', () => {
  // Since 0.14.5 every custom atom's inputs and return cross the membrane as copies whatever its
  // `effects` tag (`isCoreAtom`); `pure` decides predicate eligibility only. Four docs still said a
  // pure atom had no membrane (0.14.5 pre-release review). History is exempt.
  const pattern =
    /pure[^.\n]{0,80}(there is no membrane|skips? the (membrane|boundary)|bypass(es)? the (membrane|boundary)|not membraned)|(no membrane|skips? the membrane)[^.\n]{0,40}\bpure\b/i
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
    'llms.txt',
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p] && !p.startsWith('docs/reviews/'))

  it('the pattern catches the retired phrasing (apparatus)', () => {
    for (const old of [
      "With `effects: 'pure'` there is no membrane, so your atom's allocation is unguarded",
      'a pure atom skips the membrane',
      'custom pure atoms bypass the boundary',
    ])
      expect(old).toMatch(pattern)
  })

  for (const doc of docs) {
    it(`${doc} does not say a pure atom skips the membrane`, () => {
      const hit = readFileSync(join(ROOT, doc), 'utf8').match(pattern)
      expect(hit?.[0] ?? '').toBe('')
    })
  }
})

describe('"an atom timeout is always catchable" is not taught anywhere (retired in 0.14.5)', () => {
  // Since 0.14.5 a call that times out and does not stop when told ends the run. Three pages
  // still said the timeout was catchable without that condition (0.14.5 re-review). A line that
  // pairs an atom or call timeout with "catchable" must say what makes it so.
  // "catchable" in so many words, or "the world's doing" (the pages' word for catchable)
  const timeoutCatchable =
    /(atom|call)[^.\n|]{0,40}tim(e|es|ed) ?out[^.\n]{0,120}catch|catch[^.\n]{0,80}(atom|call)[^.\n|]{0,40}tim(e|es|ed) ?out|One atom's timeout[^\n]*catchable|time limit[^.\n]{0,160}world's doing/i
  // what makes it catchable: the call stops when told (NOT "ends the run", which the run's own
  // timeout also does, and which let a page through)
  const conditioned =
    /stops? when|told to stop|(does|did) not stop|ignores (its|the) signal|honou?rs? (its|the) signal/i
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p] && !p.startsWith('docs/reviews/'))

  it('the pattern catches the retired phrasing (apparatus)', () => {
    for (const old of [
      "When one call takes too long, that call fails with a message such as `Atom 'httpFetch' timed out`, and **that failure is catchable**.",
      'An atom that times out fails like any other step, and the agent may catch it',
      "- an atom call that takes longer than its own time limit (30 seconds for `httpFetch`, one second for most core atoms): a slow server is the world's doing;",
      "| One atom's timeout    | 1 s; fetch 30 s; model 120 s | `Atom '…' timed out`                   | catchable    |",
    ]) {
      expect(old).toMatch(timeoutCatchable)
      expect(old).not.toMatch(conditioned)
    }
  })

  for (const doc of docs) {
    it(`${doc} does not call an atom timeout catchable without saying when`, () => {
      // paragraph by paragraph: the condition may sit in the next sentence
      const bad = readFileSync(join(ROOT, doc), 'utf8')
        .split(/\n\s*\n/)
        // a wrapped sentence is one sentence
        .map((p) => p.replace(/\s*\n\s*/g, ' '))
        .filter((p) => timeoutCatchable.test(p) && !conditioned.test(p))
        .map((p) => p.trim().slice(0, 160))
      expect(bad).toEqual([])
    })
  }
})

describe('the removed `batteries` constant is not taught anywhere (removed in 0.14.5)', () => {
  // One store for the whole process, built at import: one tenant read another's keys. A doc that
  // imports it teaches code that no longer compiles. `const batteries = await getBatteries()` is
  // fine; importing the NAME is not.
  const pattern =
    /import\s*\{[^}]*\bbatteries\b[^}]*\}\s*from\s*['"]tjs-lang(\/batteries)?['"]/
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
    'llms.txt',
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => !HISTORICAL[p] && !p.startsWith('docs/reviews/'))

  it('the pattern catches the retired import (apparatus)', () => {
    expect("import { batteries } from 'tjs-lang/batteries'").toMatch(pattern)
    expect("import { getBatteries, batteries } from 'tjs-lang'").toMatch(
      pattern
    )
    expect("import { getBatteries } from 'tjs-lang/batteries'").not.toMatch(
      pattern
    )
    expect("import { batteryAtoms } from 'tjs-lang'").not.toMatch(pattern)
  })

  for (const doc of docs) {
    it(`${doc} does not import the removed batteries constant`, () => {
      const hit = readFileSync(join(ROOT, doc), 'utf8').match(pattern)
      expect(hit?.[0] ?? '').toBe('')
    })
  }
})

/**
 * AsyncJS has had no regular expressions since 0.14.17, and its VM is the package tosijs-vm. A guide went on
 * teaching `regexMatch({ … })` in a block that nothing compiled, and pages cited the VM's tests as ours.
 */
describe('what left with the VM', () => {
  const docs = [
    ...globSync('*.md', { cwd: ROOT }),
    ...globSync('docs/**/*.md', { cwd: ROOT }),
    ...globSync('guides/**/*.md', { cwd: ROOT }),
    'llms.txt',
  ]
    .map((p) => p.replaceAll('\\', '/'))
    .filter((p) => p === 'ASSUMPTIONS.md' || !HISTORICAL[p])
    .filter((p) => !p.startsWith('docs/reviews/'))
    .map((doc) => ({ doc, text: readFileSync(join(ROOT, doc), 'utf8') }))

  it('no page calls `regexMatch`', () => {
    expect(
      docs.filter((d) => /\bregexMatch\(/.test(d.text)).map((d) => d.doc)
    ).toEqual([])
  })

  /** Names a page gives a test of the reader's own. */
  const EXAMPLES =
    /^(calc|percent|lib|orders|price|file|demo|from-ts|inline)\.test\.ts$/
  const here = new Set(
    globSync('{src,demo,editors,experiments,functions,scripts,core}/**/*.ts', {
      cwd: ROOT,
      exclude: (p: any) => String(p?.name ?? p).includes('node_modules'),
    }).map((p) => p.replaceAll('\\', '/').split('/').pop()!)
  )

  it('a page that names a test we do not have says whose it is', () => {
    expect(here.has('docs-tombstones.test.ts')).toBe(true)
    const lost = docs.flatMap(({ doc, text }) =>
      /tosijs-vm/.test(text)
        ? []
        : [...text.matchAll(/[\w.-]+\.(?:test|probe)\.ts\b/g)]
            .map(([name]) => name)
            .filter((name) => !here.has(name) && !EXAMPLES.test(name))
            .map((name) => `${doc}: ${name}`)
    )
    expect(lost).toEqual([])
  })
})
