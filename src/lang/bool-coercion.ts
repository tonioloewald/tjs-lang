/**
 * Boolean coercion rewriter.
 *
 * Fixes the JS footgun `Boolean(new Boolean(false)) === true` (and friends) by testing every
 * truthiness context with `__tjs.toBool(x)`, which unwraps boxed primitives (and tosijs
 * proxies, and a type's `asCompared`) before coercing.
 *
 * ## Two contexts
 *
 * Every expression is rewritten for the context it sits in:
 *
 * - **test** — only its truthiness is observed: an `if`/`while`/`do`/`for` condition, the
 *   operand of `!`, the test of `?:`, and (transitively) the operands of a `&&`/`||`/`?:`
 *   that is itself in test context.
 * - **value** — everything else: its VALUE is used.
 *
 * In test context `&&`, `||`, `?:` and `!` are TRANSPARENT: their own text is left alone and
 * the rule is pushed into the operands, because `toBool(a && b)` is exactly
 * `toBool(a) && toBool(b)` (and likewise for `||`, `c ? a : b`). Only the leaves are wrapped:
 *
 *     if (a && b)            → if (__tjs.toBool(a) && __tjs.toBool(b))
 *     if (!x)                → if (!__tjs.toBool(x))
 *     c ? a : b              → __tjs.toBool(c) ? a : b
 *     Boolean(x)             → __tjs.toBool(x)        (call form, not `new`)
 *
 * In value context `a && b` must still evaluate to an OPERAND (not a boolean), evaluate `a`
 * once and `b` only when needed, and test `a` with `toBool`:
 *
 *     a && b                 → __tjs_lt(a) ? (b) : __tjs_lv
 *     a || b                 → __tjs_lt(a) ? __tjs_lv : (b)
 *
 * `a ||= b` and `a &&= b` test `a` the same way, and are the same with an assignment in the branch that
 * takes `b` (#4598). For a member, its object and its key are worked out once, and kept as `a` is:
 *
 *     a ||= b                → __tjs_lt(a) ? __tjs_lv : (a = b)
 *     o().k &&= b            → __tjs_lr(o(), "k") ? __tjs_lw(__tjs_lq, b) : __tjs_lv
 *
 * `__tjs_lt(v)` (emitted per module, see `LOGICAL_HELPER_SOURCE`) runs `__tjs.toBool(v)`,
 * THEN remembers `v` in `__tjs_lv`, and returns the boolean. Between that write and the read
 * nothing runs — no user code, no `await`, no `yield`: the test is a primitive boolean,
 * whose ToBoolean calls nothing — so one module-level slot is enough, however the
 * expressions nest or interleave. (Remembering BEFORE `toBool` would not be: `toBool` can
 * run an `asCompared` hook, and a hook that evaluates its own `||` would overwrite it.)
 *
 * ## Never a new function scope (#4238)
 *
 * The value-context lowering used to be
 *
 *     ((__tjs__t)=>__tjs.toBool(__tjs__t)?(b):__tjs__t)(a)
 *
 * which moved `b` into an arrow. `await` and `yield` inside `b` then stopped parsing, so an
 * ordinary `return (await a()) && (await b())` emitted a module that could not load. The
 * same text began with `(`, so `o && o.go()` on the line after a statement with no semicolon
 * was CALLED as that statement's argument list. And the partial codegen copied statements
 * inside an operand verbatim, so `c && (() => { if (x) … })` kept JavaScript's truthiness in
 * the nested `if`. None of the forms above introduce a function, and none begin with `(` at
 * a position where a statement could begin.
 *
 * ## Eliding the wrap (GitHub #3)
 *
 * `toBool(v)` is `Boolean(v)` for every PRIMITIVE `v` — the projection, the tosijs
 * see-through and the boxed-primitive unwrap all apply to objects only. So where an operand
 * is certainly a primitive, the wrap is a no-op and is not emitted, and a `&&`/`||` whose left
 * operand is certainly a primitive keeps JavaScript's own operator: comparisons, `in`,
 * `instanceof`, every unary operator, arithmetic, literals (not regex literals), template
 * literals, `++`/`--`, `==`/`!=` (they lower to `Eq`/`NotEq`, which return booleans), and
 * `&&`/`||`/`??`/`?:`/`,`/`=` built only from those.
 *
 * Identifiers are NEVER elided, not even a parameter validated as an integer: a parameter
 * check reads through `__tv`, so a tosijs proxy over `0` passes `n: 0` and stays a proxy —
 * an object — in the body, where `if (n)` must still be false. (And a tosijs proxy is live:
 * the value it wraps can change after the check.)
 *
 * ## A build-time flag folds away (#4924)
 *
 * A bundler's `define` (`SHOTS: 'false'`) replaces a free identifier AFTER we emit, so
 * `if (SHOTS)` as `if (__tjs.toBool(SHOTS))` became `if (__tjs.toBool(false))`: a call, which
 * no minifier folds, so the guarded code shipped in every build, along with every module only
 * it referenced. A test-context identifier the module never declares is therefore emitted as
 *
 *     (typeof SHOTS === 'boolean' ? SHOTS : __tjs.toBool(SHOTS))
 *
 * which is the same value (`toBool` of a boolean is the boolean) and folds to `false` once
 * `SHOTS` is a literal. It reads the name twice. For a binding or a plain global that is
 * invisible; for an ACCESSOR global (a getter on `globalThis`, such as `window.event`, or one a
 * DOM shim installs) the getter runs twice, which is observable only if it returns different
 * values on consecutive reads, which no platform global does (0.14.4 review). Only names the
 * module never declares, because that is what a define is, and declared names would only grow
 * the output.
 * Not where the identifier begins a statement (`SHOTS ? a() : b()`): the parenthesis would
 * continue the previous line when it has no semicolon, so that one keeps the plain call.
 *
 * `??` (nullish coalescing) is not a truthiness test and is never rewritten, only descended.
 * `===` / `!==` (identity) are not touched; `==` / `!=` are rewritten here too when the
 * `equality` option is set, because a text pass got their precedence wrong.
 */

import * as acorn from 'acorn'
import type { Program, Node } from 'acorn'
import { WASM_JS_MARKER } from './rt-namespace'

export { WASM_JS_MARKER }

/** The per-module logical-operator helper and the slot it remembers the operand in. */
export const LOGICAL_TEST = '__tjs_lt'
export const LOGICAL_VALUE = '__tjs_lv'

/**
 * Emitted once per module that needs it, AFTER `__tjs` (and its `toBool` rebinding to the
 * module's projection table) is defined. Not part of the shared prelude: it calls this
 * module's `__tjs.toBool`, which a shared factory cannot see.
 */
export const LOGICAL_HELPER_SOURCE =
  `let ${LOGICAL_VALUE};` +
  `function ${LOGICAL_TEST}(v){const r=__tjs.toBool(v);${LOGICAL_VALUE}=v;return r}`

/** `||=` and `&&=` on a member: the test, which also remembers where it read, and the write. */
export const LOGICAL_REF_TEST = '__tjs_lr'
const LOGICAL_REF = '__tjs_lq'
const LOGICAL_REF_WRITE = '__tjs_lw'

/** Emitted after `LOGICAL_HELPER_SOURCE`, in a module that needs it. */
export const LOGICAL_ASSIGN_HELPER_SOURCE =
  `let ${LOGICAL_REF};` +
  `function ${LOGICAL_REF_TEST}(o,k){const v=o[k],r=__tjs.toBool(v);${LOGICAL_VALUE}=v;${LOGICAL_REF}={o,k};return r}` +
  `function ${LOGICAL_REF_WRITE}(q,v){return q.o[q.k]=v}`

export interface BoolCoercionPatch {
  start: number
  end: number
  newText: string
}

/**
 * Which rewrites to apply. Both default ON (native TJS).
 *
 * `equality` is the `==`/`!=` → `Eq`/`NotEq` rewrite. It lives HERE, on the AST, rather than
 * as a text pass in `preprocess`, because a text pass has to re-derive JavaScript's operator
 * precedence by scanning, and it did not: `await f() == 3` compared the Promise,
 * `(a == b) == (b == c)` emitted garbage, `a == b == c` did not parse, `a & b == c` grouped as
 * `Eq(a & b, c)`. Here acorn has already grouped every operand, and the two rewrites compose
 * through the same partial codegen (`x = a == b` → `x = Eq(a, b)`).
 */
export interface RewriteOptions {
  /** Truthiness contexts → `__tjs.toBool` (TjsStandard). */
  bool?: boolean
  /** `==`/`!=` → the given callee names (TjsEquals). Omit to leave equality alone. */
  equality?: { eq: string; notEq: string }
  /**
   * Spans the emitter deletes (type annotations acorn sees as code, e.g. the ` || null` of
   * `code = '' || null`). A node whose OWN operator text a deletion touches is not rewritten
   * (it is an annotation, not logic); deletions inside a rewritten node are applied to its
   * new text, so an outer rewrite never has to be dropped to make room for them.
   */
  deletions?: ReadonlyArray<{ start: number; end: number }>
  /**
   * Skip `toBool` where the operand is provably a primitive (default true). `false` exists
   * for the differential test, which runs a corpus both ways and demands identical results.
   */
  elide?: boolean
  /**
   * Set by `rewriteBoolCoercion` from the program it rewrites, never by a caller: the names
   * the program declares anywhere, and where each expression statement begins (#4924).
   */
  scope?: {
    declared: ReadonlySet<string>
    statementStarts: ReadonlySet<number>
  }
}

type Ctx = 'value' | 'test'

/** Every name a binding position in `ast` declares, in any scope. */
function declaredNames(ast: any): Set<string> {
  const names = new Set<string>()
  const bind = (p: any): void => {
    if (!p) return
    switch (p.type) {
      case 'Identifier':
        names.add(p.name)
        return
      case 'ObjectPattern':
        for (const q of p.properties)
          bind(q.type === 'RestElement' ? q.argument : q.value)
        return
      case 'ArrayPattern':
        for (const q of p.elements) bind(q)
        return
      case 'AssignmentPattern':
        bind(p.left)
        return
      case 'RestElement':
        bind(p.argument)
    }
  }
  const visit = (node: any): void => {
    if (!node || typeof node.type !== 'string') return
    switch (node.type) {
      case 'VariableDeclarator':
        bind(node.id)
        break
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        bind(node.id)
        for (const q of node.params) bind(q)
        break
      case 'ClassDeclaration':
      case 'ClassExpression':
        bind(node.id)
        break
      case 'ImportSpecifier':
      case 'ImportDefaultSpecifier':
      case 'ImportNamespaceSpecifier':
        bind(node.local)
        break
      case 'CatchClause':
        bind(node.param)
    }
    for (const child of collectChildren(node)) visit(child)
  }
  visit(ast)
  return names
}

/** Where each expression statement in `ast` begins. */
function statementStarts(ast: any): Set<number> {
  const starts = new Set<number>()
  const visit = (node: any): void => {
    if (!node || typeof node.type !== 'string') return
    if (node.type === 'ExpressionStatement') starts.add(node.start)
    for (const child of collectChildren(node)) visit(child)
  }
  visit(ast)
  return starts
}

/** A test-context identifier a define could replace, where the folding form may stand. */
function foldable(node: any, opts: RewriteOptions): boolean {
  return (
    node.type === 'Identifier' &&
    opts.elide !== false &&
    !!opts.scope &&
    !opts.scope.declared.has(node.name) &&
    !opts.scope.statementStarts.has(node.start)
  )
}

function isWasmJs(node: any): boolean {
  return (
    node?.type === 'ArrowFunctionExpression' &&
    node.params?.[0]?.type === 'Identifier' &&
    node.params[0].name === WASM_JS_MARKER
  )
}

/** `source[from, to)` with every deleted span removed. */
function strip(source: string, from: number, to: number, opts: RewriteOptions) {
  const dels = opts.deletions
  if (!dels || dels.length === 0) return source.slice(from, to)
  let out = ''
  let at = from
  for (const d of [...dels].sort((x, y) => x.start - y.start)) {
    if (d.end <= at || d.start >= to) continue
    if (d.start > at) out += source.slice(at, d.start)
    at = Math.max(at, d.end)
  }
  if (at < to) out += source.slice(at, to)
  return out
}

/** Does a deletion touch this node's own text (outside every child)? */
function ownTextDeleted(node: any, opts: RewriteOptions): boolean {
  const dels = opts.deletions
  if (!dels || dels.length === 0) return false
  const children = collectChildren(node)
  return dels.some(
    (d) =>
      d.start < node.end &&
      node.start < d.end &&
      !children.some((c: any) => c.start <= d.start && d.end <= c.end)
  )
}

/** Does any deletion touch this node at all? Then its emitted text is not its source. */
function touchesDeletion(node: any, opts: RewriteOptions): boolean {
  return (opts.deletions ?? []).some(
    (d) => d.start < node.end && node.start < d.end
  )
}

const isEquality = (n: any, opts: RewriteOptions) =>
  !!opts.equality &&
  n.type === 'BinaryExpression' &&
  (n.operator === '==' || n.operator === '!=')

const isBooleanCall = (n: any) =>
  n.type === 'CallExpression' &&
  n.callee?.type === 'Identifier' &&
  n.callee.name === 'Boolean' &&
  n.arguments.length === 1 &&
  n.arguments[0].type !== 'SpreadElement'

const isAndOr = (n: any) =>
  n.type === 'LogicalExpression' && (n.operator === '&&' || n.operator === '||')

/** Whether an assignment's target may be written twice: no part of it does anything. */
const writtenAgain = (t: any): boolean =>
  t.type === 'Identifier' ||
  (t.type === 'MemberExpression' &&
    ['Identifier', 'ThisExpression', 'Super'].includes(t.object.type) &&
    (!t.computed || ['Identifier', 'Literal'].includes(t.property.type)))

/**
 * `a ||= b` or `a &&= b`, where the target can be written again, or handed over as an object and a key.
 * What can be neither (`f().#x ||= b`, `super[k()] ||= b`) keeps JavaScript's test.
 */
const isLogicalAssign = (n: any): boolean =>
  n.type === 'AssignmentExpression' &&
  (n.operator === '||=' || n.operator === '&&=') &&
  (writtenAgain(n.left) ||
    (n.left.type === 'MemberExpression' &&
      n.left.object.type !== 'Super' &&
      n.left.property.type !== 'PrivateIdentifier'))

/** Compound assignments whose result is the result of an arithmetic/bitwise operator. */
const ARITH_ASSIGN = new Set([
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '<<=',
  '>>=',
  '>>>=',
  '&=',
  '|=',
  '^=',
])

/**
 * Is this expression's value — AS EMITTED — certainly a primitive? Then `toBool(v)` is
 * `Boolean(v)` and JavaScript's own truthiness is TJS's. Conservative: anything not listed
 * (identifiers, member reads, calls, `await`, objects, regex literals) answers no.
 */
export function isPrimitiveExpr(node: any, opts: RewriteOptions = {}): boolean {
  if (!node || opts.elide === false) return false
  // An annotation deletion inside means the emitted text is not this node's source
  // (`x = foo() | null` emits `foo()`), so nothing about the source shape can be trusted.
  if (touchesDeletion(node, opts)) return false
  switch (node.type) {
    case 'Literal':
      return !node.regex
    // An untagged template is a string. `- + ! ~ typeof void delete` and `++`/`--` each
    // produce a number, bigint, boolean, string or undefined (ToNumeric/ToPrimitive on an
    // object operand still yields a primitive).
    case 'TemplateLiteral':
    case 'UnaryExpression':
    case 'UpdateExpression':
      return true
    case 'BinaryExpression':
      // Arithmetic, bitwise, relational, `in`, `instanceof`: always primitive. `==`/`!=`:
      // JavaScript's return booleans, and so do `Eq`/`NotEq`, which they lower to.
      return true
    case 'LogicalExpression':
      return (
        isPrimitiveExpr(node.left, opts) && isPrimitiveExpr(node.right, opts)
      )
    case 'ConditionalExpression':
      return (
        isPrimitiveExpr(node.consequent, opts) &&
        isPrimitiveExpr(node.alternate, opts)
      )
    case 'SequenceExpression':
      return isPrimitiveExpr(
        node.expressions[node.expressions.length - 1],
        opts
      )
    case 'AssignmentExpression':
      if (node.operator === '=') return isPrimitiveExpr(node.right, opts)
      return ARITH_ASSIGN.has(node.operator)
    case 'CallExpression':
      // `Boolean(x)` is rewritten to `__tjs.toBool(x)`, which returns a boolean.
      return opts.bool !== false && isBooleanCall(node)
  }
  return false
}

/**
 * Where a bare `c ? a : b` may replace a node without parentheses: the slots whose grammar
 * is AssignmentExpression or wider. Everywhere else the lowering is parenthesised. The two
 * statement-level slots matter beyond tidiness: a statement must not BEGIN with `(`, or it
 * continues the previous line when that line has no semicolon.
 */
function bareTernaryOk(parent: any, node: any): boolean {
  if (!parent) return true
  switch (parent.type) {
    case 'ExpressionStatement':
    case 'SequenceExpression':
    case 'VariableDeclarator':
    case 'ReturnStatement':
    case 'ThrowStatement':
    case 'ArrayExpression':
    case 'SpreadElement':
    case 'TemplateLiteral':
    case 'YieldExpression':
    case 'PropertyDefinition':
    case 'ExportDefaultDeclaration':
    case 'SwitchStatement':
    case 'SwitchCase':
      return true
    case 'AssignmentExpression':
    case 'AssignmentPattern':
      return parent.right === node
    case 'CallExpression':
    case 'NewExpression':
      return parent.callee !== node
    case 'Property':
      return parent.value === node || (parent.computed && parent.key === node)
    case 'MemberExpression':
      return parent.computed && parent.property === node
    case 'ArrowFunctionExpression':
      return parent.body === node
    case 'ConditionalExpression':
      return parent.consequent === node || parent.alternate === node
    case 'ForStatement':
      return parent.init === node || parent.update === node
    case 'ForInStatement':
    case 'ForOfStatement':
      return parent.right === node
  }
  return false
}

/** The context `child` is evaluated in, given its parent and the parent's context. */
function childCtx(node: any, child: any, ctx: Ctx, opts: RewriteOptions): Ctx {
  if (opts.bool === false) return 'value'
  switch (node.type) {
    case 'IfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement':
    case 'ForStatement':
    case 'ConditionalExpression':
      if (node.test === child) return 'test'
      return node.type === 'ConditionalExpression' ? ctx : 'value'
    case 'UnaryExpression':
      return node.operator === '!' ? 'test' : 'value'
    case 'LogicalExpression':
      // In test context `&&`/`||` are transparent. In value context a `&&`/`||` reaches here
      // only when it keeps JavaScript's operator (its left operand is a primitive): both
      // operands are then values.
      return isAndOr(node) ? ctx : 'value'
    case 'SequenceExpression':
      return node.expressions[node.expressions.length - 1] === child
        ? ctx
        : 'value'
  }
  return 'value'
}

/**
 * Walk the AST and emit replacement patches for every node whose OWN text changes. A node
 * that only needs its operands rewritten is descended instead, so patches are as small as
 * the change and never overlap.
 */
export function rewriteBoolCoercion(
  ast: Program,
  source: string,
  opts: RewriteOptions = { bool: true }
): BoolCoercionPatch[] {
  const patches: BoolCoercionPatch[] = []
  if (opts.bool !== false)
    opts = {
      ...opts,
      scope: {
        declared: declaredNames(ast),
        statementStarts: statementStarts(ast),
      },
    }

  function visit(node: any, ctx: Ctx, parent: any, o: RewriteOptions): void {
    if (!node || typeof node !== 'object' || typeof node.type !== 'string')
      return
    // The implicit wasm fallback keeps JavaScript's `==` (it must agree with the compiled
    // wasm); truthiness is still rewritten.
    if (isWasmJs(node) && o.equality) o = { ...o, equality: undefined }
    if (!ownTextDeleted(node, o) && ownRewrite(node, ctx, o)) {
      patches.push({
        start: node.start,
        end: node.end,
        newText: gen(node, ctx, parent, source, o),
      })
      return
    }
    for (const child of collectChildren(node))
      visit(child, childCtx(node, child, ctx, o), node, o)
  }

  visit(ast, 'value', null, opts)
  return patches.sort((a, b) => a.start - b.start)
}

/** Does `node`'s own text change in `ctx` (as opposed to only its operands')? */
function ownRewrite(node: any, ctx: Ctx, opts: RewriteOptions): boolean {
  if (isEquality(node, opts)) return true
  if (opts.bool === false) return false
  if (isBooleanCall(node) || isLogicalAssign(node)) return true
  if (ctx === 'test') {
    if (isAndOr(node)) return false
    switch (node.type) {
      case 'ConditionalExpression':
      case 'SequenceExpression':
        return false
      case 'UnaryExpression':
        if (node.operator === '!') return false
    }
    return !isPrimitiveExpr(node, opts)
  }
  return isAndOr(node) && !isPrimitiveExpr(node.left, opts)
}

/**
 * Recursive partial codegen: the rewritten source for `node` in `ctx`. Nodes whose own text
 * does not change are copied with their children rewritten in place, so arbitrary syntax
 * (templates, destructuring, classes, statements inside an operand's function) survives
 * without a full code generator.
 */
function gen(
  node: any,
  ctx: Ctx,
  parent: any,
  source: string,
  opts: RewriteOptions
): string {
  if (!node) return ''
  if (isWasmJs(node) && opts.equality) opts = { ...opts, equality: undefined }
  // A deletion inside this node's own operator text: it is an annotation, not code to
  // rewrite. Copy it (deletions applied) and rewrite only its children.
  if (ownTextDeleted(node, opts)) return copy(node, ctx, source, opts)

  /**
   * `node` rewritten as a CALL ARGUMENT. A comma expression's parentheses are outside its
   * node, so `Boolean((a, b))` copied as `toBool(a, b)` — two arguments, and the value
   * tested was `a`. Every other expression is already an argument as it stands.
   */
  const arg = (n: any) => {
    const text = gen(n, 'value', null, source, opts)
    return n.type === 'SequenceExpression' ? `(${text})` : text
  }

  if (isEquality(node, opts)) {
    const callee =
      node.operator === '==' ? opts.equality!.eq : opts.equality!.notEq
    const call = `${callee}(${arg(node.left)}, ${arg(node.right)})`
    return ctx === 'test' && opts.bool !== false && opts.elide === false
      ? `__tjs.toBool(${call})`
      : call
  }
  if (opts.bool === false) return copy(node, ctx, source, opts)

  if (isBooleanCall(node)) return `__tjs.toBool(${arg(node.arguments[0])})`

  if (isLogicalAssign(node)) {
    const { left, operator } = node
    const value = arg(node.right)
    let test: string
    let put: string
    if (writtenAgain(left)) {
      const place = gen(left, 'value', null, source, opts)
      test = `${LOGICAL_TEST}(${place})`
      put = `(${place}=${value})`
    } else {
      const key = left.computed
        ? arg(left.property)
        : JSON.stringify(left.property.name)
      test = `${LOGICAL_REF_TEST}(${arg(left.object)}, ${key})`
      put = `${LOGICAL_REF_WRITE}(${LOGICAL_REF}, ${value})`
    }
    const [yes, no] =
      operator === '&&=' ? [put, LOGICAL_VALUE] : [LOGICAL_VALUE, put]
    const text = `${test}?${yes}:${no}`
    if (ctx === 'test') return `__tjs.toBool(${text})`
    return bareTernaryOk(parent, node) ? text : `(${text})`
  }

  if (ctx === 'value' && isAndOr(node) && !isPrimitiveExpr(node.left, opts)) {
    // Operands go inside `__tjs_lt(…)` and `(…)`, so each may be a bare ternary.
    const left = arg(node.left)
    const right = `(${gen(node.right, 'value', null, source, opts)})`
    const text =
      node.operator === '&&'
        ? `${LOGICAL_TEST}(${left})?${right}:${LOGICAL_VALUE}`
        : `${LOGICAL_TEST}(${left})?${LOGICAL_VALUE}:${right}`
    return bareTernaryOk(parent, node) ? text : `(${text})`
  }

  if (ctx === 'test' && ownRewrite(node, ctx, opts)) {
    const text = copy(node, 'value', source, opts)
    if (foldable(node, opts))
      return `(typeof ${text} === 'boolean' ? ${text} : __tjs.toBool(${text}))`
    return `__tjs.toBool(${
      node.type === 'SequenceExpression' ? `(${text})` : text
    })`
  }

  return copy(node, ctx, source, opts)
}

/**
 * Generic structural recursion: walk all child nodes in source order, splice rewritten
 * children into the original source between gaps.
 */
function copy(
  node: any,
  ctx: Ctx,
  source: string,
  opts: RewriteOptions
): string {
  const start = node.start
  const end = node.end
  if (typeof start !== 'number' || typeof end !== 'number') return ''

  const children = collectChildren(node)
  if (children.length === 0) return strip(source, start, end, opts)

  // Sort by start position (defensive — should already be in order)
  children.sort((a: any, b: any) => a.start - b.start)

  const deleted = (c: any) =>
    (opts.deletions ?? []).some((d) => d.start <= c.start && c.end <= d.end)
  let out = ''
  let cursor = start
  for (const child of children) {
    if (child.start < cursor) continue // overlapping; skip
    if (child.start > cursor) out += strip(source, cursor, child.start, opts)
    if (!deleted(child))
      out += gen(child, childCtx(node, child, ctx, opts), node, source, opts)
    cursor = child.end
  }
  if (cursor < end) out += strip(source, cursor, end, opts)
  return out
}

function collectChildren(node: Node): any[] {
  const out: any[] = []
  for (const key in node) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') {
      continue
    }
    const v = (node as any)[key]
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item && typeof item === 'object' && typeof item.type === 'string') {
          out.push(item)
        }
      }
    } else if (v && typeof v === 'object' && typeof v.type === 'string') {
      out.push(v)
    }
  }
  return out
}

/**
 * Source-text wrapper: parse, rewrite, re-emit. Used for code that's
 * extracted before the main parse (test/mock bodies) but still needs the
 * coercion rewrite to behave consistently with the rest of the module.
 *
 * Wraps the body in a function so top-level statements like `expect(...)`
 * parse as a Program. Returns the original source unchanged if parsing
 * fails (rather than throwing — a bad test body would already have been
 * caught by the main parse).
 */
export function rewriteBoolCoercionInSource(
  source: string,
  opts: RewriteOptions = { bool: true }
): string {
  // ASYNC, so a body that awaits parses (a sync wrapper rejected it and the body was returned
  // UNREWRITTEN: no truthiness rewrite, and now that `==` is rewritten here, no `Eq` either). The closing brace on its own line, so a body
  // ending in a `//` comment cannot swallow it.
  const prefix = 'async function __wrap__(){'
  const suffix = '\n}'
  const wrapped = `${prefix}${source}${suffix}`
  let ast: Program
  try {
    ast = acorn.parse(wrapped, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: false,
    }) as Program
  } catch {
    return source
  }
  const patches = rewriteBoolCoercion(ast, wrapped, opts)
  if (patches.length === 0) return source

  // Apply patches right-to-left
  patches.sort((a, b) => b.start - a.start)
  let out = wrapped
  for (const p of patches) {
    out = out.slice(0, p.start) + p.newText + out.slice(p.end)
  }
  return out.slice(prefix.length, out.length - suffix.length)
}
