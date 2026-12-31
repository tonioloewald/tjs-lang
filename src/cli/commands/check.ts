/**
 * tjs check - Parse and type check a TJS file
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { findFiles } from '../walk'
import {
  checkFile,
  hasErrors,
  warningCount,
  type CheckDiagnostic,
  type FileReport,
} from '../check-report'
import {
  DIAGNOSTIC_CODES,
  type DiagnosticSeverity,
} from '../../lang/diagnostics'
import { isCompiledOutput } from '../../lang/rt-namespace'
import { TJS_VERSION } from '../../lang/runtime'
import { divertStdoutToStderr } from '../divert-output'
import { print, printError } from '../print'

/**
 * Source files under `dir`.
 *
 * `check` was the only command that could not take a directory — and the `--max-warnings`
 * error text it prints tells you to run exactly that (`tjs check src/ --max-warnings 0`),
 * which failed with a raw `EISDIR: illegal operation on a directory, read`. A tool whose
 * own diagnostic recommends an invocation it rejects sends the reader looking for their
 * own mistake.
 *
 * `.tjs` and plain JS only — NOT `.ts`. The first version of this collected `.ts` too, so
 * `tjs check src/cli` reported **15 of this project's own files as broken**: `export
 * interface` is not TJS, and a `#!` shebang came back as `Unexpected character '!'`. That
 * is the exact invocation the `--max-warnings` text recommends, so following the
 * diagnostic produced a wall of false failures.
 */
function findSourceFiles(dir: string): string[] {
  return findFiles(dir, (name) => /\.(tjs|js|mjs|cjs)$/.test(name))
}

export interface CheckOptions {
  maxWarnings?: number
  verbose?: boolean
  /**
   * `--json` / `--format json` (#4585): JSON Lines on stdout, one record per diagnostic and
   * a summary record last; narration moves to stderr. The exit code is unchanged.
   */
  json?: boolean
}

export async function check(
  paths: readonly string[],
  options: CheckOptions = {}
): Promise<void> {
  // EVERY path, as one report (#4620). Only the first used to be read, so tooling that passed
  // its staged files to `tjs check --json` checked one and reported the rest as clean.
  //
  // Paths are expanded and validated before anything runs: a missing path, or a directory with
  // nothing to check, is a mistake in the invocation, reported for every path at once.
  const files: string[] = []
  const seen = new Set<string>()
  let invalid = false
  let compiled = 0
  for (const path of paths) {
    if (!existsSync(path)) {
      printError(`No such file or directory: ${path}`)
      invalid = true
      continue
    }
    let found = [path]
    if (statSync(path).isDirectory()) {
      found = findSourceFiles(path)
      if (found.length > 0) {
        // A build that writes its `.js` beside its `.tjs`: those aren't sources (#4623). One that is
        // NAMED is still read, and told what it is.
        const sources = found.filter(
          (f) =>
            f.endsWith('.tjs') || !isCompiledOutput(readFileSync(f, 'utf8'))
        )
        if (sources.length === 0) {
          // The build's folder by mistake, or one whose sources have moved: nothing was checked, as in an empty one.
          printError(
            `Nothing to check in ${path}: all it has is JavaScript that tjs compiled. Name the folder its sources are in.`
          )
          invalid = true
          continue
        }
        compiled += found.length - sources.length
        found = sources
      } else {
        // Name the extensions, and point at `convert` when the directory is TypeScript.
        // "No source files found" on a directory full of `.ts` is technically true and
        // completely unhelpful — it reads like the path is wrong.
        const hasTS = findFiles(path, (n) => /\.tsx?$/.test(n)).length > 0
        printError(
          `No .tjs/.js/.mjs/.cjs files found in ${path}` +
            (hasTS
              ? `\nIt contains TypeScript. \`tjs check\` does not parse .ts — convert it first: tjs convert ${path}`
              : '')
        )
        invalid = true
        continue
      }
    }
    // A file named twice (directly, and through its directory) is checked, and counted
    // against the warning budget, once.
    for (const f of found) {
      const key = resolve(f)
      if (seen.has(key)) continue
      seen.add(key)
      files.push(f)
    }
  }
  if (invalid) process.exit(1)
  if (compiled)
    printError(
      `(${compiled} ${
        compiled === 1 ? 'file is' : 'files are'
      } JavaScript that tjs compiled, and not checked)`
    )

  // Signature narration is OFF over a directory, or several paths, unless asked for. `check
  // tjs-src` (two files) printed 59 lines, 56 of them signatures — and this is the command CI,
  // agents and pre-commit hooks run, where the answer is "did anything fail?" and every extra
  // line is something to scroll past. `--verbose` restores it; a single file ALWAYS narrates,
  // because there the signatures ARE the output you came for. (`--max-warnings` used to turn
  // the single-file narration off, silently: a flag about warning budgets controlling
  // verbosity. It does not.)
  const narrate =
    options.verbose === true ||
    (paths.length === 1 && !statSync(paths[0]).isDirectory())

  // The warning BUDGET is for the whole run, not per file — otherwise `--max-warnings 0`
  // over a directory means something different from what it says.
  const reports: FileReport[] = []
  // Under `--json`, stdout holds records and nothing else, so for the whole run (the modules,
  // their imports and their tests execute inside it, and a timer one of them started may fire at
  // any point) whatever the checked code prints goes to stderr. The records are written past
  // the diversion.
  const diversion = options.json ? divertStdoutToStderr() : null
  try {
    for (const f of files) {
      const r = await checkFile(f)
      reports.push(r)
      if (diversion) writeJson(r, narrate, diversion.writeLine)
      else writeHuman(r, narrate)
    }
    if (diversion) writeJsonSummary(reports, compiled, diversion.writeLine)
  } finally {
    diversion?.restore()
  }
  reportSuppressed(reports)

  // The exit code is SET, not exited with: the CLI exits once stdout has flushed (`exitWhenFlushed`),
  // so a large `--json` run that fails is not cut off mid-record.
  if (reports.some(hasErrors)) {
    process.exitCode = 1
    return
  }
  enforceMaxWarnings(
    reports.reduce((n, r) => n + warningCount(r), 0),
    options.maxWarnings
  )
}

/** `⚠`/`✗` lines carry the code in parentheses, so a reader can write the `tjs-ignore`. */
function humanLine(d: CheckDiagnostic): string[] {
  const [first, ...rest] = d.message.split('\n')
  return [
    `line ${d.line}: ${first} (${d.code})`,
    ...rest,
    ...(d.remedy ? d.remedy.split('\n') : []),
  ]
}

/**
 * The human rendering, to stderr except the `✓` narration (which is stdout, as it always was):
 * warnings first, each `⚠ file: line N: message (code)`, then for a failing file `✗ file` and
 * its errors. Notes are advice and are not printed here; `--json` carries them.
 */
function writeHuman(r: FileReport, narrate: boolean): void {
  for (const d of r.diagnostics.filter((d) => d.severity === 'warning')) {
    // Multi-line remedies are already formatted; continuation lines are indented so a
    // warning reads as one block rather than as several unrelated messages.
    const [first, ...rest] = humanLine(d)
    printError(`⚠ ${r.file}: ${first}`)
    for (const line of rest) printError(`  ${line}`)
  }
  const errors = r.diagnostics.filter((d) => d.severity === 'error')
  if (errors.length) {
    printError(`✗ ${r.file}`)
    for (const d of errors) {
      const [first, ...rest] = humanLine(d)
      printError(`  ${first}`)
      for (const line of rest) printError(`    ${line}`)
    }
    if (r.context) {
      printError()
      printError(r.context)
      printError()
    }
    return
  }
  print(`✓ ${r.file}`)
  if (narrate) for (const s of r.signatures) print(`  ${s}`)
}

/**
 * One JSON object per line (JSON Lines), so a consumer can act on each file's diagnostics as
 * they arrive and a truncated run still yields every complete record. Narration goes to
 * stderr, and so does whatever the checked code prints (`divertStdoutToStderr`): stdout holds
 * nothing but records, written through `out`, past the diversion.
 */
function writeJson(
  r: FileReport,
  narrate: boolean,
  out: (line: string) => void
): void {
  for (const d of r.diagnostics) {
    const { file, line, column, endLine, endColumn, severity, code } = d
    out(
      JSON.stringify({
        type: 'diagnostic',
        file,
        line,
        column,
        ...(endLine ? { endLine } : {}),
        ...(endColumn ? { endColumn } : {}),
        severity,
        code,
        message: d.message,
        ...(d.remedy ? { remedy: d.remedy } : {}),
      })
    )
  }
  printError(`${hasErrors(r) ? '✗' : '✓'} ${r.file}`)
  if (narrate && !hasErrors(r))
    for (const s of r.signatures) printError(`  ${s}`)
}

function writeJsonSummary(
  reports: FileReport[],
  compiled: number,
  out: (line: string) => void
): void {
  const bySeverity: Record<DiagnosticSeverity, number> = {
    error: 0,
    warning: 0,
    note: 0,
  }
  const byCode: Record<string, number> = {}
  for (const r of reports)
    for (const d of r.diagnostics) {
      bySeverity[d.severity]++
      byCode[d.code] = (byCode[d.code] ?? 0) + 1
    }
  out(
    JSON.stringify({
      type: 'summary',
      files: reports.length,
      // JavaScript that tjs compiled, found in a directory and not checked
      compiled,
      counts: {
        bySeverity,
        // Table order, so the summary reads the same way every run.
        byCode: Object.fromEntries(
          Object.keys(DIAGNOSTIC_CODES)
            .filter((c) => byCode[c])
            .map((c) => [c, byCode[c]])
        ),
      },
      suppressed: reports.flatMap((r) =>
        r.suppressed.map(({ file, line, code, reason }) => ({
          file,
          line,
          code,
          reason,
        }))
      ),
      tjsVersion: TJS_VERSION,
    })
  )
}

/**
 * Suppressed warnings leave the `--max-warnings` count but not the output (#4566): one line
 * per run says how many, by code, so a growing pile of `tjs-ignore` stays visible. An
 * `info`/`note` is neither printed nor counted, so silencing one is not worth a mention here.
 */
function reportSuppressed(reports: FileReport[]): void {
  const byCode = new Map<string, number>()
  for (const r of reports)
    for (const s of r.suppressed)
      if (s.severity === 'warning')
        byCode.set(s.code, (byCode.get(s.code) ?? 0) + 1)
  const total = [...byCode.values()].reduce((a, b) => a + b, 0)
  if (!total) return
  const codes = [...byCode].map(([code, n]) => `${code} ×${n}`).join(', ')
  printError(
    `${total} warning${
      total === 1 ? '' : 's'
    } suppressed by tjs-ignore (${codes})`
  )
}

/**
 * Apply `--max-warnings N`: exit non-zero when the count exceeds the budget.
 *
 * Lets CI fail on degradation without making every warning fatal — the same shape as
 * eslint's flag, and the reason a project can adopt the checks incrementally.
 */
function enforceMaxWarnings(count: number, max: number | undefined): void {
  if (max === undefined || count <= max) return
  printError(
    `\n✗ ${count} warning${
      count === 1 ? '' : 's'
    } exceeds --max-warnings ${max}`
  )
  process.exitCode = 1
}
