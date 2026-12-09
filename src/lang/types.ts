/**
 * Type definitions for the Agent99 JavaScript transpiler
 */

import type { Node } from 'acorn'
import type { SeqNode } from '../builder'

// ============================================================================
// Type System Types
// ============================================================================

/** Represents a type extracted from value patterns */
export interface TypeDescriptor {
  /**
   * Set when an annotation could NOT be resolved to a runtime type and degraded to
   * `any` — carries the original text so tooling can say what was dropped and suggest
   * a remedy. Absent when `any` was asked for explicitly, because that isn't a
   * degradation: `any` means unconstrained and we honour it.
   */
  unresolved?: string
  /**
   * Set when an example was a call or a member path (`Math.round(1.0)`, `k.n`): it is not
   * evaluated at transpile time, so the type is `any`. Carries a short label of the
   * expression so the transpiler can report the parameter as unchecked (#4114).
   */
  unexamined?: string
  /**
   * For `kind: 'string'` declared with a REGEXP example (`s: /^\d{5}$/`) — the value
   * must be a string AND match. This is finer grain than TypeScript can express without
   * template-literal-type gymnastics, and unlike those it survives to runtime.
   */
  pattern?: string
  flags?: string
  /**
   * For `kind: 'literal-union'` — the members, as VALUES.
   *
   * A literal union is PRAGMATIC, not formal: membership is the language's `==`, so
   * `'yes' | 'no'` is satisfied by `new String('yes')`, and `+0 | +1` is identical to
   * `0 | 1` because the source-level narrowing does not survive into a value. Stored
   * canonicalised (boxed unwrapped, `undefined` folded to `null`) so an O(1) `Set`
   * membership test and the language's `==` cannot disagree.
   */
  values?: unknown[]
  kind:
    | 'literal-union'
    | 'string'
    | 'number'
    | 'integer'
    | 'non-negative-integer'
    | 'bigint'
    | 'boolean'
    | 'null'
    | 'undefined'
    | 'array'
    | 'object'
    | 'union'
    | 'function'
    | 'declared'
    /**
     * A Type IMPORTED from another module (#46). Distinct from `declared` because it is
     * checked at RUNTIME — `declaredTypes` is per-module, so the name cannot be resolved
     * statically, and the alternative to paying for a runtime check is degrading to `any`.
     */
    | 'declared-import'
    /**
     * A module-level `const X = …` whose initialiser can produce a runtime type —
     * `const Shape = Union('kind', { … })`, `const MaybeEmail = Nullable(TEmail)` (#45). Its
     * value is known only at runtime, so like an import it is checked with its own `.check`
     * when it IS a runtime type and left unchecked when it is not; unlike an import it can be
     * in TDZ when a function is called, so the check is sentinel-guarded like `declared`.
     */
    | 'declared-binding'
    | 'any'
  /**
   * For `kind: 'declared'` — the name of a `Type`/`Generic` declared in this module.
   * For `kind: 'declared-import'` — the imported binding's local name.
   * For `kind: 'declared-binding'` — the `const`'s name.
   * The check is `<name>.check(v)`, which already composes example-inferred structure
   * with the declared predicate (and gets `null` right, unlike raw `typeof`).
   */
  typeName?: string
  nullable?: boolean
  /** For arrays: the element type */
  items?: TypeDescriptor
  /** For objects: the shape */
  shape?: Record<string, TypeDescriptor>
  /** For unions: the member types */
  members?: TypeDescriptor[]
  /** For destructured parameters: full parameter descriptors */
  destructuredParams?: Record<string, ParameterDescriptor>
  /** For functions: declared parameters with names and inferred types */
  params?: Array<{ name: string; type: TypeDescriptor }>
  /** For functions: inferred return type. Concise arrow bodies infer from
   * the expression; block bodies and complex expressions stay `any`. */
  returns?: TypeDescriptor
  /**
   * With `kind: 'any'`: the value is a Promise, and this is what it resolves to. Set for
   * `Promise.resolve(x)` as an example and for what an `async` arrow returns (#4586). A
   * promise is not checked at run time, so the kind stays `any`; a declaration file states
   * `Promise<…>`.
   */
  promise?: TypeDescriptor
}

/** Describes a function parameter */
export interface ParameterDescriptor {
  name: string
  type: TypeDescriptor
  required: boolean
  default?: any
  /** The example value used to infer the type (for autocomplete) */
  example?: any
  description?: string
  /** Source location for error reporting */
  loc?: { start: number; end: number }
}

/** Describes a function's complete signature */
export interface FunctionSignature {
  name: string
  description?: string
  parameters: Record<string, ParameterDescriptor>
  returns?: TypeDescriptor
}

// ============================================================================
// Transpiler Options and Results
// ============================================================================

/** Options for the transpile function */
export interface TranspileOptions {
  /**
   * @internal The result of `parseAgentSource(source)`, when the caller already has it, so
   * the source is not parsed twice. `Eval` reads identifiers from the same parse; parsing
   * twice doubled its pre-fuel work at the size cap (0.14.0 final re-review 2).
   */
  parsed?: unknown
  /**
   * Refuse source over this many bytes BEFORE parsing it (default: no cap — trusted source).
   * Set it when transpiling UNTRUSTED source in-process: parsing runs before any budget, and
   * some hostile shapes cost super-linear time. `DEFAULT_MAX_SOURCE_BYTES` (8KB) is the value
   * the VM's own entries use. Better still, transpile on the caller's side or in a worker.
   */
  maxSourceBytes?: number
  /** Include source locations in output AST */
  sourceMaps?: boolean
  /**
   * The host's atoms (e.g. `vm.atoms`). Each atom call is checked against its declared
   * `inputSchema` (input names and required inputs), so a bad parameter fails HERE, with a message,
   * rather than running. Core atoms are checked without this; pass it for your own atoms.
   */
  atoms?: Record<string, { op: string; inputSchema?: unknown }>
  /**
   * What to say when the source calls a core atom that `atoms` (a VM's whole set) lacks. The
   * default names `coreAtoms`; `Eval` and `SafeFunction` name the capability instead, because
   * there the atoms follow the capabilities. Return `undefined` for the default.
   */
  missingAtom?: (name: string) => string | undefined
  /**
   * Compile-time builders, by the name the source uses: `{ pattern }` from tosijs-pattern. A
   * call chain on one whose arguments are all written out (`pattern.text('$').number()`) is RUN
   * by the transpiler, and what it builds (its `toJSON()`) is written into the agent as data;
   * a `const` built this way can be used in building another. The builder never reaches the
   * VM. See `src/lang/builders.ts`.
   *
   * This runs the builder's code on what the source says: if the source is not yours, hand it
   * only builders that are safe on untrusted input.
   */
  builders?: Record<string, unknown>
  /**
   * Names the HOST puts in scope without a declaration in the source, such as `Eval`'s context
   * keys. A read of any other undeclared name is a transpile error (#4002).
   */
  globals?: readonly string[]
  /** Filename for error messages */
  filename?: string
  /** Whether to use strict type checking */
  strict?: boolean
}

/** Result of transpilation */
export interface TranspileResult {
  /** The Agent99 AST */
  ast: SeqNode
  /** The function signature with types */
  signature: FunctionSignature
  /** Source map (if enabled) */
  sourceMap?: SourceMap
  /** Warnings (non-fatal issues) */
  warnings: TranspileWarning[]
}

/** A non-fatal warning during transpilation */
export interface TranspileWarning {
  message: string
  line: number
  column: number
  source?: string
}

/**
 * Per-declaration report of whether a `Type`/`Generic` predicate body verified
 * as predicate-safe (→ compiled to a fuel-bounded, DoS-safe native guard) or
 * fell back to a plain unverified function (still valid — TJS ⊇ JS — but not
 * fuel-bounded or safe to run on untrusted data). Surfaced on the transpile
 * result so tools can flag unverifiable predicates.
 */
export interface PredicateVerification {
  /** The `Type` / `Generic` declaration name. */
  name: string
  kind: 'Type' | 'Generic'
  /** True → verified + compiled to a native guard; false → raw-function fallback. */
  verified: boolean
  /** When `!verified`, the verifier's reason(s). */
  reason?: string
  /** When `!verified`, how to make it verifiable (or accept that it is not), as a worked example. */
  remedy?: string
}

/** Source map for debugging */
export interface SourceMap {
  version: 3
  file: string
  sources: string[]
  mappings: string
}

// ============================================================================
// Error Types
// ============================================================================

/** Base class for transpiler errors with source location */
export class TranspileError extends Error {
  line: number
  column: number
  source?: string
  filename?: string
  /** The message without the ` at file:line:column` suffix `message` carries. */
  bareMessage: string
  /**
   * The diagnostic code (`src/lang/diagnostics.ts`) when the site names one, such as `var`
   * or `date-object`; a reporter falls back to `syntax-error` / `compile-error`.
   */
  code?: string

  constructor(
    message: string,
    location: { line: number; column: number },
    source?: string,
    filename?: string
  ) {
    const loc = `${filename || '<source>'}:${location.line}:${location.column}`
    super(`${message} at ${loc}`)
    this.name = 'TranspileError'
    this.bareMessage = message
    this.line = location.line
    this.column = location.column
    this.source = source
    this.filename = filename
  }
}

/** Syntax error during parsing */
export class SyntaxError extends TranspileError {
  constructor(
    message: string,
    location: { line: number; column: number },
    source?: string,
    filename?: string
  ) {
    super(message, location, source, filename)
    this.name = 'SyntaxError'
  }

  /**
   * Format the error with source context for better debugging
   * Shows the problematic line with a caret pointing to the error location
   */
  formatWithContext(contextLines = 2): string {
    if (!this.source) return this.message

    const lines = this.source.split('\n')
    const errorLine = this.line - 1 // 0-indexed
    const startLine = Math.max(0, errorLine - contextLines)
    const endLine = Math.min(lines.length - 1, errorLine + contextLines)

    const output: string[] = []
    const lineNumWidth = String(endLine + 1).length

    // Add context before
    for (let i = startLine; i <= endLine; i++) {
      const lineNum = String(i + 1).padStart(lineNumWidth)
      const marker = i === errorLine ? '>' : ' '
      output.push(`${marker} ${lineNum} | ${lines[i]}`)

      // Add caret pointing to error column
      if (i === errorLine) {
        const caretPadding = ' '.repeat(lineNumWidth + 4 + this.column)
        output.push(`${caretPadding}^ ${this.message.split(' at ')[0]}`)
      }
    }

    return output.join('\n')
  }
}

/** Type error during transpilation or runtime */
export class TypeError extends TranspileError {
  expected?: string
  received?: string
  suggestion?: string

  constructor(
    message: string,
    location: { line: number; column: number },
    options?: {
      expected?: string
      received?: string
      suggestion?: string
      source?: string
      filename?: string
    }
  ) {
    super(message, location, options?.source, options?.filename)
    this.name = 'TypeError'
    this.expected = options?.expected
    this.received = options?.received
    this.suggestion = options?.suggestion
  }
}

// ============================================================================
// Transform Context
// ============================================================================

/** Context passed through the transformer */
export interface TransformContext {
  /** Current scope depth */
  depth: number
  /** Variables declared in current scope with their types */
  locals: Map<string, TypeDescriptor>
  /** Which of this scope's `locals` are `const`: assigning one is refused (#4107) */
  consts?: Set<string>
  /**
   * This scope's `const`s that a compile-time builder built (`options.builders`), with the
   * LIVE value each was built as, so that a later chain can use one as a piece.
   */
  built?: Map<string, unknown>
  /** Builder calls made so far for this source, shared by every scope (a ceiling applies). */
  builderCalls?: { n: number }
  /** Parent scope's context (for scope chain) */
  parent?: TransformContext
  /** Function parameters */
  parameters: Map<string, ParameterDescriptor>
  /** Registered atom names */
  atoms: Set<string>
  /** Accumulated warnings */
  warnings: TranspileWarning[]
  /** Source code for error messages */
  source: string
  /** Filename */
  filename: string
  /** Options */
  options: TranspileOptions
  /**
   * Compiles this source's regex literals against ONE per-source budget. Required, and created
   * once with the root context: a context built without it (a helper's, in rc.2 tenth re-review
   * M1) used to mint a fresh budget lazily, so the budget failed open. Every context shares it.
   */
  regexCompiler: import('../vm/regex').RegexCompiler
  /**
   * Helper functions (top-level functions declared before the entry function).
   * Calls to these names emit `callLocal` instead of treating them as atom calls.
   */
  helpers?: Map<string, any /* FunctionDeclaration */>
  /**
   * Cache of transformed helper bodies. Lazily populated as helpers are
   * referenced from the entry function (or from other helpers).
   */
  helperSteps?: Map<string, { steps: any[]; paramNames: string[] }>
  /**
   * Names of helpers currently being transformed. Used to detect direct or
   * transitive recursion.
   */
  helperTransforming?: Set<string>
  /** Every function's declared return annotation (source), by name: helpers' are enforced. */
  helperReturnTypes?: Record<string, string>
  /**
   * Inside a helper with a declared result, its name and the result's JSON Schema: each
   * `return` checks its value against it (2026-11-14). Cleared in callback bodies, whose
   * `return` is the callback's, not the helper's.
   */
  returnCheck?: { name: string; schema: unknown }
}

/** Create a child context for nested scopes */
export function createChildContext(parent: TransformContext): TransformContext {
  return {
    depth: parent.depth + 1,
    locals: new Map(),
    parent,
    parameters: parent.parameters,
    atoms: parent.atoms,
    warnings: parent.warnings,
    source: parent.source,
    filename: parent.filename,
    options: parent.options,
    helpers: parent.helpers,
    helperSteps: parent.helperSteps,
    helperTransforming: parent.helperTransforming,
    regexCompiler: parent.regexCompiler,
    builderCalls: parent.builderCalls,
    helperReturnTypes: parent.helperReturnTypes,
    returnCheck: parent.returnCheck,
  }
}

/** Look up a variable in the scope chain */
export function lookupVariable(
  name: string,
  ctx: TransformContext
): TypeDescriptor | undefined {
  // Check locals first
  if (ctx.locals.has(name)) {
    return ctx.locals.get(name)
  }
  // Check parameters
  if (ctx.parameters.has(name)) {
    return ctx.parameters.get(name)?.type
  }
  // Check parent scope
  if (ctx.parent) {
    return lookupVariable(name, ctx.parent)
  }
  return undefined
}

// ============================================================================
// AST Node Helpers
// ============================================================================

/** Extract location from an Acorn node */
export function getLocation(node: Node): { line: number; column: number } {
  if (node.loc) {
    return { line: node.loc.start.line, column: node.loc.start.column }
  }
  return { line: 1, column: 0 }
}

/**
 * True if a parameter's `(type, default)` pair qualifies as a TjsDictDefaults
 * dictionary param — an `= {object literal}` default over an object shape. The
 * SINGLE source of truth for this test: the JS emitter's merge gate and the
 * `.d.ts` emitter's deep-partial gate must agree, or the caller-facing type
 * advertises a partial the runtime rejects (or vice versa). Callers add their
 * own context gates (the `dictDefaults` mode flag; the `.d.ts` optional-param
 * flag) around this.
 */
export function isDictDefaultParam(
  type: TypeDescriptor | undefined,
  defaultValue: unknown
): boolean {
  return (
    !!type &&
    type.kind === 'object' &&
    !!type.shape &&
    defaultValue !== undefined &&
    defaultValue !== null &&
    typeof defaultValue === 'object' &&
    !Array.isArray(defaultValue)
  )
}
