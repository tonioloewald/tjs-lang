/**
 * Surfacing transpile warnings in the CLI.
 *
 * The release's flagship diagnostic — "this annotation degraded to `any`, here is how to
 * get the safety back" — was invisible in `tjs check`, the command CI and coding agents
 * actually run. `check` printed `✓ file` and `f(user: any) -> void` with no hint that a
 * type had been dropped, while `tjs run` on the identical file printed the full remedy.
 * `tjs emit` was silent too, and `tjs convert` only showed them behind `--verbose`.
 * `git log v0.12.0..HEAD -- src/cli/` was EMPTY: the CLI was never taught about warnings.
 *
 * That directly undercuts this release's own measured finding — that a shown remedy gets
 * repaired ~80% of the time while a bare diagnostic gets repaired 0% — because the remedy
 * was not being shown at the moment it matters.
 *
 * Warnings go to STDERR so `tjs emit file.tjs > out.js` still produces clean output.
 */

import type { Diagnostic } from '../lang/diagnostics'
import { applySuppressions } from '../lang/tjs-ignore'
import { dialectForSource } from '../lang/dialect'
import { printError } from './print'

/**
 * Print transpile warnings to stderr. Returns how many were printed.
 *
 * Pass the result's `diagnostics` where there are any: each prints as `tjs check` prints it,
 * `line N: message (code)` (#4585). Plain strings (the converter's) print as they are. With
 * the `source`, a warning its `// tjs-ignore` silences is not printed; judging a BAD
 * suppression (no reason, stale) is `tjs check`'s job, since only it sees every diagnostic.
 *
 * The comments are read as `tjs check` reads them: by the same function, told the same
 * dialect, worked out from the same file name and text.
 */
export function reportWarnings(
  file: string,
  warnings: ReadonlyArray<string | Diagnostic> | undefined,
  source?: string
): number {
  if (!warnings?.length) return 0
  if (source !== undefined) {
    const structured = warnings.filter(
      (w): w is Diagnostic => typeof w !== 'string'
    )
    const { kept } = applySuppressions(
      structured,
      source,
      undefined,
      dialectForSource(file, source)
    )
    warnings = warnings.filter((w) => typeof w === 'string' || kept.includes(w))
  }
  for (const w of warnings) {
    const text =
      typeof w === 'string'
        ? w
        : `${w.line ? `line ${w.line}: ` : ''}${w.message} (${w.code})${
            w.remedy ? `\n${w.remedy}` : ''
          }`
    // Multi-line remedies are already formatted; indent continuation lines so a
    // warning reads as one block rather than as several unrelated messages.
    const [first, ...rest] = text.split('\n')
    printError(`⚠ ${file}: ${first}`)
    for (const line of rest) printError(`  ${line}`)
  }
  return warnings.length
}
