/**
 * `tjs check --json`: diagnostics a tool can read without parsing prose (#4585).
 *
 * tosijs-native wraps `tjs check` to set aside known false positives, and had to parse the
 * human output. Compiler warnings came in a different shape from lint warnings (no line, no
 * rule), so for a while the wrapper silently dropped them and reported 0 warnings with 2
 * present. Every consumer of diagnostics has that problem: an editor, a CI annotation step, a
 * ratchet, a suppression.
 *
 * The contract pinned here:
 *   - `--json` (or `--format json`) writes JSON Lines to stdout and NOTHING else: one
 *     `{ type: 'diagnostic', … }` per diagnostic, then one `{ type: 'summary', … }`;
 *   - every diagnostic has a file, a 1-based line and column, a severity and a stable code;
 *   - the exit code is the exit code without `--json`, `--max-warnings` included;
 *   - the human output names the code on every line, so a reader can write the
 *     `// tjs-ignore <code>: <reason>` for it, and the suppression works for compiler and test
 *     codes as well as lint rules, never for errors.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pkg from '../../package.json'
import { isDiagnosticCode } from '../lang/diagnostics'

const CLI = join(import.meta.dir, 'tjs.ts')
const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})
const dir = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'tjs-check-json-'))
  roots.push(root)
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true })
    writeFileSync(join(root, name), body)
  }
  return root
}
const file = (name: string, body: string) => join(dir({ [name]: body }), name)
const run = (...args: string[]) => {
  // A timeout, so a run that hangs (a module that holds the event loop open) fails here
  // rather than stalling the suite.
  const p = Bun.spawnSync(['bun', CLI, 'check', ...args], {
    timeout: 30_000,
    killSignal: 'SIGKILL',
  })
  return {
    code: p.exitCode,
    out: p.stdout.toString(),
    err: p.stderr.toString(),
  }
}
/** Every stdout line, parsed. Throws (failing the test) on a line that is not JSON. */
const records = (out: string) =>
  out
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
const json = (...args: string[]) => {
  const r = run(...args, '--json')
  const all = records(r.out)
  return {
    ...r,
    diagnostics: all.filter((x) => x.type === 'diagnostic'),
    summary: all[all.length - 1],
    all,
  }
}

/** Warnings of three producers in one file: compiler, lint, test outcome. */
const MIXED = `export function wide(
  a: 0,
  b: NotAType
) {
  return [a, b]
}

export function pick(k: '') {
  switch (k) {
    case 'a':
      return 1
  }
  return 0
}

export function f() {
  const leftover = 1
  return 2
}

test 'needs the page' {
  expect(document.title).toBe('x')
}
`
const lineOf = (src: string, needle: string) =>
  src.split('\n').findIndex((l) => l.includes(needle)) + 1

describe('tjs check --json writes JSON Lines and nothing else to stdout', () => {
  it('one record per diagnostic, then a summary', () => {
    const r = json(file('mixed.tjs', MIXED))
    expect(r.code).toBe(0)
    expect(r.summary.type).toBe('summary')
    expect(r.all.slice(0, -1).every((x) => x.type === 'diagnostic')).toBe(true)
    const codes = r.diagnostics.map((d) => d.code).sort()
    expect(codes).toEqual([
      'no-unused-vars',
      'switch-advisory',
      'test-could-not-run',
      'type-unresolved',
    ])
  })

  it('every diagnostic has file, 1-based line and column, severity, code and message', () => {
    const f = file('mixed.tjs', MIXED)
    const r = json(f)
    for (const d of r.diagnostics) {
      expect(d.file).toBe(f)
      expect(Number.isInteger(d.line) && d.line >= 1).toBe(true)
      expect(Number.isInteger(d.column) && d.column >= 1).toBe(true)
      expect(['error', 'warning', 'note']).toContain(d.severity)
      expect(isDiagnosticCode(d.code)).toBe(true)
      expect(typeof d.message).toBe('string')
    }
  })

  it("every line is the user's line, including a compiler warning", () => {
    const r = json(file('mixed.tjs', MIXED))
    const at = (code: string) => r.diagnostics.find((d) => d.code === code)
    expect(at('type-unresolved').line).toBe(lineOf(MIXED, 'b: NotAType'))
    expect(at('switch-advisory').line).toBe(lineOf(MIXED, 'switch (k)'))
    expect(at('no-unused-vars').line).toBe(lineOf(MIXED, 'const leftover'))
    expect(at('test-could-not-run').line).toBe(
      lineOf(MIXED, "test 'needs the page'")
    )
  })

  it('columns are 1-based and exact where the anchor is', () => {
    const r = json(file('mixed.tjs', MIXED))
    const at = (code: string) => r.diagnostics.find((d) => d.code === code)
    // `  const leftover` — the name starts in column 9.
    expect(at('no-unused-vars').column).toBe(9)
    // `  switch (k) {` — the keyword starts in column 3.
    expect(at('switch-advisory').column).toBe(3)
  })

  it('a remedy travels separately from the message', () => {
    const r = json(file('mixed.tjs', MIXED))
    const sw = r.diagnostics.find((d) => d.code === 'switch-advisory')
    expect(sw.message).not.toContain('\n')
    expect(sw.remedy).toContain('given k {')
  })

  it('the summary: files, counts by severity and by code, suppressions, version', () => {
    const root = dir({ 'a.tjs': MIXED, 'b.tjs': 'export const ok = 1\n' })
    const r = json(root)
    expect(r.summary).toEqual({
      type: 'summary',
      files: 2,
      compiled: 0,
      counts: {
        bySeverity: { error: 0, warning: 4, note: 0 },
        byCode: {
          'no-unused-vars': 1,
          'switch-advisory': 1,
          'test-could-not-run': 1,
          'type-unresolved': 1,
        },
      },
      suppressed: [],
      tjsVersion: pkg.version,
    })
  })

  it('narration goes to stderr, not stdout', () => {
    const r = json(file('mixed.tjs', MIXED), '--verbose')
    expect(r.out).not.toContain('✓')
    expect(r.err).toContain('✓')
  })

  it('--format json is the same thing', () => {
    const f = file('mixed.tjs', MIXED)
    const a = run(f, '--json')
    const b = run(f, '--format', 'json')
    expect(b.out).toBe(a.out)
    expect(b.code).toBe(a.code)
  })

  it('--format with anything else is a usage error', () => {
    const r = run(file('mixed.tjs', MIXED), '--format', 'xml')
    expect(r.code).toBe(2)
    expect(r.err).toContain('json')
  })
})

/**
 * Output from the CHECKED code goes to stderr under `--json` (0.14.1 review M3).
 *
 * `check` executes the module to run its examples and tests, and loads the modules it imports to
 * do that. Their `console.log` landed among the records, so the guide's own `main.tjs` printed
 * `calculate(3, 4) = 14` before the summary and every per-line `JSON.parse` consumer threw on it.
 * Nothing here logged, so the contract above passed without testing it.
 *
 * The output is kept, on stderr: someone debugging a test wants to see it.
 */
describe('tjs check --json: the checked code cannot write to stdout', () => {
  // `double` has a signature example, so the module is executed (and its imports loaded).
  const SIG = `export function double(n: 2): 4 { return n * 2 }\n`
  const cases: Array<[string, Record<string, string>, string[]]> = [
    [
      'console.log at top level',
      { 'main.tjs': `${SIG}console.log('LOG top level')\n` },
      ['LOG top level'],
    ],
    [
      'console.log in a test block',
      {
        'main.tjs': `${SIG}test 'logs' {\n  console.log('LOG sync test')\n  expect(double(1)).toBe(2)\n}\n`,
      },
      ['LOG sync test'],
    ],
    [
      'console.log in an async test block',
      {
        'main.tjs': `${SIG}test 'logs later' {\n  await Promise.resolve()\n  console.log('LOG async test')\n  expect(double(1)).toBe(2)\n}\n`,
      },
      ['LOG async test'],
    ],
    [
      'console.log in an imported .tjs module',
      {
        'lib.tjs': `console.log('LOG imported tjs')\nexport function inc(n: 0): 1 { return n + 1 }\n`,
        'main.tjs': `import { inc } from './lib.tjs'\nexport function two(n: 0): 2 { return inc(inc(n)) }\n`,
      },
      ['LOG imported tjs'],
    ],
    [
      'console.log and process.stdout.write in an imported .js module',
      {
        'lib.js': `console.log('LOG imported js')\nprocess.stdout.write('WRITE imported js\\n')\nexport function inc(n) { return n + 1 }\n`,
        'main.tjs': `import { inc } from './lib.js'\nexport function two(n: 0): 2 { return inc(inc(n)) }\n`,
      },
      ['LOG imported js', 'WRITE imported js'],
    ],
    [
      'every console method that writes to stdout',
      {
        'main.tjs': `${SIG}console.info('INFO')\nconsole.debug('DEBUG')\nconsole.dir({ k: 'DIR' })\nconsole.table([{ k: 'TABLE' }])\nconsole.group('GROUP')\nconsole.groupEnd()\nconsole.count('COUNT')\nconsole.trace('TRACE')\n`,
      },
      ['INFO', 'DEBUG', 'DIR', 'TABLE', 'GROUP', 'COUNT', 'TRACE'],
    ],
    [
      'a timer an imported module started, firing while a test awaits',
      {
        'lib.js': `setTimeout(() => console.log('LOG from a timer'), 0)\nexport const one = 1\n`,
        'main.tjs': `import { one } from './lib.js'\n${SIG}test 'waits' {\n  await new Promise((r) => setTimeout(r, 30))\n  expect(one).toBe(1)\n}\n`,
      },
      ['LOG from a timer'],
    ],
    [
      'a test that fails after logging',
      {
        'main.tjs': `${SIG}test 'fails' {\n  console.log('LOG before failing')\n  expect(1).toBe(2)\n}\n`,
      },
      ['LOG before failing'],
    ],
  ]
  for (const [label, files, said] of cases)
    it(label, () => {
      const root = dir(files)
      const r = run(join(root, 'main.tjs'), '--json')
      expect(r.code, r.err).not.toBeNull()
      // Every stdout line is a record; `records` throws on one that is not JSON.
      const all = records(r.out)
      expect(all[all.length - 1].type).toBe('summary')
      for (const s of said) {
        expect(r.out).not.toContain(s)
        expect(r.err, `"${s}" was dropped, not moved to stderr`).toContain(s)
      }
    })

  it('without --json the output stays on stdout, where it always was', () => {
    const root = dir({ 'main.tjs': `${SIG}console.log('LOG top level')\n` })
    const r = run(join(root, 'main.tjs'))
    expect(r.out).toContain('LOG top level')
  })

  it("the guide's example project (guides/running-tjs.md) is JSON Lines", () => {
    const root = dir({
      'mymath.tjs': `export function add(a: 0, b: 0): 0 {
  return a + b
}

export function multiply(a: 0, b: 0): 0 {
  return a * b
}

test 'add and multiply' {
  expect(add(2, 3)).toBe(5)
  expect(multiply(2, 3)).toBe(6)
}
`,
      'main.tjs': `import { add, multiply } from './mymath.tjs'

function calculate(x: 0, y: 0): 0 {
  return multiply(add(x, y), 2)
}

console.log('calculate(3, 4) =', calculate(3, 4))
console.log(add(1.5, 2).message)
`,
    })
    const r = run(join(root, 'main.tjs'), '--json')
    expect(r.code, r.err).toBe(0)
    expect(() => records(r.out)).not.toThrow()
    expect(r.err).toContain('calculate(3, 4) = 14')
  })
})

describe('the exit code does not depend on --json', () => {
  const cases: Array<[string, string, string[]]> = [
    ['clean', 'export function ok(n: 0): 0 { return n * 2 }\n', []],
    ['warning, no gate', MIXED, []],
    ['warning, --max-warnings 0', MIXED, ['--max-warnings', '0']],
    ['warning, under the gate', MIXED, ['--max-warnings', '9']],
    ['syntax error', 'function ( {\n', []],
    ['failing test', `test 'x' {\n  expect(1).toBe(2)\n}\n`, []],
    ['refused construct', 'function f() {\n  var x = 1\n  return x\n}\n', []],
  ]
  for (const [label, body, flags] of cases)
    it(label, () => {
      const f = file('x.tjs', body)
      const human = run(f, ...flags)
      const machine = run(f, ...flags, '--json')
      expect(machine.code).toBe(human.code)
      // and stdout is still pure JSON when the check fails
      expect(() => records(machine.out)).not.toThrow()
    })
})

describe('errors are diagnostics too, with codes and lines', () => {
  it('a syntax error', () => {
    const r = json(file('bad.tjs', 'export const a = 1\nfunction ( {\n'))
    expect(r.code).toBe(1)
    const [d] = r.diagnostics
    expect(d).toMatchObject({
      severity: 'error',
      code: 'syntax-error',
      line: 2,
    })
    expect(d.message).not.toMatch(/ at .*:\d+:\d+$/)
  })

  it('a file that does not compile does not call its suppressions stale', () => {
    // Nothing after the transpile ran, so the warning a suppression names may simply be hidden.
    const r = json(
      file(
        'bad.tjs',
        'export const a = 1 // tjs-ignore no-unused-vars: not reached\nfunction ( {\n'
      )
    )
    expect(r.diagnostics.map((d) => d.code)).toEqual(['syntax-error'])
  })

  it('a refused construct names its rule', () => {
    const r = json(
      file('var.tjs', 'function f() {\n  var x = 1\n  return x\n}\n')
    )
    expect(r.diagnostics[0]).toMatchObject({
      severity: 'error',
      code: 'var',
      line: 2,
    })
  })

  it('a failing signature example reports the signature line (#4605)', () => {
    const src = `// header\n\nexport function add(\n  a: 2,\n  b: 3\n): 0 {\n  return a + b\n}\n`
    const f = file('sig.tjs', src)
    const r = json(f)
    expect(r.code).toBe(1)
    expect(r.diagnostics).toHaveLength(1)
    expect(r.diagnostics[0]).toMatchObject({
      severity: 'error',
      code: 'signature-example-failed',
      line: lineOf(src, 'export function add'),
    })
    expect(r.diagnostics[0].message).toContain("Expected 0 at 'add', got 5")
    // and the human output says the line too
    expect(run(f).err).toContain(`line ${lineOf(src, 'export function add')}:`)
  })

  it('a failing test block', () => {
    const src = `export const one = 1\n\ntest 'one is two' {\n  expect(one).toBe(2)\n}\n`
    const r = json(file('t.tjs', src))
    expect(r.diagnostics[0]).toMatchObject({
      severity: 'error',
      code: 'test-failed',
      line: 3,
    })
  })
})

describe('the human output names the code on every line', () => {
  it('warnings', () => {
    const r = run(file('mixed.tjs', MIXED))
    const warnings = r.err.split('\n').filter((l) => l.startsWith('⚠'))
    expect(warnings).toHaveLength(4)
    for (const w of warnings) expect(w).toMatch(/\(([a-z-]+)\)$/)
    for (const w of warnings) expect(w).toMatch(/: line \d+: /)
  })

  it('errors', () => {
    const r = run(
      file('var.tjs', 'function f() {\n  var x = 1\n  return x\n}\n')
    )
    expect(r.err).toMatch(/line 2: .*\(var\)/)
  })
})

describe('tjs-ignore accepts every warning code, never an error', () => {
  const ignore = (body: string) => {
    const r = json(file('i.tjs', body), '--max-warnings', '0')
    return { ...r, codes: r.diagnostics.map((d) => d.code) }
  }

  it('a compiler warning (switch-advisory)', () => {
    const r = ignore(`export function pick(k: '') {
  // tjs-ignore switch-advisory: mirrors the C original line for line
  switch (k) {
    case 'a':
      return 1
  }
  return 0
}
`)
    expect(r.codes).toEqual([])
    expect(r.code).toBe(0)
    expect(r.summary.suppressed).toEqual([
      {
        file: expect.stringContaining('i.tjs'),
        line: 3,
        code: 'switch-advisory',
        reason: 'mirrors the C original line for line',
      },
    ])
  })

  it('a compiler warning on a parameter line (type-unresolved), trailing', () => {
    const r = ignore(`export function wide(
  a: 0,
  b: NotAType // tjs-ignore type-unresolved: an opaque handle from the host
) {
  return [a, b]
}
`)
    expect(r.codes).toEqual([])
    expect(r.code).toBe(0)
  })

  it('a test outcome that is a warning (test-could-not-run)', () => {
    const r = ignore(`// tjs-ignore test-could-not-run: runs in the browser lane
test 'needs the page' {
  expect(document.title).toBe('x')
}
`)
    expect(r.codes).toEqual([])
  })

  it('a tjs-ignore quoted in a doc comment is documentation, not a suppression', () => {
    const r = ignore(`/#
  Silence it like this:
    // tjs-ignore switch-advisory: why
#/
export const ok = 1
`)
    expect(r.codes).toEqual([])
    expect(r.code).toBe(0)
  })

  it('a stale compiler suppression is a counted warning', () => {
    const r = ignore(
      `export const ok = 1 // tjs-ignore switch-advisory: there is no switch\n`
    )
    expect(r.codes).toEqual(['tjs-ignore'])
    expect(r.code).toBe(1)
  })

  it('an error cannot be suppressed: the error stays and the attempt is reported', () => {
    const r = ignore(`// tjs-ignore test-failed: known broken
test 'x' {
  expect(1).toBe(2)
}
`)
    expect(r.codes.sort()).toEqual(['test-failed', 'tjs-ignore'])
    expect(r.code).toBe(1)
    const msg = r.diagnostics.find((d) => d.code === 'tjs-ignore').message
    expect(msg).toContain('cannot be suppressed')
  })

  it('a lint rule that TjsStrict makes an error cannot be suppressed either', () => {
    const r = ignore(`TjsStrict
function connect(url: '', opts = { retries: 3 }) { return url + opts.retries }
connect('x', { retryz: 9 }) // tjs-ignore dict-default-excess-key: testing
`)
    expect(r.codes.sort()).toEqual(['dict-default-excess-key', 'tjs-ignore'])
    expect(r.code).toBe(1)
  })
})

describe('tjs emit prints warnings the way check does', () => {
  const emit = (f: string) => {
    const p = Bun.spawnSync(['bun', CLI, 'emit', f])
    return { code: p.exitCode, err: p.stderr.toString() }
  }

  it('with the line and the code', () => {
    const r = emit(
      file('e.tjs', `export function f(\n  b: NotAType\n) {\n  return b\n}\n`)
    )
    expect(r.err).toMatch(
      /⚠ .*e\.tjs: line 2: 'b: NotAType' .*\(type-unresolved\)/
    )
  })

  it('and not one its tjs-ignore silences', () => {
    const r = emit(
      file(
        'e.tjs',
        `export function f(\n  b: NotAType // tjs-ignore type-unresolved: a host handle\n) {\n  return b\n}\n`
      )
    )
    expect(r.code).toBe(0)
    expect(r.err).not.toContain('type-unresolved')
  })
})
