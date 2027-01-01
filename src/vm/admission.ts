/**
 * Where a limit the host set, and the length of what a caller sent, are checked before any work is done
 * that grows with them: {@link sourceBytesOver} for source, {@link budgetOption} for any other limit.
 * What a run is limited by is checked by tosijs-vm.
 */

/**
 * Default source cap for every entry that transpiles caller-supplied text: 8KB.
 *
 * This cap IS the bound on pre-budget parse work for untrusted AJS, and says so. Nine
 * release-review rounds (0.14.0 final re-reviews 1-9) each found another shape the
 * preprocessor or acorn handles super-linearly — nested destructuring (19s at 60KB), a
 * `function` head followed by whitespace (2.9s: regex backtracking), brace nesting in acorn,
 * uncharged regex scans. Patching them one at a time did not converge, and a work meter
 * cannot see regex-engine or acorn work. A quadratic cost shrinks with the SQUARE of the
 * cap: at 8KB the worst shape known is ~455ms, densely nested destructuring (at 64KB it was ~19s), and one nobody has found
 * yet shrinks the same way. The largest AJS example in this repo is ~1.1KB; stored agents and
 * RBAC rules are far smaller than 8KB. Raise it per call (`maxSourceBytes`) for trusted
 * source. The structural fix — a single-pass AJS parser whose complexity is provable, and
 * optionally a worker with a hard wall clock — is tracked in TODO.md. (Tonio, 2026-09-26.)
 */
export const DEFAULT_MAX_SOURCE_BYTES = 8 * 1024

const isBudget = (v: unknown): v is number =>
  typeof v === 'number' && !Number.isNaN(v) && v >= 0

/**
 * How many bytes `code` has, if that is over `max` — else null. Length FIRST: a string with
 * more UTF-16 units than `max` has at least that many UTF-8 bytes, so a huge one is refused
 * without being encoded (encoding it is itself work proportional to the caller's input).
 */
export function sourceBytesOver(code: string, max: number): number | null {
  // The cap is VALIDATED HERE, in the funnel, not at each caller. `x > NaN` is never true, so
  // a NaN cap admitted everything — fixed once in Eval's local check, then reintroduced by the
  // next caller written (`transpile`'s opt-in cap, re-review 11). A caller cannot skip a check
  // that lives in the only measure there is.
  if (!isBudget(max))
    throw new Error(
      `Invalid maxSourceBytes: ${describe(
        max
      )} — it must be a non-negative number (0 or Infinity disables the cap)`
    )
  // 0 disables, everywhere (Eval documented it; vm.run read 0 as "refuse all" — re-review 5).
  if (max === Infinity || max === 0) return null
  if (code.length > max) return code.length
  const bytes = new TextEncoder().encode(code).length
  return bytes > max ? bytes : null
}

/**
 * A budget option's value: the fallback when ABSENT, the value when it is a non-negative
 * number, and a thrown error otherwise. THE way to read a budget-shaped option outside a
 * run (what `vm.run` is given, tosijs-vm checks).
 *
 * Every budget is compared against a counter, and every comparison with `NaN` is false — so
 * a `NaN` budget is not a small or large budget, it is NO budget: `--fuel < 0` never trips,
 * `bytes > NaN` never refuses. The 0.14.0 cycle blocked on that shape three times running
 * (`Eval`'s cap, `transpile`'s cap, the predicate compiler's fuel), each time one directory
 * over from the last fix. `src/budget-funnel.test.ts` now PARSES the source and fails on any
 * budget-named option read that does not reach a funnel, so the next site is found by a test
 * rather than by a review.
 *
 * `null` is refused: only an absent option takes the default. `Infinity` is legal — a ceiling
 * of Infinity is an explicit "no limit", not an accident.
 */
export function budgetOption(
  name: string,
  value: unknown,
  fallback: number
): number {
  if (value === undefined) return fallback
  if (!isBudget(value))
    throw new Error(
      `Invalid ${name}: ${describe(value)} — it must be a non-negative number`
    )
  return value
}

function describe(v: unknown): string {
  // JSON renders NaN and ±Infinity as `null`, which named the wrong value in every refusal.
  if (typeof v === 'number') return String(v)
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}
