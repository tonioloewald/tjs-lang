/**
 * Every diagnostic TJS reports has a stable CODE, and this is the one table of them (#4585).
 *
 * `tjs check` used to print three shapes of message: lint warnings (`line N: … (rule)`),
 * compiler warnings (a bare string, no line, no name) and test outcomes (`'name':N could not
 * run`). A tool that consumes them (tosijs-native's check wrapper, an editor, a CI annotation
 * step, a ratchet) had to parse the human text, and the wrapper once silently dropped the
 * compiler's warnings because they came in the shape it did not read. A suppression has the
 * same need: `// tjs-ignore <code>: <reason>` must be able to NAME the warning it silences.
 *
 * So each warning site builds a `Diagnostic` with its code and its line where it is raised,
 * and the code is checked against this table by the type (`DiagnosticCode`). A code is a
 * promise: once published, it keeps meaning the same thing, and a retired one stays here as
 * `reserved` rather than being reused.
 *
 * Dependency-free on purpose: the linter, the emitter and the CLI all import it.
 */

/** How serious a diagnostic is. `note` is advice: printed by `--json`, never counted. */
export type DiagnosticSeverity = 'error' | 'warning' | 'note'

/** Who reports a code. */
export type DiagnosticKind =
  | 'compiler'
  | 'lint'
  | 'test'
  | 'error'
  | 'suppression'

export interface DiagnosticCodeInfo {
  kind: DiagnosticKind
  /** The usual severity. Lint rules can be errors under `TjsStrict`, or notes. */
  severity: DiagnosticSeverity
  /** One line: what the code means. */
  description: string
  /** Set when nothing reports the code today: why it is kept. */
  reserved?: string
}

/**
 * THE table. Order is presentation order (DOCS-TJS.md lists it the same way).
 *
 * Adding a warning: add its code here, then build the `Diagnostic` at the site with that code
 * and the user's line. `src/lang/diagnostics.test.ts` fails on a code that nothing reaches
 * unless it is marked `reserved`, and the type refuses a code that is not here.
 */
export const DIAGNOSTIC_CODES = {
  // --- Compiler warnings --------------------------------------------------------------------
  'asi-hazard': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'A line starts with `(`, `[` or a backtick; JavaScript would join it to the line above, TJS keeps it a separate statement.',
  },
  'switch-advisory': {
    kind: 'compiler',
    severity: 'warning',
    description:
      '`switch` keeps JavaScript semantics (fallthrough, one shared scope); `given` is the .tjs form.',
  },
  'given-no-arms': {
    kind: 'compiler',
    severity: 'warning',
    description: 'A `given` with no arms can never do anything.',
  },
  'date-call': {
    kind: 'compiler',
    severity: 'warning',
    description:
      '`Date(…)` called without `new` ignores its arguments and returns the current time as a string.',
  },
  'new-function': {
    kind: 'compiler',
    severity: 'warning',
    description:
      '`new Function()` evaluates source with full ambient authority (flagged, not rewritten).',
  },
  'unsafe-deprecated': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'The `unsafe` marker is deprecated; use the named escape (`LegacyDate(x)`, …).',
  },
  'return-example-unparsed': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'A return example could not be parsed, so the return value is unchecked.',
  },
  'type-unresolved': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'A parameter annotation names nothing TJS can check at runtime, so the parameter is unchecked.',
  },
  'union-member-unresolved': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'A member of a union could not be resolved, so the whole union is unchecked.',
  },
  'destructured-type-unread': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'The type of a destructured parameter could not be read, so it is unchecked.',
  },
  'typed-default-unread': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'The type in `name: Type = default` could not be read, so the parameter is unchecked.',
  },
  'example-not-evaluated': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'An example that is an expression (a call, a member path) is not evaluated, so what it stands for is unchecked.',
  },
  'example-ref-undeclared': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'A Type example names something this file neither declares nor imports, so that member is unchecked.',
  },
  'predicate-unverified': {
    kind: 'compiler',
    severity: 'warning',
    description:
      'A Type/Generic predicate could not be verified; it compiled as a plain function (not fuel-bounded).',
  },
  'wasm-warning': {
    kind: 'compiler',
    severity: 'warning',
    description: 'A compile-time lint from a `wasm` block.',
    reserved:
      'the channel exists (wasm compile results carry warnings) but nothing produces one since the integer-division lint was retired',
  },

  // --- Test outcomes ------------------------------------------------------------------------
  'test-failed': {
    kind: 'test',
    severity: 'error',
    description: 'A `test` block ran and an expectation failed.',
  },
  'test-could-not-run': {
    kind: 'test',
    severity: 'warning',
    description:
      'A `test` block could not run here: it names something only the page or host provides (or a typo), or its module could not execute.',
  },
  'signature-example-failed': {
    kind: 'test',
    severity: 'error',
    description:
      'A function was called with its parameter examples and did not return its return example.',
  },
  'signature-example-inconclusive': {
    kind: 'test',
    severity: 'warning',
    description:
      'A signature example could not be evaluated here (an async function, a module that could not execute, or a function declared inside another function, which cannot be called from outside it).',
  },

  // --- Errors -------------------------------------------------------------------------------
  'syntax-error': {
    kind: 'error',
    severity: 'error',
    description: 'The source does not parse.',
  },
  'compile-error': {
    kind: 'error',
    severity: 'error',
    description:
      'TJS refuses a construct; the message names it and what to write instead.',
  },
  var: {
    kind: 'error',
    severity: 'error',
    description: '`var` is refused in .tjs; use `let` or `const`.',
  },
  eval: {
    kind: 'error',
    severity: 'error',
    description:
      '`eval()` is refused in .tjs; `Eval()` is the sandboxed evaluator.',
  },
  'date-object': {
    kind: 'error',
    severity: 'error',
    description:
      '`new Date()` is refused in .tjs; `LegacyDate(x)` keeps it deliberately.',
  },
  'new-local-class': {
    kind: 'error',
    severity: 'error',
    description:
      '`new X` on a class declared in the file is refused; a TJS class is called.',
  },
  'boxed-constructor': {
    kind: 'error',
    severity: 'error',
    description:
      '`new String/Number/Boolean(x)` is refused; `String(x)` for the value, `Object(x)` for a wrapper.',
  },
  'internal-error': {
    kind: 'error',
    severity: 'error',
    description:
      'The compiler produced output that does not parse: a compiler bug, not your code.',
  },

  // --- Lint rules (`lint()`; `tjs check` runs it on .tjs files) ------------------------------
  'no-unused-vars': {
    kind: 'lint',
    severity: 'warning',
    description:
      'A variable or parameter that is never read (exports count as read).',
  },
  'no-undef': {
    kind: 'lint',
    severity: 'warning',
    description:
      'A name that is never declared or imported and that no target (browser, worker, Node, Bun) provides: a typo, or a global a build or page was meant to supply. Declare it, import it, or name a supplied global in a `/* global NAME */` comment. An error under TjsStrict.',
  },
  'no-unreachable': {
    kind: 'lint',
    severity: 'warning',
    description: 'A statement after a `return` in the same block.',
  },
  'safe-assign-let-needs-type': {
    kind: 'lint',
    severity: 'warning',
    description:
      '`let x` with no value and no colon example (a note when it starts as null or undefined).',
  },
  'safe-assign-no-nullish': {
    kind: 'lint',
    severity: 'warning',
    description:
      '`null` or `undefined` assigned to a `let` whose example does not allow it.',
  },
  'safe-assign-type-mismatch': {
    kind: 'lint',
    severity: 'warning',
    description: 'A value of another type assigned to an annotated `let`.',
  },
  'dict-default-excess-key': {
    kind: 'lint',
    severity: 'warning',
    description:
      'A key a dictionary-default parameter does not declare (usually a typo).',
  },
  'call-argument-mismatch': {
    kind: 'lint',
    severity: 'warning',
    description:
      "An argument of another type passed to a function that is not top-level (its arguments are not checked at run time, so its parameters' examples are checked here).",
  },
  'call-argument-missing': {
    kind: 'lint',
    severity: 'warning',
    description:
      'A required argument, or a member of an object argument, left out of a call to a function that is not top-level.',
  },
  'parse-error': {
    kind: 'lint',
    severity: 'error',
    description:
      '`lint()` could not parse the source (`tjs check` reports `syntax-error` instead).',
  },

  // --- Suppressions ---------------------------------------------------------------------------
  'tjs-ignore': {
    kind: 'suppression',
    severity: 'warning',
    description:
      'A `tjs-ignore` comment with no reason, an unknown code, a code that is an error, or nothing to suppress on its line.',
  },
} as const satisfies Record<string, DiagnosticCodeInfo>

export type DiagnosticCode = keyof typeof DIAGNOSTIC_CODES

/**
 * One diagnostic. `line` and `column` are 1-based, in the source the user wrote.
 *
 * `message` says what is wrong; `remedy`, when there is one, is the worked example that fixes
 * it (often several lines of code). The legacy string form is `diagnosticText`.
 */
export interface Diagnostic {
  code: DiagnosticCode
  severity: DiagnosticSeverity
  message: string
  line?: number
  column?: number
  endLine?: number
  endColumn?: number
  remedy?: string
}

/** Is `code` in the table? */
export function isDiagnosticCode(code: string): code is DiagnosticCode {
  return Object.prototype.hasOwnProperty.call(DIAGNOSTIC_CODES, code)
}

/**
 * The codes `// tjs-ignore <code>: <reason>` may name: every warning code except
 * `tjs-ignore` itself (a bad or stale suppression cannot be suppressed). Errors cannot be
 * suppressed at all.
 */
export const SUPPRESSIBLE_CODES: readonly DiagnosticCode[] = (
  Object.keys(DIAGNOSTIC_CODES) as DiagnosticCode[]
).filter(
  (c) =>
    c !== 'tjs-ignore' &&
    DIAGNOSTIC_CODES[c].severity !== 'error' &&
    !('reserved' in DIAGNOSTIC_CODES[c])
)

/**
 * A diagnostic as the plain string `TJSTranspileResult.warnings` has always carried:
 * `Line N: message`, then the remedy on the lines below.
 */
export function diagnosticText(d: Diagnostic): string {
  return `${d.line ? `Line ${d.line}: ` : ''}${d.message}${
    d.remedy ? `\n${d.remedy}` : ''
  }`
}

/** 1-based line and column of offset `at` in `source`. */
export function lineColumnAt(
  source: string,
  at: number
): { line: number; column: number } {
  let line = 1
  let lineStart = 0
  for (let i = 0; i < at && i < source.length; i++)
    if (source.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  return { line, column: at - lineStart + 1 }
}
