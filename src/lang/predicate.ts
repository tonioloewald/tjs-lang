/**
 * Predicate-safety verifier.
 *
 * A *predicate* is a pure, synchronous function of its inputs. A cluster of
 * predicates is **predicate-safe** iff every function in it uses only pure
 * constructs and calls only pure builtins, pure globals, or other
 * predicate-safe predicates — a closure property, so the cluster is safe iff
 * each function is. Verified predicates have "earned" the native fast path:
 * they compile to plain synchronous JS where ergonomic composition
 * (`isHex(v) || isVar(v)`, `tokens.every(isToken)`, recursion) just works.
 *
 * This is pure static analysis over the parsed source, so it has none of the VM
 * interpreter's restrictions (calls-in-expressions, named callbacks) — it
 * accepts the ergonomic source and certifies it. The serializable AJS AST stays
 * the portable form (the "missing computational half" of JSON Schema); native
 * JS is the execution form.
 *
 * Effect classification of atoms comes from the VM's `effects` tag — pass
 * `effectfulFromAtoms(registry)` for atom-aware checking; without it, atom calls
 * still fail closed as "unknown reference". See `experiments/predicates/` for
 * the CSS torture set and tosijs-vm's `atom-effects.test.ts` for the drift guard.
 */
import * as acorn from 'acorn'
import * as walk from 'acorn-walk'
// Regex literals are compiled by the VM's own linear engine — at verification, so the verifier
// refuses exactly what the engine refuses, and at compilation, where they RUN on it.
import { RegexCompiler, RegexError, type GuestRegex } from '../vm/regex'
import { hostRegex, PREDICATE_FUEL_PER_REGEX_STEP } from './predicate-regex'
// Eight string built-ins are not linear in their input, or can build far more than they are
// given, so their calls are lowered onto a bounded form (0.14.7 review, M2).
import {
  chainHasOptional,
  lowerStringCalls,
  needsStringGuard,
  PREDICATE_BYTES_PER_FUEL,
  PREDICATE_REFUSAL,
  STRING_GUARD,
  STRING_GUARD_PAY,
  stringGuardSource,
} from './predicate-strings'
import { budgetOption } from '../vm/admission'
import { RT_NS } from './rt-namespace'
import { brandPredicate } from '../types/predicate-brand'
import { FORBIDDEN_KEYS_SET } from '../forbidden-keys'

export interface PredicateDiagnostic {
  /** Name of the predicate the problem is in. */
  predicate: string
  message: string
  line: number
  column: number
}

export interface PredicateVerifyResult {
  safe: boolean
  /** Names of the top-level functions found (the predicate cluster). */
  predicates: string[]
  /**
   * The entry predicate: the LAST top-level function declaration, or, for a source that is a
   * single arrow function, the name the arrow is bound to when compiled (never a name the source
   * uses). Undefined when the source declares no function. See docs/predicate-source-format.md.
   */
  entry?: string
  diagnostics: PredicateDiagnostic[]
}

export interface VerifyPredicateOptions {
  /**
   * Names that are effectful and must not be called — IO atoms + JS IO globals.
   * Compose from the atom registry with `effectfulFromAtoms`. The built-in JS IO
   * globals are always included.
   */
  effectful?: Set<string>
  /**
   * Externally-verified predicate names this source may compose with (a shared
   * registry), in addition to the functions declared in `source`.
   */
  knownPredicates?: Set<string>
  /**
   * Names declared OUTSIDE the source that the caller vouches are bound to flat JSON data in the
   * scope where the OUTPUT runs. For a compiler that places `emitVerifiedPredicate`'s output
   * beside those bindings: TJS passes a module's constants (`moduleJsonConstants`), so a `Type`
   * predicate can read `NAMES.includes(x)`. The predicate may read them; calling or writing one
   * is refused. Every other name the source does not declare must be a pure built-in (#4621).
   * `compilePredicate` and the `$predicate` evaluators refuse it: their output runs in its own
   * scope, where a vouched name would resolve to a host global. A `$predicate` source declares
   * its constants itself.
   */
  constants?: Set<string>
  /**
   * The names among `constants` that the caller binds to ARRAY literals. `NAMES.includes(x)` on
   * one calls the array's own method, so `emitVerifiedPredicate` writes that call as it stands
   * instead of through the bounded string methods (predicate-strings.ts), and a guard that
   * only does that carries no helper. A name that is not also in `constants`, or that the source
   * declares itself (it would then mean the source's binding), is ignored.
   */
  constantArrays?: Set<string>
}

// --- the safe substrate -----------------------------------------------------

/** Pure deterministic globals callable by bare name. */
export const PURE_GLOBALS = new Set([
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'encodeURIComponent',
  'decodeURIComponent',
  'String',
  'Number',
  'Boolean',
  'Array',
  'Object',
  // TJS-injected pure helpers. Native-TJS predicate bodies are rewritten before
  // they reach the verifier: `==`/`!=` → `Eq`/`NotEq`, the explicit `Is`/`IsNot`
  // operators → `Is`/`IsNot`, `typeof x` → `TypeOf(x)`. All are pure, total
  // functions (footgun-free equality / structural equality / safe typeof), so a
  // predicate that uses TJS equality still verifies as predicate-safe.
  'Eq',
  'NotEq',
  'Is',
  'IsNot',
  'TypeOf',
])

/** Namespaces whose static methods are pure (with effectful exceptions below). */
export const PURE_NAMESPACES = new Set([
  'Math',
  'JSON',
  'Object',
  'Array',
  'String',
  'Number',
])

/**
 * The names a predicate may use without declaring them (#4621). Until 0.14.2 a name the source
 * did not declare was checked only against the EFFECTFUL list, so a global nobody had listed
 * passed: `(v) => [['x']].map(Bun.spawnSync).length > 0` verified, and `Bun.spawnSync` ran on
 * data. Now every free name is one of these, or a name the source declares, or one the caller
 * vouches for (`constants`, `knownPredicates`). Which of them may be a VALUE is narrower still
 * (`NAMESPACE_ONLY`, `CALLBACK_ONLY`).
 */
const FREE_NAMES: ReadonlySet<string> = new Set([
  ...PURE_GLOBALS,
  ...PURE_NAMESPACES,
  'undefined',
  'NaN',
  'Infinity',
])

/**
 * Namespaces usable only as `NS.member` (a static, checked below) or as a callee: as a value they
 * would hand the predicate the whole namespace, and with it `Math.random` and the `Object` statics
 * that change their argument, through a name the checks do not follow (`[Object].map((O) => …)`).
 */
const NAMESPACE_ONLY: ReadonlySet<string> = new Set(['Math', 'JSON'])
/** Constructors with statics, usable as a value only as the callback of a pure method
 * (`[v].map(String)`), where the method calls them and the predicate never holds them. */
const CALLBACK_ONLY: ReadonlySet<string> = new Set([
  'Object',
  'Array',
  'String',
  'Number',
  'Boolean',
])

/**
 * Standard constructors allowed on the right of `instanceof`, which reads their `prototype` and
 * calls nothing of the predicate's choosing (`v instanceof Date`, `v instanceof Map`).
 */
/** For a shadowed global `instanceof` admits: answers `instanceof`, and nothing else. */
const instanceofOnly = (ctor: abstract new (...args: any[]) => unknown) =>
  Object.freeze(
    Object.create(null, {
      [Symbol.hasInstance]: { value: (v: unknown) => v instanceof ctor },
    })
  )
const INSTANCEOF_STAND_INS: Readonly<Record<string, unknown>> = {
  Date: instanceofOnly(Date),
  Function: instanceofOnly(Function),
}

const INSTANCEOF_CONSTRUCTORS: ReadonlySet<string> = new Set([
  'Object',
  'Array',
  'Function',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'BigInt',
  'Date',
  'RegExp',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'Promise',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
])

/**
 * Array methods whose optional argument after the callback is the callback's `this`. A predicate
 * has no `this` (it is refused), so a `thisArg` can only matter to a builtin passed as the
 * callback, and some read it: `[1].map(Array.of, C)` constructs `new C(1)`.
 */
const THIS_ARG_METHODS: ReadonlySet<string> = new Set([
  'every',
  'some',
  'map',
  'filter',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'flatMap',
  'forEach',
])
/** The methods whose first argument is a callback the method calls. */
const CALLBACK_METHODS: ReadonlySet<string> = new Set([
  ...THIS_ARG_METHODS,
  'reduce',
  'reduceRight',
])

/** Static members that are NOT pure even on a pure namespace. */
export const EFFECTFUL_STATICS = new Set(['Math.random', 'Date.now'])

/**
 * Statics of a pure namespace a predicate may not use at all, and why. `Array.fromAsync`
 * returns a Promise at once and does its work afterwards, a step per microtask, in the host's
 * queue: no fuel sees it, and `Array.fromAsync({ length: 1e8 })` is that many steps.
 */
export const REFUSED_STATICS: ReadonlyMap<string, string> = new Map([
  [
    'Array.fromAsync',
    'is asynchronous — a predicate must be synchronous, and what this starts runs after the predicate has answered, where no fuel counts it',
  ],
])

/**
 * `String.raw` reads its first argument's `raw` as a list of whatever `length` it claims, so
 * called as a function on a value it builds from a NUMBER (`String.raw({ raw: { length: n } })`
 * is n times "undefined"). As a tag its list is the template's own text.
 */
const STRING_RAW_REFUSAL =
  "'String.raw' can only tag a template (String.raw`…`): called on a value, it reads a `raw` list of whatever length the value claims"

/**
 * `JSON.stringify`'s third argument indents every line by its depth, so the text grows with
 * the SQUARE of how deep the value nests: 4,000 nested arrays (8 KB of JSON) came out as
 * 160 MB.
 */
const JSON_INDENT_REFUSAL =
  "'JSON.stringify' takes a value and a replacer in a predicate, and no indent: indented, the text grows with the square of how deep the value nests"

/**
 * Statics of a pure namespace that MUTATE an argument. `Object.assign(TABLE, v)` writes a module
 * constant, and `Object.assign(Object.getPrototypeOf({}), …)` writes the host's prototypes: the
 * same side effect as `TABLE.x = v`, which is refused, reached through a call that was allowed
 * because `Object` is on the pure list. `Object.assign` onto an object or array LITERAL writes
 * only the fresh value, so that one form stays allowed.
 */
export const MUTATING_STATICS = new Set([
  'Object.assign',
  'Object.defineProperty',
  'Object.defineProperties',
  'Object.setPrototypeOf',
  'Object.freeze',
  'Object.seal',
  'Object.preventExtensions',
])

const LOOP_REFUSAL =
  'loops are not allowed — iterate with recursion or array methods (every/some/map/filter/reduce) so work stays fuel-bounded'
const CLASS_REFUSAL =
  'classes are not allowed in a predicate — `new` is refused, and a class body runs code (static blocks, field initializers) the verifier does not analyze'
const MODULE_REFUSAL =
  'module syntax is not allowed — a predicate source is a script'

/**
 * Every ESTree node type, and what the verifier does with it: `true` means a walk in `verifyWith`
 * analyzes it; a string means it is refused, for that reason. A type NOT listed is refused as
 * syntax the verifier does not analyze. The verifier certifies what it looked at, never what it
 * failed to look at: until 0.14.1 it was a list of things to refuse, so a construct nobody had
 * listed was certified, and ``[].constructor.constructor`…` `` (a tagged template is a call the
 * call check never saw) and `import()` both verified (0.14.1 review M4).
 *
 * `src/lang/predicate-node-types.test.ts` enumerates acorn-walk's node types and fails on any this
 * table does not classify, with a fixture per type, so a new construct is a decision, not a hole.
 */
export const PREDICATE_NODE_TYPES: Readonly<Record<string, true | string>> =
  Object.freeze({
    // statements
    Program: true,
    EmptyStatement: true,
    ExpressionStatement: true,
    BlockStatement: true,
    IfStatement: true,
    SwitchStatement: true,
    SwitchCase: true,
    ReturnStatement: true,
    ThrowStatement: true,
    TryStatement: true,
    CatchClause: true,
    LabeledStatement: true,
    BreakStatement: true,
    ContinueStatement: true, // only legal inside a loop, which is refused
    // declarations and bindings (scoped by the write and reference checks)
    FunctionDeclaration: true, // async and generators refused
    FunctionExpression: true,
    ArrowFunctionExpression: true,
    VariableDeclaration: true,
    VariableDeclarator: true,
    ArrayPattern: true,
    ObjectPattern: true, // a forbidden key refused
    AssignmentPattern: true,
    RestElement: true,
    // expressions
    Identifier: true, // `arguments` refused; an effectful name refused as a reference
    Literal: true, // a regex compiled on the linear engine
    TemplateLiteral: true,
    TemplateElement: true,
    ArrayExpression: true,
    ObjectExpression: true,
    Property: true,
    SpreadElement: true,
    UnaryExpression: true, // `delete` checked as a write
    UpdateExpression: true, // checked as a write
    BinaryExpression: true,
    LogicalExpression: true,
    AssignmentExpression: true, // checked as a write
    ConditionalExpression: true,
    SequenceExpression: true,
    CallExpression: true, // the callee checked against the pure lists
    TaggedTemplateExpression: true, // the tag checked exactly as a callee
    MemberExpression: true, // a forbidden key refused
    ChainExpression: true,
    ParenthesizedExpression: true, // only under acorn's `preserveParens`, which is not set
    // refused
    WhileStatement: LOOP_REFUSAL,
    DoWhileStatement: LOOP_REFUSAL,
    ForStatement: LOOP_REFUSAL,
    ForInStatement: LOOP_REFUSAL,
    ForOfStatement: LOOP_REFUSAL,
    AwaitExpression: '`await` not allowed — predicates must be synchronous',
    YieldExpression: '`yield` not allowed — a predicate returns a boolean',
    NewExpression: '`new` not allowed in a predicate (non-pure construction)',
    ThisExpression:
      '`this` not allowed in a predicate — an arrow sees the `this` of the code that compiled it',
    Super: '`super` not allowed in a predicate',
    MetaProperty:
      '`new.target` and `import.meta` are not allowed in a predicate — they read the calling context',
    ImportExpression:
      '`import()` not allowed in a predicate — it loads a module and runs its top level',
    WithStatement:
      '`with` not allowed in a predicate — it makes every name inside it dynamic, so none can be checked',
    DebuggerStatement: '`debugger` not allowed in a predicate',
    ClassDeclaration: CLASS_REFUSAL,
    ClassExpression: CLASS_REFUSAL,
    ClassBody: CLASS_REFUSAL,
    MethodDefinition: CLASS_REFUSAL,
    PropertyDefinition: CLASS_REFUSAL,
    StaticBlock: CLASS_REFUSAL,
    PrivateIdentifier: CLASS_REFUSAL,
    ImportDeclaration: MODULE_REFUSAL,
    ImportSpecifier: MODULE_REFUSAL,
    ImportAttribute: MODULE_REFUSAL,
    ImportDefaultSpecifier: MODULE_REFUSAL,
    ImportNamespaceSpecifier: MODULE_REFUSAL,
    ExportNamedDeclaration: MODULE_REFUSAL,
    ExportDefaultDeclaration: MODULE_REFUSAL,
    ExportAllDeclaration: MODULE_REFUSAL,
  })

/**
 * Names `compileVerified` cannot shadow, because none of them can be a strict-mode parameter
 * name. Its shadow is defense-in-depth beneath the verifier; for these the verifier is the whole
 * defense, so each one is refused there (`import()` by node type, `eval` as an effectful name in
 * any position, `arguments` by name). `predicate-node-types.test.ts` pins both halves: every name
 * here is refused by the verifier, and is genuinely unshadowable.
 */
export const UNSHADOWABLE_NAMES: ReadonlySet<string> = new Set([
  'import',
  'eval',
  'arguments',
])

/** The key a member access or pattern property names, when it is static (`a.b`, `a['b']`). */
function staticKey(key: any, computed: boolean): string | undefined {
  if (!computed)
    return key.type === 'Identifier'
      ? key.name
      : key.type === 'Literal'
      ? String(key.value)
      : undefined
  if (key.type === 'Literal' && typeof key.value !== 'object')
    return String(key.value)
  if (key.type === 'TemplateLiteral' && key.expressions.length === 0)
    return key.quasis[0]?.value?.cooked ?? undefined
  return undefined
}

/** The object pattern `n` is destructured into (`const { a } = n`, `({ a } = n)`, a default), if any. */
function destructuringSource(parent: any, n: any): any | null {
  if (
    parent?.type === 'VariableDeclarator' &&
    parent.init === n &&
    parent.id.type === 'ObjectPattern'
  )
    return parent.id
  if (
    (parent?.type === 'AssignmentExpression' ||
      parent?.type === 'AssignmentPattern') &&
    parent.right === n &&
    parent.left.type === 'ObjectPattern'
  )
    return parent.left
  return null
}

/** `n` is the callback a pure method calls: the first argument of `.map`/`.every`/…/`.reduce`,
 * or the mapping function of `Array.from(items, fn)`. */
function isCallbackArg(parent: any, n: any): boolean {
  if (parent?.type !== 'CallExpression') return false
  const callee = parent.callee
  if (callee.type !== 'MemberExpression' || callee.computed) return false
  if (parent.arguments[0] === n && CALLBACK_METHODS.has(callee.property.name))
    return true
  return (
    parent.arguments[1] === n &&
    callee.object.type === 'Identifier' &&
    callee.object.name === 'Array' &&
    callee.property.name === 'from'
  )
}

const forbiddenKeyRefusal = (key: string) =>
  `'${key}' cannot be read in a predicate — it reaches host constructors and prototypes ` +
  '(`[].constructor.constructor` is `Function`)'

/**
 * The inline-runtime helpers a native-TJS predicate body can legitimately contain.
 *
 * The rewrites listed above (`==` → `Eq`, `typeof` → `TypeOf`, …) emit `__tjs_rt.Eq(…)`
 * rather than a bare `Eq(…)`, because a bare name would collide with the author's own
 * bindings (see `rt-namespace.ts`). The verifier has to recognise the namespaced form or it
 * fails CLOSED on the most ordinary predicate there is — one that uses `==` — and quietly
 * downgrades it from verified to unverified.
 *
 * Deliberately NOT the whole namespace: `__tjs_rt` also carries `typeError` (which writes
 * to the flight recorder) and `bang`. Allowlisted by name, so adding a helper to the
 * runtime cannot widen what counts as pure by accident.
 */
const PURE_RT_HELPERS = new Set([
  'Eq',
  'NotEq',
  'Is',
  'IsNot',
  'TypeOf',
  'toBool',
  '__oneOf',
  '__match',
])

/**
 * Instance methods known to be pure regardless of receiver type. A method call
 * whose method name isn't here (and whose receiver isn't a pure namespace) is
 * flagged — so `x.then()`, `obj.fetch()`, `arr.push()` (mutates) don't pass.
 */
export const PURE_INSTANCE_METHODS = new Set([
  // string
  'startsWith',
  'endsWith',
  'includes',
  'indexOf',
  'lastIndexOf',
  'slice',
  'substring',
  'substr',
  'toLowerCase',
  'toUpperCase',
  'trim',
  'trimStart',
  'trimEnd',
  'split',
  'replace',
  'replaceAll',
  'match',
  'matchAll',
  'charAt',
  'charCodeAt',
  'codePointAt',
  'padStart',
  'padEnd',
  'repeat',
  'concat',
  'at',
  'normalize',
  'search',
  'localeCompare',
  // array (non-mutating)
  'every',
  'some',
  'map',
  'filter',
  'reduce',
  'reduceRight',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'flat',
  'flatMap',
  'join',
  'keys',
  'entries',
  'values',
  'forEach',
  // regexp
  'test',
  'exec',
  // number / shared
  'toFixed',
  'toPrecision',
  'toString',
  'valueOf',
  'hasOwnProperty',
])

/** String methods that compile a non-regex argument AS a regex (`'aaa'.match('(a+)+$')`). Their
 * pattern must be a regex literal in a predicate. (`replace`, `replaceAll` and `split` take a
 * string literally, so they compile nothing.) */
const PATTERN_METHODS = new Set(['match', 'matchAll', 'search'])

/**
 * Did an engine stop the work (stack, string length, a bounded built-in's refusal), and not the
 * predicate's own logic? Every engine says so with a `RangeError`, but for Firefox's stack
 * overflow, an `InternalError`.
 */
const isEngineLimit = (e: unknown): e is Error => {
  const Internal = (globalThis as any).InternalError
  return (
    e instanceof RangeError ||
    (typeof Internal === 'function' && e instanceof Internal)
  )
}
/** The same, as text, for a guard that stands alone. */
const ENGINE_LIMIT_SOURCE =
  "(e instanceof RangeError || (typeof InternalError === 'function' && e instanceof InternalError))"

/** Does an engine's message say the stack ran out? Each engine words it its own way. */
const saysOutOfStack = (message: unknown): boolean =>
  typeof message === 'string' &&
  (message.includes('stack') || message === 'too much recursion')
/** The same, as text. `m` is the message. */
const OUT_OF_STACK_SOURCE =
  "(m.includes('stack') || m === 'too much recursion')"

/** Names the compiled form injects; a predicate may not use them (see `verifyWith`). */
const RESERVED_INJECTED = new Set([
  '__fuel',
  '__watch',
  '__rx',
  STRING_GUARD,
  STRING_GUARD_PAY,
])

/** JS globals that perform IO / are nondeterministic / have side effects. */
const EFFECTFUL_GLOBALS = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'Date',
  'console',
  'setTimeout',
  'setInterval',
  'requestAnimationFrame',
  'queueMicrotask',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'document',
  'window',
  'globalThis',
  'self',
  'process',
  'require',
  'eval',
  'Function',
  'import',
  'crypto',
  'performance',
  'navigator',
]

/**
 * Build the effectful-name set from a VM atom registry: every atom tagged
 * `effects: 'io'`, plus the built-in JS IO globals. This is how the verifier
 * consumes the atom-effects classification (the keystone).
 */
export function effectfulFromAtoms(
  atoms: Record<string, { op?: string; effects?: 'pure' | 'io' }>
): Set<string> {
  const set = new Set(EFFECTFUL_GLOBALS)
  for (const [name, atom] of Object.entries(atoms)) {
    if (atom?.effects === 'io') set.add(atom.op ?? name)
  }
  return set
}

/** Collect every name a binding pattern introduces (destructuring, defaults, rest). */
function collectPattern(node: any, into: Set<string>): void {
  if (!node) return
  switch (node.type) {
    case 'Identifier':
      into.add(node.name)
      break
    case 'ObjectPattern':
      for (const p of node.properties)
        collectPattern(p.type === 'RestElement' ? p.argument : p.value, into)
      break
    case 'ArrayPattern':
      for (const el of node.elements) collectPattern(el, into)
      break
    case 'AssignmentPattern':
      collectPattern(node.left, into)
      break
    case 'RestElement':
      collectPattern(node.argument, into)
      break
  }
}

// --- the shape of a source (docs/predicate-source-format.md) ----------------

/** Where a diagnostic about the top level is attributed: it belongs to no function. */
const TOP_LEVEL = '<top level>'

/** The name an arrow-form source's entry is bound to (unless the source already uses it). */
const ARROW_ENTRY = '$predicate'

/** The spec, named by every refusal that is about the SHAPE of a source. */
const FORMAT_DOC = 'docs/predicate-source-format.md'

const NO_FUNCTION =
  'a predicate source must declare at least one function: a cluster of ' +
  '`function name(value) { … }` declarations (the last is the entry), or a single arrow ' +
  `\`(value) => …\` — see ${FORMAT_DOC}`

/**
 * The arrow form: a source that is ONE arrow function expression (stray `;` aside) has that arrow
 * as its entry. Returns the arrow node, or null for a cluster. Shared with the canonicalizer.
 */
export function predicateArrowEntry(ast: any): any | null {
  const stmts = ast.body.filter((n: any) => n.type !== 'EmptyStatement')
  if (stmts.length !== 1) return null
  const s = stmts[0]
  return s.type === 'ExpressionStatement' &&
    s.expression.type === 'ArrowFunctionExpression'
    ? s.expression
    : null
}

/**
 * A name for the arrow's entry that nothing in the source uses, and that the compiled form does
 * not inject — so the source's own references stay its own (`($predicate) => $predicate > 0`
 * gets `$predicate1`, and a call to the entry's name is an unknown reference, not recursion).
 */
function freshEntryName(ast: any, taken: Set<string>): string {
  const used = new Set<string>([
    ...taken,
    ...RESERVED_INJECTED,
    ...EFFECTFUL_GLOBALS,
  ])
  walk.full(ast, (n: any) => {
    if (n.type === 'Identifier') used.add(n.name)
  })
  let name = ARROW_ENTRY
  for (let i = 1; used.has(name); i++) name = `${ARROW_ENTRY}${i}`
  return name
}

/** A top-level statement, named for a diagnostic: `if statement`, `class declaration`, … */
function statementKind(node: any): string {
  if (node.type === 'ClassDeclaration') return 'class declaration'
  return `${node.type
    .replace(/Statement$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()} statement`
}

/** A verification, plus how the source is compiled (internal: never returned publicly). */
interface Verified extends PredicateVerifyResult {
  /** The arrow form: the compiled text binds the arrow to `entry` (see `compiledText`). */
  arrow: boolean
  /**
   * Names that hold an ARRAY wherever a safe source mentions them, so `NAME.includes(x)` is the
   * array's method and is not lowered: a top-level binding initialised to an array literal and
   * declared once in the whole source (no parameter or local can be the one meant), which a
   * safe source cannot write, write through or put a method on; and a `constantArrays` name the
   * source does not declare.
   */
  arrays: Set<string>
}

/**
 * The text compiled for a VERIFIED source. A cluster compiles as written. An arrow-form source is
 * bound to its entry name (`const $predicate = <source>`) so the compiled module can return it like
 * a declared function: only the binding is added, so the arrow that runs is the arrow verified.
 * A source ending in a `// comment` swallows the `;`, which is harmless: both callers end that
 * case with a newline before appending code, and the declaration then ends by ASI.
 */
function compiledText(source: string, verified: Verified): string {
  return verified.arrow ? `const ${verified.entry} = ${source};` : source
}

// --- the verifier -----------------------------------------------------------

/**
 * Verify `source` is predicate-safe: every top-level function declaration (or the single arrow of
 * an arrow-form source) and every top-level variable initializer, by one walk. Any other top-level
 * statement is refused (it would run at compile time). The format is docs/predicate-source-format.md.
 * Returns all diagnostics; `safe` is true iff there are none (closure property).
 *
 * **For source the caller trusts.** Verification is a promise to an author about their own
 * code, not a sandbox: a predicate compiles to native JavaScript, and a syntactic verifier cannot
 * make HOSTILE JavaScript safe (rc.2's twelfth re-review found routes such as
 * `['(a+)+$',''].reduce(RegExp)` that verify and still reach the host's regex engine). Never pass
 * source that arrived as data; the `$predicate` paths enforce this with `trustPredicate`.
 */
export function verifyPredicate(
  source: string,
  opts: VerifyPredicateOptions = {}
): PredicateVerifyResult {
  const {
    arrow: _arrow,
    arrays: _arrays,
    ...result
  } = verifyWith(source, opts, new RegexCompiler(source.length))
  return result
}

/** `verifyPredicate`, compiling regex literals through `regexes` — one per-source budget, and
 * one compile per literal, shared with `compilePredicate`'s lowering (rc.2 ninth re-review M2). */
function verifyWith(
  source: string,
  opts: VerifyPredicateOptions,
  regexes: RegexCompiler
): Verified {
  // The built-ins are ALWAYS included, as `VerifyPredicateOptions.effectful` promises: a caller's
  // set used to REPLACE them, so `{ effectful: new Set(['myAtom']) }` let `fetch` and `eval` verify.
  const effectful = new Set([...EFFECTFUL_GLOBALS, ...(opts.effectful ?? [])])
  let ast: any
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', locations: true })
  } catch (e: any) {
    return {
      safe: false,
      predicates: [],
      arrow: false,
      arrays: new Set(),
      diagnostics: [
        {
          predicate: '<source>',
          message: `parse error: ${e.message}`,
          line: e.loc?.line ?? 0,
          column: e.loc?.column ?? 0,
        },
      ],
    }
  }

  const predicateNames = new Set<string>(opts.knownPredicates ?? [])
  /**
   * Module-level bindings that are actually WRITTEN somewhere. Reading one makes a
   * predicate's answer depend on when it was called, which is exactly what "pure" promises
   * it does not.
   *
   * Keyed on whether the binding is assigned, NOT on its declaration keyword, because the
   * keyword is wrong in both directions. `src/css/` emits its keyword tables as
   * `var CSS_NAMED_COLORS = [...]` and never touches them again — constant in every sense
   * that matters, and rejecting those would cost the badge to the library that is the main
   * consumer of it. Meanwhile `const rows = []` followed by `rows.push(...)` is a `const`
   * that mutates. What matters is whether anything writes it.
   *
   * Deliberately conservative: a write ANYWHERE in the source marks the name, without
   * checking whether that write is to a shadowing local. Over-flagging costs the "verified"
   * badge; under-flagging is a broken promise, and this file's doctrine says which way to
   * fail (`redos-lint.test.ts`).
   */
  const moduleBindings = new Set<string>()
  for (const node of ast.body) {
    if (node.type === 'FunctionDeclaration' && node.id)
      predicateNames.add(node.id.name)
    if (node.type === 'VariableDeclaration')
      for (const d of node.declarations) collectPattern(d.id, moduleBindings)
  }

  /**
   * What gets verified: the UNITS of the source, each by the same walk below. A source is a
   * CLUSTER — function declarations, the last is the entry, beside variable declarations holding
   * constant data (`src/css/`'s keyword tables) — or a SINGLE ARROW, which is the entry
   * (docs/predicate-source-format.md). Any other top-level statement is refused, because it would
   * RUN when the cluster compiles. Until 0.14.1 only function declarations were walked: a
   * `const t = Math.random()` beside them was certified pure, and an arrow after helper functions
   * was dead code that left the last HELPER as the entry (#26).
   */
  const units: Array<{ node: any; name: string }> = []
  const refusedTopLevel: any[] = []
  let entry: string | undefined
  const arrow = predicateArrowEntry(ast)
  if (arrow) {
    entry = freshEntryName(ast, predicateNames)
    predicateNames.add(entry)
    units.push({ node: arrow, name: entry })
  } else {
    for (const node of ast.body) {
      if (node.type === 'FunctionDeclaration' && node.id) {
        units.push({ node, name: node.id.name })
        entry = node.id.name
      } else if (node.type === 'VariableDeclaration')
        units.push({ node, name: TOP_LEVEL })
      else if (node.type !== 'EmptyStatement') refusedTopLevel.push(node)
    }
  }
  const moduleMutable = new Set<string>()
  {
    const rootOf = (t: any): any => {
      let n = t
      while (n && n.type === 'MemberExpression') n = n.object
      return n && n.type === 'Identifier' ? n : null
    }
    const mark = (t: any) => {
      const r = rootOf(t)
      if (r && moduleBindings.has(r.name)) moduleMutable.add(r.name)
    }
    walk.simple(ast, {
      AssignmentExpression: (n: any) => mark(n.left),
      UpdateExpression: (n: any) => mark(n.argument),
    })
  }

  const diagnostics: PredicateDiagnostic[] = []

  for (const node of refusedTopLevel)
    diagnostics.push({
      predicate: TOP_LEVEL,
      message:
        node.type === 'ExpressionStatement' &&
        node.expression.type === 'ArrowFunctionExpression'
          ? 'an arrow function is a predicate source only on its own; beside other declarations, ' +
            'write the entry as `function name(value) { … }` (the last top-level function is the ' +
            `entry) — see ${FORMAT_DOC}`
          : `a top-level ${statementKind(
              node
            )} would run when the predicate is compiled, ` +
            'unverified: a predicate source is function declarations (the last is the entry) and ' +
            `constant declarations, or a single arrow function — see ${FORMAT_DOC}`,
      line: node.loc?.start?.line ?? 0,
      column: node.loc?.start?.column ?? 0,
    })

  // A pattern argument is provably a regex when it is a regex literal, or a name declared exactly
  // once in the source, as `const NAME = /…/` (a const cannot be reassigned, and a name declared
  // only once cannot be shadowed by a parameter or another binding).
  const declarations = new Map<string, number>()
  const regexConsts = new Set<string>()
  walk.full(ast, (n: any) => {
    const names = new Set<string>()
    if (n.type === 'VariableDeclarator') {
      collectPattern(n.id, names)
      if (
        n.id.type === 'Identifier' &&
        n.init?.type === 'Literal' &&
        n.init.regex
      )
        regexConsts.add(n.id.name)
    } else if (
      n.type === 'FunctionDeclaration' ||
      n.type === 'FunctionExpression' ||
      n.type === 'ArrowFunctionExpression'
    ) {
      if (n.id) names.add(n.id.name)
      for (const p of n.params) collectPattern(p, names)
    } else if (n.type === 'CatchClause' && n.param)
      collectPattern(n.param, names)
    for (const name of names)
      declarations.set(name, (declarations.get(name) ?? 0) + 1)
  })
  walk.full(ast, (n: any) => {
    if (n.type === 'VariableDeclaration' && n.kind !== 'const')
      for (const d of n.declarations)
        if (d.id.type === 'Identifier') regexConsts.delete(d.id.name)
  })
  // A property write is allowed only into an object or array the predicate itself created (#4621):
  // a local `const`/`let`/`var` initialised to a literal, declared once in the source (so no other
  // binding of the name can be the one written) and never rebound. Until 0.14.2 a write was checked
  // by the name it went through, so `v.seen = true` changed the caller's value and
  // `const p = Object.getPrototypeOf({}); p.x = v` wrote the host's prototype.
  const rebound = new Set<string>()
  const literalBound = new Set<string>()
  /** The names among them bound to an ARRAY literal (see `ARRAY_GROWTH` below). */
  const arrayLiteralBound = new Set<string>()
  walk.simple(ast, {
    AssignmentExpression: (n: any) => collectPattern(n.left, rebound),
    UpdateExpression: (n: any) => collectPattern(n.argument, rebound),
    VariableDeclarator: (n: any) => {
      if (
        n.id.type === 'Identifier' &&
        (n.init?.type === 'ObjectExpression' ||
          n.init?.type === 'ArrayExpression' ||
          (n.init?.type === 'Literal' && !!n.init.regex)) // a regex literal is a new object too
      )
        literalBound.add(n.id.name)
      if (n.id.type === 'Identifier' && n.init?.type === 'ArrayExpression')
        arrayLiteralBound.add(n.id.name)
    },
  })
  const holdsFresh = (name: string) =>
    literalBound.has(name) && declarations.get(name) === 1 && !rebound.has(name)
  if (opts.constants !== undefined && !(opts.constants instanceof Set))
    throw new TypeError(
      'verifyPredicate: `constants` is a Set of names a compiler binds beside the output ' +
        "(new Set(['LIMIT'])), not their values; a $predicate source declares its constants " +
        'itself: const LIMIT = 5'
    )
  const constants = opts.constants ?? new Set<string>()
  const arrays = new Set<string>()
  for (const node of ast.body)
    if (node.type === 'VariableDeclaration')
      for (const d of node.declarations)
        if (
          d.id.type === 'Identifier' &&
          d.init?.type === 'ArrayExpression' &&
          declarations.get(d.id.name) === 1 &&
          !moduleMutable.has(d.id.name)
        )
          arrays.add(d.id.name)
  for (const name of opts.constantArrays ?? [])
    if (constants.has(name) && !declarations.has(name)) arrays.add(name)

  const isRegexValue = (arg: any) =>
    (arg.type === 'Literal' && !!arg.regex) ||
    // a string LITERAL is compiled by the engine, as JavaScript would compile it (lowered below)
    (arg.type === 'Literal' && typeof arg.value === 'string') ||
    (arg.type === 'Identifier' &&
      regexConsts.has(arg.name) &&
      declarations.get(arg.name) === 1)

  // The compiled form injects `__fuel` (the meter), `__rx` (the regex constructor), `__sr` (the
  // bounded built-ins) and `__pay` (what they spend fuel through) by name. A predicate that
  // declares or reassigns one would replace the meter with its own function (rc.2 ninth
  // re-review m2), and one that could CALL `__pay` could pay itself, so the names are reserved.
  walk.full(ast, (n: any) => {
    if (n.type === 'Identifier' && RESERVED_INJECTED.has(n.name))
      diagnostics.push({
        predicate: '',
        message: `'${n.name}' is reserved: the compiled predicate injects it`,
        line: n.loc?.start?.line ?? 0,
        column: n.loc?.start?.column ?? 0,
      })
  })

  // `fn` is a unit's root: a function declaration, the arrow of an arrow-form source, or a
  // top-level variable declaration (whose initializers get the same checks as a function body).
  for (const { node: fn, name: pname } of units) {
    const flag = (message: string, n: any) =>
      diagnostics.push({
        predicate: pname,
        message,
        line: n?.loc?.start?.line ?? 0,
        column: n?.loc?.start?.column ?? 0,
      })

    // The allowlist: every node is a type some walk below analyzes, or it is refused. A type
    // nobody classified is refused too — never certified because nothing looked at it.
    walk.full(fn, (n: any) => {
      const rule = Object.hasOwn(PREDICATE_NODE_TYPES, n.type)
        ? PREDICATE_NODE_TYPES[n.type]
        : `${n.type} is syntax the predicate verifier does not analyze, so it cannot certify it`
      if (rule !== true) flag(rule, n)
      // `arguments` is the CALLER's: in an arrow, the arguments of the function that compiled the
      // predicate (the factory's meter and regex engine; in an emitted guard, the enclosing
      // module's `require`). It is not a name a strict function can declare, so any use is it.
      else if (n.type === 'Identifier' && n.name === 'arguments')
        flag(
          '`arguments` not allowed in a predicate — an arrow sees the arguments of the code that compiled it; name your parameters',
          n
        )
    })

    // Only `await` used to be refused, so an async function with none verified, and answered
    // `false` for every value (a Promise is not `true`). Same for a generator.
    const synchronous = (n: any) => {
      if (n.async)
        flag(
          '`async` functions are not allowed — a predicate must be synchronous (an async function returns a Promise, never a boolean)',
          n
        )
      if (n.generator)
        flag(
          'generator functions are not allowed — a predicate returns a boolean',
          n
        )
    }
    /**
     * The call check, shared by a call and a tagged template: `` tag`…` `` CALLS `tag`, with the
     * template's strings array as its first argument. It used to be its own node type that this
     * check never saw, so ``Math.random`` ``, ``console.log`x` `` and
     * ``[].constructor.constructor`…` `` verified while their parenthesised forms were refused.
     */
    const checkCall = (callee: any, args: any[], tag = false) => {
      // Bare call: f(...)
      if (callee.type === 'Identifier') {
        const name = callee.name
        if (effectful.has(name))
          flag(`'${name}' is effectful — not allowed in a predicate`, callee)
        else if (predicateNames.has(name)) {
          /* composition with another predicate — OK */
        } else if (PURE_GLOBALS.has(name)) {
          /* pure global — OK */
        } else {
          flag(
            `unknown reference '${name}' — not a predicate or pure builtin`,
            callee
          )
        }
        return
      }
      // Method call: recv.method(...)
      if (callee.type === 'MemberExpression' && !callee.computed) {
        const method = callee.property.name
        const recv = callee.object
        // A spread could carry a thisArg the count cannot see (`[1].map(...pair)`).
        const thisArg =
          (THIS_ARG_METHODS.has(method) &&
            (args.length > 1 ||
              args.some((a) => a.type === 'SpreadElement'))) ||
          (recv.type === 'Identifier' &&
            recv.name === 'Array' &&
            method === 'from' &&
            (args.length > 2 || args.some((a) => a.type === 'SpreadElement')))
        if (thisArg)
          flag(
            `'.${method}()' is given a thisArg — a predicate has no \`this\`, and a builtin passed as ` +
              'the callback can read it (`[1].map(Array.of, C)` constructs `new C(1)`)',
            callee.property
          )
        if (recv.type === 'Identifier' && effectful.has(recv.name)) {
          flag(`'${recv.name}.${method}' is effectful`, callee)
        } else if (recv.type === 'Identifier' && recv.name === RT_NS) {
          if (!PURE_RT_HELPERS.has(method))
            flag(`'${RT_NS}.${method}' is not a verified-pure helper`, callee)
          // else a TJS-injected pure helper — OK
        } else if (
          recv.type === 'Identifier' &&
          PURE_NAMESPACES.has(recv.name)
        ) {
          const name = `${recv.name}.${method}`
          if (EFFECTFUL_STATICS.has(name))
            flag(`'${name}' is nondeterministic`, callee)
          else if (REFUSED_STATICS.has(name))
            flag(`'${name}' ${REFUSED_STATICS.get(name)}`, callee)
          else if (name === 'String.raw' && !tag)
            flag(STRING_RAW_REFUSAL, callee)
          else if (
            name === 'JSON.stringify' &&
            (args.length > 2 || args.some((a) => a.type === 'SpreadElement'))
          )
            flag(JSON_INDENT_REFUSAL, args[2] ?? callee)
          else if (
            MUTATING_STATICS.has(name) &&
            !(name === 'Object.assign' && args[0]?.type === 'ObjectExpression')
          )
            flag(
              name === 'Object.assign' && args[0]?.type === 'ArrayExpression'
                ? // onto an array it copies a `length` key too, so the value decides how long
                  // the array is (0.14.7 second re-review, R3-M2)
                  "'Object.assign' onto an array literal copies whatever keys its source has, " +
                    'a `length` among them, so the value decides how long the array is — ' +
                    'spread the items (`[...v.items]`) or assign onto an object ' +
                    '(`Object.assign({}, v)`)'
                : `'${name}' mutates its argument — a side effect, and a predicate must be pure` +
                    (name === 'Object.assign'
                      ? ' (`Object.assign({}, …)` onto an object literal is fine)'
                      : ''),
              callee
            )
          // else pure namespace method — OK
        } else if (!PURE_INSTANCE_METHODS.has(method)) {
          flag(
            `method '.${method}()' is not a known pure method`,
            callee.property
          )
        } else if (
          needsStringGuard(callee, arrays) &&
          !callee.optional &&
          chainHasOptional(recv)
        ) {
          // The call is compiled as `__sr(RECV,'m').m(…)`, and `RECV` is then a chain of its own:
          // where JavaScript would skip the whole call (`a` is nullish in `a?.b.m(x)`), the
          // compiled form would call `.m` on undefined and throw. No rewrite keeps both that and
          // the TypeError JavaScript raises when `a` exists and `a.b` does not, so the shape is
          // refused, and the spelling that compiles exactly is named.
          flag(
            `'.${method}()' is called on a receiver that an earlier \`?.\` can skip ` +
              `(\`a?.b.${method}(x)\`), and a predicate's \`${method}\` is compiled onto a ` +
              'bounded form that cannot keep that short-circuit — make the last link optional ' +
              `too: \`a?.b?.${method}(x)\``,
            callee.property
          )
        } else if (
          PATTERN_METHODS.has(method) &&
          args[0]?.type === 'Literal' &&
          typeof args[0].value === 'string'
        ) {
          try {
            regexes.compile(args[0].value, method === 'matchAll' ? 'g' : '')
          } catch (e) {
            if (!(e instanceof RegexError)) throw e
            flag(
              `pattern '${args[0].value}' is not supported by the linear regex engine: ${e.message}`,
              args[0]
            )
          }
        } else if (
          PATTERN_METHODS.has(method) &&
          args.length &&
          !isRegexValue(args[0])
        ) {
          // JavaScript compiles a STRING passed here as a regex, on the host's engine, which
          // no fuel can see inside (rc.2 eleventh re-review B1). A regex literal is lowered
          // onto the metered engine; anything else could be a string, so it is refused — the
          // strings array a tagged template passes included (``s.match`(a+)+$` ``).
          flag(
            `'.${method}()' needs a regex literal: any other argument could be a string, which JavaScript would compile on its own unmetered regex engine`,
            args[0]
          )
        }
        return
      }
      // Anything else (computed member, call-of-call, etc.) — be conservative.
      flag('unsupported call form in a predicate', callee)
    }

    walk.simple(fn, {
      FunctionDeclaration: synchronous,
      FunctionExpression: synchronous,
      ArrowFunctionExpression: synchronous,
      MemberExpression(n: any) {
        const key = staticKey(n.property, n.computed)
        if (key !== undefined && FORBIDDEN_KEYS_SET.has(key))
          flag(forbiddenKeyRefusal(key), n.property)
      },
      ObjectPattern(n: any) {
        // `const { constructor: C } = []` reads `constructor` as surely as `[].constructor`
        for (const p of n.properties) {
          if (p.type !== 'Property') continue
          const key = staticKey(p.key, p.computed)
          if (key !== undefined && FORBIDDEN_KEYS_SET.has(key))
            flag(forbiddenKeyRefusal(key), p.key)
        }
      },
      Literal(n: any) {
        // A regex literal runs on the VM's LINEAR engine when compiled (`compilePredicate`
        // lowers it to `__rx(k)`), charged to the predicate's fuel — so ReDoS is ordinary,
        // metered work rather than a shape to recognise. What the engine refuses
        // (backreferences, lookaround, `\p{…}`) cannot be certified. (Dynamic `RegExp(...)` is
        // already rejected — `RegExp` isn't a pure global and `new` is banned.)
        if (n.regex && typeof n.regex.pattern === 'string') {
          try {
            regexes.compile(n.regex.pattern, n.regex.flags)
          } catch (e) {
            if (!(e instanceof RegexError)) throw e
            flag(
              `regex /${n.regex.pattern}/${n.regex.flags} is not supported by the linear regex engine: ${e.message}`,
              n
            )
          }
        }
      },
      CallExpression(n: any) {
        checkCall(n.callee, n.arguments)
      },
      TaggedTemplateExpression(n: any) {
        checkCall(n.tag, [n.quasi], true)
      },
    })

    // --- reaching outside the predicate ------------------------------------
    //
    // The walk above checks CALLS. It never looked at ASSIGNMENTS or at references to
    // outer bindings at all, so `globalThis.hit = a`, `count += 1` on a module-level
    // `let`, and `seen[0] = a` on a module-level array were all certified pure. "Verified
    // pure" therefore meant "calls nothing effectful", which is not the claim the badge
    // makes — and purity is the entire contract that lets a `$predicate` travel to another
    // runtime (docs/type-system-north-star.md).
    //
    // Scope-CORRECT rather than name-based, because the cheap version fails in both
    // directions: a parameter named `count` shadowing a module-level `count` is local and
    // must keep the badge, while a nested arrow's own `t` must not make an outer `t`
    // writable. So every function gets its own declared set and lookup walks the real
    // ancestor chain.
    const declared = new Map<any, Set<string>>()
    const own = (node: any): Set<string> => {
      let set = declared.get(node)
      if (!set) declared.set(node, (set = new Set<string>()))
      return set
    }
    const isFn = (n: any) =>
      n.type === 'FunctionDeclaration' ||
      n.type === 'FunctionExpression' ||
      n.type === 'ArrowFunctionExpression'
    const enclosingFn = (anc: any[]): any => {
      for (let i = anc.length - 1; i >= 0; i--) if (isFn(anc[i])) return anc[i]
      return fn
    }
    // Params belong to their own function; a declaration belongs to the function enclosing
    // it, and a function DECLARATION's name belongs to the scope around it (hence the
    // dropped last ancestor, which is the node itself).
    walk.full(fn, (n: any) => {
      if (isFn(n)) for (const p of n.params) collectPattern(p, own(n))
    })
    walk.ancestor(fn, {
      VariableDeclarator(n: any, _s: any, anc: any[]) {
        collectPattern(n.id, own(enclosingFn(anc)))
      },
      FunctionDeclaration(n: any, _s: any, anc: any[]) {
        if (n.id) own(enclosingFn(anc.slice(0, -1))).add(n.id.name)
      },
      ClassDeclaration(n: any, _s: any, anc: any[]) {
        if (n.id) own(enclosingFn(anc.slice(0, -1))).add(n.id.name)
      },
    })
    const isLocal = (name: string, anc: any[]): boolean => {
      for (let i = anc.length - 1; i >= 0; i--) {
        const n = anc[i]
        if (isFn(n) && declared.get(n)?.has(name)) return true
      }
      return false
    }
    /** The identifier a write actually lands on: `a.b[c] = x` writes through `a`. */
    const writeRoot = (target: any): any => {
      let t = target
      while (t && t.type === 'MemberExpression') t = t.object
      return t && t.type === 'Identifier' ? t : null
    }
    // A write is checked through every target it names. A destructuring target used to fall
    // through `writeRoot` as "no root", so `[count] = [1]` on a module-level `count` was
    // certified; a target rooted in a call (`Object.getPrototypeOf([]).x = 1`) did the same.
    const checkWrite = (target: any, anc: any[], verb: string): void => {
      switch (target?.type) {
        case 'ArrayPattern':
          for (const el of target.elements) if (el) checkWrite(el, anc, verb)
          return
        case 'ObjectPattern':
          for (const p of target.properties)
            checkWrite(
              p.type === 'RestElement' ? p.argument : p.value,
              anc,
              verb
            )
          return
        case 'AssignmentPattern':
          return checkWrite(target.left, anc, verb)
        case 'RestElement':
          return checkWrite(target.argument, anc, verb)
      }
      const root = writeRoot(target)
      if (!root) {
        flag(
          `${verb} a property of a value this predicate did not declare is a side effect, ` +
            `and a predicate must be pure`,
          target
        )
        return
      }
      if (isLocal(root.name, anc)) {
        if (target.type !== 'MemberExpression') return // rebinding a local
        if (target.object.type !== 'Identifier') {
          flag(
            `${verb} a property through a property of '${root.name}' lands on an object this ` +
              'predicate may not have created — write only to an object or array literal the ' +
              'predicate declares (`const o = {}; o.k = v`)',
            target
          )
          return
        }
        if (holdsFresh(root.name)) {
          // An ARRAY's length follows its highest index: `a[1e9] = 1`, `a.length = n` and
          // `a[i]++` make it as long as a number says, and every built-in that then reads it
          // (`includes`, `join`, `String(a)`) walks that length. When the number comes from the
          // value being checked, a 33-byte value held a predicate for 11.8 s at fuel 10 (0.14.7
          // second re-review, R3-M2). So the length of an array a predicate makes comes from
          // what was put in it (a literal, a spread, `concat`, `map`), or from an index written
          // as a literal; never from a computed one. (`push` is not a predicate method.)
          if (arrayLiteralBound.has(root.name) && verb !== 'deleting') {
            const prop = target.property
            const names = (name: string) =>
              target.computed
                ? prop.type === 'Literal' && prop.value === name
                : prop.type === 'Identifier' && prop.name === name
            if (names('length'))
              flag(
                `${verb} the length of '${root.name}' makes the array as long as a number says, ` +
                  'and every built-in that reads it walks that length — build the array from ' +
                  `what goes in it: a literal, a spread (\`[...${root.name}, x]\`), \`concat\` or \`map\``,
                target
              )
            else if (
              target.computed &&
              !(prop.type === 'Literal' && typeof prop.value === 'number')
            )
              flag(
                `${verb} '${root.name}' at a computed index makes the array as long as the ` +
                  'index says (an index of a billion is a billion slots to whatever reads the ' +
                  `array) — build it with \`map\`, \`concat\` or a spread (\`[...${root.name}, x]\`), ` +
                  'or use an object when the keys come from the value (`const o = {}; o[key] = x`)',
                target
              )
          }
          return
        }
        flag(
          `'${root.name}' does not hold an object this predicate created — ${verb} its property ` +
            'changes whatever it holds (the argument, a constant, a host object); build a literal ' +
            'and write to that (`const o = { ...v }; o.k = 1`)',
          root
        )
        return
      }
      flag(
        `'${root.name}' is not declared inside this predicate — ${verb} it is a side effect, ` +
          `and a predicate must be pure`,
        root
      )
    }
    /** `n` is called (or is the receiver of a method called) — the call check owns it. */
    const isCallee = (p: any, child: any) =>
      (p?.type === 'CallExpression' && p.callee === child) ||
      (p?.type === 'TaggedTemplateExpression' && p.tag === child)
    /** A namespace static used as a value (passed, stored, destructured): the method it is passed
     * to calls it, on whatever it passes. */
    const staticAsValue = (name: string, at: any) => {
      if (EFFECTFUL_STATICS.has(name)) flag(`'${name}' is nondeterministic`, at)
      else if (REFUSED_STATICS.has(name))
        flag(`'${name}' ${REFUSED_STATICS.get(name)}`, at)
      else if (name === 'String.raw') flag(STRING_RAW_REFUSAL, at)
      else if (MUTATING_STATICS.has(name))
        flag(
          `'${name}' mutates its argument — a side effect, and a predicate must be pure ` +
            '(passed as a value, it is called on whatever the method hands it)',
          at
        )
    }
    walk.ancestor(fn, {
      AssignmentExpression(n: any, _s: any, anc: any[]) {
        checkWrite(n.left, anc, 'assigning to')
      },
      UpdateExpression(n: any, _s: any, anc: any[]) {
        checkWrite(n.argument, anc, 'updating')
      },
      UnaryExpression(n: any, _s: any, anc: any[]) {
        if (n.operator === 'delete') checkWrite(n.argument, anc, 'deleting')
      },
      Identifier(n: any, _s: any, anc: any[]) {
        // Property keys and non-computed member properties are not references (acorn-walk does
        // not visit them; this is defensive). A shorthand property's VALUE is a reference.
        const parent = anc[anc.length - 2]
        if (
          parent?.type === 'MemberExpression' &&
          parent.property === n &&
          !parent.computed
        )
          return
        if (
          parent?.type === 'Property' &&
          parent.key === n &&
          parent.value !== n &&
          !parent.computed
        )
          return
        if (isLocal(n.name, anc)) return
        // Module-level mutable bindings: reading one makes the answer depend on WHEN it was
        // asked.
        if (moduleMutable.has(n.name)) {
          flag(
            `'${n.name}' is mutable state declared outside this predicate — reading it makes ` +
              `the result depend on when it is called`,
            n
          )
          return
        }
        // An effectful name is refused as a VALUE, not only as a callee: `[v].map(eval)` calls
        // eval on the input, `[v].map(Function)` builds functions from it, and `globalThis.x`
        // reads host state. The call check (by name) owns the callee and receiver positions, and
        // the right of `instanceof` reads only `.prototype` (`v instanceof Date` stays pure).
        if (
          moduleBindings.has(n.name) ||
          predicateNames.has(n.name) ||
          constants.has(n.name)
        )
          return
        const grand = anc[anc.length - 3]
        const callee = isCallee(parent, n)
        const memberObject =
          parent?.type === 'MemberExpression' && parent.object === n
        const receiver =
          memberObject && !parent.computed && isCallee(grand, parent)
        const instanceofRight =
          parent?.type === 'BinaryExpression' &&
          parent.operator === 'instanceof' &&
          parent.right === n
        if (effectful.has(n.name)) {
          // The call check refuses an effectful callee or receiver by name, and the right of
          // `instanceof` reads only `.prototype` (`v instanceof Date` stays pure). Of a name with no
          // stand-in there it would read undefined, and throw on every call (#4704).
          if (callee || receiver) return
          if (instanceofRight && INSTANCEOF_CONSTRUCTORS.has(n.name)) return
          flag(
            `'${n.name}' is effectful — a predicate may not refer to it, even without calling it`,
            n
          )
          return
        }
        if (instanceofRight && INSTANCEOF_CONSTRUCTORS.has(n.name)) return
        if (n.name === RT_NS) {
          if (receiver) return // the call check allows only the pure helpers
          flag(
            `'${RT_NS}' may be used only to call its pure helpers (\`${RT_NS}.Eq(a, b)\`)`,
            n
          )
          return
        }
        if (!FREE_NAMES.has(n.name)) {
          if (callee) return // the call check reports it as an unknown reference
          flag(
            `'${n.name}' is not declared in this predicate and is not a pure built-in — a ` +
              "predicate may use its parameters and locals, the source's functions and " +
              `constants, and the built-ins ${FORMAT_DOC} lists`,
            n
          )
          return
        }
        // A pure built-in. `NS.member` is checked by the member rule below; as a plain value, a
        // namespace or a constructor with statics would hand over `Object.assign` and
        // `Math.random` through a name no check follows (`[Object].map((O) => O.assign)`).
        if (callee || memberObject) return
        const destructured = destructuringSource(parent, n)
        if (destructured) {
          for (const p of destructured.properties) {
            if (p.type !== 'Property') continue
            const key = staticKey(p.key, p.computed)
            if (key === undefined)
              flag(
                `a member of '${n.name}' chosen at run time cannot be checked`,
                p.key
              )
            else staticAsValue(`${n.name}.${key}`, p.key)
          }
          return
        }
        if (NAMESPACE_ONLY.has(n.name))
          flag(
            `'${n.name}' can be used only as \`${n.name}.member\`, not as a value`,
            n
          )
        else if (CALLBACK_ONLY.has(n.name) && !isCallbackArg(parent, n))
          flag(
            `'${n.name}' can be a value only as the callback of a pure method ` +
              `(\`[v].map(${n.name})\`): held as a value it hands over its statics, ` +
              '`Object.assign` among them, through a name the checks do not follow',
            n
          )
      },
      MemberExpression(n: any, _s: any, anc: any[]) {
        // A static of a pure namespace read as a VALUE: the call check sees `Math.random()`, not
        // `[0].map(Math.random)` or `[T].map(Object.freeze)`, which call it all the same.
        const ns = n.object
        if (
          ns.type !== 'Identifier' ||
          !PURE_NAMESPACES.has(ns.name) ||
          isLocal(ns.name, anc) ||
          moduleBindings.has(ns.name) ||
          constants.has(ns.name)
        )
          return
        const called = isCallee(anc[anc.length - 2], n)
        const key = staticKey(n.property, n.computed)
        if (key === undefined) {
          if (!called)
            flag(
              `a member of '${ns.name}' chosen at run time cannot be checked — name the static (\`${ns.name}.keys\`)`,
              n.property
            )
          return
        }
        if (!called) staticAsValue(`${ns.name}.${key}`, n)
      },
    })
  }

  return {
    safe: diagnostics.length === 0,
    predicates: [...predicateNames],
    entry,
    arrow: !!arrow,
    arrays,
    diagnostics,
  }
}

/** Format diagnostics for a thrown error / log. */
export function formatPredicateDiagnostics(d: PredicateDiagnostic[]): string {
  return d
    .map((x) => `  ${x.predicate} (${x.line}:${x.column}): ${x.message}`)
    .join('\n')
}

// --- suggestion mining (#4: autocomplete companion) -------------------------

export interface Suggestion {
  value: string
  /**
   * `'value'` — a concrete candidate (a keyword/literal the predicate accepts);
   * `'stub'`  — a partial completion to keep typing (e.g. `var(--`, `calc(`),
   *             mined from a `startsWith(...)` guard. TS's `string` fallback
   *             offers neither; a finite TS union offers only `'value'`.
   */
  kind: 'value' | 'stub'
}

export interface SuggestOptions extends CompilePredicateOptions {
  /** Only return candidates relevant to the text typed so far. */
  prefix?: string
  /** Cap the number of suggestions (default 50). */
  limit?: number
  /**
   * Run each mined *value* through the compiled entry predicate and keep only
   * those that actually pass — so completions are guaranteed valid, not merely
   * enumerated. Default true when the cluster is predicate-safe; stubs are never
   * validated (they're partial by construction).
   */
  validate?: boolean
  /** Entry predicate to validate against (default: last top-level function). */
  entry?: string
}

const isStringLiteral = (n: any): n is { value: string } =>
  n && n.type === 'Literal' && typeof n.value === 'string'

/**
 * Mine a predicate cluster's source for autocomplete candidates. Two sources:
 *   - **values** — string literals compared with `==`/`===` and members of
 *     array literals (the keyword sets a predicate checks membership against).
 *   - **stubs** — the argument of a `.startsWith(...)` guard, surfaced as a
 *     partial completion (`var(--`, `calc(`) the user keeps typing.
 *
 * Pure syntactic mining over the parsed source — no execution. By default the
 * mined *values* are then run through the compiled entry predicate, so the
 * returned set is exactly what the predicate accepts (a literal that only ever
 * appears in a `!=` / negative context is dropped). This is the autocomplete
 * win over a TS `string` fallback (which suggests nothing) and over a finite TS
 * union (which can't offer the open-ended `var(--`/`calc(` stubs).
 *
 * **For source the caller trusts.** Verification is a promise to an author about their own
 * code, not a sandbox: a predicate compiles to native JavaScript, and a syntactic verifier cannot
 * make HOSTILE JavaScript safe (rc.2's twelfth re-review found routes such as
 * `['(a+)+$',''].reduce(RegExp)` that verify and still reach the host's regex engine). Never pass
 * source that arrived as data; the `$predicate` paths enforce this with `trustPredicate`.
 */
export function suggest(
  source: string,
  opts: SuggestOptions = {}
): Suggestion[] {
  let ast: any
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest' })
  } catch {
    return []
  }

  const values = new Set<string>()
  const stubs = new Set<string>()
  walk.simple(ast, {
    BinaryExpression(n: any) {
      if (n.operator === '==' || n.operator === '===') {
        if (isStringLiteral(n.left)) values.add(n.left.value)
        if (isStringLiteral(n.right)) values.add(n.right.value)
      }
    },
    ArrayExpression(n: any) {
      for (const el of n.elements) if (isStringLiteral(el)) values.add(el.value)
    },
    CallExpression(n: any) {
      const callee = n.callee
      if (callee.type !== 'MemberExpression' || callee.computed) return
      const method = callee.property.name
      const arg = n.arguments[0]
      if (!isStringLiteral(arg)) return
      if (method === 'startsWith') stubs.add(arg.value)
      // `.includes('x')` / `.endsWith('x')` aren't standalone completions:
      // includes-arg is a substring, endsWith-arg is a tail — skip both.
    },
  })

  // Validate mined values against the predicate unless told not to / unsafe.
  let accept: ((v: string) => boolean) | null = null
  if (opts.validate !== false) {
    let fn: ((v: string) => unknown) | null
    try {
      fn = compilePredicateEntry(source, opts, opts.entry)
    } catch {
      fn = null // unverifiable or not compilable → fall back to raw mining
    }
    if (fn) {
      const check = fn
      accept = (v) => {
        try {
          return check(v) === true
        } catch {
          return false // fuel exhaustion / runtime miss → not a suggestion
        }
      }
    }
  }

  const out: Suggestion[] = []
  for (const v of values)
    if (!accept || accept(v)) out.push({ value: v, kind: 'value' })
  for (const s of stubs) out.push({ value: s, kind: 'stub' })

  let filtered = out
  if (opts.prefix) {
    const p = opts.prefix
    filtered = out.filter(
      (s) =>
        s.value.startsWith(p) || (s.kind === 'stub' && p.startsWith(s.value))
    )
  }
  filtered.sort(
    (a, b) =>
      (a.kind === b.kind ? 0 : a.kind === 'value' ? -1 : 1) ||
      a.value.localeCompare(b.value)
  )
  return opts.limit ? filtered.slice(0, opts.limit) : filtered
}

/** Default fuel per top-level predicate call. */
const DEFAULT_PREDICATE_FUEL = 1_000_000

/**
 * Thrown when a predicate exceeds its fuel budget (likely a pathological input: fuel pays for
 * function calls, regex work, and the size of what `repeat`, the pads, `join`, a replacement,
 * `Array(n)` and `Array.from` build), and when a bounded built-in refuses a value outright
 * (`refused` says which bound: text over 1,024 characters that is not ASCII given to
 * `normalize`; a string over 1,024 characters, a run of more than 30 combining marks, or a
 * locale or option past its limit, given to `localeCompare`). Both mean the same thing to a
 * caller: this value costs more than a predicate may spend, so it is not valid.
 */
export class PredicateFuelExhausted extends Error {
  /** Set when a bounded string method refused the value; undefined when fuel ran out. */
  readonly refused?: string
  constructor(budget: number, refused?: string) {
    super(
      refused === undefined
        ? `predicate exceeded its fuel budget (${budget})`
        : `predicate refused a value it cannot check in bounded time: ${refused}`
    )
    this.name = 'PredicateFuelExhausted'
    if (refused !== undefined) this.refused = refused
  }
}

export interface CompilePredicateOptions extends VerifyPredicateOptions {
  /** Max fuel per top-level predicate call (default 1,000,000). */
  fuel?: number
}

/**
 * Inject `__fuel()` at every function-body entry and comma-wrap expression-body
 * arrows, by splicing at source offsets (no codegen needed). Because loops are
 * rejected, function-entry fuel bounds all iteration: recursion costs fuel per
 * call, and array-method callbacks (`xs.every(p)`) cost fuel per element via the
 * callback's own entry.
 */
function injectFuel(source: string): string {
  const ast = acorn.parse(source, { ecmaVersion: 'latest' }) as any
  // Each edit: [offset, text]. Applied descending so offsets stay valid.
  const edits: Array<[number, string]> = []
  const enterBlockBody = (n: any) => edits.push([n.body.start + 1, '__fuel();'])
  walk.simple(ast, {
    FunctionDeclaration: enterBlockBody,
    FunctionExpression: enterBlockBody,
    ArrowFunctionExpression(n: any) {
      if (n.body.type === 'BlockStatement') {
        edits.push([n.body.start + 1, '__fuel();'])
      } else {
        // expression-body arrow: `x => EXPR`  →  `x => (__fuel(), EXPR)`
        edits.push([n.body.start, '(__fuel(), '])
        edits.push([n.body.end, ')'])
      }
    },
  })
  edits.sort((a, b) => b[0] - a[0])
  let out = source
  for (const [off, text] of edits)
    out = out.slice(0, off) + text + out.slice(off)
  return out
}

/**
 * WAS IT STOPPED BEFORE IT ANSWERED? A predicate out of fuel, refused a value or at an engine's
 * limit can still answer, from a `catch` or a `finally`, and a validator must not count that as a
 * judgment (`docs/predicate-source-format.md`, "No answer is not no"). So a caller that can report
 * it compiles the predicate WATCHED: `n` goes up whenever such an error passes a place that could
 * swallow it.
 *
 * **It records and never interferes.** The predicate answers, throws and catches exactly what it
 * would unwatched; there is a differential test. (A 0.14.8 draft had the `catch` throw the limit
 * on and refused `finally`: a changed predicate for every caller, among them the ones with
 * nowhere to say "not judged", where `false` is an answer.)
 */
interface PredicateWatch {
  n: number
  /** What the predicate itself threw in this run. (A `Set`, so `NaN` is found.) */
  thrown: Set<unknown>
  /** Runs under way: a getter of the value can validate again, with this same predicate. */
  runs: number
  ordinary: (e: unknown) => boolean
  /** Notes a value the predicate is about to throw, and hands it back. */
  threw: <T>(value: T) => T
}

/** The errors no engine reports a limit of its own with. By NAME and not `instanceof`: a value
 * from another realm throws that realm's errors. Everything not listed counts as a limit: a
 * `RangeError` says both "bad argument" and "out of stack", and Firefox's is an `InternalError`,
 * or the text "out of memory". */
const ORDINARY_ERRORS = new Set([
  'TypeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
])

function predicateWatch(): PredicateWatch {
  const watch: PredicateWatch = {
    n: 0,
    thrown: new Set(),
    runs: 0,
    ordinary: (e) => {
      try {
        return watch.thrown.has(e) || ORDINARY_ERRORS.has((e as Error).name)
      } catch {
        return false
      }
    },
    threw: (value) => {
      watch.thrown.add(value)
      return value
    },
  }
  return watch
}

/**
 * Splice the watch in: around the body of every `try`, and around the whole `try … catch` where a
 * `finally` can answer over what the `catch` throws. Each passes on the error it caught, the same
 * one. It counts FIRST and takes that back for an ordinary error, because at the end of the stack
 * the question can itself overflow.
 */
function injectWatch(source: string): string {
  const ast = acorn.parse(source, { ecmaVersion: 'latest' }) as any
  // [offset, text], in the order texts at one offset must stand (`walk.simple` is inside out)
  const edits: Array<[number, string]> = []
  const watched = (start: number, end: number) =>
    edits.push(
      [start, 'try {'],
      [
        end,
        '} catch (__e) { __watch.n++; if (__watch.ordinary(__e)) __watch.n--; throw __e; }',
      ]
    )
  walk.simple(ast, {
    TryStatement(n: any) {
      watched(n.block.start + 1, n.block.end - 1)
      if (n.handler && n.finalizer) watched(n.start, n.handler.end)
    },
    ThrowStatement(n: any) {
      edits.push([n.argument.start, '__watch.threw('], [n.argument.end, ')'])
    },
  })
  const parts: string[] = []
  let at = 0
  // (a stable sort: equal offsets keep their order)
  for (const [offset, text] of edits.sort((a, b) => a[0] - b[0])) {
    parts.push(source.slice(at, offset), text)
    at = offset
  }
  return parts.join('') + source.slice(at)
}

/**
 * Lower every regex literal to `__rx(k)`, compiling each with the VM's linear engine (M5).
 * Splices by source offset, as `injectFuel` does; the literal's text is not otherwise read.
 */
function lowerRegexLiterals(
  source: string,
  compiler: RegexCompiler
): {
  source: string
  regexes: GuestRegex[]
} {
  const ast = acorn.parse(source, { ecmaVersion: 'latest' }) as any
  const found: Array<[number, number, GuestRegex]> = []
  walk.simple(ast, {
    Literal(n: any) {
      if (n.regex)
        found.push([
          n.start,
          n.end,
          compiler.compile(n.regex.pattern, n.regex.flags),
        ])
    },
    // A string literal passed as a PATTERN is compiled by the engine, as JavaScript would compile
    // it (`matchAll` with a string uses the global flag). Nothing else ever reaches a pattern
    // method: the verifier refuses any other argument.
    CallExpression(n: any) {
      const callee = n.callee
      const arg = n.arguments[0]
      if (
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        PATTERN_METHODS.has(callee.property.name) &&
        arg?.type === 'Literal' &&
        typeof arg.value === 'string'
      )
        found.push([
          arg.start,
          arg.end,
          compiler.compile(
            arg.value,
            callee.property.name === 'matchAll' ? 'g' : ''
          ),
        ])
    },
  })
  found.sort((a, b) => b[0] - a[0])
  const regexes = found.map(([, , re]) => re).reverse()
  let out = source
  found.forEach(([start, end], i) => {
    out = out.slice(0, start) + `__rx(${found.length - 1 - i})` + out.slice(end)
  })
  return { source: out, regexes }
}

/**
 * Verify, then compile the cluster to native synchronous JS functions —
 * **fuel-bounded and global-shadowed**. Throws (with located diagnostics) at
 * definition time if not predicate-safe.
 *
 * Each compiled predicate runs with a fresh fuel budget; a runaway INPUT throws
 * `PredicateFuelExhausted` rather than hanging (regex literals run on the metered engine). The
 * effectful globals are shadowed to `undefined` as defense-in-depth beneath the static verifier.
 *
 * **For source the caller trusts.** Verification is a promise to an author about their own
 * code, not a sandbox: a predicate compiles to native JavaScript, and a syntactic verifier cannot
 * make HOSTILE JavaScript safe (rc.2's twelfth re-review found routes such as
 * `['(a+)+$',''].reduce(RegExp)` that verify and still reach the host's regex engine). Never pass
 * source that arrived as data; the `$predicate` paths enforce this with `trustPredicate`.
 *
 * NOTE: preserves JS semantics (no structural-`==` rewrite yet — a future
 * opt-in). Emission is offset-spliced source, not a full AJS-AST→JS codegen.
 */
export function compilePredicate(
  source: string,
  exportNames: string[],
  opts: CompilePredicateOptions = {}
): Record<string, (...args: any[]) => any> {
  return compileVerified(source, opts, () => exportNames)
}

/**
 * Verify ONCE and compile the cluster's entry (the last declared predicate, or `entry`), with
 * one per-source regex budget. Callers that verified to find the entry and then compiled used to
 * build two budgets for one source (rc.2 tenth re-review).
 */
export function compilePredicateEntry(
  source: string,
  opts: CompilePredicateOptions = {},
  entry?: string
): (...args: any[]) => any {
  return compileEntry(source, opts, entry)
}

function compileEntry(
  source: string,
  opts: CompilePredicateOptions,
  entry?: string,
  watch?: PredicateWatch
): (...args: any[]) => any {
  let name = ''
  const mod = compileVerified(
    source,
    opts,
    (verified) => {
      name = entry ?? verified.entry ?? ''
      if (!name) throw new Error(NO_FUNCTION)
      return [name]
    },
    watch
  )
  return mod[name]
}

function compileVerified(
  source: string,
  opts: CompilePredicateOptions,
  pick: (verified: PredicateVerifyResult) => string[],
  watch?: PredicateWatch
): Record<string, (...args: any[]) => any> {
  // Through the funnel, FIRST: `--fuel < 0` is never true for NaN, so an unvalidated budget
  // was no budget at all (0.14.0 final re-review 12, B-1).
  const budget = budgetOption('fuel', opts.fuel, DEFAULT_PREDICATE_FUEL)
  // Any `constants` at all: a Set subclass can report `size` 0 and still vouch.
  if (opts.constants !== undefined)
    throw new Error(
      'compilePredicate: `constants` cannot be bound here (the compiled predicate runs in its ' +
        'own scope, so a vouched name would read a host global of that name); declare the ' +
        'constant in the source: const LIMIT = 5'
    )
  const regexes = new RegexCompiler(source.length)
  const result = verifyWith(source, opts, regexes)
  if (!result.safe)
    throw new Error(
      `Not predicate-safe:\n${formatPredicateDiagnostics(result.diagnostics)}`
    )
  const exportNames = pick(result)
  // The export names are spliced into `new Function` source below, so only names the
  // verifier certified may appear there — anything else is code built from an argument.
  for (const name of exportNames)
    if (!result.predicates.includes(name))
      throw new Error(
        `compilePredicate: '${name}' is not a predicate in the verified cluster`
      )

  // The built-ins whose cost is not in proportion to what they are handed are called through
  // `__sr` (predicate-strings.ts). The guard is the same text an emitted predicate carries,
  // placed in the factory beside the cluster, and only when the cluster has a call that needs
  // it. It spends this predicate's fuel through `__pay`.
  const strings = lowerStringCalls(compiledText(source, result), result.arrays)
  const lowered = lowerRegexLiterals(strings.source, regexes)
  const fueled = injectFuel(lowered.source)
  const instrumented = watch ? injectWatch(fueled) : fueled

  // Shadow the effectful globals to undefined (defense-in-depth under the
  // verifier), and inject the fuel hook. `new Function` params shadow globals.
  // UNSHADOWABLE_NAMES cannot be strict-mode parameter names, so for them the verifier is the
  // only defense: it refuses `import()` by node type, `eval` in any position and `arguments` by
  // name. (Until 0.14.1 this comment said they were "still verifier-rejected", and `import()`,
  // `[v].map(eval)` and an arrow's `arguments` all verified.) Pinned by
  // predicate-node-types.test.ts.
  const shadowed = EFFECTFUL_GLOBALS.filter((g) => !UNSHADOWABLE_NAMES.has(g))
  const factory = new Function(
    '__fuel',
    '__watch',
    '__rx',
    STRING_GUARD_PAY,
    ...shadowed,
    `"use strict";\n${
      strings.methods.size ? stringGuardSource(strings.methods) : ''
    }\n${instrumented}\n;return { ${exportNames.join(', ')} };`
  )

  let fuel = 0
  const fuelHook = () => {
    if (--fuel < 0) throw new PredicateFuelExhausted(budget)
  }
  // A charge by AMOUNT, for what a bounded built-in is about to build or do. An amount that is
  // not a number of units empties the budget: subtracting NaN would leave `fuel` NaN, and
  // `--fuel < 0` is never true of NaN, so the meter would be off for the rest of the call.
  const pay = (units: number) => {
    if (!(units >= 0)) units = Infinity
    if ((fuel -= units) < 0) throw new PredicateFuelExhausted(budget)
  }
  // regex work and the bytes regex methods build, charged to the same budget. What a regex
  // REPLACEMENT builds (`built`) is charged at the rate everything else a predicate builds is,
  // `PREDICATE_BYTES_PER_FUEL`; the engine's own working memory keeps its rate.
  const regexMeters = {
    steps: (n: number) => {
      if ((fuel -= n * PREDICATE_FUEL_PER_REGEX_STEP) < 0)
        throw new PredicateFuelExhausted(budget)
    },
    alloc: (bytes: number) => {
      if ((fuel -= (bytes / 8) * PREDICATE_FUEL_PER_REGEX_STEP) < 0)
        throw new PredicateFuelExhausted(budget)
    },
    built: (bytes: number) => pay(bytes / PREDICATE_BYTES_PER_FUEL),
  }
  const rx = (k: number) => hostRegex(lowered.regexes[k], regexMeters)
  // `Date` and `Function` are effectful globals, so they are shadowed, but the verifier admits
  // both on the right of `instanceof`; shadowed to `undefined`, that verified and then threw on
  // every call (review 0.14.2). They get brand-only stand-ins: `instanceof` works and nothing
  // else does (no `Date.now()`, no `new Date()`, no `Function('…')`), so a verifier gap still
  // reaches neither the clock nor the code constructor.
  const raw = factory(
    fuelHook,
    watch,
    rx,
    pay,
    ...shadowed.map((g) => INSTANCEOF_STAND_INS[g])
  )

  // Each top-level call gets a fresh budget; inner composed calls share it.
  // A stack overflow (deep recursion past the JS frame limit before fuel runs
  // out) is the same "runaway" signal, so normalize it to PredicateFuelExhausted.
  const wrapped: Record<string, (...args: any[]) => any> = {}
  for (const name of exportNames) {
    const fn = raw[name]
    const guarded = (...args: any[]) => {
      fuel = budget
      if (watch) watch.runs++
      try {
        return fn(...args)
      } catch (e) {
        if (isEngineLimit(e)) {
          if (saysOutOfStack(e.message))
            throw new PredicateFuelExhausted(budget)
          // A bounded string method refused its input (predicate-strings.ts): the value costs
          // more than a predicate may spend on it, which is what running out of fuel means.
          // (A predicate can `throw` a value it was handed, so the message is not assumed to
          // be a string.)
          const message: unknown = e.message
          if (
            typeof message === 'string' &&
            message.startsWith(PREDICATE_REFUSAL)
          )
            throw new PredicateFuelExhausted(
              budget,
              message.slice(PREDICATE_REFUSAL.length + 2)
            )
        }
        throw e
      } finally {
        if (watch && --watch.runs === 0) watch.thrown.clear()
      }
    }
    // The wrapper stands in for `fn` everywhere, so it carries `fn`'s introspection. Arity
    // matters most: a rest-args closure reports 0, which ERASED the only signal distinguishing
    // a predicate from a relation — for the brand rule below, and for a consumer inspecting
    // `.length` before calling. Both are configurable own properties on a function, so this is
    // a restoration rather than a lie. `name` is set here and not left to the brand, because a
    // declined relation needs a usable name in a stack trace just as much.
    Object.defineProperty(guarded, 'length', {
      value: fn.length,
      configurable: true,
    })
    Object.defineProperty(guarded, 'name', { value: name, configurable: true })
    // Branded as a `Predicate` — a verified function IS one, it just needed the facts
    // attached. That is the whole payoff of predicates being functions: no wrapping into a
    // different shape, so `isColor` and `Type('age', 0)` are the same kind of thing and
    // `isColor instanceof Predicate` is true.
    //
    // A cluster may legitimately export relations alongside predicates (the CSS cluster's
    // `isStyleValueFor(prop, val)` is the motivating case), so this brands what qualifies and
    // leaves the rest alone. The arity rule itself lives in `brandPredicate` and is NOT
    // restated here — stating it twice is how the two drifted apart in the first place.
    wrapped[name] = brandPredicate(guarded, name)
  }
  return wrapped
}

export interface EmitPredicateResult {
  /** True iff the cluster passed predicate-safety verification. */
  safe: boolean
  /**
   * When `safe`, a self-contained JS **expression** that evaluates to the guard
   * function `(...args) => boolean`. Inline it directly into transpiler output —
   * it carries its own fuel counter (no global `__fuel`, no runtime dependency
   * on the predicate engine or the `PredicateFuelExhausted` class). Undefined
   * when `!safe`.
   */
  code?: string
  /** Verifier diagnostics (the reasons, when `!safe`). */
  diagnostics: PredicateDiagnostic[]
}

/**
 * Verify a predicate cluster and, if safe, emit a **self-contained source
 * expression** for its guard — the transpile-time counterpart to
 * `compilePredicate` (which evals to live closures). This is what lets a
 * verified `Type`/`FunctionPredicate` predicate compile to a fuel-bounded native
 * guard in standalone output: no import of this module, no shared runtime.
 *
 * Fuel model mirrors `compilePredicate` (function-entry `__fuel()` bounds all
 * iteration since loops are rejected), but because a guard answers a boolean
 * question, a runaway input **returns `false`** ("not a valid instance of this
 * type") instead of throwing — validation that never crashes the caller on hostile INPUT.
 * A deep-recursion stack overflow is the same runaway signal, normalized the
 * same way.
 *
 * The runtime effectful-global shadow that `compilePredicate` applies is omitted
 * here on purpose: a `safe` cluster names no effectful global except as the right operand of
 * `instanceof` (the static verifier checks every reference, not only calls, since 0.14.1), and
 * refuses `this` and `arguments`, so the guard cannot reach the code it is inlined into. The
 * shadow would only bloat emitted output.
 *
 * **For source the caller trusts.** Verification is a promise to an author about their own
 * code, not a sandbox: a predicate compiles to native JavaScript, and a syntactic verifier cannot
 * make HOSTILE JavaScript safe (rc.2's twelfth re-review found routes such as
 * `['(a+)+$',''].reduce(RegExp)` that verify and still reach the host's regex engine). Never pass
 * source that arrived as data; the `$predicate` paths enforce this with `trustPredicate`.
 *
 * @param source      the predicate cluster (one or more `function` declarations)
 * @param entryName   which declared function is the guard entry point
 * @param opts        verify options + `fuel` budget (default 1,000,000)
 */
export function emitVerifiedPredicate(
  source: string,
  entryName: string,
  opts: CompilePredicateOptions = {}
): EmitPredicateResult {
  // Validated before it is interpolated into emitted source (re-review 12, B-1). FINITE, too:
  // emitted code outlives the call that chose its budget and runs in someone else's program,
  // where an unbounded guard is a hang nobody decided on (re-review 13, G-11). compilePredicate
  // keeps Infinity — its caller is the one who runs it.
  const budget = budgetOption('fuel', opts.fuel, DEFAULT_PREDICATE_FUEL)
  if (!Number.isFinite(budget))
    throw new Error(
      `Invalid fuel: ${budget} — an emitted predicate's budget must be finite`
    )
  const result = verifyWith(source, opts, new RegexCompiler(source.length))
  if (!result.safe) {
    return { safe: false, diagnostics: result.diagnostics }
  }
  if (!result.predicates.includes(entryName)) {
    return {
      safe: false,
      diagnostics: [
        {
          predicate: entryName,
          message: `entry predicate '${entryName}' not found in the verified cluster`,
          line: 0,
          column: 0,
        },
      ],
    }
  }

  // A regex in an EMITTED guard would run on the host's backtracking engine: the guard is
  // self-contained and cannot carry the VM's linear one. No fuel bounds a native match, so a
  // cluster with a regex literal is not certified here (it still runs — as unverified code). Use
  // `compilePredicate`, which lowers regexes onto the linear engine (rc.2 eighth re-review M5).
  const regexAt: any[] = []
  walk.simple(
    acorn.parse(source, { ecmaVersion: 'latest', locations: true }) as any,
    {
      Literal(n: any) {
        if (n.regex) regexAt.push(n)
      },
    }
  )
  if (regexAt.length)
    return {
      safe: false,
      diagnostics: regexAt.map((n) => ({
        predicate: entryName,
        message: `regex /${n.regex.pattern}/ cannot be verified in an emitted guard: a native match is one call that fuel cannot see inside. Write the check with string methods (includes, indexOf, startsWith, split) to keep it verified, or accept an unverified predicate; compilePredicate (a library call) can run regexes on the metered engine`,
        line: n.loc?.start?.line ?? 0,
        column: n.loc?.start?.column ?? 0,
      })),
    }

  // The same lowering `compilePredicate` applies, and the same guard text, inlined: emitted
  // output stands alone. Only a cluster with a call that needs the guard carries it.
  const strings = lowerStringCalls(compiledText(source, result), result.arrays)
  const instrumented = injectFuel(strings.source)
  // A source ending in a `// comment` swallowed the `return` appended after it, leaving the IIFE
  // unparseable. Only that case gets a newline: the transpiler splices this guard into a line of
  // its output, and a later pass that hoists by LINE (`const Box_int = Box(…)`) would land inside
  // a guard that a newline had split.
  let endsInLineComment = false
  acorn.parse(instrumented, {
    ecmaVersion: 'latest',
    onComment: (block, _text, _start, end) => {
      if (!block && end === instrumented.length) endsInLineComment = true
    },
  })

  // A self-contained IIFE: fuel counter in a closure, guard entry re-armed per
  // top-level call, runaway (fuel or stack) → `false`.
  const code =
    `(() => {` +
    `let __f = 0;` +
    `const __fuel = () => { if (--__f < 0) throw new RangeError('${PREDICATE_REFUSAL}'); };` +
    // the guard, and what it spends this counter through (see `pay` in `compileVerified`)
    (strings.methods.size
      ? `const ${STRING_GUARD_PAY} = (n) => { if ((n >= 0) !== true) n = 1 / 0; ` +
        `if ((__f -= n) < 0) throw new RangeError('${PREDICATE_REFUSAL}'); };` +
        stringGuardSource(strings.methods)
      : '') +
    `${instrumented}${endsInLineComment ? '\n' : ''}` +
    `return (...__a) => {` +
    `__f = ${budget};` +
    `try { return !!${entryName}(...__a); }` +
    `catch (e) {` +
    `if (${ENGINE_LIMIT_SOURCE}) { const m = e.message; ` +
    `if (typeof m === 'string' && (m.includes('${PREDICATE_REFUSAL}') || ${OUT_OF_STACK_SOURCE})) return false; }` +
    `throw e;` +
    `}` +
    `};` +
    `})()`

  return { safe: true, code, diagnostics: [] }
}

// --- $predicate evaluator (#6: the tosijs-schema integration point) ---------

/**
 * Predicate sources the HOST trusts. `$predicate` source can arrive as data (a schema from a
 * request, a file, a database), and a verified predicate compiles to native JavaScript, which a
 * syntactic verifier cannot make safe against hostile code: rc.2's twelfth re-review found five
 * more routes to the host's regex engine in one round. So the `$predicate` paths run only sources
 * the host registered (Tonio, 2026-10-02); untrusted ones fail closed. Running untrusted
 * predicates on the AJS VM is the follow-up that lifts this.
 *
 * A shared global slot, not a module set: `tjs-lang/css` and `tjs-lang/schema` are separate
 * bundles with separate copies of this module, and a source one registers must be trusted by
 * the other. It holds strings only (data unions; `docs/runtime-fusion.md`).
 */
const TRUSTED_SLOT = Symbol.for('tjs.trustedPredicates.v1')
/** Distinct sources one evaluator keeps compiled (first in, first out). */
const EVALUATOR_CACHE_ENTRIES = 256
/** Distinct failing sources one evaluator warns about before it stops warning. */
const EVALUATOR_WARNINGS = 256
/** The shared registry: a Symbol.for slot (so a DOM id or a stray global cannot clobber it),
 * non-writable once made, and type-checked when read — anything else there fails closed. */
function trustedSources(): Set<string> {
  const g = globalThis as any
  let set = g[TRUSTED_SLOT]
  if (set === undefined) {
    set = new Set<string>()
    Object.defineProperty(g, TRUSTED_SLOT, { value: set })
  }
  return set instanceof Set ? set : new Set<string>()
}

/** Trust a predicate source for the `$predicate` paths. Returns it, so a schema builder can
 * write `{ $predicate: trustPredicate(SOURCE) }`. Only for source the host wrote or vetted. */
export function trustPredicate(source: string): string {
  trustedSources().add(source)
  return source
}

export function isTrustedPredicate(source: string): boolean {
  return trustedSources().has(source)
}

/** THE trust gate for the `$predicate` paths (one function, not copies). */
export function assertTrustedPredicate(source: string, trustAll = false): void {
  if (!trustAll && !isTrustedPredicate(source))
    throw new Error(
      'untrusted $predicate source: a predicate compiles to native JavaScript, so only source the host trusts may run. Register it with trustPredicate(source), or pass trustAllPredicates: true if every source this evaluator sees is yours.'
    )
}

/**
 * `compilePredicateEntry`, watched: `watch.n` differs after a run that was stopped, whatever `run`
 * answered. For the callers that can report "not judged". Not exported from the package.
 */
export function compileWatchedEntry(
  source: string,
  opts: CompilePredicateOptions = {}
): { run: (value: unknown) => unknown; watch: { readonly n: number } } {
  const watch = predicateWatch()
  return { run: compileEntry(source, opts, undefined, watch), watch }
}

/**
 * One validation, as the validator hands it to every evaluator call it makes (tosijs-schema's
 * `PredicateScope`, 1.15.0). `refused` is how an evaluator says a value was NOT JUDGED: the
 * validator makes that the answer to the whole validation, where a bare `false` would be a "no"
 * that a `oneOf` counts.
 */
export interface PredicateScope {
  refused?: string
}

export interface PredicateEvaluatorOptions extends CompilePredicateOptions {
  /** Run every source, trusted or not. Only when no `$predicate` this evaluator sees can come
   * from untrusted data. Default false: unregistered sources fail closed. */
  trustAllPredicates?: boolean
  /**
   * Called once per source that fails to verify/compile. Default: `console.warn`.
   * The evaluator fails **closed** on such a source (returns `false`), so an
   * unverifiable `$predicate` can never validate a value as `true`.
   */
  onUnsafe?: (source: string, error: Error) => void
}

/**
 * Build a pluggable `$predicate` evaluator: `(source, value, scope?) => boolean`.
 *
 * This is the bridge for a predicate-aware JSON-Schema validator that lives in
 * another package (e.g. `tosijs-schema`, which cannot depend on `tjs-lang` — the
 * dependency runs the other way). Such a validator stays zero-dep and exposes a
 * hook; a consumer that has this engine injects an evaluator built here.
 *
 * Each distinct source is verified + compiled **once** and cached, so repeated
 * validation is just a native call. The entry is found as `compilePredicateSchema`
 * finds it (the LAST top-level function, or a lone arrow; docs/predicate-source-format.md).
 * An untrusted or unverifiable source, a throw, fuel exhaustion, or any result other than
 * `true` yields `false` — never a thrown error mid-validation, never a silent pass.
 * (`compilePredicateSchema` agrees on the last three since 0.14.1, as validation errors;
 * it refuses an untrusted or unverifiable source by throwing when the schema is compiled.)
 */
export function createPredicateEvaluator(
  opts: PredicateEvaluatorOptions = {}
): (source: string, value: unknown, scope?: PredicateScope) => boolean {
  const { onUnsafe, trustAllPredicates, ...compileOpts } = opts
  // Bounded: a long-lived evaluator sees sources from data, and each compiled entry holds its
  // programs (rc.2 twelfth re-review M3). First in, first out.
  const cache = new Map<string, ReturnType<typeof compileWatchedEntry> | null>()
  const warned = new Set<string>()

  const fail = (source: string, e: unknown): false => {
    // each failing source is reported once; past the bound, quietly (still failing closed)
    if (!warned.has(source) && warned.size < EVALUATOR_WARNINGS) {
      warned.add(source)
      const err = e instanceof Error ? e : new Error(String(e))
      if (onUnsafe) onUnsafe(source, err)
      else
        console.warn(
          `[tjs-lang] $predicate not verifiable — failing closed: ${err.message}`
        )
    }
    return false
  }
  return (source: string, value: unknown, scope?: PredicateScope): boolean => {
    // Trust is checked on EVERY call, before the cache: an untrusted source never occupies a slot,
    // and a source trusted later (a schema builder called after a first validation) runs at once
    // — a cached "untrusted" verdict made the result depend on call order (thirteenth review M1).
    try {
      assertTrustedPredicate(source, trustAllPredicates)
    } catch (e) {
      if (scope) scope.refused ??= 'its source is not trusted'
      return fail(source, e)
    }
    let fn = cache.get(source)
    if (fn === undefined) {
      try {
        fn = compileWatchedEntry(source, compileOpts)
      } catch (e) {
        // No room left to compile it HERE says nothing about the source: the next call tries again.
        // (By the message: the verifier reports an overflow in the parser as a parse error, and
        // acorn words its own.)
        const message: unknown = (e as Error)?.message
        if (
          typeof message === 'string' &&
          (message.includes('Maximum call stack') ||
            message.includes('too much recursion') ||
            message.includes('Not enough stack space') ||
            message.includes('Stack overflow'))
        ) {
          if (scope) scope.refused ??= 'there was no room to compile it'
          return false
        }
        fn = null // fail closed: an unverifiable TRUSTED source stays refused
        fail(source, e)
      }
      if (cache.size >= EVALUATOR_CACHE_ENTRIES)
        cache.delete(cache.keys().next().value as string)
      cache.set(source, fn)
    }
    if (fn === null) {
      if (scope) scope.refused ??= 'its source does not verify'
      return false
    }
    try {
      const { run, watch } = fn
      const before = watch.n
      const answer = run(value)
      // Stopped, and it answered all the same, from a `catch` or a `finally`. (With no scope there
      // is nowhere to say so, and its answer stands: a `false` would be the opposite answer.)
      if (scope && watch.n !== before) {
        scope.refused ??=
          'the predicate was stopped, and answered from a `catch` or a `finally`'
        return false
      }
      if (answer === true) return true
      // `(o) => o.banned` on `{ banned: 1 }`: only `true` is a yes, and this is not a no either
      if (answer && scope)
        scope.refused ??= 'the predicate answered neither true nor false'
      return false
    } catch (e) {
      // Whatever stopped it, it gave no answer. (Assigned and not called: this can be a stack
      // overflow, with no room for another call.)
      if (scope && scope.refused === undefined)
        scope.refused =
          e instanceof PredicateFuelExhausted
            ? e.refused ?? 'the predicate ran out of fuel'
            : 'the predicate threw, and gave no answer'
      return false
    }
  }
}
