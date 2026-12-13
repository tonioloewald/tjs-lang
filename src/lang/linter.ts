/**
 * TJS Linter
 *
 * Static analysis for TJS code:
 * - Unused variables
 * - Undefined variables
 * - Type mismatches (when __tjs metadata available)
 * - Unreachable code
 *
 * POC: Focus on variable usage first, then type checking.
 */

import type {
  Program,
  Node,
  Identifier,
  VariableDeclaration,
  Expression,
} from 'acorn'
import { parse } from './parser'
import * as walk from 'acorn-walk'
import { FORBIDDEN_KEYS_SET } from '../forbidden-keys'
import { alignSources } from './source-align'
import { letExampleAt, isWasmIntrinsic } from './parser-transforms'
import { fromMarkerText } from './parser-params'
import { inferTypeFromValue, typeToString, typeForName } from './inference'
import { extractFunctionReturnType } from './emitters/js'
import { readExample } from './example-reader'
import type { TypeDescriptor } from './types'
import {
  maskLiterals,
  maskLiteralsKeepComments,
  splitTopLevelTrimmed,
  commentRanges,
} from '../strip-comments'
import { applySuppressions } from './tjs-ignore'
import { analyzeScopes, type Binding } from './scope-analysis'
import { isKnownGlobal, knownGlobalNames } from './known-globals'
import { RT_NS } from './rt-namespace'
import { TJS_AMBIENT_NAMES } from './ambient-names'

export { TJS_AMBIENT_NAMES }

/**
 * Helpers the preamble also aliases, for the code the EMITTER writes (`toBool`, `bang`, the
 * call stack). They are not part of the surface a file is written against, so a bare use in
 * the user's source is reported like any other undeclared name.
 */
export const TJS_INTERNAL_HELPERS: ReadonlySet<string> = new Set([
  'typeError',
  'toBool',
  'bang',
  'swKey',
  'checkFnShape',
  'pushStack',
  'popStack',
  'getStack',
])

/** Names a `/* global a, b:writable *\/` (or `globals`) comment declares, as ESLint reads it. */
function declaredGlobals(source: string): Set<string> {
  const names = new Set<string>()
  for (const [from, to] of commentRanges(source)) {
    const m = /^\/\*\s*globals?\s([\s\S]*?)\*\/$/.exec(source.slice(from, to))
    if (!m) continue
    for (const part of m[1].split(/[\s,]+/)) {
      const name = part.split(':')[0]
      if (name) names.add(name)
    }
  }
  return names
}

/** Edit distance, for "did you mean". */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++)
      row[j] = Math.min(
        prev[j] + 1,
        row[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      )
    prev = row
  }
  return prev[b.length]
}

export interface LintDiagnostic {
  severity: 'error' | 'warning' | 'info'
  message: string
  line?: number
  column?: number
  rule: string
}

export interface LintResult {
  diagnostics: LintDiagnostic[]
  valid: boolean
  /** Diagnostics silenced by a `// tjs-ignore <rule>: <reason>` comment, with the reason. */
  suppressed?: Array<LintDiagnostic & { reason: string }>
}

/**
 * The rules a `// tjs-ignore` comment may name. `tjs-ignore` itself is deliberately absent:
 * a bad or stale suppression cannot be suppressed.
 */
export const LINT_RULES = [
  'no-unused-vars',
  'no-undef',
  'no-unreachable',
  'safe-assign-let-needs-type',
  'safe-assign-no-nullish',
  'safe-assign-type-mismatch',
  'dict-default-excess-key',
  'call-argument-mismatch',
  'call-argument-missing',
] as const

export interface LintOptions {
  /** Check for unused variables */
  unusedVariables?: boolean
  /**
   * Report a name that is never declared (`no-undef`, #4735): not a binding in the file, not an
   * import, not a global some target provides (`known-globals.ts`), not one of TJS's own
   * ambient names, and not named in a `/* global NAME *\/` comment. On by default; under
   * `strict` it is an error. (This option existed from the linter's first commit and did
   * nothing until 0.14.3, so `tjs check` passed `return summ`.)
   */
  undefinedVariables?: boolean
  /** Check for unreachable code */
  unreachableCode?: boolean
  /**
   * @deprecated Accepted and ignored. The `no-explicit-new` rule is retired (#4233): `new X`
   * on a class declared in the file is a COMPILE ERROR (`validateNoNew`), which is the only
   * place dropping `new` is correct. Everywhere the rule could still fire, it was wrong:
   * `Map()`, `Set()`, `Promise()` and every typed array THROW without `new`, an imported
   * class may not be callable, and the rest was the compiler's own generated code.
   */
  noExplicitNew?: boolean
  /**
   * Check `let` declarations for missing type information and forbid literal
   * undefined/null assignments to typed lets. If undefined, the parser's
   * `TjsSafeAssign` mode controls whether the rule runs.
   */
  safeAssign?: boolean
  /** Filename for error messages */
  filename?: string
  /** Treat safeAssign violations as errors instead of warnings (TjsStrict semantics) */
  strict?: boolean
  /**
   * Flag object-literal call-site keys that aren't members of a dictionary-default
   * (`=`) object param — a typo like `place({x, y, treshold})` that the runtime
   * silently strips. If undefined, follows the parser's `TjsDictDefaults` mode.
   */
  dictDefaultExcessKeys?: boolean
  /**
   * Check calls to functions that are not checked at run time (one created inside another
   * function, or in a block) against their parameters' examples: `call-argument-mismatch`
   * and `call-argument-missing` (#5183). If undefined, on for native TJS.
   */
  staticCalls?: boolean
  /**
   * Apply `// tjs-ignore` comments (default `true`). `tjs check` turns it off and applies
   * them itself, over the lint, compiler and test diagnostics together, so a suppression of
   * any of them is judged against all of them.
   */
  suppress?: boolean
}

const DEFAULT_OPTIONS: LintOptions = {
  unusedVariables: true,
  undefinedVariables: true,
  unreachableCode: true,
}

/**
 * Lint TJS source code
 *
 * **Diagnostics are about the source the user wrote** (#4233). The AST walked here is the
 * PREPROCESSED source, because that is the only TJS parse there is, and preprocessing
 * generates code: a `Type` block's predicate wrapper (`let __sc`, `new RangeError(…)`), a
 * class's `new Proxy` wrapper, the `break`s a lowered `given` adds. Every rule used to report
 * on all of it, at processed-source positions. Now every diagnostic is anchored on a node,
 * and the anchor is located in the user's source by aligning the two texts
 * (`source-align.ts`). An anchor with no counterpart in the user's source is compiler output,
 * so its diagnostic is dropped; the rest are reported at the user's line and column, which
 * also corrects positions after transforms that add or remove lines.
 */
export function lint(source: string, options: LintOptions = {}): LintResult {
  const opts = { ...DEFAULT_OPTIONS, ...options }

  // Parse the source
  let program: Program
  let processedSource: string
  let originalSource: string
  let letAnnotations: Map<string, string> = new Map()
  let safeAssignMode: boolean
  let dictDefaultsMode: boolean
  let requiredValueOffsets: Set<number>
  try {
    const result = parse(source, {
      filename: opts.filename,
      colonShorthand: true,
      // Read, never run: a linter executes nothing. `parse` runs each `test` block by default
      // (in an empty scope, its result unread here), so `tjs check`, which lints after the
      // build-time test run, ran every block a second time.
      dangerouslySkipTests: true,
    })
    program = result.ast
    processedSource = result.processedSource
    originalSource = result.originalSource
    letAnnotations = result.letAnnotations
    safeAssignMode = result.tjsModes.tjsSafeAssign
    dictDefaultsMode = result.tjsModes.tjsDictDefaults
    requiredValueOffsets = result.requiredValueOffsets
  } catch (error: any) {
    return {
      diagnostics: [
        {
          severity: 'error',
          message: error.message,
          line: error.loc?.line,
          column: error.loc?.column,
          rule: 'parse-error',
        },
      ],
      valid: false,
    }
  }
  const safeAssignEnabled =
    opts.safeAssign !== undefined ? opts.safeAssign : safeAssignMode
  const safeAssignSeverity: LintDiagnostic['severity'] = opts.strict
    ? 'error'
    : 'warning'

  // Every rule reports through here, naming the node the diagnostic is ABOUT. `holds`, when
  // given, re-checks the diagnostic's claim against the user's source at the located offset.
  const pending: Array<{
    anchor: any
    diagnostic: LintDiagnostic
    holds?: (userAt: number) => boolean
  }> = []
  const report = (
    anchor: Node,
    severity: LintDiagnostic['severity'],
    rule: string,
    message: string,
    holds?: (userAt: number) => boolean
  ) => pending.push({ anchor, diagnostic: { severity, message, rule }, holds })

  const scopes = analyzeScopes(program)
  // `originalSource` is the user's text with only offset-preserving blanking applied (the
  // hashbang, doc comments), so its offsets ARE the user's offsets.
  const alignment = alignSources(originalSource, processedSource)

  // Report unused variables
  if (opts.unusedVariables) {
    const exampleParams = exampleFunctionParams(
      program,
      originalSource,
      alignment
    )
    for (const b of scopes.bindings) {
      // Exported names are used by importers by definition (#4233).
      if (!b.reportable || b.read || b.exported) continue
      // A parameter of a function that is an example VALUE documents a shape; nothing calls it.
      if (b.kind === 'parameter' && exampleParams.has(b.id)) continue
      // Code the AST does not contain can still read a module-level name: a parameter's type
      // annotation (`p: Point`) and a `test` block are consumed by preprocessing, not
      // translated. A name the user wrote where the processed source has no counterpart is
      // assumed read.
      if (b.topLevel && alignment.unmatchedUserNames.has(b.name)) continue
      // Skip names starting with _ (intentionally unused)
      if (b.name.startsWith('_')) continue
      report(
        b.id,
        'warning',
        'no-unused-vars',
        b.written
          ? `'${b.name}' is assigned but its value is never read`
          : `'${b.name}' is declared but never used`
      )
    }
  }

  // Names that are never declared (#4735). A name the compiler generated (the runtime
  // namespace, an extension's helper) has no counterpart in the user's source, so `report`
  // drops it like any other generated anchor.
  if (opts.undefinedVariables) {
    const supplied = declaredGlobals(originalSource)
    // `x: string` becomes the parameter default `x = string`, where the emitter reads the
    // type name: there, and only there, a type name is not a reference.
    const typeNames = new Set<any>()
    const markTypeNames = (fn: any) => {
      for (const param of fn.params ?? [])
        walk.full(param, (n: any) => {
          if (n.type === 'Identifier' && typeForName(n.name)) typeNames.add(n)
        })
    }
    // Where the COMPILER already reports an unresolved name, so one finding gets one code:
    // a parameter typed by a bare name or a union of names (`b: NotAType`, `s: Circle | Rect`:
    // `type-unresolved`, `union-member-unresolved`), and a name in a `Type` example, which
    // lowers to the lazy reference `__tjs_rt.__k('ref', 'Widgit', () => Widgit)`
    // (`example-ref-undeclared`). Anything else the compiler does not judge, so no-undef does:
    // a call in a default, a name nested in a parameter's example, a predicate's body.
    const isTypeExpr = (n: any): boolean =>
      n.type === 'Identifier' ||
      n.type === 'Literal' ||
      (n.type === 'BinaryExpression' &&
        n.operator === '|' &&
        isTypeExpr(n.left) &&
        isTypeExpr(n.right))
    const markParamTypes = (fn: any) => {
      for (const param of fn.params ?? [])
        if (param.type === 'AssignmentPattern' && isTypeExpr(param.right))
          walk.full(param.right, (n: any) => {
            if (n.type === 'Identifier') typeNames.add(n)
          })
    }
    walk.simple(program, {
      FunctionDeclaration(fn: any) {
        markTypeNames(fn)
        markParamTypes(fn)
      },
      FunctionExpression(fn: any) {
        markTypeNames(fn)
        markParamTypes(fn)
      },
      ArrowFunctionExpression(fn: any) {
        markTypeNames(fn)
        markParamTypes(fn)
      },
      CallExpression(call: any) {
        const c = call.callee
        if (
          c.type === 'MemberExpression' &&
          c.object.type === 'Identifier' &&
          c.object.name === RT_NS &&
          c.property.name === '__k' &&
          call.arguments[0]?.value === 'ref' &&
          call.arguments[2]?.type === 'ArrowFunctionExpression'
        )
          walk.full(call.arguments[2].body, (n: any) => {
            if (n.type === 'Identifier') typeNames.add(n)
          })
      },
    })
    let candidates: string[] | undefined
    const suggestion = (name: string): string | undefined => {
      candidates ??= [
        ...new Set([
          ...scopes.bindings.map((b) => b.name),
          ...TJS_AMBIENT_NAMES,
          ...knownGlobalNames(),
        ]),
      ]
      const limit = name.length <= 4 ? 1 : 2
      let best: string | undefined
      let bestD = limit + 1
      for (const c of candidates) {
        // never the name itself: a binding of that name in ANOTHER scope is a candidate, and
        // "'div' is not defined (did you mean 'div'?)" helps nobody (#5186)
        if (c === name) continue
        if (Math.abs(c.length - name.length) > limit) continue
        const d = editDistance(name, c)
        if (d < bestD) [best, bestD] = [c, d]
      }
      return best
    }
    for (const id of scopes.unresolved) {
      const name = id.name
      if (
        isKnownGlobal(name) ||
        TJS_AMBIENT_NAMES.has(name) ||
        supplied.has(name) ||
        // Every non-arrow function has its own; at module level nobody writes it.
        name === 'arguments' ||
        // `f32x4_add` and friends, inside a `wasm { }` block.
        isWasmIntrinsic(name) ||
        typeNames.has(id)
      )
        continue
      // Declared somewhere in the file, but not where this reads it: say that, since the
      // name is right and the scope is what is wrong.
      const elsewhere = scopes.bindings.some((b) => b.name === name)
      const near = elsewhere ? undefined : suggestion(name)
      report(
        id,
        opts.strict ? 'error' : 'warning',
        'no-undef',
        elsewhere
          ? `'${name}' is not defined here (the '${name}' this file declares is in another scope)`
          : `'${name}' is not defined${
              near ? ` (did you mean '${near}'?)` : ''
            }`
      )
    }
  }

  // Check for unreachable code
  if (opts.unreachableCode) {
    // The claim is "this follows a `return` in the same block", and it must hold in the
    // USER's source, not just the processed one. A lowered `given` puts a `break` after the
    // arm's `return`, and the alignment can pair that `break` with one the user wrote in the
    // next arm (`… { return 1 } } else { break }`): both tokens are real, the relation is not.
    const userMask = maskLiterals(originalSource)
    const sameBlockAfter = (from: number, to: number) => {
      if (from >= to) return false
      let depth = 0
      for (let i = from; i < to; i++) {
        const c = userMask[i]
        if (c === '{' || c === '(' || c === '[') depth++
        else if (c === '}' || c === ')' || c === ']') {
          if (--depth < 0) return false
        }
      }
      return depth === 0
    }
    walk.simple(program, {
      BlockStatement(node: any) {
        let ret: any = null
        for (const stmt of node.body) {
          if (ret) {
            const r = ret
            report(
              stmt,
              'warning',
              'no-unreachable',
              'Unreachable code after return statement',
              (at) => {
                const from = alignment.userOffset(r.start, r.end)
                return from !== undefined && sameBlockAfter(from, at)
              }
            )
            break // Only report once per block
          }
          if (stmt.type === 'ReturnStatement') {
            ret = stmt
          }
        }
      },
    })
  }

  // What the source alone says about a value's type. Shared by the safe-assign rules and
  // the static call checks below, so both read an annotation the same way.
  const annotationOf = (id: Identifier): string | undefined => {
    const at = alignment.userOffset(id.start, id.end)
    return at === undefined
      ? letAnnotations.get(id.name)
      : letExampleAt(originalSource, at + id.name.length)
  }

  // An ANNOTATED let is checked against its annotation wherever the assigned value's type
  // is known statically (#4588). The annotation is lint input: it is never checked at run
  // time, so this is the only thing that reads it. Unannotated lets are not checked here
  // (code that linted clean does not gain warnings), and a nullish value is the rule above.
  const declaredTypeOf = (b: Binding) => {
    if (b.kind !== 'let' || b.declarator?.id !== b.id) return null
    const annotation = annotationOf(b.id)
    if (annotation === undefined) return null
    const type = typeOfExample(annotation)
    return type && { annotation, type }
  }
  const knownType = (node: any): Known | null =>
    literalType(node) ?? identifierOrCallType(node)
  const identifierOrCallType = (node: any): Known | null => {
    if (node.type === 'Identifier') {
      const b = scopes.refs.get(node)
      if (!b) return null
      if (b.kind === 'parameter' && b.declarator?.type === 'AssignmentPattern')
        return typeOfNode(b.declarator.right)
      if (b.kind === 'const' && b.declarator?.id === b.id && b.declarator.init)
        return literalType(b.declarator.init)
      const declared = declaredTypeOf(b)
      return declared && { type: declared.type }
    }
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
      const b = scopes.refs.get(node.callee)
      if (!b || b.kind !== 'function' || !b.topLevel) return null
      // A polymorphic function's variants each have their own return example.
      const decls = maskLiterals(originalSource).match(
        new RegExp(`\\bfunction\\s+${b.name.replace(/\$/g, '\\$')}\\s*\\(`, 'g')
      )
      if (decls?.length !== 1) return null
      const example = extractFunctionReturnType(originalSource, b.name)
      const type = example === null ? null : typeOfExample(example)
      return type && { type }
    }
    return null
  }

  // TjsSafeAssign: lets need an initializer or `: <example>` annotation, and
  // typed lets must not be (re)assigned literal undefined/null/void 0 — unless the
  // annotation says they may be (`let timer: 0 | null = null`).
  //
  // The annotation is read PER DECLARATION from the user's source (`letExampleAt`). The
  // parser's `letAnnotations` is keyed by name, so a `let t: 0` in one function made a
  // different `let t` count as annotated; it remains only as the fallback for a declaration
  // that could not be located.
  if (safeAssignEnabled) {
    // Declaration-site rule: missing type information
    walk.simple(program, {
      VariableDeclaration(node: VariableDeclaration) {
        if (node.kind !== 'let') return
        for (const d of node.declarations) {
          if (d.id.type !== 'Identifier') continue
          const name = d.id.name
          if (annotationOf(d.id) !== undefined) continue
          if (!d.init) {
            report(
              d.id,
              safeAssignSeverity,
              'safe-assign-let-needs-type',
              `'let ${name}' has no initializer or type annotation. Add an initializer (let ${name} = ...) or annotate (let ${name}: <example>).`
            )
          } else if (isLiteralNullish(d.init)) {
            // INFO, not a warning, in every mode (#4233, #4565). It is advice: nothing rejects
            // a later `x = {…}` (an unannotated let is simply unchecked, and annotations are
            // not checked at runtime either). A let that starts null is usually nullable state
            // (a timer, a held lock); the annotation that records that is `<example> | null`.
            const n = nullishName(d.init)
            report(
              d.id,
              'info',
              'safe-assign-let-needs-type',
              `'let ${name}' starts as ${describeNullish(
                d.init
              )} with no type annotation, so assignments to it are not checked. To record what it holds, annotate it: let ${name}: <example> | ${n} = ${n}.`
            )
          }
        }
      },
    })

    // Use-site rule: literal undefined/null assigned to a typed let. "Typed" is a property
    // of the BINDING the assignment resolves to — this used to be a file-wide set of names,
    // so a typed `let x` in one function made `x = null` an error in every other.
    const typeOf = (b: Binding): { annotation?: string } | null => {
      if (b.kind !== 'let' || b.declarator?.id !== b.id) return null
      const annotation = annotationOf(b.id)
      if (annotation !== undefined) return { annotation }
      const init = b.declarator.init
      return init && !isLiteralNullish(init) ? {} : null
    }
    for (const { node, binding } of scopes.writes) {
      if (!isLiteralNullish(node.right)) continue
      const type = typeOf(binding)
      if (!type || admitsNullish(type.annotation, node.right)) continue
      report(
        node,
        safeAssignSeverity,
        'safe-assign-no-nullish',
        `Cannot assign ${describeNullish(node.right)} to typed let '${
          binding.name
        }'. If it may hold ${nullishName(
          node.right
        )}, say so in its annotation: let ${
          binding.name
        }: <example> | ${nullishName(node.right)}.`
      )
    }

    const check = (anchor: Node, b: Binding, value: any) => {
      if (isLiteralNullish(value)) return
      const declared = declaredTypeOf(b)
      if (!declared) return
      const known = knownType(value)
      if (!known || admits(declared.type, known) !== false) return
      const readable = typeToString(declared.type)
      report(
        anchor,
        safeAssignSeverity,
        'safe-assign-type-mismatch',
        `'${b.name}' is annotated \`${declared.annotation}\`${
          readable !== 'any' && readable !== declared.annotation
            ? ` (${readable})`
            : ''
        }, and this assigns ${describeKnown(
          known
        )}. If it may hold that too, widen the annotation: let ${b.name}: ${
          declared.annotation
        } | ${exampleOf(known.type)}`
      )
    }
    for (const b of scopes.bindings)
      if (b.declarator?.id === b.id && b.declarator.init)
        check(b.id, b, b.declarator.init)
    for (const { node, binding } of scopes.writes)
      check(node, binding, node.right)
  }

  // `no-explicit-new` is RETIRED (#4233); see the deprecation note on `noExplicitNew`.

  // Dictionary-default excess keys: an object-literal argument passed to a `=`
  // object param carries a key the param doesn't declare. The runtime strips it
  // (with a once-per-site notice), but at a LITERAL call site it's almost always
  // a typo — flag it statically. Mode-gated: only meaningful when TjsDictDefaults
  // is on (under dialect:'js'/TjsCompat the `=` form is an atomic JS default with
  // no member contract, so no key is "excess").
  const excessEnabled =
    opts.dictDefaultExcessKeys !== undefined
      ? opts.dictDefaultExcessKeys
      : dictDefaultsMode
  if (excessEnabled) {
    // funcName -> per-position shape (null for non-dict-default params)
    const dictShapes = new Map<string, Array<DictShape | null>>()
    const collect = (name: string | undefined, params: any[]) => {
      if (!name) return
      const shapes = params.map((p) =>
        p.type === 'AssignmentPattern' &&
        p.left.type === 'Identifier' &&
        p.right.type === 'ObjectExpression'
          ? shapeFromObjectExpr(p.right)
          : null
      )
      if (shapes.some(Boolean)) dictShapes.set(name, shapes)
    }
    walk.simple(program, {
      FunctionDeclaration(node: any) {
        collect(node.id?.name, node.params)
      },
      VariableDeclarator(node: any) {
        if (
          node.id?.type === 'Identifier' &&
          (node.init?.type === 'ArrowFunctionExpression' ||
            node.init?.type === 'FunctionExpression')
        ) {
          collect(node.id.name, node.init.params)
        }
      },
    })

    if (dictShapes.size > 0) {
      walk.simple(program, {
        CallExpression(node: any) {
          if (node.callee.type !== 'Identifier') return
          const shapes = dictShapes.get(node.callee.name)
          if (!shapes) return
          node.arguments.forEach((arg: any, i: number) => {
            const shape = shapes[i]
            if (shape && arg.type === 'ObjectExpression') {
              checkExcessKeys(
                arg,
                shape,
                node.callee.name,
                report,
                opts.strict ? 'error' : 'warning'
              )
            }
          })
        },
      })
    }
  }

  // Static checks for a call to a function nothing checks at run time (#5183). The owner's
  // rule (2026-12-13): a function created inside another is checked statically, and at run
  // time only where its author marks it. The emitter validates a TOP-LEVEL function when it
  // is called; one created in a function's body or in a block gets no check there (it would
  // be paid on every call of its parent), so its examples are read HERE, and a call the
  // source alone shows to be wrong is reported.
  //
  // Decided only where it can be: the callee is a name that resolves, lexically, to ONE
  // function that is never reassigned, and the argument's type is known from the source (a
  // literal, a const holding one, an annotated let, a parameter's own example). Anything
  // else is not reported. Native TJS only: under `dialect: 'js'` a default is only a default.
  const staticCallsEnabled =
    opts.staticCalls !== undefined ? opts.staticCalls : dictDefaultsMode
  if (staticCallsEnabled) {
    const severity: LintDiagnostic['severity'] = opts.strict
      ? 'error'
      : 'warning'
    const isFunctionValue = (n: any) =>
      n?.type === 'ArrowFunctionExpression' || n?.type === 'FunctionExpression'
    // A function its author MARKED, `(? a: 0)`, is checked when it is called, like a
    // top-level one, so a call to it is the run-time check's to judge and not this rule's.
    // The mark is the `/* safe */` comment the parser leaves at the start of the parameter
    // list (the emitter reads the same thing).
    let commentsKept: string | undefined
    const marked = (fn: any): boolean =>
      !!fn.body &&
      /^[^(]*\(\s*\/\* safe \*\//.test(
        (commentsKept ??= maskLiteralsKeepComments(processedSource)).slice(
          fn.start,
          fn.body.start
        )
      )
    /** The one function `b` names, when no run-time check covers a call to it. */
    const uncheckedFunction = (b: Binding): any | null => {
      if (b.topLevel || b.written || b.outer) return null
      // Two declarations of one name never reach here today: preprocessing merges them into
      // a dispatcher (which takes `...__args`, so nothing is checked against it). The count
      // is held to one anyway, because with two no node is "the" function.
      const fn =
        b.kind === 'function'
          ? b.functions?.length === 1
            ? b.functions[0]
            : null
          : b.kind === 'const' &&
            b.declarator?.id === b.id &&
            isFunctionValue(b.declarator.init)
          ? b.declarator.init
          : null
      return fn && !marked(fn) ? fn : null
    }
    /** A parameter's name, its declared type, and whether the call must supply it. */
    const declaredParam = (
      p: any,
      i: number
    ): { name: string; type: TypeDescriptor; required: boolean } | null => {
      if (p.type === 'AssignmentPattern') {
        const known = typeOfNode(p.right)
        return (
          known && {
            name:
              p.left.type === 'Identifier' ? p.left.name : `argument ${i + 1}`,
            type: known.type,
            required: requiredValueOffsets.has(p.right.end),
          }
        )
      }
      // `({ a, b }: { a: 0, b: '' })`: the parser leaves the shape in a marker comment.
      if (p.type === 'ObjectPattern' || p.type === 'ArrayPattern') {
        const marker = /^\s*\/\*__tjs_shape:([\s\S]*?)\*\//.exec(
          processedSource.slice(p.end, p.end + 4096)
        )
        const type = marker && typeOfExample(fromMarkerText(marker[1]))
        return type ? { name: `argument ${i + 1}`, type, required: true } : null
      }
      return null
    }
    // `null` and `undefined` are two questions, as they are to the run-time check:
    // `0 | null` takes null and not undefined, `0 | undefined` the reverse.
    const admitsNull = (t: TypeDescriptor): boolean =>
      !isKnown(t) ||
      t.nullable === true ||
      t.kind === 'null' ||
      (t.kind === 'union' && (t.members ?? []).some(admitsNull))
    const admitsUndefined = (t: TypeDescriptor): boolean =>
      !isKnown(t) ||
      t.kind === 'undefined' ||
      (t.kind === 'union' && (t.members ?? []).some(admitsUndefined))
    const describeType = (t: TypeDescriptor) =>
      KIND_NAMES[t.kind] ?? typeToString(t)

    // A diagnostic is located by the first WORD or string in its anchor (`source-align.ts`),
    // and a number or `[]` holds neither: such a value is reported at the call's name.
    const located = (value: any, call: any) =>
      alignment.userOffset(value.start, value.end) === undefined
        ? call.callee
        : value

    const checkValue = (
      call: any,
      fn: string,
      what: string,
      declared: TypeDescriptor,
      value: any,
      atomicDefault: boolean,
      // `undefined` here means "left out": a `=` default then applies
      optional = false
    ): void => {
      if (isLiteralNullish(value)) {
        const isNull = value.type === 'Literal' && value.value === null
        if (
          isNull
            ? admitsNull(declared)
            : optional || atomicDefault || admitsUndefined(declared)
        )
          return
        report(
          located(value, call),
          severity,
          'call-argument-mismatch',
          `${fn}'s '${what}' is ${describeType(
            declared
          )}, and this call passes ${
            isNull ? 'null' : 'undefined'
          }. ${fn} is not a top-level function, so its arguments are checked here and not at run time.`
        )
        return
      }
      const known = knownType(value)
      if (!known) return
      if (admits(declared, known) === false) {
        report(
          located(value, call),
          severity,
          'call-argument-mismatch',
          `${fn}'s '${what}' is ${describeType(
            declared
          )}, and this call passes ${describeKnown(
            known
          )}. ${fn} is not a top-level function, so its arguments are checked here and not at run time.`
        )
        return
      }
      // An array literal against a declared element type: element by element.
      if (
        declared.kind === 'array' &&
        declared.items &&
        value.type === 'ArrayExpression'
      ) {
        value.elements.forEach((el: any, i: number) => {
          if (el && el.type !== 'SpreadElement')
            checkValue(call, fn, `${what}[${i}]`, declared.items!, el, false)
        })
        return
      }
      // An object literal against a declared shape: member by member.
      if (
        declared.kind !== 'object' ||
        !declared.shape ||
        value.type !== 'ObjectExpression'
      )
        return
      const passed = new Map<string, any>()
      for (const p of value.properties) {
        // A spread or a computed key may supply any member: nothing is known.
        if (p.type !== 'Property' || p.computed) return
        const key = propKeyName(p.key)
        if (key == null) return
        passed.set(key, p.value)
      }
      for (const [key, member] of Object.entries(declared.shape)) {
        if (passed.has(key)) {
          checkValue(
            call,
            fn,
            `${what}.${key}`,
            member,
            passed.get(key),
            atomicDefault
          )
        } else if (!admitsUndefined(member)) {
          report(
            located(value, call),
            severity,
            'call-argument-missing',
            atomicDefault
              ? `this call leaves '${key}' out of ${fn}'s '${what}'. ${fn} is not a top-level function, so its object default is JavaScript's and is not merged: '${key}' will be undefined. Pass every member, or move ${fn} to the top level.`
              : `${fn}'s '${what}' requires a member '${key}' (${describeType(
                  member
                )}), and this call leaves it out. ${fn} is not a top-level function, so its arguments are checked here and not at run time.`
          )
        }
      }
    }

    walk.simple(program, {
      CallExpression(node: any) {
        if (node.callee.type !== 'Identifier') return
        const b = scopes.refs.get(node.callee)
        const fn = b && uncheckedFunction(b)
        if (!fn) return
        const spread = node.arguments.findIndex(
          (a: any) => a.type === 'SpreadElement'
        )
        const positional = spread === -1 ? node.arguments.length : spread
        for (let i = 0; i < fn.params.length; i++) {
          const p = fn.params[i]
          if (p.type === 'RestElement') break
          const declared = declaredParam(p, i)
          if (!declared) continue
          if (i < positional) {
            checkValue(
              node,
              b.name,
              declared.name,
              declared.type,
              node.arguments[i],
              // a `=` object default: JavaScript's, in a function that is not top-level
              !declared.required && p.type === 'AssignmentPattern',
              !declared.required
            )
          } else if (
            spread === -1 &&
            declared.required &&
            !admitsUndefined(declared.type)
          ) {
            report(
              node.callee,
              severity,
              'call-argument-missing',
              `${b.name} requires '${declared.name}' (${describeType(
                declared.type
              )}), and this call passes ${positional} argument${
                positional === 1 ? '' : 's'
              }. ${
                b.name
              } is not a top-level function, so its arguments are checked here and not at run time.`
            )
          }
        }
      },
    } as any)
  }

  // Locate every anchor in the user's source; drop what the user did not write.
  const diagnostics: LintDiagnostic[] = []
  if (pending.length) {
    const lineStarts = [0]
    for (let i = 0; i < source.length; i++)
      if (source[i] === '\n') lineStarts.push(i + 1)
    for (const { anchor, diagnostic, holds } of pending) {
      const at = alignment.userOffset(anchor.start, anchor.end)
      if (at === undefined || (holds && !holds(at))) continue
      let lo = 0
      let hi = lineStarts.length - 1
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (lineStarts[mid] <= at) lo = mid
        else hi = mid - 1
      }
      diagnostics.push({
        ...diagnostic,
        line: lo + 1,
        column: at - lineStarts[lo],
      })
    }
  }
  if (opts.suppress === false)
    return {
      diagnostics,
      valid: diagnostics.every((d) => d.severity !== 'error'),
      suppressed: [],
    }
  // `// tjs-ignore` (#4566), judged here for the lint rules only: a suppression of a compiler
  // or test code is left for `tjs check`, which sees those diagnostics too (#4585).
  const lintRules: readonly string[] = LINT_RULES
  const { kept, suppressed, problems } = applySuppressions(
    diagnostics.map((d) => ({
      code: d.rule,
      line: d.line,
      severity: d.severity,
      d,
    })),
    originalSource,
    (code) => lintRules.includes(code)
  )
  const all = [
    ...kept.map((k) => k.d),
    ...problems.map(
      (p): LintDiagnostic => ({
        severity: 'warning',
        rule: 'tjs-ignore',
        message: p.message,
        line: p.line,
        column: p.column,
      })
    ),
  ]
  return {
    diagnostics: all,
    valid: all.every((d) => d.severity !== 'error'),
    suppressed: suppressed.map(({ diagnostic, reason }) => ({
      ...diagnostic.d,
      reason,
    })),
  }
}

// --- Internal types and helpers ---

/** A declared object-param shape: top-level keys + nested object shapes. */
interface DictShape {
  keys: Set<string>
  nested: Map<string, DictShape>
}

function propKeyName(key: any): string | null {
  if (!key) return null
  if (key.type === 'Identifier') return key.name
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value
  return null
}

function shapeFromObjectExpr(obj: any): DictShape {
  const keys = new Set<string>()
  const nested = new Map<string, DictShape>()
  for (const p of obj.properties) {
    if (p.type !== 'Property' || p.computed) continue
    const key = propKeyName(p.key)
    if (key == null) continue
    keys.add(key)
    if (p.value.type === 'ObjectExpression') {
      nested.set(key, shapeFromObjectExpr(p.value))
    }
  }
  return { keys, nested }
}

function checkExcessKeys(
  argObj: any,
  shape: DictShape,
  path: string,
  report: (
    anchor: Node,
    severity: LintDiagnostic['severity'],
    rule: string,
    message: string
  ) => void,
  severity: LintDiagnostic['severity'] = 'warning'
): void {
  // An empty default (`map = {}`) declares no members, so it takes any keys: nothing it is
  // passed can be a misspelling of a member (#4919). The same holds for an empty nested one.
  if (shape.keys.size === 0) return
  for (const p of argObj.properties) {
    // A spread may legitimately contribute declared keys; skip the whole object
    // rather than false-flag (we can't know statically what the spread adds).
    if (p.type === 'SpreadElement') return
  }
  for (const p of argObj.properties) {
    if (p.type !== 'Property' || p.computed) continue
    const key = propKeyName(p.key)
    if (key == null) continue
    if (FORBIDDEN_KEYS_SET.has(key)) continue // rejected at runtime; a different concern
    if (!shape.keys.has(key)) {
      report(
        p.key,
        // An error under TjsStrict (2026-11-14), as safe-assign is: a misspelled option is a bug.
        severity,
        'dict-default-excess-key',
        // The CONSEQUENCE changed in 0.13.0 — excess keys pass through now rather than
        // being stripped (see docs/dictionary-defaults.md → "Where we diverge from
        // WebIDL"). The WARNING survives the change because its real value was never the
        // stripping: an undeclared key at a call site is usually a TYPO, and a
        // misspelled option that silently does nothing is the bug either way. The message
        // says what happens to the key, not that it has "no effect": the function receives
        // it, and may well read it (#4919).
        `'${key}' is not a member of ${path}'s dictionary parameter — check the spelling: it is passed through unchecked, and a misspelt member keeps its default`
      )
    } else if (p.value.type === 'ObjectExpression' && shape.nested.has(key)) {
      checkExcessKeys(
        p.value,
        shape.nested.get(key)!,
        `${path}.${key}`,
        report,
        severity
      )
    }
  }
}

/**
 * Is the given expression a literal that evaluates to undefined or null?
 * Catches: `undefined`, `null`, `void 0`, `void <any-literal>`.
 */
function isLiteralNullish(node: Expression | null | undefined): boolean {
  if (!node) return false
  if (node.type === 'Identifier' && (node as Identifier).name === 'undefined') {
    return true
  }
  if (node.type === 'Literal' && (node as any).value === null) return true
  if (node.type === 'UnaryExpression' && (node as any).operator === 'void') {
    return true
  }
  return false
}

function describeNullish(node: Expression): string {
  if (node.type === 'Identifier') return 'undefined'
  if (node.type === 'Literal' && (node as any).value === null) return 'null'
  if (node.type === 'UnaryExpression' && (node as any).operator === 'void') {
    return 'void <expr> (undefined)'
  }
  return 'a nullish value'
}

/** `null` for a null literal, otherwise `undefined` (`undefined`, `void 0`). */
function nullishName(node: Expression): 'null' | 'undefined' {
  return node.type === 'Literal' ? 'null' : 'undefined'
}

/**
 * Does a let's colon example admit this nullish literal? `0 | null` admits `null`;
 * `0 | undefined` admits `undefined` and `void 0` — the same distinction the runtime draws
 * for a `0 | null` parameter, which refuses `undefined` (#4565).
 */
function admitsNullish(
  annotation: string | undefined,
  node: Expression
): boolean {
  if (annotation === undefined) return false
  return splitTopLevelTrimmed(annotation, '|').includes(nullishName(node))
}

// --- Static types for annotated lets (#4588) ---

/** A type known statically, and the value itself when the expression is a literal. */
interface Known {
  type: TypeDescriptor
  literal?: boolean
  value?: unknown
}

const NUMERIC = new Set(['number', 'integer', 'non-negative-integer'])

/** `any` (and a Type only its predicate can decide) is not a known type. */
const isKnown = (t: TypeDescriptor) =>
  t.kind !== 'any' && t.kind !== 'declared' && t.kind !== 'declared-import'

/**
 * The type a colon example denotes, read by the same machinery as a parameter's
 * (`inferTypeFromValue`): `0 | null`, `''`, `string`, `'a' | 'b'`, `0 | undefined`.
 */
function typeOfExample(text: string): TypeDescriptor | null {
  // Read by the one example reader, as the compiler reads it (#4578): a return example may
  // be an object of functions, a union of objects, or have `key = value` members.
  const example = readExample(text, { defaults: true })
  if (!example) return null
  try {
    const t = inferTypeFromValue(example.node)
    return isKnown(t) ? t : null
  } catch {
    return null
  }
}

/** The type an example EXPRESSION denotes (a parameter's `n = 0`), not its value. */
function typeOfNode(node: any): Known | null {
  try {
    const t = inferTypeFromValue(node)
    return isKnown(t) ? { type: t } : null
  } catch {
    return null
  }
}

/** The type of a literal expression, with its value where there is one. */
function literalType(node: any): Known | null {
  switch (node?.type) {
    case 'Literal':
      if (node.regex) return null
      return {
        type: inferTypeFromValue(node),
        literal: true,
        value: node.value,
      }
    case 'TemplateLiteral':
      return node.expressions.length
        ? { type: { kind: 'string' } }
        : {
            type: { kind: 'string' },
            literal: true,
            value: node.quasis[0]?.value.cooked,
          }
    case 'UnaryExpression':
      if (
        (node.operator === '-' || node.operator === '+') &&
        node.argument.type === 'Literal' &&
        typeof node.argument.value === 'number'
      ) {
        const value =
          node.operator === '-' ? -node.argument.value : node.argument.value
        const float = String(node.argument.raw).includes('.')
        return {
          type: { kind: float ? 'number' : 'integer' },
          literal: true,
          value,
        }
      }
      return node.operator === '!' ? { type: { kind: 'boolean' } } : null
    case 'ArrayExpression':
      return { type: { kind: 'array' } }
    case 'ObjectExpression':
      return { type: { kind: 'object' } }
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return { type: { kind: 'function' } }
  }
  return null
}

/**
 * Does annotated type `A` admit `V`? `true`, `false` — or `undefined` when that cannot be
 * known statically, which is never reported. Shallow for arrays and objects, and decided
 * by the VALUE for a numeric literal, as the runtime decides it: `2.0` is an integer.
 */
function admits(A: TypeDescriptor, V: Known): boolean | undefined {
  const v = V.type
  if (!isKnown(v)) return undefined
  if (v.kind === 'union') {
    const each = (v.members ?? []).map((m) => admits(A, { type: m }))
    if (each.length && each.every((r) => r === true)) return true
    if (each.length && each.every((r) => r === false)) return false
    return undefined
  }
  switch (A.kind) {
    case 'union': {
      const each = (A.members ?? []).map((m) => admits(m, V))
      if (each.some((r) => r === true)) return true
      return each.length && each.every((r) => r === false) ? false : undefined
    }
    case 'literal-union': {
      const values = A.values ?? []
      if (V.literal) return values.some((x) => x === V.value)
      const kinds = new Set<string>(
        values.map((x) => (x === null ? 'null' : typeof x))
      )
      return kinds.has(NUMERIC.has(v.kind) ? 'number' : v.kind)
        ? undefined
        : false
    }
    case 'string':
      return v.kind === 'string'
    case 'boolean':
      return v.kind === 'boolean'
    case 'number':
      return NUMERIC.has(v.kind)
    case 'integer':
      if (V.literal && typeof V.value === 'number')
        return Number.isInteger(V.value)
      return v.kind === 'integer' || v.kind === 'non-negative-integer'
    case 'non-negative-integer':
      if (V.literal && typeof V.value === 'number')
        return Number.isInteger(V.value) && V.value >= 0
      if (v.kind === 'non-negative-integer') return true
      return v.kind === 'integer' ? undefined : false
    case 'bigint':
    case 'array':
    case 'object':
    case 'function':
      return v.kind === A.kind
    case 'null':
    case 'undefined':
      return false // a non-nullish value, into an annotation that holds only nullish
  }
  return undefined
}

const KIND_NAMES: Record<string, string> = {
  string: 'a string',
  integer: 'an integer',
  'non-negative-integer': 'a non-negative integer',
  number: 'a number',
  boolean: 'a boolean',
  bigint: 'a bigint',
  array: 'an array',
  object: 'an object',
  function: 'a function',
}

function describeKnown(V: Known): string {
  const kind = KIND_NAMES[V.type.kind] ?? typeToString(V.type)
  if (!V.literal) return kind
  // A regex holding a quote inside `${ … }` used to desync `scanLiterals`, and this file is
  // converted by the self-hosting canary — so this line is also that fix's regression guard.
  const shown =
    typeof V.value === 'string'
      ? `'${V.value.replace(/'/g, "\\'")}'`
      : String(V.value)
  return `${shown} (${kind})`
}

/** The colon example that admits values of this type, for the suggested fix. */
function exampleOf(t: TypeDescriptor): string {
  const examples: Record<string, string> = {
    string: "''",
    integer: '0',
    'non-negative-integer': '0',
    number: '0.0',
    boolean: 'false',
    bigint: '0n',
    array: '[]',
    object: '{}',
    function: '() => {}',
  }
  return examples[t.kind] ?? '<example>'
}

// --- Scope analysis ---

/** The `__tjs_rt.<kind>(…)` calls the declaration transforms emit for a `Type`, `Generic`,
 * `Union` or `Enum`; their object and array arguments hold the user's example. */
const DECLARATION_CALLS = new Set(['Type', 'Generic', 'Union', 'Enum'])

/**
 * The parameter identifiers of functions that are EXAMPLE VALUES rather than code: a function
 * inside a `Type`/`Generic`/`Union` example (`example: { call: (method, args) => null }`), or
 * inside a parameter's colon example (`cfg: { call: (m) => null }`, `cb: (x) => null`). Nothing
 * calls them, so their parameter names are documentation of the shape, and "never used" is
 * noise (tosijs-native's Bridge failed a --max-warnings 0 gate on it, 2026-12-02).
 *
 * The linter walks the PROCESSED source, where a colon example has become a default
 * (`cfg = { … }`) and looks exactly like a `=` default, whose functions ARE code (they run when
 * the argument is omitted). So which one the user wrote is read from the USER's source, through
 * the alignment: a `:` after the parameter's name. A user `predicate(x) { … }` compiles to a
 * function DECLARATION, so its code is never mistaken for an example.
 */
function exampleFunctionParams(
  program: Program,
  originalSource: string,
  alignment: ReturnType<typeof alignSources>
): Set<any> {
  const out = new Set<any>()
  const isFunctionValue = (n: any) =>
    n?.type === 'ArrowFunctionExpression' || n?.type === 'FunctionExpression'
  const collectIds = (p: any): void => {
    if (!p) return
    if (p.type === 'Identifier') out.add(p)
    else if (p.type === 'AssignmentPattern') collectIds(p.left)
    else if (p.type === 'RestElement') collectIds(p.argument)
    else if (p.type === 'ArrayPattern') p.elements.forEach(collectIds)
    else if (p.type === 'ObjectPattern')
      for (const prop of p.properties)
        collectIds(prop.type === 'RestElement' ? prop.argument : prop.value)
  }
  // Every function VALUE under `root`; with `valuesOnly`, only those that are a property's
  // value or an array element (an example's members), not one passed to a call.
  const markWithin = (root: any, valuesOnly: boolean) =>
    (walk as any).fullAncestor(
      root,
      (node: any, _st: any, ancestors: any[]) => {
        if (!isFunctionValue(node)) return
        if (valuesOnly) {
          const parent = ancestors[ancestors.length - 2]
          if (parent?.type !== 'Property' && parent?.type !== 'ArrayExpression')
            return
        }
        for (const p of node.params) collectIds(p)
      }
    )
  const userMask = maskLiterals(originalSource)
  const colonFollows = (id: any) => {
    const at = alignment.userOffset(id.start, id.end)
    if (at === undefined) return false
    let i = at + id.name.length
    while (i < userMask.length && /[\s?!]/.test(userMask[i])) i++
    return userMask[i] === ':'
  }
  const params = (node: any) => {
    for (const p of node.params)
      if (
        p.type === 'AssignmentPattern' &&
        p.left.type === 'Identifier' &&
        colonFollows(p.left)
      )
        markWithin(p.right, false)
  }
  walk.simple(program, {
    CallExpression(node: any) {
      const c = node.callee
      const kind =
        c.type === 'MemberExpression' &&
        !c.computed &&
        c.object.type === 'Identifier' &&
        c.object.name === '__tjs_rt'
          ? c.property.name
          : c.type === 'Identifier'
          ? c.name
          : null
      if (!kind || !DECLARATION_CALLS.has(kind)) return
      for (const a of node.arguments) markWithin(a, true)
    },
    FunctionDeclaration: params,
    FunctionExpression: params,
    ArrowFunctionExpression: params,
  } as any)
  return out
}

/**
 * Questions/Notes for future:
 *
 * Q1: Should we integrate with __tjs metadata for cross-file type checking?
 *     - Would need to load metadata from imported modules
 *     - Could check function call arguments against declared parameter types
 *
 * Q2: How strict should undefined variable checking be?
 *     - Currently relies on JS globals being available
 *     - Could have a whitelist of known globals (console, Math, etc.)
 *
 * Q3: Should linting be incremental / cacheable?
 *     - For large projects, re-linting everything is slow
 *     - Could hash files and skip unchanged ones
 */
