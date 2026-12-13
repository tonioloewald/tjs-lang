/**
 * `// tjs-ignore <code>[, <code>…]: <reason>` (#4566, #4585): silence the named warnings on
 * ONE line — the comment's own line when it trails code, else the line directly below it. A
 * block comment works the same way.
 *
 * Any warning code in `DIAGNOSTIC_CODES` may be named: a lint rule, a compiler warning, a test
 * outcome that is a warning. Errors cannot be: a suppression that matches only an error, or
 * names a code that is always an error, is refused and says so.
 *
 * Each way a suppression can go wrong is a counted warning (code `tjs-ignore`) rather than a
 * silent no-op: no reason (it then suppresses nothing), an unknown code, an error, and a STALE
 * suppression that matches no diagnostic. The last is what keeps them from accumulating: code
 * changes, the warning goes away, and an orphaned ignore would otherwise wait to hide the next
 * real one.
 *
 * Comments are found with `scanLiterals`, so `tjs-ignore` inside a string or a template is
 * text. So is one inside a `/# … #/` doc comment, which exists to QUOTE syntax: the `#!` line
 * and the doc comments are blanked HERE (offsets kept), where the text is read, so the three
 * callers cannot read three texts. `tjs check` used to blank them itself and `tjs run` and
 * `tjs emit` did not, so one apostrophe in a doc comment hid the `// tjs-ignore` below it from
 * `run`, which then printed a warning `check` called suppressed (0.14.7 review, M4). Lines are
 * the user's: diagnostics have already been located in the user's source.
 *
 * Shared by `lint()` (which judges only its own rules), `tjs check` (which sees every
 * diagnostic, so it judges every code), and `tjs run` and `tjs emit` (which only leave out
 * what is suppressed). A caller that does not have the complete set for a code must not call a
 * suppression of it stale, so `judges` says which codes it can rule on; a suppression of any
 * other known code is left for the caller that can.
 */
import {
  blankDocComments,
  hashbangOf,
  maskLiterals,
  scanLiterals,
} from '../strip-comments'
import {
  DIAGNOSTIC_CODES,
  SUPPRESSIBLE_CODES,
  isDiagnosticCode,
  type DiagnosticCodeInfo,
} from './diagnostics'
import type { Dialect } from './dialect'

/** What a suppression needs to know about a diagnostic. */
export interface Suppressible {
  code: string
  line?: number
  severity: string
}

/** A bad suppression, at the comment: 1-based line, 0-based column. */
export interface SuppressionProblem {
  message: string
  line: number
  column: number
}

export interface SuppressionResult<D> {
  kept: D[]
  suppressed: Array<{ diagnostic: D; reason: string }>
  problems: SuppressionProblem[]
}

export function applySuppressions<D extends Suppressible>(
  diagnostics: D[],
  source: string,
  judges: (code: string) => boolean = () => true,
  /**
   * `'js'` for a plain JavaScript file, where `/#` does not open a comment and the text is
   * read as it stands. Anything else is read as TJS, which is also what converted TypeScript
   * and the linter's already-blanked text are.
   */
  dialect?: Dialect
): SuppressionResult<D> {
  const suppressed: Array<{ diagnostic: D; reason: string }> = []
  const problems: SuppressionProblem[] = []
  const shebang = hashbangOf(source)
  if (shebang)
    source = ' '.repeat(shebang.length) + source.slice(shebang.length)
  if (dialect !== 'js') source = blankDocComments(source)
  const comments = scanLiterals(source).filter(
    (r) =>
      (r.kind === 'line-comment' || r.kind === 'block-comment') &&
      /^\s*tjs-ignore(\s|$)/.test(source.slice(r.innerStart, r.innerEnd))
  )
  if (!comments.length) return { kept: diagnostics, suppressed, problems }

  const lineStarts = [0]
  for (let i = 0; i < source.length; i++)
    if (source[i] === '\n') lineStarts.push(i + 1)
  const lineOf = (at: number) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= at) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  // Comments and string contents are blank here, so a line with anything left has code on it.
  const masked = maskLiterals(source)
  const hasCode = (line: number) =>
    masked
      .slice(lineStarts[line - 1], lineStarts[line] ?? masked.length)
      .trim() !== ''

  const listed = SUPPRESSIBLE_CODES.join(', ')
  let kept = diagnostics
  for (const c of comments) {
    const body = source
      .slice(c.innerStart, c.innerEnd)
      .trim()
      .slice('tjs-ignore'.length)
      .trim()
    const colon = body.indexOf(':')
    const codes = (colon < 0 ? body : body.slice(0, colon))
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean)
    const reason = colon < 0 ? '' : body.slice(colon + 1).trim()
    const startLine = lineOf(c.start)
    const endLine = lineOf(Math.max(c.start, c.end - 1))
    const target = hasCode(startLine)
      ? startLine
      : hasCode(endLine)
      ? endLine
      : endLine + 1
    const problem = (message: string) =>
      problems.push({
        message,
        line: startLine,
        column: c.start - lineStarts[startLine - 1],
      })

    if (!codes.length) {
      problem(
        `\`tjs-ignore\` names no code. Write \`// tjs-ignore <code>: <why this is fine>\`; the codes are ${listed}.`
      )
      continue
    }
    const unknown = codes.filter((r) => !isDiagnosticCode(r))
    if (unknown.length)
      problem(
        `\`tjs-ignore\` names ${unknown
          .map((r) => `'${r}'`)
          .join(', ')}, which ${
          unknown.length === 1
            ? 'is not a diagnostic code'
            : 'are not diagnostic codes'
        }. The codes are ${listed}. (\`unsafe\` is the spelling for a construct TJS refuses; it is not a suppression.)`
      )
    for (const code of codes) {
      if (!isDiagnosticCode(code) || SUPPRESSIBLE_CODES.includes(code)) continue
      const info: DiagnosticCodeInfo = DIAGNOSTIC_CODES[code]
      problem(
        code === 'tjs-ignore'
          ? '`tjs-ignore tjs-ignore` cannot work: a bad or stale suppression cannot itself be suppressed. Fix or remove it.'
          : info.severity === 'error'
          ? `\`tjs-ignore ${code}\`: \`${code}\` is an error, and errors cannot be suppressed. Fix it.`
          : `\`tjs-ignore ${code}\`: nothing reports \`${code}\` (${info.reserved}). Remove it.`
      )
    }
    const known = codes.filter(
      (r): r is (typeof SUPPRESSIBLE_CODES)[number] =>
        isDiagnosticCode(r) && SUPPRESSIBLE_CODES.includes(r)
    )
    if (!known.length) continue
    if (!reason) {
      problem(
        `\`tjs-ignore ${known.join(
          ', '
        )}\` needs a reason, and suppresses nothing without one: \`// tjs-ignore ${known.join(
          ', '
        )}: <why this is fine>\`.`
      )
      continue
    }
    for (const code of known) {
      if (!judges(code)) continue
      const hits = kept.filter((d) => d.code === code && d.line === target)
      const errors = hits.filter((d) => d.severity === 'error')
      const silenced = hits.filter((d) => d.severity !== 'error')
      if (errors.length)
        problem(
          `\`tjs-ignore ${code}\`: on line ${target} \`${code}\` is an error (\`TjsStrict\` makes it one), and errors cannot be suppressed. Fix it.`
        )
      else if (!silenced.length)
        problem(
          `\`tjs-ignore ${code}\` matches no ${code} diagnostic on line ${target}. Remove it: a suppression that silences nothing is waiting to hide the next real one.`
        )
      for (const d of silenced) suppressed.push({ diagnostic: d, reason })
      kept = kept.filter((d) => !silenced.includes(d))
    }
  }
  return { kept, suppressed, problems }
}
