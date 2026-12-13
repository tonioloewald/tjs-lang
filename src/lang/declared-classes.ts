/**
 * ONE definition of "a class declared in this source" and "a `new` on one of them".
 *
 * `new X` on a locally-declared class is an error in TJS (a class is CALLED, so the two
 * forms return the same object), and two independent implementations of that idea shipped
 * in the same release:
 *
 *   - `from-ts.ts:dropRedundantNew` REWRITES `new X(` -> `X(` — and required the paren.
 *   - `parser-transforms.ts:validateNoNew` REJECTS `new X` — and did not.
 *
 * So they disagreed on the paren-less form, and the disagreement was reachable through the
 * shipped CLI in two commands:
 *
 *     tjs convert pt.ts --emit-tjs    # leaves `const p = new Point;` verbatim
 *     tjs check pt.tjs                # exit 1: "`new Point()` is not allowed in TJS"
 *
 * The converter emitting source our own checker rejects is the worst possible failure for
 * a migration on-ramp: the user did what the tool said and the tool then blamed them.
 *
 * Two rules cannot agree by being written carefully twice. They agree by being one rule.
 */
import { blankDocComments, maskLiterals } from '../strip-comments'

/**
 * The view both functions below scan when they are handed a file's text: literals and
 * comments blank, and `/# … #/` doc comments too (offsets kept). `graduate` hands over a raw
 * file, and a doc comment is prose there: one apostrophe in it hid every `class` up to the
 * next, so its `new` survived and the graduated file was refused, and a `class Ghost` it
 * quoted was a declaration, so `new Ghost()` was rewritten inside the comment (0.14.7 review,
 * M4).
 */
const maskedView = (source: string) => maskLiterals(blankDocComments(source))

/**
 * Names declared `class X` in this source, scanned over a masked view so a `class Foo` in
 * a string or a comment is not one.
 *
 * Capitalised names only, matching both original implementations — a deliberate narrowing,
 * since the rule exists for classes TJS made callable and a lowercase `class x` is
 * vanishingly rare in the TypeScript this converts.
 */
export function declaredClassNames(source: string, masked?: string): string[] {
  const view = masked ?? maskedView(source)
  return [
    ...new Set(
      [...view.matchAll(/\bclass\s+([A-Z][A-Za-z0-9_$]*)/g)].map((m) => m[1])
    ),
  ]
}

/**
 * One alternation matching `new X` for any of `names`, with or without an argument list.
 *
 * Group 1 is the class name; group 2 is the opening paren when the call form was written.
 * A paren-less `new X` is a zero-argument construction, so it rewrites to `X()` — that is
 * the case the rewriter silently skipped.
 *
 * Built as ONE regex rather than one per name because the previous rewriter re-masked the
 * entire output once per class: quadratic in class count, and measured at 264ms of a 305ms
 * `fromTS` call for a 160-class file (87%). This runs in the browser playground.
 *
 * Names are sorted longest-first so the alternation cannot settle on a shorter prefix
 * (`Point` where `PointList` was written) before the trailing boundary is tested.
 */
export function newExpressionPattern(names: string[]): RegExp {
  const alt = [...names]
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  return new RegExp(`(?<![A-Za-z0-9_$.])\\bnew\\s+(${alt})\\b(\\s*\\()?`, 'g')
}

/**
 * Does this `new X` match actually construct `X`?
 *
 * THE predicate, shared with `validateNoNew`. It was written twice and the copies
 * disagreed with each other AND with themselves, which cost two separate bugs:
 *
 *   - The rewriter tested `code[after] === '.'` — no whitespace allowed — so
 *     `new Shape\n  .Circle(2)` was rewritten to `Shape()\n  .Circle(2)`, changing what
 *     the program means. It also missed `[`, so `new Reg[key]()` became `Reg()[key]()`.
 *   - The checker's reporter used `(?!\s*\.)` — whitespace allowed — which disagreed with
 *     its own hit filter, so `rejectAll` matched nothing and ONE decoy `new X\n .Y()`
 *     silenced the rule for an entire file.
 *
 * Whitespace and comments are skipped over the MASKED view, where a comment is already
 * blanked, so a block comment sitting between `new Shape` and `.Circle()` reads the same as
 * the plain whitespace form.
 */
export function constructsDeclaredClass(
  masked: string,
  matchEnd: number,
  hadParen: boolean
): boolean {
  if (hadParen) return true
  let i = matchEnd
  while (i < masked.length && /\s/.test(masked[i])) i++
  // `.` = member access, `[` = computed member. Either way the thing being constructed is
  // the member, not the name we matched.
  return masked[i] !== '.' && masked[i] !== '['
}

/**
 * Drop `new` from every construction of a class declared in THIS module.
 *
 * A TJS class is CALLED — `Point(1)` does exactly what `new Point(1)` does and returns the
 * same object — so the keyword is redundant and is removed rather than rejected. Only
 * locally declared names are touched: `new Map()` is somebody else's constructor and must
 * survive untouched.
 *
 * Whether a given `new X` is a construction at all is `constructsDeclaredClass`'s
 * question, shared with the checker so the two cannot disagree. `new Point.Inner()`
 * constructs a DIFFERENT thing (a member of `Point`), so it is left alone: erring toward
 * leaving code untouched is right for a rewriter, and the checker still has its say.
 *
 * `new X(…)` -> `X(…)`; a paren-less `new X` -> `X()`.
 */
export function dropRedundantNew(code: string): string {
  const masked = maskedView(code)
  const names = declaredClassNames(code, masked)
  if (!names.length) return code

  const re = newExpressionPattern(names)
  let out = ''
  let last = 0
  for (const m of masked.matchAll(re)) {
    const at = m.index!
    const after = at + m[0].length
    if (!constructsDeclaredClass(masked, after, !!m[2])) continue
    out += code.slice(last, at) + (m[2] ? `${m[1]}(` : `${m[1]}()`)
    last = after
  }
  return out + code.slice(last)
}
