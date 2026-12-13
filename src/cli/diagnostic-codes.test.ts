/**
 * Every diagnostic has a code from ONE table, and every code in the table is real (#4585).
 *
 * The code is what a suppression names (`// tjs-ignore <code>: <reason>`), what `--json`
 * consumers switch on, and what a ratchet counts, so it has to be stable and complete:
 *
 *   - the TYPE refuses a code that is not in `DIAGNOSTIC_CODES` (`Diagnostic.code`);
 *   - this file runs a corpus with one source per code and requires each to produce its code
 *     at the line the source puts it on, so an entry nothing reaches fails here unless it is
 *     marked `reserved` with the reason it is kept;
 *   - every `.tjs` file in the repo is checked, and every diagnostic it produces must carry a
 *     code from the table and a line.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DIAGNOSTIC_CODES,
  SUPPRESSIBLE_CODES,
  diagnosticText,
  isDiagnosticCode,
  type DiagnosticCode,
  type DiagnosticCodeInfo,
} from '../lang/diagnostics'
import { LINT_RULES, lint } from '../lang/linter'
import { tjs } from '../lang/index'
import { checkSource, checkFile, fromError } from './check-report'
import { findFiles } from './walk'

const TABLE = DIAGNOSTIC_CODES as Record<DiagnosticCode, DiagnosticCodeInfo>
const CODES = Object.keys(TABLE) as DiagnosticCode[]

/**
 * One source per code, and the text on the line the diagnostic must name (the line of the
 * first line containing it).
 */
const CORPUS: Partial<Record<DiagnosticCode, [source: string, at: string]>> = {
  'asi-hazard': [
    `export function f(a: 0) {\n  const g = () => 1\n  const x = g\n  (a)\n  return x\n}\n`,
    '(a)',
  ],
  'switch-advisory': [
    `export function f(k: '') {\n  switch (k) {\n    case 'a':\n      return 1\n  }\n  return 0\n}\n`,
    'switch (k)',
  ],
  'given-no-arms': [
    `export function f(x: '') {\n  given x {\n  }\n  return 1\n}\n`,
    'given x',
  ],
  'date-call': [`// a clock\n\nexport const d = () => Date(0)\n`, 'Date(0)'],
  'new-function': [
    `export const f = () =>\n  new Function('return 1')\n`,
    'new Function',
  ],
  'unsafe-deprecated': [
    `export function f(a: 0) {\n  const r = unsafe a\n  return r\n}\n`,
    'unsafe a',
  ],
  // tosijs-native's case (#4578) had no line before #4585, and is read since (an object of
  // functions is an example). `string[]` is TypeScript, not an example, in either position.
  'return-example-unparsed': [
    `// tags\n\nexport function tagsOf():! { tags: string[] } {\n  return { tags: [] }\n}\n`,
    'tagsOf',
  ],
  'no-undef': [`export function total(n: 0) {\n  return n + summ\n}\n`, 'summ'],
  'type-unresolved': [
    `export function f(\n  a: 0,\n  b: NotAType\n) {\n  return [a, b]\n}\n`,
    'b: NotAType',
  ],
  'union-member-unresolved': [
    `export function f(\n  s: Circle | Rect\n) {\n  return s\n}\n`,
    's: Circle',
  ],
  'destructured-type-unread': [
    `export function f({ a, b }: Foo<Bar>) {\n  return a + b\n}\n`,
    'Foo<Bar>',
  ],
  'typed-default-unread': [
    `export function f(\n  mode: Foo<Bar> = 'a'\n) {\n  return mode\n}\n`,
    'mode:',
  ],
  'example-not-evaluated': [
    `export function k(\n  n: Math.round(1.0)\n) {\n  return n\n}\n`,
    'n: Math',
  ],
  'example-ref-undeclared': [
    `export Type V {\n  example: { w: Widgit }\n}\n`,
    'Widgit',
  ],
  'predicate-unverified': [
    `// a type\nexport Type Bad 'bad' { predicate(xs) { for (const x of xs) { if (x<0) return false } return true } }\n`,
    'Type Bad',
  ],
  'test-failed': [
    `export const one = 1\n\ntest 'one is two' {\n  expect(one).toBe(2)\n}\n`,
    "test 'one is two'",
  ],
  'test-could-not-run': [
    `export const one = 1\n\ntest 'needs the page' {\n  expect(document.title).toBe('x')\n}\n`,
    "test 'needs the page'",
  ],
  'signature-example-failed': [
    `export function add(\n  a: 2,\n  b: 3\n): 0 {\n  return a + b\n}\n`,
    'function add',
  ],
  'signature-example-inconclusive': [
    `// later\nexport async function f(n: 1): 2 {\n  return n + 1\n}\n`,
    'async function f',
  ],
  'syntax-error': [`export const a = 1\nfunction ( {\n`, 'function ('],
  'compile-error': [
    `export function f(\n  n: 0 = 'x'\n) {\n  return n\n}\n`,
    "n: 0 = 'x'",
  ],
  var: [`function f() {\n  var x = 1\n  return x\n}\n`, 'var x'],
  eval: [`export const f = () =>\n  eval('1')\n`, 'eval('],
  'date-object': [`export const d = () =>\n  new Date()\n`, 'new Date'],
  'new-local-class': [`class P {}\nexport const p = new P()\n`, 'new P'],
  'boxed-constructor': [`export const s =\n  new String('x')\n`, 'new String'],
  'no-unused-vars': [
    `export function f() {\n  const leftover = 1\n  return 2\n}\n`,
    'leftover',
  ],
  'no-unreachable': [
    `export function f() {\n  return 1\n  console.log(2)\n}\n`,
    'console.log',
  ],
  'safe-assign-let-needs-type': [
    `export function f() {\n  let x\n  x = 1\n  return x\n}\n`,
    'let x',
  ],
  'safe-assign-no-nullish': [
    `export function f() {\n  let n: 0 = 1\n  n = null\n  return n\n}\n`,
    'n = null',
  ],
  'safe-assign-type-mismatch': [
    `export function f() {\n  let n: 0 = 0\n  n = 'x'\n  return n\n}\n`,
    "n = 'x'",
  ],
  'dict-default-excess-key': [
    `function connect(url: '', opts = { retries: 3 }) { return url + opts.retries }\nconnect('x', { retryz: 9 })\n`,
    'retryz',
  ],
  'call-argument-mismatch': [
    `export function outer() {\n  const inner = (size: 0) => size\n  return inner('big')\n}\n`,
    "'big'",
  ],
  'call-argument-missing': [
    `export function outer() {\n  const inner = (size: 0, label: '') => size + label\n  return inner(1)\n}\n`,
    'inner(1)',
  ],
  'tjs-ignore': [
    `export const ok = 1 // tjs-ignore switch-advisory: there is no switch\n`,
    'export const ok',
  ],
}

/**
 * Codes the corpus cannot reach through `tjs check`, each with the test that does reach it.
 * An entry here must say how it is reached; a code nothing produces is `reserved` in the table.
 */
const REACHED_ELSEWHERE: Partial<Record<DiagnosticCode, string>> = {
  'parse-error': '`lint()` on source that does not parse (below)',
  'internal-error':
    'only a compiler defect produces it; the throw site tags its error and the reporter keeps the code (below)',
}

const lineOf = (source: string, needle: string) =>
  source.split('\n').findIndex((l) => l.includes(needle)) + 1

describe('the table', () => {
  it('every entry has a kind, a severity and a one-line description', () => {
    for (const code of CODES) {
      const info = TABLE[code]
      expect(code).toMatch(/^[a-z]+(-[a-z]+)*$/)
      expect(['compiler', 'lint', 'test', 'error', 'suppression']).toContain(
        info.kind
      )
      expect(['error', 'warning', 'note']).toContain(info.severity)
      expect(info.description.length).toBeGreaterThan(10)
      expect(info.description).not.toContain('\n')
      if (info.reserved !== undefined)
        expect(info.reserved.length).toBeGreaterThan(10)
    }
  })

  it('every lint rule is in it, and every lint entry is a rule (or lint’s parse error)', () => {
    const lintCodes = CODES.filter((c) => TABLE[c].kind === 'lint')
    expect(lintCodes.filter((c) => c !== 'parse-error').sort()).toEqual(
      [...LINT_RULES].sort()
    )
  })

  it('DOCS-TJS.md lists exactly these codes, in this order', () => {
    const docs = readFileSync(
      join(import.meta.dir, '../../DOCS-TJS.md'),
      'utf8'
    )
    const table = docs.slice(docs.indexOf('#### Diagnostic codes'))
    const listed = [
      ...table
        .slice(0, table.indexOf('\n\n', table.indexOf('| code |')))
        .matchAll(/^\| `([a-z-]+)` \|/gm),
    ].map((m) => m[1])
    expect(listed).toEqual(CODES)
  })

  it('tjs-ignore accepts every warning code and nothing else', () => {
    for (const code of CODES) {
      const info = TABLE[code]
      const expected =
        code !== 'tjs-ignore' &&
        info.severity !== 'error' &&
        info.reserved === undefined
      expect([code, SUPPRESSIBLE_CODES.includes(code)]).toEqual([
        code,
        expected,
      ])
    }
  })
})

describe('every code in the table is reached, at the right line', () => {
  for (const code of CODES) {
    const info = TABLE[code]
    if (info.reserved !== undefined) {
      it(`${code} is reserved: ${info.reserved}`, () => {
        expect(CORPUS[code]).toBeUndefined()
      })
      continue
    }
    if (REACHED_ELSEWHERE[code]) continue
    it(code, async () => {
      expect(CORPUS[code], `no corpus entry for ${code}`).toBeDefined()
      const [source, at] = CORPUS[code]!
      const r = await checkSource(source, `/corpus/${code}.tjs`)
      expect(r.diagnostics.map((d) => [d.code, d.line])).toEqual([
        [code, lineOf(source, at)],
      ])
      // and the severity is the table's (the lint rules' strict/note forms are pinned elsewhere)
      expect(r.diagnostics[0].severity).toBe(info.severity)
    })
  }

  it('parse-error: lint() on source that does not parse', () => {
    const [d] = lint('function ( {').diagnostics
    expect(d.rule).toBe('parse-error')
    expect(isDiagnosticCode(d.rule)).toBe(true)
  })

  it('internal-error: the emitter tags it, and the reporter keeps the code', () => {
    const js = readFileSync(
      join(import.meta.dir, '../lang/emitters/js.ts'),
      'utf8'
    )
    expect(js).toContain("{ code: 'internal-error' }")
    const err = Object.assign(new Error('emitted output does not parse'), {
      code: 'internal-error',
    })
    expect(fromError(err)).toMatchObject({
      code: 'internal-error',
      severity: 'error',
      line: 1,
    })
  })

  it('an error with an unknown code is a compile-error, never an untabled code', () => {
    expect(fromError({ code: 'ENOENT', message: 'x' }).code).toBe(
      'compile-error'
    )
  })
})

describe('columns are the user’s, after a rewrite earlier on the same line', () => {
  // The scan-based warnings run on rewritten source: `f(a: 0, b: '')` is longer once its
  // parameters are rewritten, so these were reported tens of columns late.
  const cases: Array<[DiagnosticCode, string, string]> = [
    ['date-call', `return Date(0)`, 'Date('],
    ['new-function', `return new Function('x')`, 'new Function'],
    ['unsafe-deprecated', `return unsafe a`, 'unsafe'],
    ['switch-advisory', `switch (b) { case 'a': return 1 } return 0`, 'switch'],
    ['given-no-arms', `given b { } return 1`, 'given'],
  ]
  for (const [code, body, needle] of cases)
    it(code, async () => {
      const src = `export function f(a: 0, b: '', c: { x: 0 }) { ${body}; return [a, b, c] }\n`
      const r = await checkSource(src, '/columns.tjs')
      const d = r.diagnostics.find((x) => x.code === code)
      expect(d && [d.line, d.column]).toEqual([1, src.indexOf(needle) + 1])
    })
})

describe('every diagnostic the repo’s own .tjs produces has a tabled code and a line', () => {
  const root = join(import.meta.dir, '../..')
  const files = ['examples', 'tjs-src', 'functions/src', 'src/rbac']
    .flatMap((d) => findFiles(join(root, d), (n) => n.endsWith('.tjs')))
    .sort()

  it('found files to check — apparatus', () => {
    expect(files.length).toBeGreaterThan(5)
  })

  it('all of them', async () => {
    const bad: string[] = []
    for (const f of files) {
      const r = await checkFile(f)
      for (const d of r.diagnostics)
        if (!isDiagnosticCode(d.code) || !(d.line >= 1) || !(d.column >= 1))
          bad.push(`${f}: ${JSON.stringify(d)}`)
    }
    expect(bad).toEqual([])
  })
})

describe('tjs() reports its warnings structured, beside the strings', () => {
  it('diagnostics and warnings are the same list', () => {
    const src = `export function f(\n  b: NotAType\n) {\n  return b\n}\nexport const d = () => Date(0)\n`
    const r = tjs(src, { runTests: false })
    expect(r.diagnostics?.map((d) => d.code)).toEqual([
      'date-call',
      'type-unresolved',
    ])
    expect(r.warnings).toEqual(r.diagnostics!.map(diagnosticText))
    expect(r.diagnostics![0].line).toBe(6)
    expect(r.warnings![0]).toMatch(/^Line 6: `Date\(…\)` called/)
  })

  it('a clean file has neither', () => {
    const r = tjs(`export const ok = 1`, { runTests: false })
    expect(r.warnings).toBeUndefined()
    expect(r.diagnostics).toBeUndefined()
  })

  it('a failing signature example names its line in the thrown message (#4605)', () => {
    const src = `// header\n\nexport function add(a: 2, b: 3): 0 {\n  return a + b\n}\n`
    expect(() => tjs(src)).toThrow(
      /signature example is inconsistent \(line 3\)/
    )
  })
})
