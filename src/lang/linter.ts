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
  AssignmentExpression,
  Expression,
} from 'acorn'
import { parse } from './parser'
import * as walk from 'acorn-walk'
import { FORBIDDEN_KEYS_SET } from '../forbidden-keys'
import { alignSources } from './source-align'
import { letExampleAt } from './parser-transforms'
import { inferTypeFromValue, typeToString } from './inference'
import { extractFunctionReturnType } from './emitters/js'
import { readExample } from './example-reader'
import type { TypeDescriptor } from './types'
import { maskLiterals, splitTopLevelTrimmed } from '../strip-comments'
import { applySuppressions } from './tjs-ignore'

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
  'no-unreachable',
  'safe-assign-let-needs-type',
  'safe-assign-no-nullish',
  'safe-assign-type-mismatch',
  'dict-default-excess-key',
] as const

export interface LintOptions {
  /** Check for unused variables */
  unusedVariables?: boolean
  /** Check for undefined variables */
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
  try {
    const result = parse(source, {
      filename: opts.filename,
      colonShorthand: true,
    })
    program = result.ast
    processedSource = result.processedSource
    originalSource = result.originalSource
    letAnnotations = result.letAnnotations
    safeAssignMode = result.tjsModes.tjsSafeAssign
    dictDefaultsMode = result.tjsModes.tjsDictDefaults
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

  // TjsSafeAssign: lets need an initializer or `: <example>` annotation, and
  // typed lets must not be (re)assigned literal undefined/null/void 0 — unless the
  // annotation says they may be (`let timer: 0 | null = null`).
  //
  // The annotation is read PER DECLARATION from the user's source (`letExampleAt`). The
  // parser's `letAnnotations` is keyed by name, so a `let t: 0` in one function made a
  // different `let t` count as annotated; it remains only as the fallback for a declaration
  // that could not be located.
  if (safeAssignEnabled) {
    const annotationOf = (id: Identifier): string | undefined => {
      const at = alignment.userOffset(id.start, id.end)
      return at === undefined
        ? letAnnotations.get(id.name)
        : letExampleAt(originalSource, at + id.name.length)
    }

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
        if (
          b.kind === 'parameter' &&
          b.declarator?.type === 'AssignmentPattern'
        )
          return typeOfNode(b.declarator.right)
        if (
          b.kind === 'const' &&
          b.declarator?.id === b.id &&
          b.declarator.init
        )
          return literalType(b.declarator.init)
        const declared = declaredTypeOf(b)
        return declared && { type: declared.type }
      }
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
        const b = scopes.refs.get(node.callee)
        if (!b || b.kind !== 'function' || !b.topLevel) return null
        // A polymorphic function's variants each have their own return example.
        const decls = maskLiterals(originalSource).match(
          new RegExp(
            `\\bfunction\\s+${b.name.replace(/\$/g, '\\$')}\\s*\\(`,
            'g'
          )
        )
        if (decls?.length !== 1) return null
        const example = extractFunctionReturnType(originalSource, b.name)
        const type = example === null ? null : typeOfExample(example)
        return type && { type }
      }
      return null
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
        // misspelled option that silently does nothing is the bug either way.
        `'${key}' is not a member of ${path}'s dictionary parameter — check the spelling (it is passed through, so it will have no effect)`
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

type BindingKind =
  | 'let'
  | 'const'
  | 'var'
  | 'parameter'
  | 'function'
  | 'class'
  | 'import'
  | 'catch'
  | 'self'

interface Binding {
  name: string
  /** The identifier that declares it. */
  id: Identifier
  kind: BindingKind
  /**
   * Whether `no-unused-vars` reports it: a plain `let`/`const`/`var` name, or a plain
   * parameter with or without a default — the shapes the rule has always covered.
   * Destructured names, imports, catch parameters, classes and functions are bound (so
   * references resolve to the right declaration) but not reported: reporting them would be
   * a new rule rather than a fix.
   */
  reportable: boolean
  /** Some expression reads it (a plain `x = …` is a write, not a read). */
  read: boolean
  /** Assigned to after its declaration. */
  written: boolean
  /** Declared at module scope. */
  topLevel: boolean
  exported: boolean
  declarator?: any
}

interface Scope {
  parent: Scope | null
  /** A function (or the module) — where `var` lands. */
  fn: boolean
  names: Map<string, Binding>
}

/**
 * Lexical scopes, done properly: every reference resolves to the declaration it names.
 *
 * The previous analysis kept a flat list of scopes in the order a POST-order walk met
 * function declarations, and resolved a name to the most recently listed scope declaring it.
 * So two functions with a parameter `x` (or `config`, or a local `problems`) shared one
 * entry: the first function's uses marked the SECOND function's `x` as used, and the first
 * `x` was reported unused while plainly used (#4233). Block scopes, `for` heads, `catch`
 * parameters and destructuring were not modelled at all.
 */
function analyzeScopes(program: Program): {
  bindings: Binding[]
  /** Plain `x = …` assignments, with the binding `x` resolves to. */
  writes: Array<{ node: AssignmentExpression; binding: Binding }>
  /** Every identifier that was READ, with the binding it resolved to. */
  refs: Map<Identifier, Binding>
} {
  const bindings: Binding[] = []
  const writes: Array<{ node: AssignmentExpression; binding: Binding }> = []
  const refs = new Map<Identifier, Binding>()
  /** Per function: the bindings of each parameter position. */
  const paramLists: Binding[][][] = []

  const open = (parent: Scope | null, fn: boolean): Scope => ({
    parent,
    fn,
    names: new Map(),
  })
  const resolve = (s: Scope | null, name: string): Binding | undefined => {
    for (; s; s = s.parent) {
      const b = s.names.get(name)
      if (b) return b
    }
    return undefined
  }
  const declare = (
    s: Scope,
    id: any,
    kind: BindingKind,
    reportable: boolean,
    declarator?: any
  ): Binding => {
    // A redeclaration (`var`, or a function and a `var`) is the SAME binding, so reads of
    // either count for both.
    const existing = s.names.get(id.name)
    if (existing) return existing
    const b: Binding = {
      name: id.name,
      id,
      kind,
      reportable,
      read: false,
      written: false,
      topLevel: s.parent === null,
      exported: false,
      declarator,
    }
    s.names.set(id.name, b)
    bindings.push(b)
    return b
  }

  /** Every identifier a binding pattern binds. */
  const patternIds = (p: any, out: any[] = []): any[] => {
    switch (p?.type) {
      case 'Identifier':
        out.push(p)
        break
      case 'AssignmentPattern':
        patternIds(p.left, out)
        break
      case 'RestElement':
        patternIds(p.argument, out)
        break
      case 'ArrayPattern':
        for (const e of p.elements) if (e) patternIds(e, out)
        break
      case 'ObjectPattern':
        for (const q of p.properties)
          patternIds(q.type === 'RestElement' ? q.argument : q.value, out)
        break
    }
    return out
  }
  /** The name a pattern binds when it is a plain name (with or without a default). */
  const plainName = (p: any) =>
    p.type === 'Identifier'
      ? p
      : p.type === 'AssignmentPattern' && p.left.type === 'Identifier'
      ? p.left
      : null

  /** The expressions inside a binding pattern: defaults and computed keys. */
  const patternExprs = (p: any, s: Scope): void => {
    switch (p?.type) {
      case 'AssignmentPattern':
        patternExprs(p.left, s)
        visit(p.right, s)
        break
      case 'RestElement':
        patternExprs(p.argument, s)
        break
      case 'ArrayPattern':
        for (const e of p.elements) if (e) patternExprs(e, s)
        break
      case 'ObjectPattern':
        for (const q of p.properties) {
          if (q.type === 'RestElement') {
            patternExprs(q.argument, s)
          } else {
            if (q.computed) visit(q.key, s)
            patternExprs(q.value, s)
          }
        }
        break
    }
  }

  const fnScope = (s: Scope): Scope => {
    while (!s.fn && s.parent) s = s.parent
    return s
  }
  const declareVariables = (decl: any, s: Scope, exported: boolean) => {
    const target = decl.kind === 'var' ? fnScope(s) : s
    for (const d of decl.declarations) {
      const plain = d.id.type === 'Identifier' ? d.id : null
      for (const id of patternIds(d.id)) {
        const b = declare(target, id, decl.kind, id === plain, d)
        if (exported) b.exported = true
      }
    }
  }

  /** Hoist what a statement list declares, so a use before the declaration resolves. */
  const hoist = (stmts: any[], s: Scope) => {
    for (let st of stmts) {
      let exported = false
      if (
        (st.type === 'ExportNamedDeclaration' ||
          st.type === 'ExportDefaultDeclaration') &&
        st.declaration
      ) {
        // `export default <expression>` declares nothing.
        if (!/Declaration$/.test(st.declaration.type)) continue
        st = st.declaration
        exported = true
      }
      if (
        (st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') &&
        st.id
      ) {
        const kind = st.type === 'FunctionDeclaration' ? 'function' : 'class'
        const b = declare(s, st.id, kind, false)
        if (exported) b.exported = true
      } else if (st.type === 'VariableDeclaration') {
        declareVariables(st, s, exported)
      } else if (st.type === 'ImportDeclaration') {
        for (const sp of st.specifiers) declare(s, sp.local, 'import', false)
      }
    }
  }

  /** `var` is function-scoped: hoist every one in a function body, nested blocks included. */
  const hoistVars = (node: any, s: Scope): void => {
    if (!node || typeof node.type !== 'string') return
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'ClassDeclaration' ||
      node.type === 'ClassExpression'
    )
      return
    if (node.type === 'VariableDeclaration' && node.kind === 'var')
      declareVariables(node, s, false)
    forEachChild(node, (c) => hoistVars(c, s))
  }

  const visitFunction = (node: any, outer: Scope) => {
    const s = open(outer, true)
    if (node.type === 'FunctionExpression' && node.id)
      declare(s, node.id, 'self', false)
    const groups: Binding[][] = []
    for (const p of node.params) {
      const plain = plainName(p)
      groups.push(
        // A plain parameter keeps its node: `n = 0` (from `n: 0`) carries the example.
        patternIds(p).map((id) =>
          declare(
            s,
            id,
            'parameter',
            id === plain,
            id === plain ? p : undefined
          )
        )
      )
    }
    paramLists.push(groups)
    const block = node.body.type === 'BlockStatement'
    if (block) hoistVars(node.body, s)
    for (const p of node.params) patternExprs(p, s)
    if (block) {
      hoist(node.body.body, s)
      for (const st of node.body.body) visit(st, s)
    } else {
      visit(node.body, s)
    }
  }

  /** A plain `=` target is written, not read; a compound one (`+=`) is both. */
  const assignTarget = (t: any, s: Scope, plain: boolean, whole?: any) => {
    switch (t.type) {
      case 'Identifier': {
        const b = resolve(s, t.name)
        if (!b) return
        b.written = true
        if (!plain) b.read = true
        else if (whole) writes.push({ node: whole, binding: b })
        return
      }
      case 'AssignmentPattern':
        assignTarget(t.left, s, true)
        visit(t.right, s)
        return
      case 'RestElement':
        assignTarget(t.argument, s, true)
        return
      case 'ArrayPattern':
        for (const e of t.elements) if (e) assignTarget(e, s, true)
        return
      case 'ObjectPattern':
        for (const q of t.properties) {
          if (q.type === 'RestElement') {
            assignTarget(q.argument, s, true)
          } else {
            if (q.computed) visit(q.key, s)
            assignTarget(q.value, s, true)
          }
        }
        return
      default:
        visit(t, s) // a member expression reads its object
    }
  }

  const visit = (node: any, s: Scope): void => {
    if (!node || typeof node.type !== 'string') return
    switch (node.type) {
      case 'Program':
        hoistVars(node, s)
        hoist(node.body, s)
        for (const st of node.body) visit(st, s)
        return
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        visitFunction(node, s)
        return
      case 'ClassDeclaration':
      case 'ClassExpression': {
        visit(node.superClass, s)
        const inner = open(s, false)
        if (node.type === 'ClassExpression' && node.id)
          declare(inner, node.id, 'self', false)
        visit(node.body, inner)
        return
      }
      case 'BlockStatement':
      case 'StaticBlock': {
        const inner = open(s, false)
        hoist(node.body, inner)
        for (const st of node.body) visit(st, inner)
        return
      }
      case 'SwitchStatement': {
        visit(node.discriminant, s)
        const inner = open(s, false)
        hoist(
          node.cases.flatMap((c: any) => c.consequent),
          inner
        )
        for (const c of node.cases) {
          visit(c.test, inner)
          for (const st of c.consequent) visit(st, inner)
        }
        return
      }
      case 'ForStatement': {
        const inner = open(s, false)
        if (node.init?.type === 'VariableDeclaration') hoist([node.init], inner)
        visit(node.init, inner)
        visit(node.test, inner)
        visit(node.update, inner)
        visit(node.body, inner)
        return
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        const inner = open(s, false)
        if (node.left.type === 'VariableDeclaration') {
          hoist([node.left], inner)
          visit(node.left, inner)
        } else {
          assignTarget(node.left, inner, true)
        }
        visit(node.right, inner)
        visit(node.body, inner)
        return
      }
      case 'CatchClause': {
        const inner = open(s, false)
        for (const id of patternIds(node.param))
          declare(inner, id, 'catch', false)
        patternExprs(node.param, inner)
        visit(node.body, inner)
        return
      }
      case 'VariableDeclaration':
        for (const d of node.declarations) {
          patternExprs(d.id, s)
          visit(d.init, s)
        }
        return
      case 'ExportNamedDeclaration':
        if (node.declaration) visit(node.declaration, s)
        else if (!node.source)
          for (const sp of node.specifiers) visit(sp.local, s) // `export { a }` reads `a`
        return
      case 'Identifier': {
        const b = resolve(s, node.name)
        if (b) {
          b.read = true
          refs.set(node, b)
        }
        return
      }
      case 'MemberExpression':
        visit(node.object, s)
        if (node.computed) visit(node.property, s)
        return
      case 'Property':
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) visit(node.key, s)
        visit(node.value, s)
        return
      case 'AssignmentExpression':
        assignTarget(node.left, s, node.operator === '=', node)
        visit(node.right, s)
        return
      case 'LabeledStatement':
        visit(node.body, s)
        return
      // Names that are not references.
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'MetaProperty':
      case 'PrivateIdentifier':
        return
      default:
        forEachChild(node, (c) => visit(c, s))
    }
  }

  visit(program, open(null, true))

  // A parameter BEFORE the last one used is not reported (ESLint's default, `after-used`):
  // it holds its place in the signature, so it cannot be deleted, and the only "fix" would
  // be a `_` rename. `every: (ms, tick) => { beat = tick }` must take `ms` to receive `tick`.
  for (const groups of paramLists) {
    let last = -1
    groups.forEach((g, i) => {
      if (g.some((b) => b.read)) last = i
    })
    for (let i = 0; i < last; i++)
      for (const b of groups[i]) b.reportable = false
  }
  return { bindings, writes, refs }
}

/** Call `fn` on every child node of an ESTree node. */
function forEachChild(node: any, fn: (child: any) => void): void {
  for (const key in node) {
    if (key === 'loc') continue
    const v = node[key]
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === 'string') fn(c)
    } else if (v && typeof v === 'object' && typeof v.type === 'string') {
      fn(v)
    }
  }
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
