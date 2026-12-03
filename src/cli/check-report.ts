/**
 * What `tjs check` found in one file, as data (#4585).
 *
 * The check used to print as it went, in three shapes (lint warnings, compiler warnings, test
 * outcomes), so the only machine-readable form of its findings was its prose. This module
 * gathers every finding as a `CheckDiagnostic` (file, the user's 1-based line and column,
 * severity, a stable code from `src/lang/diagnostics.ts`), applies `// tjs-ignore` over all
 * of them at once, and leaves printing to the renderers in `commands/check.ts`: the human one
 * and `--json`. One gathering, two renderings, so the two cannot disagree about what was found.
 */
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { tjs, dialectForSource } from '../lang'
import { lint } from '../lang/linter'
import { preprocess } from '../lang/parser'
import { moduleLoaderFor } from '../lang/module-loader'
import {
  DIAGNOSTIC_CODES,
  isDiagnosticCode,
  type Diagnostic,
  type DiagnosticCode,
  type DiagnosticSeverity,
} from '../lang/diagnostics'
import { applySuppressions } from '../lang/tjs-ignore'
import { blankDocComments, hashbangOf } from '../strip-comments'
import { tallyTestResults, type TestResultLike } from './test-report'
import { needsAsyncRun, runTestsAsync } from './async-tests'

/** One finding, located. `line` and `column` are 1-based, in the file as written. */
export interface CheckDiagnostic {
  file: string
  line: number
  column: number
  endLine?: number
  endColumn?: number
  severity: DiagnosticSeverity
  code: DiagnosticCode
  message: string
  remedy?: string
}

/** A finding a `// tjs-ignore` silenced, and the reason it gave. */
export interface CheckSuppression {
  file: string
  line: number
  code: DiagnosticCode
  reason: string
  severity: DiagnosticSeverity
}

export interface FileReport {
  file: string
  /** Every finding not suppressed, in line order. */
  diagnostics: CheckDiagnostic[]
  suppressed: CheckSuppression[]
  /** `name(params) -> returns` for each function: the narration a single file prints. */
  signatures: string[]
  /** A syntax error's source excerpt with a caret, for the human renderer. */
  context?: string
}

/** Does the report fail the check? */
export const hasErrors = (r: FileReport) =>
  r.diagnostics.some((d) => d.severity === 'error')

/** Counted against `--max-warnings`. Notes are advice and never count. */
export const warningCount = (r: FileReport) =>
  r.diagnostics.filter((d) => d.severity === 'warning').length

/** Check the file at `file`. */
export async function checkFile(file: string): Promise<FileReport> {
  // The `#!` line is handled in `preprocess`, where every command reaches it.
  return checkSource(readFileSync(file, 'utf-8'), file)
}

/** Check `source` as the contents of `file` (whose path resolves its imports). */
export async function checkSource(
  source: string,
  file: string
): Promise<FileReport> {
  const filename = basename(file)
  const dialect = dialectForSource(file, source)
  const found: Array<Omit<CheckDiagnostic, 'file'>> = []
  let signatures: string[] = []
  // `tjs-ignore` comments are read with the hashbang blanked and, in .tjs, the doc comments
  // too (offsets kept), as the linter reads them: a doc comment exists to QUOTE syntax, a
  // `// tjs-ignore` example included, and `/# … #/` is not a comment to the scanner.
  const shebang = hashbangOf(source)
  const unbanged = shebang
    ? ' '.repeat(shebang.length) + source.slice(shebang.length)
    : source
  const commentSource =
    dialect === 'tjs' ? blankDocComments(unbanged) : unbanged
  const report = (complete = true): FileReport =>
    finish(file, commentSource, found, signatures, complete)

  let result: ReturnType<typeof tjs>
  // `.js`/`.mjs` ⇒ plain-JS semantics preserved; `.tjs` ⇒ native modes.
  const moduleLoader = moduleLoaderFor(file, source, filename)
  try {
    // `report`: a failing test comes back as a result to locate and classify, rather than as
    // one thrown message (which is how a failing signature example lost its line, #4605).
    result = tjs(source, {
      filename,
      dialect,
      moduleLoader,
      runTests: 'report',
    })
  } catch (error: any) {
    found.push(fromError(error))
    const context =
      error?.code === 'syntax-error' && error.formatWithContext
        ? error.formatWithContext(2)
        : undefined
    // Nothing after the transpile ran (no lint, no tests), so a suppression that matches
    // nothing is not stale: it may name a warning the error hid.
    return { ...report(false), context }
  }

  for (const d of result.diagnostics ?? []) found.push(located(d))

  // Tests. An INCONCLUSIVE one could not run here (an async signature example, or a test that
  // names something only the page or the host provides, such as `document`, or a typo: at build
  // time they look alike); it is a counted warning, never a failure (#4120). A module the
  // synchronous build-time run could not execute (an `await`) runs the way the page runs it
  // (#3828); a test that FAILS there fails the check.
  let testResults: TestResultLike[] = result.testResults ?? []
  if (needsAsyncRun(testResults)) {
    const lines = new Map<string, number>()
    for (const r of testResults) {
      const at = r.line ?? r.subjectLine
      if (at && r.description && !lines.has(r.description))
        lines.set(r.description, at)
    }
    const rerun = await runTestsAsync(result, { filename, moduleLoader })
    // The async runner does not know lines; the build-time run did, per test. (When the module
    // cannot execute that way either, the runner returns ONE result for the whole module,
    // which is reported once, at the top of the file.)
    if (rerun)
      testResults = rerun.map((r) =>
        r.line || !r.description || !lines.has(r.description)
          ? r
          : { ...r, line: lines.get(r.description) }
      )
  }
  const tally = tallyTestResults(testResults)
  for (const r of tally.failed) found.push(testOutcome(r, 'failed'))
  for (const r of tally.inconclusive) found.push(testOutcome(r, 'inconclusive'))

  // The linter runs on native .tjs files; plain .js keeps JavaScript's rules. Under
  // `TjsStrict` safe-assign and excess dictionary keys are ERRORS. Its `tjs-ignore`
  // handling is off here: suppressions are applied below, over every finding at once.
  if (dialect === 'tjs') {
    const linted = lint(source, {
      filename: file,
      strict: !!preprocess(source, { dangerouslySkipTests: true }).tjsModes
        ?.tjsStrict,
      suppress: false,
    })
    for (const d of linted.diagnostics) {
      if (!isDiagnosticCode(d.rule))
        throw new Error(
          `tjs internal error: lint rule '${d.rule}' has no entry in DIAGNOSTIC_CODES`
        )
      found.push({
        code: d.rule,
        severity: d.severity === 'info' ? 'note' : d.severity,
        line: d.line ?? 1,
        column: (d.column ?? 0) + 1,
        message: d.message,
      })
    }
  }

  signatures = Object.entries(result.types ?? {}).map(([fnName, fn]) => {
    const params = Object.entries(fn.params || {})
      .map(([name, info]: [string, any]) => {
        const opt = info.required ? '' : '?'
        const type = info.type?.kind || 'any'
        return `${name}${opt}: ${type}`
      })
      .join(', ')
    return `${fnName}(${params}) -> ${fn.returns?.kind || 'void'}`
  })
  return report()
}

/**
 * Suppressions applied over everything found, then sorted. A finding with no line (a whole-file
 * one: an internal error) is placed at line 1, column 1, the top of the file. `complete` says
 * every producer ran; when one did not, no suppression can be judged stale.
 */
function finish(
  file: string,
  source: string,
  found: Array<Omit<CheckDiagnostic, 'file'>>,
  signatures: string[],
  complete: boolean
): FileReport {
  const { kept, suppressed, problems } = applySuppressions(
    found,
    source,
    () => complete
  )
  const diagnostics: CheckDiagnostic[] = [
    ...kept.map((d) => ({ file, ...d })),
    ...problems.map(
      (p): CheckDiagnostic => ({
        file,
        line: p.line,
        column: p.column + 1,
        severity: 'warning',
        code: 'tjs-ignore',
        message: p.message,
      })
    ),
  ].sort((a, b) => a.line - b.line || a.column - b.column)
  return {
    file,
    diagnostics,
    suppressed: suppressed.map(({ diagnostic, reason }) => ({
      file,
      line: diagnostic.line,
      code: diagnostic.code,
      reason,
      severity: diagnostic.severity,
    })),
    signatures,
  }
}

/** A compiler diagnostic with its location filled in. */
function located(d: Diagnostic): Omit<CheckDiagnostic, 'file'> {
  return {
    code: d.code,
    severity: d.severity,
    line: d.line ?? 1,
    column: d.column ?? 1,
    ...(d.endLine ? { endLine: d.endLine } : {}),
    ...(d.endColumn ? { endColumn: d.endColumn } : {}),
    message: d.message,
    ...(d.remedy ? { remedy: d.remedy } : {}),
  }
}

/**
 * A thrown transpile error as a diagnostic. A site that names its rule sets `code` on the
 * error (`var`, `date-object`, …); the parser's own failure is `syntax-error`; any other
 * refusal is `compile-error`.
 */
export function fromError(error: any): Omit<CheckDiagnostic, 'file'> {
  const code: DiagnosticCode =
    typeof error?.code === 'string' && isDiagnosticCode(error.code)
      ? error.code
      : 'compile-error'
  // Only a TJS error's `line`/`column` are the user's (`bareMessage` marks one): Bun puts
  // `line` and `column` on EVERY Error, naming where in the compiler it was constructed.
  const loc =
    typeof error?.bareMessage === 'string'
      ? { line: error.line, column: error.column }
      : error?.loc
  return {
    code,
    severity: 'error',
    line: typeof loc?.line === 'number' ? loc.line : 1,
    column: typeof loc?.column === 'number' ? loc.column + 1 : 1,
    message: String(error?.bareMessage ?? error?.message ?? error),
  }
}

/** A test result that did not pass, as a diagnostic at the test's (or signature's) line. */
function testOutcome(
  r: TestResultLike,
  outcome: 'failed' | 'inconclusive'
): Omit<CheckDiagnostic, 'file'> {
  const signature = !!r.isSignatureTest
  const code: DiagnosticCode = signature
    ? outcome === 'failed'
      ? 'signature-example-failed'
      : 'signature-example-inconclusive'
    : outcome === 'failed'
    ? 'test-failed'
    : 'test-could-not-run'
  // The async runner's one result for a module that could not execute at all: its error
  // already says so ("Module could not be executed for testing: …").
  if (r.description === 'module' && !r.line && !r.subjectLine && r.error)
    return {
      code,
      severity: DIAGNOSTIC_CODES[code].severity,
      line: 1,
      column: 1,
      message: `${r.error}, so its tests could not run`,
    }
  const subject = signature
    ? `The signature example of ${String(r.description ?? '').replace(
        / signature example$/,
        ''
      )}`
    : `Test '${r.description ?? ''}'`
  const why = r.error ?? (outcome === 'failed' ? 'failed' : 'inconclusive')
  return {
    code,
    severity: DIAGNOSTIC_CODES[code].severity,
    // The test's own line; for a module that could not execute, the line of the example or
    // test that could not run (`subjectLine`), which is what a `tjs-ignore` names.
    line: r.line ?? r.subjectLine ?? 1,
    column: 1,
    message: `${subject} ${
      outcome === 'failed' ? 'failed' : 'could not run'
    }: ${why}`,
  }
}
