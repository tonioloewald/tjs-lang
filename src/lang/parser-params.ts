/**
 * Parser parameter and annotation processing
 *
 * Handles the unified paren expression transformer that converts TJS syntax
 * (colon defaults, return type annotations, safe/unsafe markers) into valid JS.
 */

import { SyntaxError } from './types'
import { parseExpressionAt } from 'acorn'
import { orInType, orInTypeMessage } from './type-or'
import type {
  TokenizerState,
  StructuralContext,
  ContextFrame,
} from './parser-types'
import { locAt } from './parser-transforms'
import { ternaryColons } from './expression-context'
import {
  isRegexStart,
  findRegexEnd,
  type RegexScanMemo,
  isEscapedAt,
  maskLiterals,
  scanLiterals,
  splitTopLevel,
  splitTopLevelTrimmed,
  blankKeepingNewlines,
  countNewlines,
  keepLineCount,
} from '../strip-comments'
import {
  isTypeNameAnnotation,
  typeArgumentSource,
  typeNameExample,
} from './inference'

/**
 * Marks the type annotation of a TypeScript-style destructured parameter,
 * `({ w, h }: Shape)`, kept as a comment after the pattern so the emitter can check the
 * argument against `Shape` (#3434). Read and removed by the JS emitter.
 */
export const DESTRUCTURED_SHAPE_MARK = '__tjs_shape:'

/**
 * An annotation as it rides in a marker comment (`markerText`), and as the emitter reads it
 * back (`fromMarkerText`).
 *
 * A comment ends at the first `*\/`, and an annotation can hold one. The common case is not
 * exotic: a function example with a typed parameter, `say: (message: '') => {}`, has ALREADY
 * been rewritten to `(message = '' <required marker>) => {}` by the time the parameter that
 * holds it is read, and the required marker is a comment. A string or a regex example can
 * hold one too. Such an annotation used to be DROPPED, with no diagnostic, so
 * `({ say }: { say: (message: '') => {} })` checked nothing (#5184).
 *
 * Reversible, and the identity on text with neither a `%` nor a `*\/`, which is nearly all of it.
 */
export const markerText = (annotation: string): string =>
  annotation.replace(/%/g, '%25').replace(/\*\//g, '*%2F')
export const fromMarkerText = (text: string): string =>
  text.replace(/%(25|2F)/g, (_all, code) => (code === '25' ? '%' : '/'))

/**
 * Marks the TYPE of `name: Type = default` (#3596), kept as a comment between the name and
 * its default so the emitter checks the parameter against Type. Read and removed by the JS
 * emitter.
 */
export const TYPED_DEFAULT_MARK = '__tjs_type:'

/**
 * Marks the TYPE of a rest parameter, `...xs: [0]`, kept as a comment between the `...` and
 * the name so the emitter checks what the parameter collects against it. Read and removed by
 * the JS emitter, from the parameter's own node.
 *
 * JavaScript allows no default on a rest parameter, so the annotation cannot become one, as an
 * ordinary parameter's does. It used to be dropped here and searched for again by the emitter,
 * in the ORIGINAL source, by the parameter's NAME and up to the first `)` (0.14.7 review, M5).
 * So an annotation holding a `)` (a function element, `[(m: '') => 0]`) was lost, and every
 * `...args` in a file was given the first `...args` annotation in it, another function's
 * included. A marker is positional: each parameter carries its own.
 *
 * It sits INSIDE the rest element (after the `...`) rather than after the name. After the
 * name it is the enclosing function's own text, and the emitter's expression rewrite leaves a
 * node alone when a deletion touches its own text: an arrow that is itself a condition
 * (`!((...xs: [0]) => …)`) then came out differently from the same arrow unannotated.
 */
export const REST_TYPE_MARK = '__tjs_rest:'

/**
 * The offset of a default's `=` at the top level of `text` (a type annotation followed by
 * `= value`), or -1. Not `==`, `===`, `=>`, `<=`, `>=` or `!=`; literal-blind via masking.
 */
export function topLevelDefaultEquals(text: string): number {
  const m = maskLiterals(text)
  let depth = 0
  for (let i = 0; i < m.length; i++) {
    const c = m[i]
    if (c === '{' || c === '[' || c === '(' || c === '<') depth++
    else if (
      c === '}' ||
      c === ']' ||
      c === ')' ||
      (c === '>' && m[i - 1] !== '=')
    )
      depth--
    else if (
      c === '=' &&
      depth === 0 &&
      m[i + 1] !== '=' &&
      m[i + 1] !== '>' &&
      !'=!<>'.includes(m[i - 1] ?? '')
    )
      return i
  }
  return -1
}

/**
 * Markers the parser writes INTO the rewritten parameter, between the `=` and the value.
 *
 * Two facts live only in the parser: that `n = number` came from `n?: number` (a dangling
 * annotation, not a default) and that `x = 2` came from `x: 2` (required, not defaulted).
 * The AST cannot carry them — `n?: MyThing` and `x = someVar` produce byte-identical trees.
 *
 * They were carried in module-wide SETS, first keyed by bare name and then by name plus
 * value text. Both collide, and the second collides on ordinary code: any two parameters in
 * a module sharing a name and a literal (`0`, `1`, `''`, `[]`) are indistinguishable, so
 *
 *     function scale(factor: 1) {…}
 *     function grow(factor = 1) { return factor + 1 }   // grow() -> MonadicError, not 2
 *
 * silently lost a legitimate JavaScript default — a `PRINCIPLES.md` TJS ⊇ JS violation with
 * a green suite, because the test that was meant to catch it only ever paired values that
 * DIFFER.
 *
 * A marker cannot collide, because it is not a key: each occurrence carries its own answer,
 * positionally, and travels with the parameter through every later rewrite. It is a block
 * comment, so acorn ignores it and inference still reads the value it precedes.
 *
 * The emitter deletes the whole `= value` span for both marked cases, so markers do not
 * reach the output; `stripParamMarkers` is the belt-and-braces sweep for any that survive a
 * path that does not delete.
 */
export const PARAM_REQUIRED_MARKER = '/*!tjs-req*/'
export const PARAM_TYPENAME_MARKER = '/*!tjs-opt*/'
/** Shared by both markers — lets the walk `indexOf` between candidates. */
const MARKER_PREFIX = '/*!tjs-'

/**
 * Keywords after which an identifier-then-paren is a CALL, never a declaration.
 *
 * Each introduces an expression, so `<kw> name(` cannot be a method head. `new` is the one
 * that reaches a class body in practice (a field initializer is the only expression that
 * appears there directly); the others are here so the guard is a rule rather than a patch.
 */
const EXPRESSION_PREFIX_KEYWORDS = new Set([
  // `default`, `else`, `do`, `try` and `case` are here for the CALL-ARGS guard rather than
  // the method-head one: `export default (x: 0) => x` is an arrow whose `(` follows a
  // keyword, and reading that keyword's last character as a callee is what broke it.
  'default',
  'else',
  'do',
  'try',
  'new',
  'return',
  'typeof',
  'await',
  'yield',
  'void',
  'delete',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
])

/** Remove markers from a fragment being read mid-transform (see `parseParamList`). */
export function stripParamMarkers(code: string): string {
  return code
    .split(PARAM_REQUIRED_MARKER)
    .join('')
    .split(PARAM_TYPENAME_MARKER)
    .join('')
}

/**
 * Strip every marker from the finished source, recording WHERE each one pointed.
 *
 * Run once, after all transforms. The marker is a carrier, not a payload: leaving it in
 * the emitted source means every pass that reads parameter text has to know about it, and
 * they do not — `typeSignatureForDefault` read the marker followed by `0` as `any`, so all
 * polymorphic variants looked identical and legal overloads were rejected; the wasm
 * capture scanner picked the marker up as an identifier. That is an unbounded set of
 * consumers to teach.
 *
 * Converting to OFFSETS at the end gives both halves: the transforms get a carrier that
 * cannot collide (unlike a name- or value-keyed set), and everything downstream — acorn,
 * the wasm scanner, polymorphic detection, the emitted output — sees source that never
 * contained a marker. The offsets are computed against the CLEANED string, so they are
 * exactly the `end` acorn will report for the value each marker followed.
 *
 * The marker trails its value rather than preceding it, because the passes that run
 * BETWEEN emission and extraction match FORWARD from the `=`: the wasm capture scanner
 * reads `xs = new Float32Array(0)` to recover a typed-array annotation, and a comment
 * wedged after the `=` defeated it.
 */
export function extractParamMarkers(src: string): {
  source: string
  required: Set<number>
  typeName: Set<number>
} {
  const required = new Set<number>()
  const typeName = new Set<number>()
  if (
    !src.includes(PARAM_REQUIRED_MARKER) &&
    !src.includes(PARAM_TYPENAME_MARKER)
  ) {
    return { source: src, required, typeName }
  }
  // Marker text inside a STRING is data, not a marker.
  //
  // This walked raw text, so `return 'x/*!tjs-req*/y'` came out as `'xy'` — the emitted
  // program silently returned a different value than the source says. The markers are
  // ours and are only ever emitted into parameter lists, so anything that looks like one
  // inside a literal was written by the user and must survive untouched.
  //
  // Same family as the `const!` rewrite that edited string contents, and the reason the
  // shared scanner exists: `scanLiterals` is memoized, so the guard costs a lookup.
  //
  // Both the guard and the walk are O(n + regions), not O(n × regions):
  //
  //   - `i` only ever moves FORWARD, so the region lookup is a cursor over the ascending
  //     region list, not a `.some()` over all of them at every position. The `.some()`
  //     version cost 152ms on a 174KB file and quadrupled with every doubling of input —
  //     a transpiler pass that gets slower per byte the bigger your file is.
  //   - Both markers share the `/*!tjs-` prefix, so `indexOf` jumps between candidates and
  //     the text in between is copied by `slice` rather than one character at a time.
  const regions = scanLiterals(src).filter(
    (r) => r.kind === 'string' || r.kind === 'template' || r.kind === 'regex'
  )
  let ri = 0
  const literalAt = (pos: number) => {
    while (ri < regions.length && regions[ri].innerEnd <= pos) ri++
    return ri < regions.length && pos >= regions[ri].innerStart
  }

  // The output accumulates as CHUNKS with a running length, never as one growing string.
  //
  // `out += …` builds a rope, which is cheap — but `out.endsWith(' ')` and `out.length`
  // at every marker force it flat, so the cost is the length of everything written so far,
  // once per marker. That is a second, subtler quadratic hiding behind the first: with the
  // per-position region scan removed, a 622KB file still took 34ms and still grew ~3.5×
  // per doubling. A chunk list plus a counter makes each marker O(1).
  const chunks: string[] = []
  let outLen = 0
  const emit = (s: string) => {
    if (!s) return
    chunks.push(s)
    outLen += s.length
  }

  let i = 0
  for (;;) {
    const at = src.indexOf(MARKER_PREFIX, i)
    if (at < 0) {
      emit(src.slice(i))
      break
    }
    const isReq = src.startsWith(PARAM_REQUIRED_MARKER, at)
    const isOpt = !isReq && src.startsWith(PARAM_TYPENAME_MARKER, at)
    if ((!isReq && !isOpt) || literalAt(at)) {
      // Not one of ours, or user text that merely looks like one — copy it through.
      emit(src.slice(i, at + MARKER_PREFIX.length))
      i = at + MARKER_PREFIX.length
      continue
    }
    emit(src.slice(i, at))
    // Drop the single space emitted before the marker, so the value's END lands exactly
    // at the offset recorded here.
    const last = chunks[chunks.length - 1]
    if (last && last.endsWith(' ')) {
      chunks[chunks.length - 1] = last.slice(0, -1)
      outLen--
    }
    ;(isReq ? required : typeName).add(outLen)
    i = at + (isReq ? PARAM_REQUIRED_MARKER : PARAM_TYPENAME_MARKER).length
  }
  return { source: chunks.join(''), required, typeName }
}

/** Keywords after which `/` opens a regex rather than dividing (the transform's own rule). */
const REGEX_KEYWORDS_BEFORE = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'instanceof',
  'new',
  'delete',
  'void',
])

/**
 * A WORK budget for the parameter transform: characters visited, across every scan it makes,
 * shared by every recursion level. Exceeding it refuses the source.
 *
 * Why a meter and not another fix. The 0.14.0 release reviews blocked five times running on
 * this transform (re-reviews 4-8), each time on a different hand-written scan that a hostile
 * shape could drive to EOF from every candidate: look-backs over blanked comments, unmatched
 * parens, the method-head regex, `trimEnd()` per `/`, class heritage, ternary colons, return
 * types. Each was fixed at its cause, and the next was found. Hunting scans one at a time is
 * the losing game; the VM's own answer to the same problem is FUEL, which meters work instead
 * of predicting its shape. This is that, for the transform: a super-linear pass anywhere in it
 * is refused at a cost of `WORK_PER_CHAR × n` rather than trusted to be linear. Real code
 * uses a small multiple of its length (measured across the compat corpus and this repo).
 *
 * AJS only (untrusted source); the TJS compiler passes none. The structural fix — a real
 * parser, one pass, no rescans — is tracked in TODO.md.
 */
export interface TransformWork {
  used: number
  limit: number
}

/** Linear work allowed per character, on top of the n²/4 allowance, and a floor. */
export const WORK_PER_CHAR = 64
export const WORK_FLOOR = 200_000

export function transformWorkFor(source: string): TransformWork {
  // Up to QUADRATIC work is allowed (n²/4): the source cap (8KB by default) is what bounds
  // quadratic cost, and a tighter linear limit refused VALID AJS — a return type holding a
  // few hundred regex literals, or deep grouping parens (re-review 9). The budget's job is
  // the catastrophic case: anything worse than quadratic is refused at a bounded cost.
  const n = source.length
  return {
    used: 0,
    limit: n * WORK_PER_CHAR + Math.floor((n * n) / 4) + WORK_FLOOR,
  }
}

function charge(
  work: TransformWork | undefined,
  n: number,
  source: string
): void {
  if (!work) return
  if ((work.used += n) > work.limit)
    throw new SyntaxError(
      `Source is too complex to transpile within its work budget ` +
        `(${WORK_PER_CHAR}× its length). The parser refuses it rather than run super-linear ` +
        `work before any fuel applies.`,
      locAt(source, 0),
      source
    )
}

/**
 * Deepest parenthesis nesting the parameter transform accepts on the AJS path (untrusted code).
 *
 * The transform RECURSES on each non-arrow paren group's content, so N nested groups are N
 * levels, each re-scanning what is inside it — quadratic. 64KB of `(` took ~44s before fuel
 * could apply (0.14.0 final re-review 4, B-2).
 *
 * The bound is enforced BY THE RECURSION ITSELF (`parenDepth`, checked on entry to
 * `transformParenExpressions`), never by a separate pre-scan. The first version counted
 * parens over `maskLiterals` — a different lexical view — and the two disagreed: the masker
 * blanks a template `${…}` and reads `/` after `}` as a regex, while the transform recurses
 * into the one and divides by the other, so 20,000 nested parens inside `${…}` went uncounted
 * and cost ~45s (re-review 5, B-1). A guard must see exactly what the work it bounds sees.
 *
 * AJS only. The TJS compiler takes the author's own source and must accept all of JavaScript
 * (JS ⊆ TJS, PRINCIPLES.md); AJS may be stricter than TJS, never looser. Measured 2026-09-26:
 * the deepest nesting across 3,372 real code files (this repo and the compat corpus) is 19.
 */
export const MAX_PAREN_DEPTH = 64

export function transformParenExpressions(
  source: string,
  ctx: {
    originalSource: string
    requiredParams: Set<string>
    /**
     * Optional params whose annotation was a bare TYPE NAME (`n?: number`), not an
     * example value (`n?: 0`).
     *
     * The rewrite below has to emit `n = number` so acorn can parse it and inference can
     * read the type off the identifier — but that default is a DANGLING REFERENCE at run
     * time. The emitter deletes it, and needs this set to know which defaults are
     * annotations rather than genuine JS defaults: `n?: MyThing` and `x = someVar` produce
     * byte-identical AST, and only the parser knows which is which.
     */
    typeNameOptionals: Set<string>
    /**
     * Types declared in this module (`Type X {…}`), so an annotation like `Box<int>` can
     * be recognised as an APPLICATION of one rather than a comparison.
     */
    declaredTypes?: Set<string>
    /**
     * Hoisted `const __ta_… = Box(…)` declarations produced by type arguments. The caller
     * prepends them, so an applied type is constructed ONCE per module instead of on
     * every call — and so the annotation itself stays a bare identifier, which is the
     * shape the emitter's declared-type path already handles.
     */
    hoistedTypeArgs?: HoistedTypeArg[]
    unsafeFunctions: Set<string>
    safeFunctions: Set<string>
    /** Refuse nesting deeper than this (AJS: MAX_PAREN_DEPTH; TJS: none). */
    maxParenDepth?: number
    /** @internal How many recursion levels deep this call is. */
    parenDepth?: number
    /** Work budget shared by the whole transform (AJS). See TransformWork. */
    work?: TransformWork
    /**
     * Refuse `name: Type = default` (AJS). The branch below writes the type into a marker
     * only the JS emitter reads, so on the AJS path the type was silently DROPPED.
     */
    refuseTypedDefaults?: boolean
    /**
     * Refuse a type annotation on a destructured parameter, `({ a }: { a: 0 })` (AJS). Its
     * type rides in the same kind of marker, which only the JS emitter reads, so on the AJS
     * path `a` was `any`: a declared input contract that checked nothing (0.15).
     */
    refuseShapeAnnotations?: boolean
    /**
     * Refuse a type annotation on a rest parameter, `...xs: [0]` (AJS). Its type rides in a
     * marker (`REST_TYPE_MARK`) only the JS emitter reads, and AJS has no rest parameters:
     * the AST emitter refuses the agent's own and binds none in a callback or a helper, where
     * `(...xs: [0]) => 1` was accepted with the annotation dropped (0.14.7 review, M5).
     */
    refuseRestAnnotations?: boolean
    /**
     * Refuse TJS's safety markers (AJS, #2262): `!`/`?` on a parameter list and `:!`/`:?` on a
     * return. They switch TJS validation off or on; the AST emitter has nothing to switch, so
     * on the AJS path they were accepted and DISCARDED, and `function main(!apiKey: '')` got
     * the opposite of what the marker documents, with no diagnostic.
     */
    refuseSafetyMarkers?: boolean
    /**
     * The source is JavaScript or converted TypeScript (`dialect: 'js'`, the `fromTS`
     * annotation, `TjsCompat`), so a destructured member whose value is a nested PATTERN
     * (`{ b: [c] }`, `{ b: { c } = {} }`) is JavaScript's nested destructuring and is left as
     * written (#4741). Without it the colon shorthand rewrote `b: [c]` to the default
     * `b = [c]`, and the function threw `c is not defined`. Native `.tjs` reads the value as
     * the member's EXAMPLE (#3432), where `[Item]` can name a declared Type; AJS does not pass
     * it, so there the construct is refused as before.
     */
    jsPatterns?: boolean
    /**
     * Receives each member `jsPatterns` left as a nested pattern (`b: [c]`). `graduate()`
     * reads it: removing a converted file's annotation turns each one into an example, so it
     * refuses instead (0.14.3 review, M2). A collector on the `jsPatterns` branch, which AJS
     * never takes; it changes no output.
     */
    nestedPatterns?: string[]
  }
): {
  source: string
  returnType?: string
  returnSafety?: 'safe' | 'unsafe'
  returnTypes?: Record<string, string>
} {
  const refuseMarker = (marker: string, at: number): void => {
    if (!ctx.refuseSafetyMarkers) return
    throw new SyntaxError(
      `AJS has no safety marker \`${marker}\`: in TJS it switches validation off or on, and ` +
        `an agent's inputs are always checked against its signature. Remove it.`,
      locAt(source, at),
      ctx.originalSource ?? source
    )
  }
  // The bound lives HERE, in the recursion it bounds — see MAX_PAREN_DEPTH.
  const parenDepth = ctx.parenDepth ?? 0
  if (parenDepth > (ctx.maxParenDepth ?? Infinity))
    throw new SyntaxError(
      `Parentheses nest more than ${ctx.maxParenDepth} deep. That is refused before ` +
        `parsing, which is super-linear in nesting depth.`,
      locAt(ctx.originalSource, 0),
      ctx.originalSource
    )
  let result = ''
  let i = 0
  /** Paren partners proven so far in THIS source (see extractBalancedContent). */
  const parenMemo = new Map<number, number>()
  /** Regex-scan failures proven in THIS source (see findRegexEnd). */
  const regexMemo: RegexScanMemo = {}
  /** Ternary-alternative colons of THIS source, computed on first need (see ternaryColons). */
  let ternary: Set<number> | undefined
  /** Class-heritage outcomes (the body's `{` index, or -1) proven so far. */
  const classBodyMemo = new Map<number, number>()
  /** Class-heritage bracket partners (close index, or -1), in THAT scan's own view. */
  const classBracketMemo = new Map<number, number>()
  let firstReturnType: string | undefined
  let firstReturnSafety: 'safe' | 'unsafe' | undefined
  /** Each NAMED function's return annotation. The first one is not the AJS entry (#3834). */
  const returnTypes: Record<string, string> = Object.create(null)

  // State machine for tokenizing
  let state: TokenizerState = 'normal'
  // Stack for template string interpolation depth (each entry is brace depth within that interpolation)
  const templateStack: number[] = []

  // Structural context tracking - know if we're in a class body, function body, etc.
  const contextStack: ContextFrame[] = [{ type: 'top-level', braceDepth: 0 }]
  let braceDepth = 0

  // Helper to get current structural context (reserved for future use)
  const _currentContext = (): StructuralContext =>
    contextStack[contextStack.length - 1]?.type || 'top-level'

  // Helper to check if we're directly in a class body (not nested in a function/block inside it)
  const isInClassBody = (): boolean => {
    const frame = contextStack[contextStack.length - 1]
    return frame?.type === 'class-body' && braceDepth === frame.braceDepth + 1
  }

  const work = ctx.work
  while (i < source.length) {
    charge(work, 1, ctx.originalSource)
    const char = source[i]
    const nextChar = source[i + 1]

    // Handle state transitions based on current state
    switch (state) {
      case 'single-string':
        result += char
        if (char === '\\' && i + 1 < source.length) {
          result += nextChar
          i += 2
          continue
        }
        if (char === "'") {
          state = 'normal'
        }
        i++
        continue

      case 'double-string':
        result += char
        if (char === '\\' && i + 1 < source.length) {
          result += nextChar
          i += 2
          continue
        }
        if (char === '"') {
          state = 'normal'
        }
        i++
        continue

      case 'template-string':
        result += char
        if (char === '\\' && i + 1 < source.length) {
          result += nextChar
          i += 2
          continue
        }
        if (char === '$' && nextChar === '{') {
          // Enter template expression
          result += nextChar
          i += 2
          templateStack.push(1) // Start with brace depth 1
          state = 'normal' // Back to normal parsing inside ${}
          continue
        }
        if (char === '`') {
          state = 'normal'
        }
        i++
        continue

      case 'line-comment':
        result += char
        if (char === '\n') {
          state = 'normal'
        }
        i++
        continue

      case 'block-comment':
        result += char
        if (char === '*' && nextChar === '/') {
          result += nextChar
          i += 2
          state = 'normal'
          continue
        }
        i++
        continue

      case 'regex':
        result += char
        if (char === '\\' && i + 1 < source.length) {
          result += nextChar
          i += 2
          continue
        }
        if (char === '[') {
          // Character class - read until ]
          i++
          while (i < source.length && source[i] !== ']') {
            result += source[i]
            if (source[i] === '\\' && i + 1 < source.length) {
              result += source[i + 1]
              i += 2
            } else {
              i++
            }
          }
          if (i < source.length) {
            result += source[i]
            i++
          }
          continue
        }
        if (char === '/') {
          // End of regex, consume flags
          i++
          while (i < source.length && /[gimsuy]/.test(source[i])) {
            result += source[i]
            i++
          }
          state = 'normal'
          continue
        }
        i++
        continue

      case 'normal':
        // Handle template stack - track braces inside template expressions
        if (templateStack.length > 0) {
          if (char === '{') {
            templateStack[templateStack.length - 1]++
          } else if (char === '}') {
            templateStack[templateStack.length - 1]--
            if (templateStack[templateStack.length - 1] === 0) {
              // Exiting template expression, back to template string
              templateStack.pop()
              result += char
              i++
              state = 'template-string'
              continue
            }
          }
        }

        // Check for string/comment/regex start
        if (char === "'") {
          result += char
          i++
          state = 'single-string'
          continue
        }
        if (char === '"') {
          result += char
          i++
          state = 'double-string'
          continue
        }
        if (char === '`') {
          result += char
          i++
          state = 'template-string'
          continue
        }
        if (char === '/' && nextChar === '/') {
          result += char + nextChar
          i += 2
          state = 'line-comment'
          continue
        }
        if (char === '/' && nextChar === '*') {
          result += char + nextChar
          i += 2
          state = 'block-comment'
          continue
        }

        // Check for regex literal
        if (char === '/') {
          // The last non-space character emitted, and the word it ends — read BACKWARD from
          // the end of `result`, touching only the trailing whitespace and that one word. It
          // was `result.trimEnd()` plus two `$`-anchored regexes over everything emitted so
          // far, per `/`: quadratic (64KB of `a/` took ~2.5s before fuel; 0.14.0 final
          // re-review 6, M-1). Same predicate: `\s` is the whitespace trimEnd trims, and the
          // word is read over `\w` ([A-Za-z0-9_] — no `$`), which is what `\b` bounds.
          let last = result.length - 1
          while (last >= 0 && /\s/.test(result[last])) {
            last--
            charge(work, 1, ctx.originalSource)
          }
          const lastChar = last >= 0 ? result[last] : ''
          let w = last
          while (w >= 0 && /\w/.test(result[w])) {
            w--
            charge(work, 1, ctx.originalSource)
          }
          const word = result.slice(w + 1, last + 1)
          const isRegexContext =
            !lastChar ||
            /[=(!,;:{[&|?+\-*%<>~^]/.test(lastChar) ||
            REGEX_KEYWORDS_BEFORE.has(word)
          if (isRegexContext) {
            result += char
            i++
            state = 'regex'
            continue
          }
        }

        // Now handle TJS-specific transformations in normal state
        break
    }

    // We're in normal state - look for TJS patterns

    // Track braces for structural context
    if (char === '{') {
      braceDepth++
      result += char
      i++
      continue
    }
    if (char === '}') {
      braceDepth--
      // Pop context if we're exiting it
      const frame = contextStack[contextStack.length - 1]
      if (frame && braceDepth === frame.braceDepth) {
        contextStack.pop()
      }
      result += char
      i++
      continue
    }

    // Look for class declarations: `class Name`, with any heritage clause.
    //
    // The base used to have to be a bare `\w+` (`extends\s+\w+`), so a class extending
    // anything else was not recognised as a class at all — no class-body context was pushed,
    // so no method inside it had its parameters or return annotation transformed, and the
    // file did not parse. That covers a great deal of real TypeScript:
    //
    //     class C extends Data.Class { … }              // qualified name
    //     class C extends Effect.Service<C>()("t", …) { … }
    //     class C extends mixin(Base) { … }
    //
    // The heritage clause is now scanned rather than matched: from after the name, walk to
    // the `{` that opens the BODY — the first one at bracket depth zero, so a brace inside
    // `({ … })` is skipped, and quoted text is stepped over because `extends Tag("a{b")` is
    // ordinary. A class declaration always has a body, so this terminates on real input.
    const nameMatch = matchAt(RE_CLASS_NAME, source, i)
    let classHeaderLen = -1
    if (nameMatch) {
      let d = 0
      let j = i + nameMatch[0].length
      // Every position this scan passes at depth 0, outside quotes, is where a FRESH scan
      // from there would stand in the same state — so its outcome (the body's `{`, or none) is
      // the same, and is recorded for them all. Without it, N `class A ` headers with no body
      // each scanned to EOF: quadratic (0.14.0 final re-review 6, M-1).
      const known = classBodyMemo.get(j)
      const zeroDepth: number[] = []
      /** Open brackets of THIS scan, for the partner memo. */
      const opens: number[] = []
      if (known !== undefined) j = known
      else
        for (; j < source.length; j++) {
          charge(work, 1, ctx.originalSource)
          const c = source[j]
          if (d === 0) zeroDepth.push(j)
          if (c === '"' || c === "'" || c === '`') {
            const quote = c
            j++
            while (j < source.length && source[j] !== quote) {
              if (source[j] === '\\') j++
              j++
            }
            continue
          }
          if (c === '(' || c === '[') {
            // A group this scan's rules have already paired (or proven never closes) is
            // jumped, so N unclosed `(` after N headers do not each scan to EOF.
            const partner = classBracketMemo.get(j)
            if (partner === -1) {
              j = source.length
              break
            }
            if (partner !== undefined) {
              j = partner
              continue
            }
            opens.push(j)
            d++
          } else if (c === ')' || c === ']') {
            // A close bracket at depth 0 is unbalanced in THIS scan's quote-only view (a regex
            // such as `/\)/` in a heritage expression can look like one): bail rather than scan
            // on at negative depth. No worse than before — the header was not read then either.
            if (d === 0) {
              j = -1
              break
            }
            d--
            classBracketMemo.set(opens.pop()!, j)
          } else if (c === '{' && d === 0) break
          // A `;` or `}` at depth 0 before any `{` means this was not a declaration we can
          // read; bail rather than swallow the rest of the file.
          else if ((c === ';' || c === '}') && d === 0) {
            j = -1
            break
          }
        }
      if (known === undefined) {
        const outcome = j > 0 && j < source.length ? j : -1
        for (const z of zeroDepth) classBodyMemo.set(z, outcome)
        // Reached EOF with brackets still open: none of them ever closes.
        if (j >= source.length)
          for (const o of opens) classBracketMemo.set(o, -1)
      }
      if (j > 0 && j < source.length) classHeaderLen = j - i
    }
    if (classHeaderLen > 0) {
      // Output everything up to but not including the {
      const classHeader = source.slice(i, i + classHeaderLen)
      result += classHeader
      i += classHeader.length
      // Push class-body context (will be entered when we see the {)
      contextStack.push({ type: 'class-body', braceDepth })
      continue
    }

    // Look for function declarations: function name( or function name (
    //
    // The name is OPTIONAL: `const f = function (n: 0) {}` is a function expression, and
    // requiring a name here meant its annotated params never reached the colon-shorthand
    // rewrite — so the file did not parse at all, while the identical arrow did. A
    // spelling should not decide whether the language accepts your code.
    // `\s+name` OR straight to `(`. Writing this as `\s*(\w*)\s*\(` instead matched
    // `functionMetaToJSONSchema(` as the keyword plus a name of `MetaToJSONSchema` —
    // an identifier that merely STARTS with the keyword. Caught by examples/json-schema.tjs.
    // The `*` is OPTIONAL for the same reason the name is: `function* gen(): 0 {}` is a
    // generator declaration, and not matching it here meant its annotations never reached the
    // colon-shorthand rewrite, so `function* count():! 0.0 { yield 1 }` did not parse at all
    // — while the identical non-generator did. `fromTS` EMITS that form, so the converter was
    // producing TJS that TJS could not read. Invisible while the JS output came from
    // `ts.transpileModule`, because nothing ran our parser over it (`no-ts-emitter.test.ts`).
    const funcMatch = matchAt(RE_FUNCTION_HEAD, source, i)
    if (funcMatch) {
      // Keep the ORIGINAL spelling in the output — a function expression may genuinely
      // have no name, and inventing one both changes the emitted code and creates an
      // identifier the metadata then references but nothing declares.
      const declaredName = funcMatch[1]
      // The `*` is part of the DECLARATION, not decoration: dropping it while rebuilding the
      // header turns a generator into an ordinary function, and every `yield` in the body
      // then fails to parse as a reserved word.
      const star = funcMatch[0].includes('*') ? '*' : ''
      const funcName = declaredName || 'anonymous'
      const matchLen = funcMatch[0].length

      // A safety marker opens the parameter list: `(?` or `(!`. It may follow whitespace: a
      // formatter puts a long list on its own lines, and `(\n  ! requests = …` was a syntax
      // error because only the character right after the `(` was looked at (#5283). An arrow's
      // list already allowed it.
      let markerAt = i + matchLen
      while (markerAt < source.length && /\s/.test(source[markerAt])) markerAt++
      const afterParen = source[markerAt]
      let safetyMarker: '?' | '!' | null
      let paramStart = i + matchLen
      // the whitespace before a marker stays, so the list keeps its line breaks (#4564)
      let beforeMarker = ''

      if (afterParen === '?' || afterParen === '!') {
        refuseMarker(afterParen, markerAt)
        safetyMarker = afterParen
        beforeMarker = source.slice(i + matchLen, markerAt)
        paramStart = markerAt + 1
        if (safetyMarker === '!') {
          ctx.unsafeFunctions.add(funcName)
        } else {
          ctx.safeFunctions.add(funcName)
        }
      }

      // Rebuilt from its parts, so a line break inside the head (`function\nname(`) is
      // carried as a newline rather than dropped (#4564).
      result += keepLineCount(
        source.slice(i, i + matchLen),
        declaredName ? `function${star} ${declaredName}(` : `function${star} (`
      )
      // The `?` mark travels in the parameter list, as an arrow's does: a function inside
      // another is checked at run time only where it is marked (#5183), and the name-keyed
      // set above cannot say WHICH function of that name was marked. AJS never gets here:
      // `refuseMarker` has already refused the mark.
      if (afterParen === '?') result += '/* safe */ '
      // the whitespace that stood before the marker (#5283), after the mark as in an arrow
      result += beforeMarker
      i = paramStart

      // Find matching ) using balanced counting
      const paramsResult = extractBalancedContent(
        source,
        i,
        '(',
        ')',
        parenMemo,
        work,
        ctx.originalSource,
        regexMemo
      )
      if (!paramsResult) {
        // Unbalanced - just copy character and continue
        result += source[i]
        i++
        continue
      }

      const { content: params, endPos } = paramsResult
      i = endPos

      // Process the params (transform : to = for required params, handle nested arrows)
      const processedParams = processParamString(params, ctx, true)
      result += processedParams + ')'

      // Check what follows the closing paren: return type annotation (:, :?, :!)
      let j = i
      while (j < source.length && /\s/.test(source[j])) j++

      if (source[j] === ':') {
        const colonMarker = source.slice(j, j + 2)
        let safety: 'safe' | 'unsafe' | undefined
        if (colonMarker === ':?' || colonMarker === ':!') {
          refuseMarker(colonMarker, j)
          j += 2
          safety = colonMarker === ':?' ? 'safe' : 'unsafe'
        } else {
          j += 1
        }
        while (j < source.length && /\s/.test(source[j])) j++

        const typeResult = extractReturnTypeValue(
          source,
          j,
          work,
          ctx.originalSource,
          regexMemo
        )
        if (typeResult) {
          if (firstReturnType === undefined) {
            firstReturnType = typeResult.type
            if (safety) firstReturnSafety = safety
          }
          if (declaredName && !(declaredName in returnTypes))
            returnTypes[declaredName] = typeResult.type
          // The annotation leaves the output, its LINES do not: a return example over
          // several lines (`): {\n  x: 0\n} {`) used to move everything below it up (#4564).
          result += blankKeepingNewlines(source.slice(i, typeResult.endPos))
          i = typeResult.endPos
        }
      }

      // Catch a common mistake: writing `=> {` after a function declaration's
      // return type (or after `)`), as if it were an arrow function. Without
      // this check, the `=>` would pass through to Acorn, which complains
      // with a generic "Unexpected token" at a misleading position.
      let arrowCheck = i
      while (arrowCheck < source.length && /\s/.test(source[arrowCheck]))
        arrowCheck++
      if (source[arrowCheck] === '=' && source[arrowCheck + 1] === '>') {
        throw new SyntaxError(
          "Unexpected '=>' after function declaration. " +
            'Function declarations use `function name(params) { body }`, ' +
            'not arrow syntax. Remove the `=>`.',
          locAt(ctx.originalSource, arrowCheck),
          ctx.originalSource
        )
      }
      continue
    }

    // Look for class method syntax: constructor(, methodName(, get name(, set name(
    // These appear inside class bodies and need param transformation
    // Only match if we're actually in a class body (proper context tracking)
    // Must NOT match function calls in expressions (div(), span(), etc.)
    // A COMPUTED name (`[Equal.symbol](…)`) is a method declaration too. Without the
    // `\[[^\]]+\]` alternatives the scanner skipped the `[`, then matched `symbol(` — the
    // tail of the computed name — as if it were the method's own name, and the emitted class
    // did not parse. effect declares `[Equal.symbol]` and `[Hash.symbol]` on most of its
    // types, so this was its second-largest conversion failure.
    // Tried only where a method head can START: inside a class body, and at an identifier's
    // FIRST character (or a `[` computed name). It ran at every character, and its identifier
    // alternative re-consumed the rest of the identifier each time — 64KB of one identifier
    // took ~5s (0.14.0 final re-review 6, M-1). Behaviour-preserving: `methodMatch` is only
    // read inside a class body, and if an identifier followed by `(` does not match at its
    // start, no suffix of it can.
    // (A `[` computed name may follow an identifier directly — `static[k](…)`, `get[k]()` —
    // so it is tried wherever it appears; its alternative is length-capped, so still linear.)
    const methodMatch =
      isInClassBody() &&
      (source[i] === '[' || i === 0 || !/[A-Za-z0-9_$]/.test(source[i - 1]))
        ? matchAt(RE_METHOD_HEAD, source, i)
        : null
    // Check that the preceding non-whitespace character indicates this is a
    // declaration, not a function call in an expression.
    // Method declarations follow: newline, {, ;, or start of file
    // Function calls follow: = => , [ ( . operators etc.
    // Index of that character too, so the preceding WORD can be read without copying
    // `result`. A `result.trimEnd()` here was O(len(result)) per candidate and turned the
    // scan quadratic — the dogfood ratchet went from ~90s to 223s and timed out. In a pass
    // that already has one unlocated quadratic, a look-back must not allocate.
    // Computed ONLY where it is consumed: a method head in a class body. It ran for every
    // character, and its look-back walks back through whitespace — which is most of a
    // body once comments have been blanked — so the pass was QUADRATIC: 64KB of `//`
    // lines took 54s before fuel could apply (0.14.0 final re-review 4, B-2).
    let isMethodDecl = false
    if (methodMatch && isInClassBody()) {
      let prevIdx = -1
      for (let k = result.length - 1; k >= 0; k--) {
        charge(work, 1, ctx.originalSource)
        if (!/\s/.test(result[k])) {
          prevIdx = k
          break
        }
      }
      const prevNonWs = prevIdx < 0 ? '\n' : result[prevIdx] // '\n' = start of input
      // The preceding WORD, when the preceding character is an identifier character. A
      // single-character look-back cannot tell `new E(` from a method named `E`: the character
      // before `E` is `w`, which is in none of the exclusions below, so `new E({ x: 1 })` in a
      // static field initializer read as a method declaration and its ARGUMENT was rewritten as
      // a parameter list — `{ x: 1 }` became `{ x = 1 }`, a shorthand-assignment pattern outside
      // a pattern position, which acorn rejects. Two effect files failed on exactly this.
      //
      // Every keyword here introduces an EXPRESSION, so what follows is a call, never a
      // declaration. `new` is the one that occurs in a class body directly (field initializers
      // are the only expressions there); the rest cost nothing and remove a whole shape of bug
      // rather than the one instance of it.
      let prevWord = ''
      if (prevIdx >= 0 && /[A-Za-z0-9_$]/.test(prevNonWs)) {
        let w = prevIdx
        while (w >= 0 && /[A-Za-z0-9_$]/.test(result[w])) {
          w--
          charge(work, 1, ctx.originalSource)
        }
        prevWord = result.slice(w + 1, prevIdx + 1)
      }
      // Method declarations can follow almost anything (property, }, ;, etc.)
      // Function CALLS in expressions specifically follow: = => , [ (
      isMethodDecl =
        !EXPRESSION_PREFIX_KEYWORDS.has(prevWord) &&
        prevNonWs !== '=' &&
        prevNonWs !== ',' &&
        prevNonWs !== '(' &&
        prevNonWs !== '[' &&
        // A method name cannot follow a dot — `Equal.symbol(` is a member call, never a
        // declaration. Without this the tail of a computed name read as a method name.
        prevNonWs !== '.' &&
        prevNonWs !== '>' // catches =>
    }
    if (methodMatch && isInClassBody() && !isMethodDecl) {
      // Not a method declaration (it's a function call in an expression).
      // Skip past the identifier to prevent re-matching a suffix
      // (e.g. 'div(' → skip 'div', don't let 'iv(' match next).
      const skipLen = methodMatch[1].length
      result += source.slice(i, i + skipLen)
      i += skipLen
      continue
    }
    if (methodMatch && isInClassBody() && isMethodDecl) {
      // We're actually in a class body - this is a method definition
      const methodPart = methodMatch[1]
      const matchLen = methodMatch[0].length
      const paramStart = i + matchLen

      // A line break before the `(` is carried, not dropped (#4564).
      result += keepLineCount(source.slice(i, paramStart), methodPart + '(')
      i = paramStart

      // Find matching )
      const paramsResult = extractBalancedContent(
        source,
        i,
        '(',
        ')',
        parenMemo,
        work,
        ctx.originalSource,
        regexMemo
      )
      if (!paramsResult) {
        result += source[i]
        i++
        continue
      }

      const { content: params, endPos } = paramsResult
      i = endPos

      // Process the params (transform : to = for TJS types)
      const processedParams = processParamString(params, ctx, true)
      result += processedParams + ')'

      // Check for return type annotation: ): type, ):! type, ):? type
      let j = i
      while (j < source.length && /\s/.test(source[j])) j++

      if (source[j] === ':') {
        const colonMarker = source.slice(j, j + 2)
        if (colonMarker === ':?' || colonMarker === ':!') {
          refuseMarker(colonMarker, j)
          j += 2
        } else {
          j++
        }
        while (j < source.length && /\s/.test(source[j])) j++
        const typeResult = extractReturnTypeValue(
          source,
          j,
          work,
          ctx.originalSource,
          regexMemo
        )
        if (typeResult) {
          // Blanked, not dropped: see the function-declaration branch above (#4564).
          result += blankKeepingNewlines(source.slice(i, typeResult.endPos))
          i = typeResult.endPos
        }
      }

      // Same `=>` check for class methods.
      let k = i
      while (k < source.length && /\s/.test(source[k])) k++
      if (source[k] === '=' && source[k + 1] === '>') {
        throw new SyntaxError(
          "Unexpected '=>' after method declaration. " +
            'Methods use `name(params) { body }`, not arrow syntax. ' +
            'Remove the `=>`.',
          locAt(ctx.originalSource, k),
          ctx.originalSource
        )
      }

      continue
    }

    // Look for arrow function params: (params) =>
    // We need to be careful to only transform when followed by =>
    //
    // A CALL's argument list is not a parameter list. Without this check the scan read
    //
    //     const m = k
    //       ? (x, i) => f(a)
    //       : (x) => x
    //
    // as `(a): (x) => …` — an arrow whose parameters are `a` and whose RETURN TYPE is `(x)` —
    // and stripped the annotation, deleting the ternary's `: (x)` and leaving `=> x` dangling
    // at the start of a line. Silent corruption; radash and two effect files hit it.
    //
    // A call's `(` follows its callee, so an identifier, `)` or `]` immediately before means
    // this is an argument list. `async` is the one identifier that legitimately precedes a
    // parameter list.
    // Named apart from the method-head guard's `prevWord` above, deliberately: that one looks
    // back in `result` (what has been EMITTED), this one in `source` at the scan position.
    // They answer the same question about different strings, and collapsing them would be a
    // subtle change to whichever guard lost its own look-back.
    // Only at a `(` — the one place `isCallArgs` is read. See the method-head guard above:
    // this look-back ran for every character too, and was the other half of the quadratic.
    let isCallArgs = false
    if (source[i] === '(') {
      let argPrevIdx = i - 1
      while (argPrevIdx >= 0 && /\s/.test(source[argPrevIdx])) {
        argPrevIdx--
        charge(work, 1, ctx.originalSource)
      }
      const prevTok = argPrevIdx < 0 ? '' : source[argPrevIdx]
      // The preceding WORD, when the preceding character is part of one. Reading only the
      // CHARACTER cannot tell a callee from a keyword, so the `n` of `return` and the `t` of
      // `default` both read as a callee and the arrow's parameters were never transformed:
      //
      //     return (x: 0) => x          -> Unexpected token
      //     export default (x: 0) => x  -> Unexpected token
      //     throw (x: 0) => x           -> Unexpected token
      //     const f = (a: 0) => { return (b: 0) => a + b }   -> Unexpected token
      //
      // A regression I introduced in this cycle, fixing the ternary shape below. The compat
      // corpus structurally cannot catch it: `fromTS` emits `return (x) => x + 1`, because
      // `tsc` has already stripped the inner annotation before our parser sees it.
      //
      // This is the SECOND guard in this file to need the same word-awareness — the method-head
      // guard learned it earlier, and grew `EXPRESSION_PREFIX_KEYWORDS` for the purpose. Both
      // now consult the one set, so the next keyword only has to be added once.
      let argPrevWord = ''
      if (/[A-Za-z0-9_$]/.test(prevTok)) {
        let w = argPrevIdx
        while (w >= 0 && /[A-Za-z0-9_$]/.test(source[w])) {
          w--
          charge(work, 1, ctx.originalSource)
        }
        argPrevWord = source.slice(w + 1, argPrevIdx + 1)
      }
      isCallArgs =
        /[A-Za-z0-9_$)\]]/.test(prevTok) &&
        !EXPRESSION_PREFIX_KEYWORDS.has(argPrevWord) &&
        !/(^|[^A-Za-z0-9_$])async\s*$/.test(
          source.slice(Math.max(0, i - 12), i)
        )
    }
    if (source[i] === '(' && !isCallArgs) {
      // First, find the matching ) without consuming any safety marker
      // We'll check for safety marker only if this is actually an arrow function
      const fullParamsResult = extractBalancedContent(
        source,
        i + 1,
        '(',
        ')',
        parenMemo,
        work,
        ctx.originalSource,
        regexMemo
      )
      if (!fullParamsResult) {
        result += source[i]
        i++
        continue
      }

      const fullContent = fullParamsResult.content
      const endPos = fullParamsResult.endPos

      // Check what follows: whitespace then `=>` (arrow function), optionally preceded
      // by a `): type` return annotation. (`arrowReturnType` = the return type OF an arrow
      // function; TJS has no arrow-shaped return syntax.)
      let j = endPos
      while (j < source.length && /\s/.test(source[j])) j++

      // Check for return type annotation on arrow function: ): type =>
      //
      // Unless a ternary is still waiting for its alternative, in which case this `:` is
      // that alternative and consuming it as a type deletes a branch of the program. The
      // `isCallArgs` guard above catches the sibling shape by noticing that a call's `(`
      // follows its callee — true, but a proxy: here the `(` follows `?`, because the
      // consequent is a PARENTHESIZED EXPRESSION rather than a call. `ternaryColons` asks
      // the question directly instead of inferring it from the neighbouring token. It is
      // computed ONCE per source and held in this frame; a per-colon query is O(n) each,
      // which was the quadratic (re-review 7).
      let arrowReturnType: string | undefined
      if (
        source[j] === ':' &&
        !(
          ternary ??
          (charge(work, source.length, ctx.originalSource),
          (ternary = ternaryColons(source)))
        ).has(j)
      ) {
        const colonMarker = source.slice(j, j + 2)
        if (colonMarker === ':?' || colonMarker === ':!') {
          refuseMarker(colonMarker, j)
          j += 2
        } else {
          j++
        }
        while (j < source.length && /\s/.test(source[j])) j++
        const typeResult = extractReturnTypeValue(
          source,
          j,
          work,
          ctx.originalSource,
          regexMemo
        )
        if (typeResult) {
          arrowReturnType = typeResult.type
          j = typeResult.endPos
          while (j < source.length && /\s/.test(source[j])) j++
        }
      }

      if (source.slice(j, j + 2) === '=>') {
        // This IS an arrow function - now check for safety marker
        let safetyMarker: '?' | '!' | null = null
        let params = fullContent

        // Check if content starts with safety marker (? or !) followed by whitespace
        const trimmedContent = fullContent.trimStart()
        // The whitespace BEFORE the marker stays, so a `(\n! a: 0 …` list keeps its line
        // break (#4564).
        const beforeMarker = fullContent.slice(
          0,
          fullContent.length - trimmedContent.length
        )
        if (
          trimmedContent.startsWith('?') &&
          (trimmedContent.length === 1 || /\s/.test(trimmedContent[1]))
        ) {
          refuseMarker('?', i)
          safetyMarker = '?'
          params = beforeMarker + trimmedContent.slice(1)
        } else if (
          trimmedContent.startsWith('!') &&
          (trimmedContent.length === 1 || /\s/.test(trimmedContent[1]))
        ) {
          refuseMarker('!', i)
          safetyMarker = '!'
          params = beforeMarker + trimmedContent.slice(1)
        }

        // Process the params, TRACKING REQUIRED — arrows follow the same rule as
        // declarations, and used not to.
        //
        // With `trackRequired: false`, `const f = (n: 0) => n * 2` recorded nothing, so
        // the emitter left `n = 0` in place and `f()` returned 0 while the identical
        // `function g(n: 0)` returned a MonadicError. The colon value silently became a
        // JS DEFAULT, which contradicts the language's central rule (`:` is required, `=`
        // is defaulted) in the parameter shape most TypeScript actually uses.
        const processedParams = processParamString(params, ctx, true)
        // Add safety marker as comment for arrow functions (since we can't track them by name)
        const safetyComment =
          safetyMarker === '?'
            ? '/* safe */ '
            : safetyMarker === '!'
            ? '/* unsafe */ '
            : ''
        result += `(${safetyComment}${processedParams})`
        // Skip the return type annotation (we extracted it but don't emit it)
        i = endPos
        // Skip to just before the =>
        while (i < j && /\s/.test(source[i])) {
          result += source[i]
          i++
        }
        // If there was a return type, skip past it AND the `=>`. Its lines survive (#4564),
        // but AFTER the `=>`: JavaScript forbids a line break between an arrow's parameters
        // and its `=>`, so blanking a multi-line return example in place
        // (`(a: 0): {\n  x: 0\n} => …`) turned valid TJS into a syntax error.
        if (arrowReturnType) {
          const skipped = source.slice(i, j)
          result +=
            blankKeepingNewlines(skipped).replace(/\n/g, '') +
            '=>' +
            '\n'.repeat(countNewlines(skipped))
          i = j + 2
        }
      } else {
        // Not an arrow function - recursively transform the content for nested arrows
        // but don't process as param declarations (no colon-to-equals transform)
        charge(work, fullContent.length, ctx.originalSource) // the substring it recurses on
        const transformed = transformParenExpressions(fullContent, {
          ...ctx,
          parenDepth: parenDepth + 1,
        })
        result += `(${transformed.source})`
        i = endPos
      }
      continue
    }

    result += source[i]
    i++
  }

  return {
    source: result,
    returnType: firstReturnType,
    returnSafety: firstReturnSafety,
    returnTypes,
  }
}

/**
 * Extract balanced content between delimiters
 * @param source The source string
 * @param start Position after the opening delimiter
 * @param open Opening delimiter character (for depth counting of nested structures)
 * @param close Closing delimiter character
 * @returns The content between delimiters and position after closing delimiter, or null if unbalanced
 */
export function extractBalancedContent(
  source: string,
  start: number,
  open: string,
  close: string,
  /**
   * Partners this and earlier scans have already PROVEN: `contentStart → endPos`, or `-1`
   * for "never closes before EOF". One per transform call, over one source string.
   *
   * A scan from `start` walks through every nested `open` on its way, and a later scan from
   * that nested position would reach the same answer: it too starts outside any literal, and
   * its regex/division decisions read only the trailing non-space character and identifier,
   * neither of which reaches back across the `open`. So each outcome is recorded as it is
   * learned — a pair when it closes, UNMATCHED for everything still open at EOF.
   *
   * Without it an unbalanced `(` rescanned to EOF from every later `(`: 64KB of `(` took 60-90s
   * before fuel applied, and a depth bound never fired because an unmatched paren never
   * recurses (0.14.0 final re-review 6, B-1). Held equal to the uncached scan at every `(` of
   * a corpus by parser-balanced.test.ts.
   */
  memo?: Map<number, number>,
  work?: TransformWork,
  original = source,
  regexMemo?: RegexScanMemo
): { content: string; endPos: number } | null {
  const known = memo?.get(start)
  if (known !== undefined) {
    if (known > 0) charge(work, known - start, original) // the content is copied
    return known < 0
      ? null
      : { content: source.slice(start, known - 1), endPos: known }
  }
  /** Content starts of the nested pairs still open, for the memo. */
  const opened: number[] = []
  let depth = 1
  let i = start
  let inString = false
  let stringChar = ''
  // Trailing context OUTSIDE any literal, for telling a regex from a division. Keeps a
  // short tail rather than one character because `isRegexStart` also recognises keywords
  // (`return /re/`), which a single char cannot express.
  let sigTail = open

  while (i < source.length && depth > 0) {
    charge(work, 1, original)
    const char = source[i]

    // Handle string literals.
    //
    // Escapes are consumed FORWARD, not detected by looking back at `source[i - 1]`.
    // The lookback is wrong for an escaped backslash: in `'\\'` the closing quote IS
    // preceded by a backslash, so it read as escaped and the string never closed —
    // desyncing everything after `if (char === '\\')`, a line this codebase has in
    // several scanners.
    if (inString && char === '\\') {
      i += 2
      continue
    }
    if (!inString && (char === "'" || char === '"' || char === '`')) {
      inString = true
      stringChar = char
    } else if (inString && char === stringChar) {
      inString = false
    } else if (!inString) {
      // REGEX LITERALS. A `)` inside a character class — `/[)\]']/` — used to close the
      // enclosing paren, so `if (/[)\]']/.test(c))` handed the caller the fragment `/[`
      // and every function after it went untransformed. Skip the literal whole.
      if (char === '/' && isRegexStart(sigTail)) {
        const end = findRegexEnd(source, i, regexMemo)
        if (end !== -1) {
          i = end + 1
          sigTail = '/'
          continue
        }
      }
      if (char === open) {
        depth++
        if (memo) opened.push(i + 1)
      } else if (char === close) {
        depth--
        if (memo && opened.length) memo.set(opened.pop()!, i + 1)
      }
      sigTail = (sigTail + char).slice(-24)
    }
    i++
  }

  if (depth !== 0) {
    if (memo) {
      memo.set(start, -1)
      for (const p of opened) memo.set(p, -1)
    }
    return null
  }
  memo?.set(start, i)

  return {
    content: source.slice(start, i - 1),
    endPos: i,
  }
}

/**
 * Extract a JS value starting at a position in source.
 * Handles nested objects {}, arrays [], strings, numbers, booleans, null.
 * Uses state machine to properly track nesting.
 */
export function extractJSValue(
  source: string,
  start: number
): { value: string; endPos: number } | null {
  let i = start

  // Skip leading whitespace
  while (i < source.length && /\s/.test(source[i])) i++
  if (i >= source.length) return null

  const valueStart = i
  const firstChar = source[i]

  // Handle objects and arrays with balanced parsing
  if (firstChar === '{' || firstChar === '[') {
    const close = firstChar === '{' ? '}' : ']'
    const result = extractBalancedContent(source, i + 1, firstChar, close)
    if (!result) return null
    return {
      value: source.slice(valueStart, result.endPos),
      endPos: result.endPos,
    }
  }

  // Handle strings
  if (firstChar === "'" || firstChar === '"' || firstChar === '`') {
    i++
    while (i < source.length) {
      if (source[i] === firstChar && !isEscapedAt(source, i)) {
        i++
        return { value: source.slice(valueStart, i), endPos: i }
      }
      i++
    }
    return null // Unterminated string
  }

  // Handle numbers (including negative and decimals)
  if (/[-+\d]/.test(firstChar)) {
    while (i < source.length && /[\d.eE+-]/.test(source[i])) i++
    return { value: source.slice(valueStart, i), endPos: i }
  }

  // Handle keywords: true, false, null, undefined
  const keywordMatch = matchAt(RE_KEYWORD_VALUE, source, i)
  if (keywordMatch) {
    return {
      value: keywordMatch[1],
      endPos: i + keywordMatch[1].length,
    }
  }

  return null
}

/**
 * Normalize union syntax in type strings
 * Converts single | to || for TJS consistency (needed for JS parsing)
 */
/**
 * A return annotation's text, refused if it spells a union `||` (#3148), then normalized.
 *
 * Checked on the RAW text: `normalizeUnionSyntax` below turns `|` into `||` for the return
 * pipeline's own use, after which the two spellings can no longer be told apart.
 */
function checkedReturnType(
  source: string,
  start: number,
  end: number,
  original: string
): string {
  const raw = source.slice(start, end).trim()
  if (raw.includes('||')) {
    let node: any
    try {
      node = parseExpressionAt(raw, 0, { ecmaVersion: 'latest' })
    } catch {
      node = undefined
    }
    if (node && node.end === raw.length && orInType(node)) {
      // Located at `start`, not by searching for the text (an earlier string could match).
      throw new SyntaxError(
        orInTypeMessage(raw),
        locAt(source, start),
        original
      )
    }
  }
  return normalizeUnionSyntax(raw)
}

function normalizeUnionSyntax(type: string): string {
  // Replace single | (not ||) with || for proper JS parsing
  // Use negative lookbehind and lookahead to avoid matching ||
  return type.replace(/(?<!\|)\|(?!\|)/g, ' || ')
}

/**
 * Extract a return type value starting at the given position
 * Handles: simple types ('', 0, null), objects ({ }), arrays ([ ]), unions (| or ||)
 */
/**
 * Sticky patterns for the character scan below.
 *
 * `source.slice(i).match(/^…/)` allocates a copy of the REMAINING SOURCE at every character,
 * which makes the scan quadratic in file size. Measured on effect's generated
 * `httpApiSwagger.ts` (1.96 MB): 16KB took 182ms, 32KB 642ms, 64KB 2.5s, 128KB 10.2s,
 * 256KB 39.4s — a clean 4x per doubling, extrapolating to ~37 minutes for the whole file.
 * The converter did not fail on it, it HUNG, which is worse: a corpus scan sat at 100% CPU
 * for 51 minutes with no output.
 *
 * A sticky regex (`/y`) anchors the match at `lastIndex` and reads the string in place, so
 * the same scan is linear. `parser-transforms.ts` already fixed its own copy of this defect
 * with index-based checks; these are the remaining hot ones.
 */
/**
 * A JavaScript identifier, as the language actually defines it — not `\w+`.
 *
 * `\w` is `[A-Za-z0-9_]`. It excludes `$`, which is legal in an identifier and common in
 * real code: zod declares `function $constructor(...)`, effect declares `function Array$(...)`.
 * Neither was recognised as a function at all, so their parameters were never transformed and
 * `name: string` reached acorn verbatim as a syntax error — the file failed to convert with a
 * message pointing at the parameter rather than at the name.
 *
 * A worked example of the wider problem (`docs/parser-primitives.md`): a regex standing in for
 * a lexer gets the common case right and is silently wrong on the rest of the grammar.
 * Unicode identifiers are still unsupported; this closes the character that occurs in
 * practice, and does not pretend to be a tokenizer.
 */
const ID = '[A-Za-z_$][A-Za-z0-9_$]*'
/** First character of an identifier. `$` is legal; `[a-zA-Z_]` omits it. */
const ID_START = /[A-Za-z_$]/
/** Subsequent character of an identifier. `\w` omits `$`. */
const ID_CHAR = /[A-Za-z0-9_$]/

const RE_CLASS_NAME = new RegExp(`class\\s+${ID}`, 'y')
const RE_FUNCTION_HEAD = new RegExp(
  `function\\s*\\*?(?:\\s+(${ID}))?\\s*\\(`,
  'y'
)
const RE_METHOD_HEAD = new RegExp(
  // A computed name is bounded at 256 characters: unbounded, `\\[[^\\]]+\\]` scanned to EOF
  // from every `[` without a partner (0.14.0 final re-review 6, M-1). `[Equal.symbol]`-style
  // names are a few dozen characters.
  `(constructor|(?:get|set)\\s+(?:${ID}|\\[[^\\]]{1,256}\\])|async\\s+(?:${ID}|\\[[^\\]]{1,256}\\])|${ID}|\\[[^\\]]{1,256}\\])\\s*\\(`,
  'y'
)
const RE_KEYWORD_VALUE = /(true|false|null|undefined)\b/y

/** Match `re` AT `at` without copying the tail. */
function matchAt(
  re: RegExp,
  source: string,
  at: number
): RegExpExecArray | null {
  re.lastIndex = at
  return re.exec(source)
}

function extractReturnTypeValue(
  source: string,
  start: number,
  work?: TransformWork,
  original = source,
  regexMemo?: RegexScanMemo
): { type: string; endPos: number } | null {
  let i = start
  let depth = 0
  let inString = false
  let stringChar = ''
  let sawContent = false

  // Helper to create result with normalized type
  const makeResult = (endPos: number) => ({
    type: checkedReturnType(source, start, endPos, original),
    endPos,
  })

  while (i < source.length) {
    charge(work, 1, original)
    const char = source[i]

    // A REGEX LITERAL is a legitimate example value — `s: /^\d+$/` denotes a RegExp under
    // the example rule exactly as `s: 5` denotes a number, and `fromTS` maps the TS type
    // `RegExp` to `/example/`. This scanner had no case for it, so the `/` fell through,
    // the type ended mid-pattern, and `tjs convert` emitted `):! /example/ {` — which does
    // not parse. Every TypeScript function returning a RegExp failed to convert; the
    // parameter position handled it correctly all along, so the two disagreed.
    if (!inString && char === '/') {
      const end = findRegexEnd(source, i, regexMemo)
      if (
        end !== -1 &&
        (charge(work, i - start, original),
        isRegexStart(source.slice(start, i)))
      ) {
        i = end + 1
        // Flags (`/x/gi`).
        while (i < source.length && /[a-z]/.test(source[i])) i++
        sawContent = true
        // A completed value at depth 0 ends the type — unless a union follows. Without
        // this the next `{` is read as an opening bracket (the depth branch runs before
        // the function-body check) and the whole body is swallowed into the "type".
        if (depth === 0) {
          let j = i
          while (j < source.length && /\s/.test(source[j])) j++
          if (source[j] !== '|' && source[j] !== '&') return makeResult(i)
        }
        continue
      }
    }

    // Handle string literals
    if (!inString && (char === "'" || char === '"' || char === '`')) {
      inString = true
      stringChar = char
      sawContent = true
      i++
      continue
    }
    if (inString) {
      if (char === stringChar && !isEscapedAt(source, i)) {
        inString = false
        i++ // Move past closing quote
        // Just finished a string at depth 0
        if (depth === 0) {
          // Check if next non-ws is function body { or union |
          let j = i
          while (j < source.length && /\s/.test(source[j])) j++
          if (source[j] === '{') {
            // Check if it's object type or function body
            const afterBrace = source.slice(j + 1).match(/^\s*(\w+)\s*:/)
            if (!afterBrace) {
              // Function body - type ends here
              return makeResult(i)
            }
          }
          if (source[j] !== '|' && source[j] !== '&') {
            // No union - type ends here
            return makeResult(i)
          }
        }
        continue
      }
      i++
      continue
    }

    // Track bracket depth
    if (char === '{' || char === '[' || char === '(') {
      depth++
      sawContent = true
      i++
      continue
    }
    if (char === '}' || char === ']' || char === ')') {
      depth--
      if (depth === 0) {
        i++
        // Check for union after closing bracket
        let j = i
        while (j < source.length && /\s/.test(source[j])) j++
        if (source[j] === '|' || source[j] === '&') {
          continue // More type content
        }
        return makeResult(i)
      }
      i++
      continue
    }

    // At depth 0, check for function body
    if (depth === 0 && char === '{') {
      if (sawContent) {
        return makeResult(i)
      }
      // First { - check if object type or function body
      const afterBrace = source.slice(i + 1).match(/^\s*(\w+)\s*:/)
      if (afterBrace) {
        depth++
        sawContent = true
        i++
        continue
      }
      return makeResult(i)
    }

    // Handle union/intersection at depth 0
    if (depth === 0 && (char === '|' || char === '&')) {
      i++
      if (i < source.length && source[i] === '|') i++ // Skip second | for ||
      while (i < source.length && /\s/.test(source[i])) i++
      continue
    }

    // Handle numbers (including decimals like 14.5, -3.14)
    if (
      depth === 0 &&
      (/\d/.test(char) || (char === '-' && /\d/.test(source[i + 1])))
    ) {
      let j = i
      if (source[j] === '-') j++ // Skip negative sign
      while (j < source.length && /\d/.test(source[j])) j++
      let isIntegral = true
      // Handle decimal part
      if (j < source.length && source[j] === '.' && /\d/.test(source[j + 1])) {
        isIntegral = false
        j++ // Skip decimal point
        while (j < source.length && /\d/.test(source[j])) j++
      }
      // Handle exponent (1e10, 1.5e-3)
      if (j < source.length && (source[j] === 'e' || source[j] === 'E')) {
        isIntegral = false
        j++
        if (j < source.length && (source[j] === '+' || source[j] === '-')) j++
        while (j < source.length && /\d/.test(source[j])) j++
      }
      // BigInt suffix — `0n`. Only after an integral literal, because `0.5n` and `1e3n`
      // are not valid JavaScript. Without this the return position rejected the very
      // example form `fromTS` emits for a TS `bigint`, so converted output did not parse.
      if (isIntegral && j < source.length && source[j] === 'n') j++
      sawContent = true
      i = j
      // Check what's next
      while (i < source.length && /\s/.test(source[i])) i++
      if (i < source.length && source[i] === '{') {
        // Function body - type ends here
        return {
          type: checkedReturnType(source, start, j, original),
          endPos: j,
        }
      }
      if (source[i] !== '|' && source[i] !== '&') {
        return {
          type: checkedReturnType(source, start, j, original),
          endPos: j,
        }
      }
      continue
    }

    // Handle identifiers (null, undefined, true, false, type names)
    //
    // `ID_START`/`ID_CHAR`, not `[a-zA-Z_]` and `\w` — both omit `$`. A return type named
    // `Record$` had `Record` consumed and the `$` left behind, so the annotation was
    // stripped down to a stray character sitting between the parameter list and the body:
    //
    //     function makeRecordClass(key, value, ast):! Record$ {
    //     ->  function makeRecordClass(key, value, ast)$ {
    //
    // effect's `Schema.ts`. This is the THIRD site where `$` had to be added — the function
    // head, the method head, and now the type-name scan — which is the argument for these
    // being named constants rather than a character class re-typed at each site.
    if (depth === 0 && ID_START.test(char)) {
      let j = i
      while (j < source.length && ID_CHAR.test(source[j])) j++
      sawContent = true
      i = j
      // Check what's next
      while (i < source.length && /\s/.test(source[i])) i++

      // Identifier followed by ( — constructor/function call as return type
      // e.g. FunctionPredicate('function', { params: ... })
      if (i < source.length && source[i] === '(') {
        depth++
        i++
        continue
      }

      if (i < source.length && source[i] === '{') {
        // Check if function body
        const afterBrace = source.slice(i + 1).match(/^\s*(\w+)\s*:/)
        if (!afterBrace) {
          // Function body - type ends before whitespace
          let typeEnd = j
          while (typeEnd > start && /\s/.test(source[typeEnd - 1])) typeEnd--
          return {
            type: checkedReturnType(source, start, typeEnd, original),
            endPos: j,
          }
        }
      }
      if (source[i] !== '|' && source[i] !== '&') {
        return {
          type: checkedReturnType(source, start, j, original),
          endPos: j,
        }
      }
      continue
    }

    i++
  }

  // Reached end of source
  if (sawContent) {
    return makeResult(i)
  }
  return null
}

/**
 * Split a parameter list on its top-level commas.
 *
 * Scans a **literal-masked view** — same length, with string / template / regex contents
 * and whole comments blanked — and slices the boundaries out of the ORIGINAL. So a comma
 * or a brace inside a literal can never be structure, and nothing in the output is
 * rewritten: what goes in comes back out byte-identical between the split points.
 *
 * It used to hand-roll comment tracking and bracket depth and know nothing about strings,
 * which put it squarely in the literal-blindness family (`src/strip-comments.ts`). Splitting
 * `{what = 'hello,', who: 'alice'}` mid-literal and rejoining the pieces with `', '` put the
 * comma back WITH A SPACE AFTER IT, inside the string:
 *
 *   {what = 'hello,', who: 'alice'}   →   { what = 'hello, ', who = 'alice' }
 *
 * Silent — the output parses and runs and returns a plausible wrong answer — and it reached
 * the emitted `__tjs` metadata too, so the wrong default propagated into `.d.ts` and JSON
 * Schema. A regex default was worse still: `/,/` became `/, /`, which is a different regex.
 * Pinned by `src/lang/literal-blindness.test.ts`.
 */

/**
 * `Box<int>` in annotation position -> a hoisted `const`, leaving a bare identifier.
 *
 *   function unbox(b: Box<int>)
 *     -> const __ta_Box_1 = Box(Number.isInteger)
 *        function unbox(b = __ta_Box_1)
 *
 * Applying a parameterized type is a CALL at run time — `Generic` returns a function and
 * calling it yields the checked type — and a primitive argument becomes a PREDICATE, which
 * is the only representation available for something with no runtime binding (`int`
 * compiles to an inline check, so `Box(int)` would reference nothing).
 *
 * Hoisting rather than inlining the call buys two things. The type is built once per
 * module instead of once per call; and the annotation stays an identifier, so the emitter's
 * existing declared-type path handles it with no change — the alternative was teaching
 * inference and codegen about call-shaped annotations, i.e. a second mechanism for
 * something the first already does.
 *
 * Unambiguous in this position: an annotation is delimited by `,` or `)`, so `Box<int>)`
 * cannot be a comparison. The identity of the argument is irrelevant — `Box<number>` and
 * `Box<string>` are no more reserved than `int`.
 *
 * Returns the input unchanged unless the head is a type declared in this module, so
 * ordinary annotations take exactly the path they took before.
 */
function rewriteTypeArguments(
  type: string,
  ctx: {
    declaredTypes?: Set<string>
    hoistedTypeArgs?: HoistedTypeArg[]
  }
): string {
  // `T[]` -> the array-example spelling, which the array path already handles:
  //   xs: number[]     ->  xs: [0.0]
  //   xs: string[][]   ->  xs: [['']]
  // Rewriting to the existing form rather than adding a second array representation means
  // `T[]` inherits item checking, `.d.ts` emit and JSON-Schema with no new code — and it
  // makes REST params work, since `...xs: T[]` was never a rest-param gap at all: the
  // annotation simply did not parse.
  const arr = rewriteArraySuffix(type)
  if (arr !== null) return arr

  if (!ctx.declaredTypes || !ctx.hoistedTypeArgs) return type
  const expr = applyTypeArguments(type, ctx.declaredTypes)
  if (expr === null) return type
  // Named after the annotation, not `__ta_0`: this identifier IS what a type error says
  // it expected, and "Expected __ta_0" tells the reader nothing about their own code.
  const base = type
    .trim()
    .replace(/[^A-Za-z0-9_$]+/g, '_')
    .replace(/_+$/, '')
  let alias = base
  for (let n = 2; ctx.declaredTypes.has(alias); n++) alias = `${base}_${n}`
  // `head` is the type being applied. The caller places the declaration immediately after
  // THAT type's own declaration: `Box` is a `const`, so a `const __ta_0 = Box(…)` placed
  // before it hits the temporal dead zone at module evaluation.
  ctx.hoistedTypeArgs.push({
    alias,
    head: expr.slice(0, expr.indexOf('(')),
    text: `const ${alias} = ${expr}`,
  })
  // The alias is itself a declared type from here on, so the emitter checks with it.
  ctx.declaredTypes.add(alias)
  return alias
}

/** A `const __ta_N = Box(…)` to be emitted after `Box`'s own declaration. */
export interface HoistedTypeArg {
  alias: string
  /** The type being applied — determines where the declaration must go. */
  head: string
  text: string
}

/**
 * Index of a top-level `=` that is an ASSIGNMENT, or -1.
 *
 * Skips `==`/`===`/`!=`/`>=`/`<=` and the arrow of `=>`, so an annotation whose example
 * contains a comparison or a callback (`[(x) => x]`) is not mistaken for a default.
 */
function topLevelAssignment(src: string): number {
  const masked = maskLiterals(src)
  let depth = 0
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === '=' && depth === 0) {
      if (masked[i + 1] === '=' || masked[i + 1] === '>') continue
      if ('=!<>'.includes(masked[i - 1] ?? '')) continue
      return i
    }
  }
  return -1
}

/** `number[]` -> `[0.0]`, `string[][]` -> `[['']]`; `null` when not an array suffix. */
function rewriteArraySuffix(type: string): string | null {
  const t = type.trim()
  if (!t.endsWith('[]')) return null
  const inner = t.slice(0, -2).trim()
  if (!inner) return null
  const nested = rewriteArraySuffix(inner)
  if (nested !== null) return `[${nested}]`
  const example = typeNameExample(inner)
  // An unknown element type is left alone rather than guessed at — a wrong example would
  // validate against the wrong thing, which is worse than not validating.
  return example ? `[${example}]` : null
}

/** `Box<int>` -> `Box(Number.isInteger)`, or null when this is not an applied type. */
function applyTypeArguments(
  type: string,
  declaredTypes: Set<string>
): string | null {
  const m = type.trim().match(/^([A-Z][A-Za-z0-9_$]*)\s*<(.+)>$/)
  if (!m) return null
  const [, name, argsSrc] = m
  if (!declaredTypes.has(name)) return null
  // Top-level split, so `Pair<Box<int>, int>` keeps its inner arguments together.
  const args: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < argsSrc.length; i++) {
    const c = argsSrc[i]
    if (c === '<' || c === '(' || c === '[' || c === '{') depth++
    else if (c === '>' || c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) {
      args.push(argsSrc.slice(start, i))
      start = i + 1
    }
  }
  args.push(argsSrc.slice(start))
  const resolved: string[] = []
  for (const a of args) {
    const t = a.trim()
    if (!t) return null
    // Nested application resolves recursively; a declared type is already a runtime
    // binding and needs no translation.
    const nested = applyTypeArguments(t, declaredTypes)
    if (nested) {
      resolved.push(nested)
      continue
    }
    const prim = typeArgumentSource(t)
    if (prim) {
      resolved.push(prim)
      continue
    }
    if (declaredTypes.has(t)) {
      resolved.push(t)
      continue
    }
    return null // an argument we cannot represent — leave the annotation alone
  }
  return `${name}(${resolved.join(', ')})`
}

/**
 * A rewritten list part (a parameter, a destructured member, a literal's element), laid out as
 * its source was (#4564). The whitespace around it is kept when it holds a line break, and any
 * newline the rewrite dropped from inside it is appended, so the next part and everything after
 * the list stay on their own lines.
 *
 * The parameter rewrite used to return each part TRIMMED and join them with `,`, so a typed
 * parameter list over N lines became one line and every line number reported below it (lint,
 * runtime type errors, compile errors) was N-1 too early. A part that was not rewritten is
 * returned untouched, and one on a single line comes back exactly as rewritten, so single-line
 * output is byte-identical to what it was.
 */
function keepPartLayout(part: string, rewritten: string): string {
  if (rewritten === part) return part
  const lead = part.slice(0, part.length - part.trimStart().length)
  const trail = part.slice(part.trimEnd().length)
  const laidOut =
    (lead.includes('\n') && !/^\s/.test(rewritten) ? lead : '') +
    rewritten +
    (trail.includes('\n') && !/\s$/.test(rewritten) ? trail : '')
  return keepLineCount(part, laidOut)
}

/**
 * The whitespace a rebuilt `{ … }` / `[ … ]` puts inside its bracket: the source's own when it
 * spans lines (#4564), else the single space the rebuild always wrote.
 */
function edgeLayout(body: string, edge: 'start' | 'end'): string {
  // An all-whitespace body is both edges at once; count its newlines once.
  if (!body.trim()) return edge === 'start' && body.includes('\n') ? body : ' '
  const ws =
    edge === 'start'
      ? body.slice(0, body.length - body.trimStart().length)
      : body.slice(body.trimEnd().length)
  return ws.includes('\n') ? ws : ' '
}

/** Top-level comma split, untrimmed — see `splitTopLevel` in strip-comments. */
function splitParameters(params: string): string[] {
  return splitTopLevel(params)
}

/**
 * Process a parameter string, transforming : to = for required params
 * and recursively handling nested arrow functions
 */
function processParamString(
  params: string,
  ctx: {
    requiredParams: Set<string>
    typeNameOptionals: Set<string>
    // Threaded through so a type argument can be recognised and hoisted; both are
    // optional so every existing caller keeps working untouched.
    declaredTypes?: Set<string>
    hoistedTypeArgs?: HoistedTypeArg[]
    unsafeFunctions: Set<string>
    safeFunctions: Set<string>
    maxParenDepth?: number
    parenDepth?: number
    work?: TransformWork
    /** For locating an error in a parameter (every caller passes it). */
    originalSource?: string
    refuseTypedDefaults?: boolean
    refuseShapeAnnotations?: boolean
    refuseRestAnnotations?: boolean
    refuseSafetyMarkers?: boolean
    jsPatterns?: boolean
    nestedPatterns?: string[]
  },
  trackRequired: boolean
): string {
  // First recursively process any nested arrow functions
  const withArrows = transformParenExpressions(params, {
    originalSource: params,
    requiredParams: ctx.requiredParams,
    typeNameOptionals: ctx.typeNameOptionals,
    unsafeFunctions: ctx.unsafeFunctions,
    safeFunctions: ctx.safeFunctions,
    // Carried across this re-entry: a fresh ctx here reset the count, a second way around
    // the bound.
    maxParenDepth: ctx.maxParenDepth,
    parenDepth: (ctx.parenDepth ?? 0) + 1,
    work: ctx.work,
    refuseTypedDefaults: ctx.refuseTypedDefaults,
    refuseShapeAnnotations: ctx.refuseShapeAnnotations,
    refuseRestAnnotations: ctx.refuseRestAnnotations,
    refuseSafetyMarkers: ctx.refuseSafetyMarkers,
    jsPatterns: ctx.jsPatterns,
    nestedPatterns: ctx.nestedPatterns,
  }).source

  // Now split and process each parameter
  const paramList = splitParameters(withArrows)
  let sawOptional = false
  const seenNames = new Set<string>()

  // Helper to check for duplicate names
  const checkDuplicate = (name: string) => {
    if (trackRequired && /^\w+$/.test(name)) {
      if (seenNames.has(name)) {
        throw new Error(`Duplicate parameter name '${name}'`)
      }
      seenNames.add(name)
    }
  }

  const processed = paramList.map((param) => {
    const trimmed = param.trim()
    if (!trimmed) return param

    // Destructured parameters, in both spellings the language accepts:
    //
    //   TJS:  { name: 'Clara', age = 30 }            — members carry EXAMPLES
    //   TS:   { name, age }: { name: '', age: 0 }    — a plain pattern, then a type
    //
    // The second form must have its annotation SPLIT OFF rather than descended into. Testing
    // `startsWith('{') && endsWith('}')` matched the whole of `{ a, b }: { a: 0, b: 0 }` as
    // one pattern, so the colon-shorthand rewrite ran inside the TYPE — emitting
    // `{ a, b }: { a: 0, b = 0 }`, which is not JavaScript, and leaving the annotation in the
    // output. `fromTS` emits exactly this shape for a destructured TS parameter, so the
    // converter was producing TJS that TJS could not read. Invisible while the JS output came
    // from `ts.transpileModule` — nothing ran our parser over it (`no-ts-emitter.test.ts`).
    //
    // The annotation is not JavaScript, so it leaves the parameter list, but it is KEPT, in a
    // marker comment after the pattern (`DESTRUCTURED_SHAPE_MARK`): the emitter checks the
    // argument against it and then destructures (#3434). It used to be dropped outright, with
    // a comment claiming it was "captured separately for metadata" — nothing captured it, so
    // `({ w, h }: { w: 0, h: 0 })` checked nothing and `d({ w: 'x' })` returned NaN. That is
    // the shape `fromTS` emits for every typed destructured TypeScript parameter.
    if (trackRequired && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
      const open = trimmed[0]
      const masked = maskLiterals(trimmed)
      let depth = 0
      let end = -1
      for (let i = 0; i < masked.length; i++) {
        const c = masked[i]
        if (c === '{' || c === '[') depth++
        else if (c === '}' || c === ']') {
          depth--
          if (depth === 0) {
            end = i
            break
          }
        }
      }
      if (end !== -1) {
        const inner = trimmed.slice(1, end)
        const rest = trimmed.slice(end + 1).trim()
        const processedInner = processDestructuredObjectParams(inner, ctx)
        const pattern =
          open === '{' ? `{ ${processedInner} }` : `[ ${processedInner} ]`
        // `: T` is a type annotation, kept in a marker for the emitter; `= v` is a real
        // default and is kept as code. The annotation is written with `markerText`, so one
        // that holds a `*/` rides too (it used to be erased, silently: #5184).
        if (rest.startsWith(':')) {
          // `{ a }: T = {}` — the default after the type is CODE and stays. (Erasing the
          // whole tail used to drop it too, so the parameter lost its default.)
          const tail = rest.slice(1)
          const eq = topLevelDefaultEquals(tail)
          const annotation = (eq === -1 ? tail : tail.slice(0, eq)).trim()
          const dflt = eq === -1 ? '' : ` ${tail.slice(eq).trim()}`
          // Consumed by the emitter for an object or array pattern at any position: it
          // names the argument, checks it against this annotation, then destructures
          // (#3434, #3443, #3497).
          const consumed = open === '{' || open === '['
          if (consumed && annotation && ctx.refuseShapeAnnotations) {
            const inline =
              annotation.startsWith('{') || annotation.startsWith('[')
            throw new SyntaxError(
              `AJS does not support a type annotation on a destructured parameter ` +
                `(\`${trimmed.slice(
                  0,
                  end + 1
                )}: ${annotation}\`): the type would not ` +
                `reach the agent's input schema, so it would check nothing.\n\n` +
                (inline
                  ? `  Write the examples in the pattern itself:  ${annotation}\n\n` +
                    `That declares each member required, typed by its example.`
                  : `  Write an example for each member in the pattern:  { name: '', count: 0 }`),
              locAt(ctx.originalSource ?? params, 0),
              ctx.originalSource ?? params
            )
          }
          return consumed && annotation
            ? `${pattern} /*${DESTRUCTURED_SHAPE_MARK}${markerText(
                annotation
              )}*/${dflt}`
            : `${pattern}${dflt}`
        }
        return rest ? `${pattern} ${rest}` : pattern
      }
    }

    // A rest parameter: `...args: [0]` -> `...<marker holding "[0]">args`.
    // JavaScript forbids a default on a rest parameter, so the annotation cannot become one
    // the way an ordinary parameter's does; it rides to the emitter in a marker comment
    // (`REST_TYPE_MARK`), as a destructured parameter's type does.
    //
    // AJS: REFUSED (`refuseRestAnnotations`, passed by `parseAgentSource`). AJS has no rest
    // parameters and nothing on its path reads the marker, so the annotation would check
    // nothing. Pinned by the construct ratchet in `eval-no-transpile-execution.test.ts`.
    if (trimmed.startsWith('...')) {
      // The colon is looked for with comments and literals masked. Read raw, the colon of
      // `...xs /* note: all */: [0]` was the one in the comment, and the parameter came out
      // as an unterminated comment.
      const restColonPos = findTopLevelColon(maskLiterals(trimmed))
      if (restColonPos !== -1) {
        const restName = trimmed.slice(0, restColonPos).trim()
        // A DEFAULT on a rest param is meaningless, and silently dropping it is the
        // "looks like it does something" failure this project treats as worse than an
        // error. JS rejects `...xs = [1]` outright — but the annotated form
        // `...xs: number[] = [1]` slipped past, because the annotation leaves the code here
        // and the leftover `= [1]` went with it. `f()` returned `[]`, not `[1]`.
        //
        // A rest parameter is ALWAYS bound, to `[]` when no arguments are passed, so
        // there is no absent case for a default to fill.
        const annotation = trimmed.slice(restColonPos + 1)
        const eq = topLevelAssignment(annotation)
        if (eq !== -1) {
          throw new SyntaxError(
            `A rest parameter cannot have a default. \`${restName}\` is always bound — ` +
              `to \`[]\` when no arguments are passed — so \`= ${annotation
                .slice(eq + 1)
                .trim()}\` could never apply.\n\n` +
              `  Drop it:  ${restName}: ${annotation.slice(0, eq).trim()}\n\n` +
              `JavaScript rejects \`${restName} = …\` for the same reason; only the ` +
              `annotated spelling slipped through.`,
            locAt(trimmed, 0)
          )
        }
        const type = annotation.trim()
        if (ctx.refuseRestAnnotations) {
          const name = restName.replace(/^\.\.\.\s*/, '')
          throw new SyntaxError(
            `AJS does not support a type annotation on a rest parameter ` +
              `(\`${restName}: ${type}\`): AJS has no rest parameters, so the type ` +
              `would check nothing.\n\n` +
              `  Take the list as one parameter:  ${name}: ${
                type || '[0]'
              }\n\n` +
              `That declares a required list, each item typed by the example.`,
            locAt(ctx.originalSource ?? params, 0),
            ctx.originalSource ?? params
          )
        }
        // `...xs:` with nothing after the colon carries no type; as before, it is `...xs`.
        if (!type) return restName
        // `number[]` -> `[0.0]`, the rewrite an ordinary annotation gets (the emitter used to
        // repeat it, because it read this annotation from the original source). The marker
        // goes right after the `...` with no space, so removing it leaves `...args` exactly.
        return `.../*${REST_TYPE_MARK}${markerText(
          rewriteArraySuffix(type) ?? type
        )}*/${restName.slice(3)}`
      }
      return param
    }

    // Handle optional param syntax: x?: type -> x = type (not required)
    const optionalMatch = trimmed.match(/^(\w+)\s*\?\s*:\s*(.+)$/)
    if (optionalMatch) {
      const [, name, type] = optionalMatch
      checkDuplicate(name)
      sawOptional = true
      // `x?: '' || null` is a type position too (#3148). Once rewritten to `x = '' || null`
      // it is indistinguishable from a real default, so it is checked here, on the raw text.
      // This branch has no offset; the whole `name?: type` text is searched for, which is far
      // less likely to match elsewhere than the type alone.
      if (type.includes('||')) {
        let node: any
        try {
          node = parseExpressionAt(type, 0, { ecmaVersion: 'latest' })
        } catch {
          node = undefined
        }
        if (node && node.end === type.trim().length && orInType(node)) {
          const original = ctx.originalSource ?? params
          const at = original.indexOf(trimmed)
          throw new SyntaxError(
            orInTypeMessage(type.trim()),
            locAt(original, at >= 0 ? at : 0),
            original
          )
        }
      }
      // Optional params are NOT tracked as required.
      //
      // `n?: number` legitimately becomes `n = number` HERE: this string feeds the acorn
      // parse, and inference reads that identifier to learn the type. Dropping it would
      // silently degrade the param to `any` — which is why the fix is not in this file.
      //
      // The EMITTER deletes the dangling default, so the type survives inference and the
      // emitted JS is `function g(n)` — a genuinely optional parameter, which is what
      // `n?: number` means. Before that, `g()` threw `number is not defined` at call time.
      // It is recorded here rather than detected there because `n?: MyThing` and
      // `x = someVar` produce byte-identical AST; only this branch knows the difference.
      if (isTypeNameAnnotation(type)) {
        ctx.typeNameOptionals.add(name)
        return `${name} = ${type} ${PARAM_TYPENAME_MARKER}`
      }
      return `${name} = ${type}`
    }

    // `name: Type = default` (#3596, from tosijs-native): a TYPE and a separate DEFAULT,
    // TypeScript's spelling. Checked against Type, optional, defaulting to `default`. It was a
    // bare "Unexpected token" (the default branch below expects `name =`), and a literal union
    // could not have a default at all (`mode = 'grant'` makes the type `string`). The type
    // rides to the emitter in a marker (`TYPED_DEFAULT_MARK`), as a destructured annotation
    // does; the default stays JavaScript.
    if (trackRequired) {
      const tColon = findTopLevelColon(trimmed)
      const tName = tColon === -1 ? '' : trimmed.slice(0, tColon).trim()
      if (tColon !== -1 && /^[A-Za-z_$][\w$]*$/.test(tName)) {
        const afterColon = trimmed.slice(tColon + 1)
        const eq = topLevelDefaultEquals(afterColon)
        if (eq !== -1) {
          const annotation = rewriteTypeArguments(
            afterColon.slice(0, eq).trim(),
            ctx
          )
          const dflt = afterColon.slice(eq + 1).trim()
          if (annotation && dflt) {
            if (ctx.refuseTypedDefaults)
              throw new SyntaxError(
                `AJS does not support a typed parameter with a default yet ` +
                  `(\`${tName}: ${annotation} = ${dflt}\`): the type would not reach the ` +
                  `agent's input schema, so it would check nothing.\n\n` +
                  `  Use the default as the example:  ${tName} = ${dflt}\n\n` +
                  `That declares the parameter optional, typed by its default.`,
                locAt(ctx.originalSource ?? params, 0),
                ctx.originalSource ?? params
              )
            checkDuplicate(tName)
            sawOptional = true
            return `${tName} /*${TYPED_DEFAULT_MARK}${markerText(
              annotation
            )}*/ = ${dflt}`
          }
        }
      }
    }

    // Check if param already has a default value (x = value)
    if (!hasColonNotEquals(trimmed)) {
      // Has equals sign (default value) - this is optional
      // Extract name from "name = value" pattern
      const eqMatch = trimmed.match(/^(\w+)\s*=/)
      if (eqMatch) {
        checkDuplicate(eqMatch[1])
      }
      sawOptional = true
      return param
    }

    // Handle required param syntax: x: type -> x = type (tracked as required)
    const colonPos = findTopLevelColon(trimmed)
    if (colonPos !== -1) {
      const name = trimmed.slice(0, colonPos).trim()
      const afterColon = trimmed.slice(colonPos + 1)

      const type = rewriteTypeArguments(afterColon.trim(), ctx)

      checkDuplicate(name)

      // Required param after optional — warn but allow.
      // TypeScript permits this, and the TS→TJS converter can produce it
      // when earlier params degrade to 'any' (bare name, no : or =).
      if (sawOptional && trackRequired && /^\w+$/.test(name)) {
        // Allow it — JavaScript handles this fine (caller passes undefined)
      }

      // `x: T | undefined` is OPTIONAL. The union spells "or absent", which is what the
      // converter emits for a TypeScript optional — `?:` cannot be used there because it
      // means "defaults to this example" (TJS-SYNTAX.md).
      //
      // It used to be recorded as REQUIRED, so the emitted metadata said `required: true`
      // for a parameter the converter had just described as optional. That disagreement is
      // what motivated switching the converter to `?:`, which fixed the metadata by
      // introducing a behaviour bug — a bad trade. Fixed here instead, at the one place that
      // knows the annotation contained `undefined`.
      //
      // The emitted JS is unaffected: the param still carries the marker, so the whole
      // dangling `= T | undefined` is stripped and the parameter is genuinely optional.
      if (trackRequired && /^\w+$/.test(name)) {
        if (isOptionalUnion(type)) {
          // The OPTIONAL marker, not the required one. `required` in the emitted metadata is
          // driven by which marker is recorded here, not by `requiredParams` — so marking it
          // required is what made the metadata contradict the converter.
          ctx.typeNameOptionals.add(name)
          return `${name} = ${type} ${PARAM_TYPENAME_MARKER}`
        }
        ctx.requiredParams.add(name)
        return `${name} = ${type} ${PARAM_REQUIRED_MARKER}`
      }
      return `${name} = ${type}`
    }

    return param
  })

  return processed.map((out, k) => keepPartLayout(paramList[k], out)).join(',')
}

/**
 * Does a type annotation spell "or absent" as a top-level union with `undefined`?
 *
 * `fromTS` emits `name: T | undefined` for a TypeScript optional. Depth-aware so a nested
 * `Foo<A | undefined>` — where the parameter itself is required — is not misread.
 */
function isOptionalUnion(type: string): boolean {
  return splitTopLevelTrimmed(type, '|').some((p) => p === 'undefined')
}

/**
 * Is the value after a `:` in a destructuring pattern a RENAME rather than a member example?
 *
 * `{ a: b }` and `{ a: b = 1 }` rebind `a` as `b` — plain JavaScript, and the only reading
 * available: a dictionary member's value must be a pure literal (`docs/dictionary-defaults.md`
 * §6.1), which an identifier is not.
 *
 * The keyword literals are the trap. `null`, `true`, `false` and `undefined` are lexically
 * identifiers or identifier-shaped, but they are values, so `{ x: null }` IS a member. So are
 * `NaN` and `Infinity`, which are genuinely bindings on the global object but are used as
 * literals everywhere and would read as renames without being named here.
 */
const LITERAL_KEYWORDS = new Set([
  'null',
  'true',
  'false',
  'undefined',
  'NaN',
  'Infinity',
])

function isDestructuringRename(value: string): boolean {
  // `ident`, or `ident = <default>` — but not `ident.foo`, `ident(…)`, `ident ? …`, which
  // are expressions and therefore not valid on either reading.
  const m = /^([A-Za-z_$][\w$]*)\s*(=(?!=)[\s\S]*)?$/.exec(value.trim())
  return !!m && !LITERAL_KEYWORDS.has(m[1])
}

/**
 * Is `value`, after `key:` in a destructured parameter, a nested object or array PATTERN by
 * JavaScript's grammar: `[c]`, `{ c }`, `{ c: d }`, `[c, ...r] = []`, `{}`? Asked of acorn
 * rather than a scan, so a default holding strings, regexes or arrows is read exactly. A value
 * only TJS can read (`{ w: 0 }`, `[0]`: a literal is not a binding target) is not a pattern.
 */
function isNestedPattern(value: string): boolean {
  const v = value.trim()
  if (v[0] !== '{' && v[0] !== '[') return false
  const probe = `(${v}) => 0`
  try {
    const node = parseExpressionAt(probe, 0, { ecmaVersion: 'latest' })
    return node.type === 'ArrowFunctionExpression' && node.end === probe.length
  } catch {
    return false
  }
}

/**
 * Process destructured object/array parameters
 *
 * In TJS destructuring patterns:
 * - `name: 'Clara'` means required param with example (transforms to `name = 'Clara'`)
 * - `age = 30` means optional param with default (stays as `age = 30`)
 * - Nested objects like `address: { street: '9 High St', zip = '0000' }` are tricky:
 *   the inner object is a value (object literal), not a pattern, so we transform it back
 *
 * Key insight: In destructuring, `foo: value` at top level is a required param,
 * but at nested levels within an object value, `:` is normal object literal syntax.
 *
 * Order does NOT matter in objects (unlike positional function params).
 */
function processDestructuredObjectParams(
  inner: string,
  ctx: {
    requiredParams: Set<string>
    typeNameOptionals: Set<string>
    unsafeFunctions: Set<string>
    safeFunctions: Set<string>
    jsPatterns?: boolean
    nestedPatterns?: string[]
    /** AJS: refuse literal patterns nested deeper (see MAX_PAREN_DEPTH); TJS: none */
    maxParenDepth?: number
    originalSource?: string
  }
): string {
  const depthLimit: PatternDepth | undefined =
    ctx.maxParenDepth === undefined
      ? undefined
      : { max: ctx.maxParenDepth, source: ctx.originalSource ?? inner }
  // Split on commas at the top level (respecting nested braces)
  const parts = splitParameters(inner)

  const processed = parts.map((part) => {
    const trimmed = part.trim()
    if (!trimmed) return part

    // In JavaScript, `b: [c]` and `b: { c } = {}` are nested destructuring: they bind `c`,
    // not `b`. Checked FIRST, because the two matches below take any bracketed value for an
    // example literal (#4741).
    const memberValue = /^\w+\s*:\s*([\s\S]+)$/.exec(trimmed)?.[1]
    if (ctx.jsPatterns && memberValue && isNestedPattern(memberValue)) {
      ctx.nestedPatterns?.push(trimmed)
      return part
    }

    // Check for nested destructured object: name: { ... }
    // The inner { ... } is an object literal value, not a destructuring pattern
    const nestedObjectMatch = trimmed.match(/^(\w+)\s*:\s*(\{[\s\S]*\})$/)
    if (nestedObjectMatch) {
      const [, name, objectLiteral] = nestedObjectMatch
      // Process the inner object as an object literal (transform = to : for values)
      const processedLiteral = processObjectLiteralValue(
        objectLiteral,
        1,
        depthLimit
      )
      ctx.requiredParams.add(name)
      return `${name} = ${processedLiteral} ${PARAM_REQUIRED_MARKER}`
    }

    // Check for nested destructured array: name: [ ... ]
    const nestedArrayMatch = trimmed.match(/^(\w+)\s*:\s*(\[[\s\S]*\])$/)
    if (nestedArrayMatch) {
      const [, name, arrayLiteral] = nestedArrayMatch
      // Process the inner array as an array literal
      const processedLiteral = processArrayLiteralValue(
        arrayLiteral,
        1,
        depthLimit
      )
      ctx.requiredParams.add(name)
      return `${name} = ${processedLiteral} ${PARAM_REQUIRED_MARKER}`
    }

    // Handle simple colon syntax: name: 'value' -> name = 'value' (required)
    const colonMatch = trimmed.match(/^(\w+)\s*:\s*([\s\S]+)$/)
    if (colonMatch && isDestructuringRename(colonMatch[2])) {
      // `{ message: message_ }` is a destructuring RENAME, not a dictionary member, and
      // rewriting it to `{ message = message_ }` changes what the function binds: it declares
      // `message` (defaulted from a name that no longer exists) instead of `message_`.
      //
      // The distinction is not a heuristic — `docs/dictionary-defaults.md` §6.1 requires a
      // member's value to be a pure literal, and excludes "identifiers referencing live
      // objects" by name. So an identifier after the colon can only ever be a rename.
      //
      // Worth stating how this presented, because the loud half was the lucky half. Two effect
      // files failed to parse, because the renamed binding collided with a `const` of the
      // original name in the body. Where there is no collision the rewrite still happens and
      // the emitted code PARSES — `{ size: size_ = 8 }` became `{ size = size_ = 8 }`, which
      // binds `size` and assigns to an undeclared `size_`. Silent, and in converted output.
      return part
    }
    if (colonMatch) {
      const [, name, value] = colonMatch
      ctx.requiredParams.add(name)
      return `${name} = ${value} ${PARAM_REQUIRED_MARKER}`
    }

    // Handle equals syntax: name = value (optional, already valid JS)
    // Just preserve it as-is
    return part
  })

  return processed.map((out, k) => keepPartLayout(parts[k], out)).join(', ')
}

/**
 * Process an object literal value (nested inside destructuring)
 *
 * In object literals, TJS allows `=` for optional values:
 *   { street: '9 High St', zip = '0000' }
 *
 * This must become valid JS object literal syntax:
 *   { street: '9 High St', zip: '0000' }
 *
 * (The `=` is TJS shorthand indicating the value is optional/has default,
 * but in an object literal context it must use `:`)
 */
/**
 * How deep the literal helpers below may recurse (AJS only). Each level re-splits what is inside
 * it, so N nested levels are quadratic: an 8 KB parameter of 2000 nested `{a:` took 343 ms to
 * preprocess while the work meter counted 4 units a character (0.14.4 security review L2).
 * Like MAX_PAREN_DEPTH, the bound is enforced by the recursion itself.
 */
interface PatternDepth {
  max: number
  source: string
}

function enterPatternLevel(depth: number, limit?: PatternDepth): void {
  if (limit && depth > limit.max)
    throw new SyntaxError(
      `Parameter patterns nest more than ${limit.max} deep. That is refused before ` +
        `parsing, which is super-linear in nesting depth.`,
      locAt(limit.source, 0),
      limit.source
    )
}

function processObjectLiteralValue(
  literal: string,
  depth = 0,
  limit?: PatternDepth
): string {
  enterPatternLevel(depth, limit)
  // Remove outer braces, process content, restore braces
  const body = literal.slice(1, -1)
  const inner = body.trim()
  const parts = splitParameters(inner)

  const processed = parts.map((part) => {
    const trimmed = part.trim()
    if (!trimmed) return part

    // Handle nested objects: key: { ... } or key = { ... }
    const nestedObjColonMatch = trimmed.match(/^(\w+)\s*:\s*(\{[\s\S]*\})$/)
    if (nestedObjColonMatch) {
      const [, key, nested] = nestedObjColonMatch
      return `${key}: ${processObjectLiteralValue(nested, depth + 1, limit)}`
    }
    const nestedObjEqualsMatch = trimmed.match(/^(\w+)\s*=\s*(\{[\s\S]*\})$/)
    if (nestedObjEqualsMatch) {
      const [, key, nested] = nestedObjEqualsMatch
      return `${key}: ${processObjectLiteralValue(nested, depth + 1, limit)}`
    }

    // Handle nested arrays: key: [ ... ] or key = [ ... ]
    const nestedArrColonMatch = trimmed.match(/^(\w+)\s*:\s*(\[[\s\S]*\])$/)
    if (nestedArrColonMatch) {
      const [, key, nested] = nestedArrColonMatch
      return `${key}: ${processArrayLiteralValue(nested, depth + 1, limit)}`
    }
    const nestedArrEqualsMatch = trimmed.match(/^(\w+)\s*=\s*(\[[\s\S]*\])$/)
    if (nestedArrEqualsMatch) {
      const [, key, nested] = nestedArrEqualsMatch
      return `${key}: ${processArrayLiteralValue(nested, depth + 1, limit)}`
    }

    // Transform equals to colon for simple values: key = value -> key: value
    const equalsMatch = trimmed.match(/^(\w+)\s*=\s*([\s\S]+)$/)
    if (equalsMatch) {
      const [, key, value] = equalsMatch
      return `${key}: ${value}`
    }

    // Colon syntax is already valid: key: value
    return part
  })

  return `{${edgeLayout(body, 'start')}${processed
    .map((out, k) => keepPartLayout(parts[k], out))
    .join(', ')}${edgeLayout(body, 'end')}}`
}

/**
 * Process an array literal value (nested inside destructuring)
 * Similar to processObjectLiteralValue but for arrays
 */
function processArrayLiteralValue(
  literal: string,
  depth = 0,
  limit?: PatternDepth
): string {
  enterPatternLevel(depth, limit)
  // Remove outer brackets, process content, restore brackets
  const body = literal.slice(1, -1)
  const inner = body.trim()
  const parts = splitParameters(inner)

  const processed = parts.map((part) => {
    const trimmed = part.trim()
    if (!trimmed) return part

    // Handle nested objects
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      return processObjectLiteralValue(trimmed, depth + 1, limit)
    }

    // Handle nested arrays
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return processArrayLiteralValue(trimmed, depth + 1, limit)
    }

    // Array elements are just values, no transformation needed
    return part
  })

  return `[${edgeLayout(body, 'start')}${processed
    .map((out, k) => keepPartLayout(parts[k], out))
    .join(', ')}${edgeLayout(body, 'end')}]`
}

/**
 * Check if param has a top-level colon but no top-level equals
 * This distinguishes x: type from x = type and handles nested structures
 */
function hasColonNotEquals(param: string): boolean {
  let depth = 0
  let hasColon = false
  let hasEquals = false
  let inString = false
  let stringChar = ''

  for (let i = 0; i < param.length; i++) {
    const char = param[i]

    if (!inString && (char === "'" || char === '"' || char === '`')) {
      inString = true
      stringChar = char
      continue
    }
    if (inString) {
      if (char === stringChar && !isEscapedAt(param, i)) inString = false
      continue
    }

    if (char === '(' || char === '{' || char === '[') {
      depth++
    } else if (char === ')' || char === '}' || char === ']') {
      depth--
    } else if (depth === 0) {
      if (char === ':') hasColon = true
      if (char === '=' && param[i + 1] !== '>') hasEquals = true // Ignore =>
    }
  }

  return hasColon && !hasEquals
}

/**
 * Find the position of the first top-level colon in a param
 */
function findTopLevelColon(param: string): number {
  let depth = 0
  let inString = false
  let stringChar = ''

  for (let i = 0; i < param.length; i++) {
    const char = param[i]

    if (!inString && (char === "'" || char === '"' || char === '`')) {
      inString = true
      stringChar = char
      continue
    }
    if (inString) {
      if (char === stringChar && !isEscapedAt(param, i)) inString = false
      continue
    }

    if (char === '(' || char === '{' || char === '[') {
      depth++
    } else if (char === ')' || char === '}' || char === ']') {
      depth--
    } else if (depth === 0 && char === ':') {
      return i
    }
  }

  return -1
}

/**
 * Preprocess source to handle custom syntax extensions
 *
 * Transforms:
 *   function foo(x: 'example') { }
 * Into:
 *   function foo(x = 'example') { }
 * And tracks that 'x' is a required parameter.
 *
 * Also handles return type annotation:
 *   function foo(x: 'example') -> { result: 'string' } { }
 */
