/**
 * TJS to JavaScript Emitter
 *
 * Transforms TJS source into standard JavaScript with runtime type metadata.
 * Unlike the AST emitter (for AgentJS), this outputs executable JS code.
 *
 * Input:
 *   function greet(name: 'world'): '' {
 *     return `Hello, ${name}!`
 *   }
 *
 * Output:
 *   function greet(name = 'world') {
 *     return `Hello, ${name}!`
 *   }
 *   greet.__tjs = {
 *     params: { name: { type: 'string', required: true, example: 'world' } },
 *     returns: { type: 'string' }
 *   }
 *
 * TODO: Self-contained output (no runtime dependency)
 * =====================================================
 * Currently, transpiled code references `globalThis.__tjs` for:
 *   - __tjs.pushStack() / popStack() - debug stack traces
 *   - __tjs.typeError() - monadic error creation
 *   - __tjs.Is() / IsNot() - structural equality (when == / != used)
 *
 * This requires either:
 *   1. The runtime to be installed via installRuntime()
 *   2. A stub to be provided (e.g., playground's inline stub)
 *
 * The ideal is that TJS produces completely independent code that only needs
 * things it semantically needs (like fetch for HTTP calls). The runtime
 * functions above are ~30 lines and could be inlined when used:
 *
 *   - typeError: Create a simple Error with extra properties
 *   - pushStack/popStack: Could be no-ops in production, or inline array ops
 *   - Is/IsNot: ~20 lines for deep structural equality
 *
 * Options to explore:
 *   1. Inline minimal runtime when needed (adds ~1KB unminified per output)
 *   2. Add transpile option: { standalone: true } to emit self-contained code
 *   3. Tree-shake: only inline the specific functions actually referenced
 *
 * See also: demo/src/tjs-playground.ts which has a manual __tjs stub that
 * must stay in sync with the runtime - a symptom of this leaky abstraction.
 */

import { RUNTIME_ABI } from '../runtime-abi'
import type { FunctionDeclaration, Program } from 'acorn'
import { parseExpressionAt, parse as acornParse } from 'acorn'
import * as walk from 'acorn-walk'

// ---------------------------------------------------------------------------
// Inline runtime core, emitted into standalone output when no shared runtime is
// installed. Single definitions — these were once copy-pasted three times.
// ---------------------------------------------------------------------------

/**
 * `MonadicError`, resolved through a shape-versioned global slot rather than declared outright.
 *
 * Every emitted file carries its own inline runtime so it works with no setup — which meant N
 * modules declared N distinct `MonadicError` classes. A bundler cannot merge them (separate
 * top-level declarations in separate modules; scope hoisting renames to `MonadicError2`), so
 * even inside ONE bundle two errors had different prototypes.
 *
 * `??=` keeps the output standalone: with nothing installed the first module to load defines
 * the class and the rest reuse it. Load order does not matter because every candidate is
 * identical, and `runtime.ts` resolves through the same slot so the canonical class
 * participates too.
 *
 * This is the ONLY prelude member that may be shared — it is a plain data class, identical to
 * the canonical one, kept so by a differential test. `typeError`, `Type` and `FunctionPredicate`
 * are NOT identical to their canonical versions, and fusing them would change behaviour.
 * See `docs/runtime-fusion.md`.
 */
// The NAME a .tjs file sees is callable without `new`, like every other TJS class (Tonio
// 2026-11-14: `MonadicError('boom')` threw "cannot call a class constructor without new").
// The CLASS in the shared slot is unchanged (it is fused across modules by shape,
// docs/runtime-fusion.md); only this binding is a Proxy, as wrapClass makes for user classes.
// `new` and `instanceof` pass straight through (same prototype).
const INLINE_MONADIC_ERROR = `const MonadicError=new Proxy((globalThis.__tjs_MonadicError_1??=class MonadicError extends Error{constructor(m,p,e,a,c,r){super(m);this.name='MonadicError';this.path=p;this.expected=e;this.actual=a;this.callStack=c;this.reason=r}}),{apply:(t,_,a)=>Reflect.construct(t,a)})`

/**
 * How emitted code reports to the flight recorder: `__note(record, runtime?)`.
 *
 * With no runtime installed, which is every bundle that does not install one, the record used
 * to go nowhere: `errors()` stayed empty and a refusal whose result was ignored left no trace
 * (#5205). It now waits in `globalThis.__tjs_unread` (the newest 64, as many as the recorder
 * keeps), and the first runtime that is read or written takes them (`takeUnread` in
 * `runtime.ts`).
 *
 * The first refusal nothing listens for is also printed, ONCE per page, with how to see the
 * rest. In a page or a worker only (`document`, `WorkerGlobalScope`): there the console is the
 * developer's, while a command-line program's stderr belongs to whoever runs it.
 *
 * A refusal waits as text copied from it, never as its error or its value: see `Refusal` in
 * `runtime.ts`, which is made from this when a runtime reads it.
 *
 * The try/catch is the recorder's prime directive: recording must never change the behavior
 * of the program it records.
 */
const INLINE_NOTE = `function __note(e,r){try{const g=r&&r.record?r:globalThis.__tjs;if(g&&g.record){g.record(e);return}const q=globalThis.__tjs_unread??=[],x=e.error;if(x){const s=t=>t==null?t:JSON.parse(JSON.stringify(String(t).slice(0,500)));e={source:e.source,severity:e.severity,message:s(x.message),refused:{path:s(x.path),expected:s(x.expected),actual:s(x.actual),reason:s(x.reason)}};if(!q.said&&(globalThis.document||globalThis.WorkerGlobalScope)){q.said=1;console.warn('[TJS] Refused call: '+e.message+'. Said once; to log all: configure({ logTypeErrors: true }) from tjs-lang/runtime')}}if(q.push(e)>64)q.shift()}catch{}}`

/** Every refusal emitted code makes: the refused value attached, then recorded, logged, thrown. */
const INLINE_REFUSE = `function __rcvd(x,v){Object.defineProperty(x,'received',{value:v,configurable:true});return x}function __refuse(err,v){__rcvd(err,v);const c=globalThis.__tjs?.getConfig?.();__note({source:'type',severity:'error',message:err.message,error:err});if(c?.logTypeErrors)console.error('[TJS TypeError] '+err.message);if(c?.throwTypeErrors)throw err;return err}`

/**
 * The inline typeError also reports to the flight recorder when a shared
 * runtime is installed — otherwise emitted code that fell back to the inline
 * runtime would be a plane with no black box, and `__tjs.records()` would come
 * back empty while things were quietly failing.
 *
 * Reads `globalThis.__tjs` at CALL time, not module-init time, so installing
 * the runtime after a module loads still starts capturing its errors.
 */
const INLINE_TYPE_ERROR = `function __arrKinds(v){if(!v.length)return'empty array';const k=[],n=Math.min(v.length,64);for(let i=0;i<n;i++){const x=v[i],t=x===null?'null':Array.isArray(x)?'array':typeof x;if(!k.includes(t))k.push(t);if(k.length===4)return'array of '+k.join(' | ')+(i+1<v.length?' …':'')}return'array of '+k.join(' | ')+(v.length>64?' …':'')}
function __carried(v){if(!v||typeof v!=='object')return;const s=new Set(),q=[v];let b=4096;for(let i=0;i<q.length&&b>0;i++){const o=q[i],pr=Object.getPrototypeOf(o);if(!Array.isArray(o)&&pr!==Object.prototype&&pr!==null)continue;const a=Array.isArray(o),ks=a?null:Object.keys(o),n=a?Math.min(o.length,b+1):ks.length;for(let j=0;j<n;j++){if(--b<0)return;const d=Object.getOwnPropertyDescriptor(o,a?j:ks[j]);if(!d||!('value' in d))continue;const x=d.value;if(isMonadicError(x))return x;if(x&&typeof x==='object'&&!s.has(x)){s.add(x);q.push(x)}}}}function typeError(p,e,v,r,o){if(o!==undefined&&isMonadicError(o))return o;if(isMonadicError(v))return v;const cr=__carried(o!==undefined?o:v);if(cr)return cr;const a=v===null?'null':Array.isArray(v)?__arrKinds(v):typeof v;const m=r?'Expected '+e+" for '"+p+"': "+r:'Expected '+e+" for '"+p+"', got "+a;return __refuse(new MonadicError(m,p,e,a,undefined,r),o!==undefined?o:v)}`

/** `hasOwnProperty`, taken when the module loads: a library that overwrites the built-in later
 * (one wrote onto `Object.prototype.hasOwnProperty.call`) broke every check in the page (#5291).
 * `Object.hasOwn` where there is one (since 2022): the bound call is four times slower on Bun. */
const INLINE_OWN = `const __own=Object.hasOwn||Function.prototype.call.bind(Object.prototype.hasOwnProperty)`

/** The dictionary-default merge's two rules about an argument's keys and its prototype (#5291).
 * `__badKey` gives [key, why] for a key a later merge could change other objects through: an own
 * `__proto__`, or a `constructor` that holds a `prototype` (the VM's rule at its boundary). Any other
 * key is data, and on an object with no prototype every key is. `__likeDict` gives a rebuilt
 * argument no prototype when the one it was built from had none. */
const INLINE_DICT = `const __protoOf=Object.getPrototypeOf,__setProto=Object.setPrototypeOf;function __badKey(o){let c;if(__own(o,'__proto__')){if(__protoOf(o)!==null)return['__proto__',"'__proto__' is refused as a key: it would change the object's prototype"]}else if(__own(o,'constructor')&&(c=o.constructor)!==null&&typeof c==='object'&&__own(c,'prototype')&&__protoOf(o)!==null)return['constructor',"'constructor' is refused when it holds a 'prototype': merging it into another object could change every object"]}function __likeDict(o,r){return __protoOf(o)===null?__setProto(r,null):r}`

const INLINE_IS_MONADIC_ERROR = `function isMonadicError(v){return v instanceof Error&&v.name==='MonadicError'&&'path' in v}`
import {
  parse,
  extractTDoc,
  preprocess,
  stripLineComments,
  transformExtensionCalls,
  extensionDispatchers,
} from '../parser'
import {
  DESTRUCTURED_SHAPE_MARK,
  REST_TYPE_MARK,
  TYPED_DEFAULT_MARK,
  fromMarkerText,
  stripParamMarkers,
} from '../parser-params'

import {
  transformTypeofKeyword,
  transformIsOperators,
  locAt,
  POLY_CTOR_METHOD,
  polyCtorDisplayName,
} from '../parser-transforms'
import type {
  TypeDescriptor,
  ParameterDescriptor,
  PredicateVerification,
} from '../types'
import { isDictDefaultParam, SyntaxError as TJSSyntaxError } from '../types'
import {
  inferTypeFromValue,
  parseParameter,
  checkType as valueMatchesDescriptor,
} from '../inference'
import {
  maskLiterals,
  maskLiteralsKeepComments,
  hashbangOf,
} from '../../strip-comments'
import { UNWRAP_BOXED_SOURCE, UNWRAP_TOSI_SOURCE } from '../../unwrap-boxed'
import { LITERAL_SET_SCHEMA_SOURCE } from '../json-schema'
import { blankDocComments, trimTrailingWhitespace } from '../../strip-comments'
import { isCompiledOutput, RT_NS, rt } from '../rt-namespace'
import { TJS_AMBIENT_NAMES } from '../ambient-names'
import { orInType, orInTypeMessage } from '../type-or'
import { extractTests, generateTestRunner } from '../tests'
import {
  runAllTests,
  bindTestImports,
  extractSignatureTestInfos,
  signatureRunnerCases,
  type PreparedTestImports,
} from './js-tests'
import { readExample, readExampleAt } from '../example-reader'
export { stripModuleSyntax, stripTjsPreamble } from './js-tests'
import { collectTestImports } from '../test-imports'
import { generateWasmBootstrap } from './js-wasm'
import {
  rewriteBoolCoercion,
  rewriteBoolCoercionInSource,
  LOGICAL_TEST,
  LOGICAL_ASSIGN_HELPER_SOURCE,
  LOGICAL_HELPER_SOURCE,
  LOGICAL_REF_TEST,
  type RewriteOptions,
} from '../bool-coercion'
import { switchAdvice } from '../switch-transform'
import {
  diagnosticText,
  lineColumnAt,
  type Diagnostic,
  type DiagnosticCode,
} from '../diagnostics'
import { alignSources, type SourceAlignment } from '../source-align'
import { applyEdits, type SourceEdit } from '../source-edits'

/** A key safe to emit as `base.key` (else it must be bracket-accessed). */
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/
/** Emit member access, dot for ident-safe keys, bracket (JSON-quoted) otherwise. */
function memberAccess(base: string, key: string): string {
  return IDENT_RE.test(key)
    ? `${base}.${key}`
    : `${base}[${JSON.stringify(key)}]`
}
/** Emit an object-literal key, bare for ident-safe keys, JSON-quoted otherwise. */
function propKey(key: string): string {
  return IDENT_RE.test(key) ? key : JSON.stringify(key)
}

export interface TJSTranspileOptions {
  /** Filename for error messages */
  filename?: string
  /** Include source map comment */
  sourceMap?: boolean
  /** Mode: 'dev' | 'strict' | 'production' */
  mode?: 'dev' | 'strict' | 'production'
  /**
   * Where the inline runtime's functions live (#3594). `'inline'` (the default): in this file,
   * which then runs with no setup. `'import'`: in `tjs-lang/prelude`, shared by every module
   * of a bundle, so a bundle carries one copy. Each module still builds its own instance, so
   * nothing a module records leaks into another. The output is then an ES module that needs
   * the SAME tjs-lang that compiled it (checked at load, by content hash). Meant for a bundle
   * built by that tjs-lang (`tjsPlugin({ sharedPrelude: true })`); do not publish such files
   * unless the package pins tjs-lang exactly.
   */
  prelude?: 'inline' | 'import'
  /**
   * Source dialect — what kind of source this string is:
   * - `'tjs'` (default for a bare string): native TJS, footgun-removal modes ON
   *   (structural `==`, `TjsStandard`, etc.).
   * - `'js'`: plain JavaScript — modes OFF, `safety: 'none'`; the source's own
   *   semantics are preserved (no `==`→`Eq`, no truthiness rewrite, no input
   *   validation). Use this when feeding tjs() a vanilla `.js` string so it
   *   transpiles without changing meaning. See PRINCIPLES.md (TJS ⊇ JS).
   *
   * For TypeScript, use the `fromTS` entry point (TS → TJS → JS).
   */
  dialect?: 'js' | 'tjs'
  /**
   * Test execution mode:
   * - true (default): run tests at transpile time, throw on failure
   * - false: skip tests entirely (production build)
   * - 'only': only run tests, don't emit code (CI/test runner)
   * - 'report': run tests, report results in testResults, don't throw
   *             (caller decides whether to use the code based on results)
   */
  runTests?: boolean | 'only' | 'report'
  /**
   * Debug mode: include source locations in __tjs metadata
   * Enables better error messages with file:line:column info
   */
  debug?: boolean
  /**
   * Pre-resolved import code for test execution.
   * Map of import specifier to compiled JavaScript code.
   * Used when tests depend on imported modules.
   */
  resolvedImports?: Record<string, string>
  /**
   * Optional ModuleLoader for cross-file `wasm function` composition (Phase 3
   * of the wasm-library plan). When provided, `import { dot } from
   * 'tjs-lang/linalg'`-style imports are resolved at transpile time and any
   * matching `wasm function` declarations are composed into this file's
   * consolidated WebAssembly.Module. When omitted, imports are preserved
   * verbatim (default behavior — runtime resolves them).
   *
   * The transpile-time test run uses it too (#40): the modules this file imports by a
   * relative or absolute path are read through `loadSource()` and evaluated first, so a
   * signature example or `test` block calling an imported function RUNS instead of being
   * inconclusive. Packages, and anything the loader cannot provide, stay inconclusive.
   */
  moduleLoader?: any
}

/** Result of running tests at transpile time */
export type { TestResult } from './js-tests'
import type { TestResult } from './js-tests'
import { parseLiteralValue } from '../literal-value'

/**
 * A TJS example value, PARSED rather than executed.
 *
 * These sites used `new Function(\`return ${text}\`)()`, which ran the annotation with full
 * ambient authority at transpile time — `tjs check` on an untrusted `.tjs` executed it. See
 * `literal-value.ts` for the accepted grammar. Throws on refusal so the callers' existing
 * `catch` blocks, which already skipped an unreadable example, behave exactly as before.
 */
function __lit(text: string): any {
  const r = parseLiteralValue(text)
  if (!r.ok) throw new Error(`not a literal example: ${r.reason}`)
  return r.value
}

export interface TJSTranspileResult {
  /**
   * The TJS modes in effect for this transpilation (dialect + directives).
   * Lets downstream tooling (e.g. generateDTS's deep-partial emission for
   * TjsDictDefaults params) know the semantics without re-deriving them.
   */
  tjsModes?: import('../parser-types').TjsModes
  /**
   * The transpiled JavaScript code — a FRAGMENT, which never carries a `#!` line.
   *
   * `code` is designed to be embedded: `new Function(result.code + …)` is the idiom
   * CLAUDE.md prescribes, `tjsx` wraps it, and the playground evaluates it. A hashbang is
   * legal only at absolute offset 0 of a whole Script or Module, so prepending it here made
   * every one of those throw `Invalid character: '#'` — including a published bin.
   *
   * See `hashbang`: the line is carried separately and re-attached only where a FILE is
   * written.
   */
  code: string
  /**
   * The `#!` line the source began with, if any, WITHOUT its trailing newline.
   *
   * Separate from `code` because the two have different destinations: `code` gets embedded,
   * this goes at the top of an executable file. Whoever writes a file re-attaches it —
   * `tjs emit` and `tjs convert` both do.
   */
  hashbang?: string
  /**
   * The inline-runtime setup at the head of `code` (`const __tjs_rt = …`, `const __tjs = …`,
   * the per-file rebinding of `toBool`/`swKey`), or `''` when the code needs none.
   *
   * `code` always contains it; this says where it is. A REPL host evaluating ONE line needs
   * the two apart: with the setup in front, a declaration's line evaluated to the setup's
   * last assignment and an `await` line had no value at all (tosijs-ui, tjs-lang #3134).
   * Evaluate `prelude`, then `body`, in the same scope.
   */
  prelude: string
  /** `code` with `prelude` removed: what the SOURCE became, and nothing else. */
  body: string
  /** Type information for the function(s) - Record of function name to type info */
  types: Record<string, TJSTypeInfo>
  /**
   * Each `Type` declared in this module, by name: its example (or, without one, its default)
   * read as a type, by the one example reader (src/lang/example-reader.ts) that reads a
   * return example too (#4578). An arrow in the example records its parameters and return
   * here (#4586): the runtime checks only that the member is a function, and a declaration
   * file can state the rest.
   */
  typeExamples?: Record<string, TypeDescriptor>
  /** Function metadata (alias for types, used by runtime) */
  metadata: Record<string, TJSTypeInfo>
  /** Any warnings during transpilation, as text (`Line N: message`, then any remedy). */
  warnings?: string[]
  /**
   * The same warnings, structured: a stable `code` (`src/lang/diagnostics.ts`), severity, and
   * the user's 1-based line and column. What `tjs check --json` reports (#4585).
   */
  diagnostics?: Diagnostic[]
  /**
   * Per-`Type`/`Generic` predicate verification status: `verified` → compiled to
   * a fuel-bounded, DoS-safe native guard; `!verified` → fell back to a plain
   * function (valid, but not fuel-bounded / not safe on untrusted data — its
   * `reason` is the verifier diagnostic). Unverified entries are also mirrored
   * into `warnings`. Lets tools flag unverifiable predicates.
   */
  predicates?: PredicateVerification[]
  /** Generated test runner code (if tests were present) - DEPRECATED, tests now run at transpile time */
  testRunner?: string
  /** Number of tests extracted */
  testCount?: number
  /** Test results (when runTests is true or 'only') */
  testResults?: TestResult[]
  /** WASM compilation results (for debugging/inspection) */
  wasmCompiled?: {
    id: string
    success: boolean
    error?: string
    byteLength?: number
  }[]
}

export interface TJSTypeInfo {
  /** Function name */
  name: string
  /** Parameter types */
  params: Record<string, ParameterDescriptor>
  /** Return type */
  returns?: TypeDescriptor
  /**
   * An `async` function: a caller gets a Promise of `returns`, which the `.d.ts` has to say
   * (#4590). Not part of the emitted `__tjs` metadata.
   */
  async?: boolean
  /** A generator (`function*`): a caller gets an iterator, not `returns`. */
  generator?: boolean
  /** TDoc description */
  description?: string
  /** True if function uses destructured object param (the fast path) */
  isDestructuredParam?: boolean
  /** The shape of the destructured param (for inline validation) */
  destructuredShape?: Record<string, TypeDescriptor>
  /** Which fields in destructuredShape are required */
  destructuredRequired?: Set<string>
  /** The declared type of a TS-style destructured parameter, `({ w, h }: Shape)` (#3434) */
  destructuredArg?: TypeDescriptor
  /** The destructured argument has a default (`({ a } = {})`), so a caller may omit it */
  destructuredOptional?: boolean
  /**
   * Destructured parameters BESIDE others, keyed by their entry in `params` (#3443/#3444).
   * Each is ONE parameter there, typed as the object it destructures; this records where it
   * sits, the name its argument gets, and the members it binds, for validation and `.d.ts`.
   */
  destructuredAt?: Record<string, DestructuredPosition>
}

/** A destructured parameter beside others: see `TJSTypeInfo.destructuredAt`. */
export interface DestructuredPosition {
  index: number
  binding: string
  /** Member descriptors, as for a lone destructured parameter */
  members: Record<string, ParameterDescriptor>
  /** True when the type is the TS spelling's declared one, `({ w }: Shape)` */
  declared: boolean
}

/**
 * Check if a param used `:` (required) or `=` (optional) in the raw source.
 * Finds the function's param list by name, then looks for `paramName:` vs `paramName =`.
 */
/**
 * The hoisted-`var` sentinel proving a declared type's binding has been INITIALISED.
 *
 * See the `case 'declared'` guard: `typeof X` throws for a `const` in TDZ, so it could not
 * be used to ask "is this ready yet". A `var` can — it exists (as `undefined`) from scope
 * entry, so reading it early is falsy instead of fatal.
 */
/**
 * Parameter names of `func` whose rewritten default carries `marker`.
 *
 * Reads the text between each parameter's `=` and its value in the source acorn actually
 * parsed. Positional, so two functions sharing a parameter name and a literal cannot be
 * confused for each other — the defect that made `function grow(factor = 1)` lose its
 * default because some other function wrote `factor: 1`.
 */
function markedParams(
  func: { params?: any[] },
  offsets: Set<number> | undefined
): Set<string> {
  const found = new Set<string>()
  if (!offsets?.size) return found
  const consider = (name: string | undefined, _left: any, right: any) => {
    if (!name || !right || typeof right.start !== 'number') return
    if (offsets.has(right.end)) found.add(name)
  }
  for (const param of func.params ?? []) {
    const pattern =
      param?.type === 'AssignmentPattern' &&
      param.left?.type === 'ObjectPattern'
        ? param.left
        : param
    if (pattern?.type === 'ObjectPattern') {
      for (const prop of pattern.properties ?? []) {
        if (prop.type !== 'Property') continue
        if (prop.value?.type !== 'AssignmentPattern') continue
        consider(
          prop.key?.name ?? prop.key?.value,
          prop.value.left,
          prop.value.right
        )
      }
    } else if (param?.type === 'AssignmentPattern') {
      consider(param.left?.name, param.left, param.right)
    }
  }
  return found
}

function sentinelName(typeName: string): string {
  return `__tjs_has_${typeName.replace(/[^A-Za-z0-9_$]/g, '_')}`
}

/**
 * Extract type info for a single function declaration
 */
function extractFunctionTypeInfo(
  func: FunctionDeclaration,
  originalSource: string,
  requiredParams: Set<string>,
  returnTypeStr: string | null,
  inputSource?: string,
  declaredTypes?: Set<string>,
  requiredValueOffsets?: Set<number>,
  /** Bindings imported into this module — checkable at runtime, not statically. See #46. */
  importedNames?: Set<string>,
  /** The source `func`'s offsets index (to read a destructured parameter's shape marker). */
  preprocessedSource?: string,
  /**
   * Module-level `const`s that may hold a runtime type (`const Shape = Union(…)`), and the
   * ones an annotation actually named — those get a TDZ sentinel. See `declared-binding`.
   */
  typeBindings?: { names: Set<string>; used: Set<string> },
  /** The user's line and column of a node (1-based); defaults to the node's own `loc`. */
  locate: (node: any) => { line?: number; column?: number } = nodeLoc,
  /** Where the return example is, in the user's source, for a diagnostic about it. */
  returnSite?: { line: number; column: number },
  /** Its marker: `unsafe` (`:!`) asks for no check, so nothing unchecked is reported. */
  returnSafety?: 'safe' | 'unsafe'
): { types: TJSTypeInfo; warnings: Diagnostic[] } {
  const warnings: Diagnostic[] = []
  // Each warning names the user's line (#4585): the parameter it is about when it has a node,
  // else the function. A parameter list over several lines puts each on its own line.
  const warn = (
    code: DiagnosticCode,
    node: any,
    message: string,
    remedy?: string
  ) =>
    warnings.push({
      code,
      severity: 'warning',
      ...locate(node ?? func),
      message,
      ...(remedy ? { remedy } : {}),
    })
  const paramNode = (name: string): any => {
    const find = (p: any): any => {
      if (!p) return undefined
      if (p.type === 'Identifier') return p.name === name ? p : undefined
      if (p.type === 'AssignmentPattern') return find(p.left)
      if (p.type === 'RestElement') return find(p.argument)
      if (p.type === 'ArrayPattern') {
        for (const e of p.elements) {
          const hit = find(e)
          if (hit) return hit
        }
      }
      if (p.type === 'ObjectPattern')
        for (const q of p.properties) {
          const hit =
            q.type === 'RestElement'
              ? find(q.argument)
              : q.key?.name === name
              ? q
              : find(q.value)
          if (hit) return hit
        }
      return undefined
    }
    for (const p of func.params ?? []) {
      const hit = find(p)
      if (hit) return hit
    }
    return undefined
  }

  // Which of THIS function's parameters are required, read from the marker the parser
  // wrote between the `=` and the value.
  //
  // Module-wide sets cannot answer this. Keyed by name they collided across functions;
  // keyed by name plus value text they still collided on ordinary code — `factor: 1` in
  // one function and `factor = 1` in another are the same key, so a legitimate default was
  // deleted. A marker is positional by construction: each parameter carries its own
  // answer, so nothing can reach across functions.
  const localRequired = markedParams(func, requiredValueOffsets)

  // Extract TDoc (/*# ... */) comments
  const tdoc = extractTDoc(originalSource, func)

  // Build parameter type info
  const params: Record<string, ParameterDescriptor> = {}
  let isDestructuredParam = false
  const destructuredAt: Record<string, DestructuredPosition> = {}
  let destructuredArgKey: string | undefined
  let destructuredShape: Record<string, TypeDescriptor> | undefined
  let destructuredRequired: Set<string> | undefined

  // Check if this is a single destructured object param (the fast path)
  if (
    func.params.length === 1 &&
    (func.params[0].type === 'ObjectPattern' ||
      (func.params[0].type === 'AssignmentPattern' &&
        func.params[0].left.type === 'ObjectPattern'))
  ) {
    isDestructuredParam = true
    const param = func.params[0]
    const objectPattern =
      param.type === 'ObjectPattern' ? param : (param as any).left

    const paramInfo = parseParameter(objectPattern, localRequired)
    if (paramInfo.type.kind === 'object' && paramInfo.type.destructuredParams) {
      destructuredShape = {}
      destructuredRequired = new Set()

      // Build shape and track required fields
      for (const [key, descriptor] of Object.entries(
        paramInfo.type.destructuredParams
      )) {
        params[key] = {
          ...descriptor,
          description: tdoc.params[key],
        }
        destructuredShape[key] = descriptor.type
        if (descriptor.required) {
          destructuredRequired.add(key)
        }
      }
    }
    // `({ w, h }: Shape)`: the argument is checked against `Shape` (#3434). It joins the
    // params under its pattern's text for the promotion loop below (so a named Type, a
    // nested one and a union resolve exactly as for an ordinary parameter), and is taken
    // back out after it.
    const shape = preprocessedSource
      ? destructuredShapeMarker(func.params[0], preprocessedSource)
      : undefined
    if (shape) {
      const declared = annotationType(shape.text)
      if (declared) {
        destructuredArgKey = shape.label
        params[destructuredArgKey] = {
          name: shape.label,
          type: declared,
          required: true,
        }
      } else {
        warn(
          'destructured-type-unread',
          func.params[0],
          `The type of the destructured parameter ${shape.label} could not be read ('${shape.text}'); it is unchecked.`
        )
      }
    }
  } else {
    // Traditional param handling (multiple params or non-destructured)
    for (const param of func.params) {
      if (param.type === 'Identifier') {
        const paramInfo = parseParameter(param, localRequired)
        params[param.name] = {
          ...paramInfo,
          required: localRequired.has(param.name),
          description: tdoc.params[param.name],
        }
      } else if (
        param.type === 'AssignmentPattern' &&
        param.left.type === 'Identifier'
      ) {
        const paramInfo = parseParameter(param, localRequired)
        // Did this param use `:` (required) or `=` (optional)?
        //
        // This used to re-read the ORIGINAL source with a regex anchored on
        // `function NAME(`, because the module-wide `requiredParams` set was name-keyed
        // and could not tell two functions apart. That regex could not match an ARROW at
        // all, so `const f = (n: 0) => …` was always "not required": the colon example
        // silently became a JS default and `f()` returned 0 where the identical
        // `function g(n: 0)` returned a MonadicError. It was also `[^)]*?`-bounded and
        // literal-blind, so a default containing `)` broke it.
        //
        // `localRequired` is the same channel, now keyed by name AND value text and
        // narrowed to this function (see B1). It works for declarations, arrows, function
        // expressions and methods alike, because it asks the parser rather than
        // re-guessing from source shape.
        const isRequired = localRequired.has(param.left.name)
        // In a DEFAULT (`t = Book`, `types = [Book]`) a declared Type is a VALUE: the Type
        // itself, which functions may take and operate on (#3411). Read as an example it
        // meant "Book-shaped", so the parameter refused its own default and every other
        // Type passed in. A Type is a callable predicate, so it is checked as a function.
        // The colon form (`b: [Book]`) still means "a list of Books".
        if (!isRequired && declaredTypes?.size)
          paramInfo.type = typeValuesIn(paramInfo.type, declaredTypes)
        // `name: Type = default` (#3596): the TYPE is the annotation, not the default's.
        const typedMark = preprocessedSource
          ? typedDefaultMarker(param, preprocessedSource)
          : undefined
        if (typedMark) {
          const declared = annotationType(typedMark.text)
          // A literal default that contradicts its own type is refused at build, as
          // TypeScript does (`n: 0 = 'x'`). Non-literal defaults are checked at call time.
          const dv = param.right
          const literal =
            dv?.type === 'Literal' ||
            (dv?.type === 'UnaryExpression' && dv.argument?.type === 'Literal')
          // `valueMatchesDescriptor` knows a closed set (and one inside a union, which is how
          // `'C' | 'F' | undefined` reads; #4639), and honours `nullable`, so `u: 'C' | 'F' |
          // null = null` is its own type. A set used to be special-cased here with a bare
          // `includes`, which refused that `null`.
          if (
            declared &&
            literal &&
            paramInfo.example !== undefined &&
            !valueMatchesDescriptor(paramInfo.example, declared)
          )
            throw new TJSSyntaxError(
              `The default of '${param.left.name}: ${
                typedMark.text
              } = ${preprocessedSource!.slice(
                dv.start,
                dv.end
              )}' does not satisfy its own type. Change the default, or the type.`,
              locAt(preprocessedSource!, param.start),
              originalSource
            )
          if (declared) paramInfo.type = declared
          else
            warn(
              'typed-default-unread',
              param,
              `The type of '${param.left.name}: ${typedMark.text} = …' could not be read; it is unchecked.`
            )
        } else if (
          !isRequired &&
          (paramInfo.type?.kind === 'null' ||
            paramInfo.type?.kind === 'undefined')
        ) {
          // `doc = null` (#3609, from tosijs-native): "optional, defaulting to null", the usual
          // JavaScript meaning, and what a null dictionary member already meant. It accepted
          // ONLY null, refusing ordinary callers. The colon form `doc: null` still means null.
          paramInfo.type = { kind: 'any' }
        }
        params[param.left.name] = {
          ...paramInfo,
          required: isRequired,
          ...(isRequired ? {} : { hasDefault: true }),
          ...(typedMark ? { typedDefault: true } : {}),
          default: isRequired ? null : paramInfo.example ?? paramInfo.default,
          description: tdoc.params[param.left.name],
        }
      } else if (
        param.type === 'ArrayPattern' ||
        (param.type === 'AssignmentPattern' &&
          param.left.type === 'ArrayPattern')
      ) {
        // An ARRAY pattern is one parameter too (#3497). It had no metadata entry at all, so
        // `g([a, b], k)` listed only `k` and position-based readers misaligned; a bad element
        // passed unchecked and `null` threw. Its elements carry no native examples, so the
        // type is the TS spelling's annotation (`[a, b]: [0, 0]`), else "an array".
        const index = func.params.indexOf(param)
        const pattern: any = param.type === 'ArrayPattern' ? param : param.left
        const label = patternLabel(pattern)
        const key = !params[label] ? label : `__${index}`
        const mark = preprocessedSource
          ? destructuredShapeMarker(param, preprocessedSource)
          : undefined
        const declared = mark ? annotationType(mark.text) : undefined
        if (mark && !declared)
          warn(
            'destructured-type-unread',
            param,
            `The type of the destructured parameter ${key} could not be read ('${mark.text}'); it is unchecked.`
          )
        params[key] = {
          name: key,
          type: declared ?? ({ kind: 'array' } as TypeDescriptor),
          required: param.type !== 'AssignmentPattern',
          ...(param.type === 'AssignmentPattern' ? { default: null } : {}),
        }
        destructuredAt[key] = {
          index,
          binding: `${DESTRUCTURED_ARG}${index}`,
          members: {},
          declared: !!declared,
        }
      } else if (
        param.type === 'ObjectPattern' ||
        (param.type === 'AssignmentPattern' &&
          param.left.type === 'ObjectPattern')
      ) {
        // A destructured parameter BESIDE others is ONE parameter (#3443/#3444). Its members
        // used to be flattened in among the positional params (`area3({ w, h }, k)` listed
        // `w, h, k`), so everything reading the metadata by POSITION misread it: `wrap()`
        // checked the object against `w`, and the `.d.ts` declared three parameters.
        const index = func.params.indexOf(param)
        const pattern: any = param.type === 'ObjectPattern' ? param : param.left
        const paramInfo = parseParameter(pattern, localRequired)
        const members: Record<string, ParameterDescriptor> =
          (paramInfo.type as any).destructuredParams ?? {}
        const shape: Record<string, TypeDescriptor> = {}
        for (const [k, d] of Object.entries(members))
          shape[k] = d.required
            ? d.type
            : ({
                kind: 'union',
                members: [d.type, { kind: 'undefined' }],
              } as TypeDescriptor)
        const label = patternLabel(pattern)
        const key = !params[label] ? label : `__${index}`
        const mark = preprocessedSource
          ? destructuredShapeMarker(param, preprocessedSource)
          : undefined
        const declared = mark ? annotationType(mark.text) : undefined
        if (mark && !declared)
          warn(
            'destructured-type-unread',
            param,
            `The type of the destructured parameter ${key} could not be read ('${mark.text}'); it is unchecked.`
          )
        params[key] = {
          name: key,
          type: declared ?? ({ kind: 'object', shape } as TypeDescriptor),
          required: param.type !== 'AssignmentPattern',
          ...(param.type === 'AssignmentPattern' ? { default: null } : {}),
        }
        destructuredAt[key] = {
          index,
          binding: `${DESTRUCTURED_ARG}${index}`,
          members,
          declared: !!declared,
        }
      } else if (
        param.type === 'RestElement' &&
        param.argument?.type === 'Identifier'
      ) {
        // A rest parameter, `...args: [0]`. JavaScript forbids a default on one, so the
        // parser moves the annotation into a marker inside the rest element
        // (`REST_TYPE_MARK`), with `T[]` already rewritten to `[T]`, and it is read HERE,
        // from this parameter's own node.
        //
        // It used to be searched for in the ORIGINAL source, by the parameter's NAME and up
        // to the first `)` (0.14.7 review, M5). An annotation holding a `)` was dropped, so
        // `...cbs: [(m: '') => 0]` checked nothing, and every `...args` in a file was given
        // the first `...args` annotation in it: `a(...args: [0])` made `b(...args: [''])`
        // refuse strings, and made an unannotated `...args` refuse them too.
        const restName = param.argument.name
        const mark = preprocessedSource
          ? restTypeMarker(param, preprocessedSource)
          : undefined
        const declared = mark ? annotationType(mark.text) : undefined
        // Unread, it used to become "an array" in silence. It still does, and says so. (The
        // text is as the parser left it: a function element's own parameters are rewritten
        // by then, and carry the parser's required markers, which are not shown.)
        if (mark && !declared)
          warn(
            'type-unresolved',
            param,
            `'...${restName}: ${stripParamMarkers(
              mark.text
            )}' could not be read as a type, so the rest parameter is unchecked. ` +
              `Write an example of one argument, in brackets:`,
            `  ...${restName}: [0]`
          )
        params[restName] = {
          name: restName,
          type: declared ?? { kind: 'array' },
          required: false,
          description: tdoc.params[restName],
        }
      }
    }
  }

  // The return example, read by the one example reader (src/lang/example-reader.ts) that
  // reads a Type's example, so the two positions accept the same thing (#4578). Its own
  // copy turned every `=` in the object into `:`, the `=` of `=>` included.
  let returns: TypeDescriptor | undefined
  if (returnTypeStr) {
    const example = readExample(returnTypeStr, { defaults: true })
    if (example) returns = inferTypeFromValue(example.node)
    else {
      returns = { kind: 'any' }
      warnings.push(
        unreadReturnDiagnostic(
          func.id?.name,
          returnTypeStr,
          returnSite ?? locate(func)
        )
      )
    }
  }

  // Best-effort degradation should TEACH, not just happen silently.
  //
  // TJS implements the sound parts of TypeScript and best-efforts the rest — but a
  // parameter that quietly became `any` is exactly the failure the "types survive to
  // runtime" pitch exists to prevent, and the user has no way to know it happened.
  // So say so, and point at the ladder that gets the safety back:
  //
  //   foo: number  → validates (sound TS type)
  //   foo: 3       → validates AND is a worked example
  //   foo: 3.0     → same, as a float
  //   Predicate    → arbitrary constraints, checked at runtime, composable
  //
  // Worked suggestions rather than prose is deliberate: measured, a remedy shown as
  // code repaired 80% where the same advice as prose repaired 50% and a bare
  // diagnostic 0% (ASSUMPTIONS.md A1, experiments/agent-legibility).
  // A name declared in this module, NESTED in a parameter's type: a list's items (`[Book]`) or
  // an object member (`{ top: Book }`). The top-level case below and union members (#45) were
  // promoted; these were not, so `books: [Book]` was "array of any" and accepted `[5]`
  // (#3403). Recursive, so `[{ top: Book }]` and `{ shelves: [Book] }` are reached too.
  // Promotion keeps `| null`: `Book | null` parses as `{ unresolved: 'Book', nullable: true }`,
  // and a bare declared type in its place refused the null the source admits.
  const declared = (from: any): TypeDescriptor => ({
    kind: 'declared',
    typeName: String(from.unresolved),
    ...(from.nullable ? { nullable: true } : {}),
  })
  const promoteNested = (t: any): void => {
    if (!t || typeof t !== 'object') return
    const promote = (inner: any) =>
      inner?.unresolved && declaredTypes?.has(String(inner.unresolved))
        ? declared(inner)
        : (promoteNested(inner), inner)
    if (t.kind === 'array' && t.items) t.items = promote(t.items)
    if (t.kind === 'object' && t.shape)
      for (const key of Object.keys(t.shape))
        t.shape[key] = promote(t.shape[key])
  }
  // A colon example that is a call or a member path is not evaluated, so whatever it stands
  // for is unchecked; say so rather than checking nothing in silence (#4114). Only REQUIRED
  // parameters: a default (`t = Date.now()`) is ordinary JavaScript, computed at call time.
  const unexamined = (t: any, path: string): [string, string] | null => {
    if (!t || typeof t !== 'object') return null
    if (t.unexamined) return [path, String(t.unexamined)]
    if (t.kind === 'array') return unexamined(t.items, `${path}[]`)
    if (t.kind === 'object' && t.shape)
      for (const key of Object.keys(t.shape)) {
        const hit = unexamined(t.shape[key], `${path}.${key}`)
        if (hit) return hit
      }
    if (t.kind === 'union' && Array.isArray(t.members))
      for (const m of t.members) {
        const hit = unexamined(m, path)
        if (hit) return hit
      }
    return null
  }
  for (const [name, descriptor] of Object.entries(params)) {
    const hit = descriptor.required ? unexamined(descriptor.type, name) : null
    if (hit)
      warn(
        'example-not-evaluated',
        paramNode(name),
        `In '${name}', the example '${hit[1]}' is an expression, and examples are not ` +
          `evaluated, so '${hit[0]}' is unchecked. Write the value it stands for ` +
          `(${hit[0]
            .split('.')
            .pop()}: 1.0), a type (number), or a declared Type name.`
      )
  }
  // The RETURN example too (#5933): no signature test runs for one that is not a value, and a
  // `:?` check has no type to check against. Not under `:!`, which asks for neither.
  const unexaminedReturn =
    returnSafety === 'unsafe' ? null : unexamined(returns, '')
  if (unexaminedReturn) {
    const [path, text] = unexaminedReturn
    const member = path.replace(/^\./, '')
    warnings.push({
      code: 'example-not-evaluated',
      severity: 'warning',
      ...(returnSite ?? locate(func)),
      message:
        `${namedInDiagnostic(func.id?.name)}: its return example ` +
        `'${text}' is an expression, and examples are not evaluated, so ` +
        // One such member leaves the whole example untested: the test compares all of it.
        `${
          member ? `'${member}'` : 'the result'
        } is unchecked and no signature ` +
        'test runs. Write the value it stands for, or `:!` with a type to check nothing.',
    })
  }
  for (const [name, descriptor] of Object.entries(params)) {
    promoteNested(descriptor.type)
    // `unresolved` is set only when an annotation DEGRADED; an explicit `any`
    // carries no marker, because honouring `any` isn't a degradation.
    const annotated = descriptor.type?.unresolved
    // A name declared in THIS module as `Type X {…}` is not unresolved — it is the most
    // resolved thing in the file. It used to degrade anyway, so a verified, fuel-bounded
    // predicate sat one line above a function that named it and checked nothing, while the
    // warning helpfully suggested declaring the Type the file had already declared.
    if (annotated && declaredTypes?.has(String(annotated))) {
      descriptor.type = declared(descriptor.type)
      continue
    }
    // The same promotion, for the MEMBERS of a union.
    //
    // `s: Circle | Rect` degraded to a union of two `any`s and emitted NO check and NO
    // warning: `unresolved` is set on each member, but this loop only ever read the
    // top-level annotation, so neither branch above fired. A bare `s: Circle` validated
    // correctly the whole time, which is what made it invisible — the feature looked
    // present and was absent exactly where discriminated unions need it (#45).
    //
    // Recursive because `A | B | C` nests as `union(A, union(B, C))`.
    const promoteUnion = (t: any): { ok: boolean; unresolved: string[] } => {
      if (t?.kind !== 'union' || !Array.isArray(t.members)) {
        if (t?.unresolved) {
          if (declaredTypes?.has(String(t.unresolved))) {
            return { ok: true, unresolved: [] }
          }
          return { ok: false, unresolved: [String(t.unresolved)] }
        }
        return { ok: true, unresolved: [] }
      }
      const missing: string[] = []
      t.members = t.members.map((m: any) => {
        if (m?.kind === 'union') {
          const r = promoteUnion(m)
          missing.push(...r.unresolved)
          return m
        }
        if (m?.unresolved && declaredTypes?.has(String(m.unresolved))) {
          return declared(m)
        }
        if (m?.unresolved) missing.push(String(m.unresolved))
        return m
      })
      return { ok: missing.length === 0, unresolved: missing }
    }
    if (descriptor.type?.kind === 'union') {
      const { ok, unresolved } = promoteUnion(descriptor.type)
      if (!ok) {
        warn(
          'union-member-unresolved',
          paramNode(name),
          `'${name}: ${unresolved.join(
            ' | '
          )}' — a union member could not be resolved to ` +
            `a runtime type, so the WHOLE union is unchecked (best effort). Checking only ` +
            `the members we know would reject valid values of the ones we do not. Declare ` +
            `the missing type in this module:`,
          `  Type ${
            unresolved[0].replace(/\W/g, '') || 'Thing'
          } { example: { kind: '', value: 0 } }`
        )
      }
      continue
    }
    // A name IMPORTED into this module is checked at runtime rather than degraded.
    if (annotated && importedNames?.has(String(annotated))) {
      descriptor.type = {
        kind: 'declared-import',
        typeName: String(annotated),
        ...(descriptor.type?.nullable ? { nullable: true } : {}),
      }
      continue
    }
    // A module-level `const` that may hold a runtime type (`const Shape = Union(…)`, #45): the
    // same runtime check as an import, plus a TDZ sentinel. It used to degrade with this
    // warning, so the documented discriminated union checked nothing.
    if (annotated && typeBindings?.names.has(String(annotated))) {
      typeBindings.used.add(String(annotated))
      descriptor.type = {
        kind: 'declared-binding',
        typeName: String(annotated),
        ...(descriptor.type?.nullable ? { nullable: true } : {}),
      }
      continue
    }
    if (annotated) {
      warn(
        'type-unresolved',
        paramNode(name),
        `'${name}: ${annotated}' could not be resolved to a runtime type, so it is ` +
          `unchecked (best effort). For real runtime safety give an example ` +
          `(${name}: 3), a sound type (${name}: number), or a predicate:`,
        `  Type ${
          String(annotated).replace(/\W/g, '') || 'Thing'
        } { predicate(v) { return typeof v === 'object' && v !== null } }`
      )
    }
  }

  // The RETURN annotation gets the same promotion (#3408). Only parameters were promoted, so
  // `:? Book`, `:? [Book]` and `:? { top: Book }` checked nothing and returned `5` unrefused.
  // A union with a member that cannot be resolved stays wholly unchecked, as for parameters:
  // checking only the members we know would refuse valid values of the ones we do not.
  const resolvable = (t: any): boolean =>
    !t?.unresolved ||
    !!declaredTypes?.has(String(t.unresolved)) ||
    !!importedNames?.has(String(t.unresolved)) ||
    !!typeBindings?.names.has(String(t.unresolved))
  const promoteReturn = (t: any): any => {
    if (!t || typeof t !== 'object') return t
    if (t.unresolved && declaredTypes?.has(String(t.unresolved)))
      return declared(t)
    if (t.unresolved && importedNames?.has(String(t.unresolved)))
      return {
        kind: 'declared-import',
        typeName: String(t.unresolved),
        ...(t.nullable ? { nullable: true } : {}),
      }
    if (t.unresolved && typeBindings?.names.has(String(t.unresolved))) {
      typeBindings.used.add(String(t.unresolved))
      return {
        kind: 'declared-binding',
        typeName: String(t.unresolved),
        ...(t.nullable ? { nullable: true } : {}),
      }
    }
    if (t.kind === 'union' && Array.isArray(t.members)) {
      const leaves = (u: any): any[] =>
        u?.kind === 'union' ? u.members.flatMap(leaves) : [u]
      if (leaves(t).every(resolvable)) t.members = t.members.map(promoteReturn)
      return t
    }
    promoteNested(t)
    return t
  }
  returns = promoteReturn(returns)

  // The destructured parameter's declared shape, promoted above, leaves the params: the
  // members are what a caller sees. Each member it describes takes its type from it.
  let destructuredArg: TypeDescriptor | undefined
  if (destructuredArgKey && params[destructuredArgKey]) {
    destructuredArg = params[destructuredArgKey].type
    delete params[destructuredArgKey]
    const members = destructuredArg?.kind === 'object' && destructuredArg.shape
    if (members)
      for (const key of Object.keys(params))
        if (members[key] && params[key].type?.kind === 'any')
          params[key] = { ...params[key], type: members[key] }
  }

  // Build type info object
  const types: TJSTypeInfo = {
    name: func.id?.name || 'anonymous',
    params,
    returns,
    ...(func.async ? { async: true } : {}),
    ...(func.generator ? { generator: true } : {}),
    description: tdoc.description,
    isDestructuredParam,
    destructuredShape,
    destructuredRequired,
    destructuredArg,
    destructuredOptional:
      isDestructuredParam && func.params[0]?.type === 'AssignmentPattern'
        ? true
        : undefined,
    destructuredAt: Object.keys(destructuredAt).length
      ? destructuredAt
      : undefined,
  }

  return { types, warnings }
}

/**
 * Generate inline validation code to be inserted at the start of a function body
 *
 * Implements proper monadic error handling:
 * 1. Check types with fast inline typeof checks
 * 2. On type mismatch, call __tjs.typeError() (only on error path), which returns the
 *    argument unchanged when it is ALREADY a MonadicError — propagation is decided at the
 *    failed check, so a parameter whose type admits errors receives them.
 *
 * @param funcName - Function name for error paths
 * @param types - Type information for the function
 * @param source - Source location (e.g., "src/utils.ts:42") for error reporting
 */
function generateInlineValidationCode(
  funcName: string,
  types: TJSTypeInfo,
  source?: string,
  dictDefaults = false,
  /**
   * A destructured parameter's ARGUMENT, named (#3432): its own checks (`prologue`) run first
   * and every member check carries it as `received`. See `DestructuredRelocation`.
   */
  destructured?: { arg: string; prologue: string[] },
  /** Destructured parameters beside others, by their `params` key (#3443) */
  positional?: Map<
    string,
    {
      relocation: DestructuredRelocation
      members: Record<string, ParameterDescriptor>
      declared: boolean
    }
  >
): { preamble: string; suffix: string } | null {
  const lines: string[] = []
  // Include source in path if available: "src/file.ts:42:funcName.param"
  const pathPrefix = source ? `${source}:` : ''
  const stackEntry = source ? `${source}:${funcName}` : funcName

  // Destructured params: validate each field of the input object
  if (types.isDestructuredParam && types.destructuredShape) {
    const shape = types.destructuredShape
    const requiredFields = types.destructuredRequired || new Set()
    const fieldNames = Object.keys(shape)

    // No members to check and no declared shape (`({ w: width }: { w: 0 })` has only a
    // rename, which native TJS leaves unchecked, but its argument still has a type).
    if (fieldNames.length === 0 && !types.destructuredArg) return null

    // (Error propagation is decided at a FAILED check — `typeError` returns an existing
    // MonadicError unchanged — not by a pre-check that skipped the body for any Error.)

    // The argument is checked first, then destructured (the prologue ends in the `var`).
    if (destructured) lines.push(...destructured.prologue)

    // 2. Type checks with proper error emission
    lines.push(
      ...destructuredMemberLines(
        shape,
        requiredFields,
        `${pathPrefix}${funcName}`,
        destructured?.arg
      )
    )

    if (lines.length === 0) return null

    // The frame is pushed first and popped in a `finally` that encloses the checks AND the
    // body, so every exit pops, an early type-error return included, and a failing check still
    // has its own frame on the stack. The pop used to sit after the `return`, where it never
    // ran, so `callStacks` listed frames that had already returned (2026-11-14). The preamble
    // and the body share the try block, so a preamble declaration is visible to the body.
    // (The inline stub's push is not gated on `callStacks`: see `inline-stack.test.ts`.)
    lines.unshift(`__tjs.pushStack(${inQuotes(stackEntry)}); try {`)

    return {
      preamble: lines.join('\n  '),
      suffix: '} finally { __tjs.popStack() }',
    }
  }

  // Positional params: validate each param
  const params = Object.entries(types.params)
  if (params.length === 0) return null

  // Error propagation is decided at a FAILED check: `typeError` returns a value that is
  // already a MonadicError unchanged. There used to be a pre-check here, emitted for every
  // parameter, that returned ANY `Error` before the body ran — so a function declared to
  // take an error (`e: Error`, `x: unknown`) could never receive one.

  // 2. Type checks with proper error emission
  // One uid counter shared across ALL dict-default params in this function —
  // each param's merge preamble declares `let __ddN…` at the function's top
  // level, so per-call counters would collide (two object-default params both
  // starting at __dd0 → duplicate `let`, a SyntaxError).
  const dictUid = { n: 0 }
  for (const [paramName, param] of params) {
    const path = `${pathPrefix}${funcName}.${paramName}`

    // A destructured parameter beside others: named, checked as one argument, then
    // destructured (#3443). See `DestructuredRelocation`.
    const at = positional?.get(paramName)
    if (at) {
      const base = `${pathPrefix}${funcName}`
      lines.push(
        ...at.relocation.prologue(
          base,
          destructuredArgChecks(
            at.declared ? param.type : undefined,
            base,
            at.relocation.arg
          )
        )
      )
      const members: Record<string, TypeDescriptor> = {}
      const required = new Set<string>()
      for (const [k, d] of Object.entries(at.members)) {
        members[k] = d.type
        if (d.required) required.add(k)
      }
      lines.push(
        ...destructuredMemberLines(members, required, base, at.relocation.arg)
      )
      continue
    }

    // For array params: when the ELEMENT check fails and an element is already a
    // MonadicError, that error is what propagates ("errors propagate, not accumulate").
    // It used to be a pre-check returning any error element before the element check
    // ran — so `[any]` or `[Error]` parameters could never receive one.
    // The checks read `__cv_<name>`: the parameter, or the value a tosijs proxy wraps. A
    // tosijs model hands back proxies (`calculator.x` wraps a number), and a typed function
    // must accept the model, or TJS adds the very friction it exists to remove: its check
    // said "expected integer, got object" for a perfectly good number. The BODY still
    // receives the proxy, so writing to it updates the model. Only tosijs proxies are
    // unwrapped (`__tv`), not boxed primitives: `new String('x')` is still not a string here.
    const cv = checkAlias(paramName)
    const rootExpr =
      param.type.kind === 'array'
        ? `, undefined, (Array.isArray(${cv}) ? ${cv}.find((__i) => __tjs.isMonadicError(__i)) : undefined)`
        : ''

    const typeCheck = generateTypeCheckExpr(cv, param.type)

    if (typeCheck) {
      // A declared Type reports its NAME, a union its members — see `expectedLabel`.
      const expectedType = expectedLabel(param.type)
      // A list whose ELEMENT failed says which one, and why (#3407). The whole-list
      // message ("Expected array of object …, got array of object") named neither. Only on
      // the failure path: a walk to the first bad element, then the list-level message.
      // A declared Type says WHERE it failed (#3597): `__why` explains on this path only.
      const T =
        (param.type.kind === 'declared' ||
          param.type.kind === 'declared-import' ||
          param.type.kind === 'declared-binding') &&
        param.type.typeName &&
        /^[A-Za-z_$][\w$]*$/.test(param.type.typeName)
          ? param.type.typeName
          : null
      const reason = T ? `, ${rt('__why')}(${T}, ${cv})` : ''
      const fail = `${listElementDiagnosis(
        cv,
        path,
        param.type
      )}return __tjs.typeError(${inQuotes(path)}, ${inQuotes(
        expectedType
      )}, ${cv}${reason || rootExpr});`
      if (param.required) {
        lines.push(`const ${cv} = ${rt('__tv')}(${paramName});`)
        lines.push(`if (${typeCheck}) { ${fail} }`)
        // Stage 0: colon-form object params get member-level checks (the
        // object-ness line above guards these accesses).
        lines.push(...generateMemberCheckLines(cv, path, param.type))
      } else if (
        dictDefaults &&
        !(param as any).typedDefault &&
        isDictDefaultParam(param.type, param.default)
      ) {
        // Stage 1 (TjsDictDefaults): `= {object literal}` params get
        // merge-on-partial. Replaces the shallow optional check entirely —
        // the merge validates object-ness and members itself.
        lines.push(
          ...generateDictMergeLines(
            paramName,
            path,
            param.type,
            param.default,
            dictUid
          )
        )
      } else {
        lines.push(`const ${cv} = ${rt('__tv')}(${paramName});`)
        lines.push(`if (${cv} !== undefined && ${typeCheck}) { ${fail} }`)
        // `opts: { n: 0 } = { n: 1 }` (#3596): a value PASSED must satisfy the annotation,
        // members included, as in TypeScript; only an omitted argument gets the default.
        // (Not merge-on-partial: that is the untyped `opts = { n: 1 }` spelling.)
        if ((param as any).typedDefault) {
          const members = generateMemberCheckLines(cv, path, param.type)
          if (members.length)
            lines.push(`if (${cv} !== undefined) {`, ...members, `}`)
        }
      }
    }

    // If the param is a function with declared shape (e.g. `fn = (x: 0) => 0`),
    // wrap it so its arguments and return value are validated on every call.
    // Skipped when shape is unspecified or contains non-simple kinds.
    if (param.type.kind === 'function') {
      const shapeCheck = generateFunctionShapeCheck(paramName, param.type, path)
      if (shapeCheck) {
        lines.push(shapeCheck)
        // checkFnShape returns either the function unchanged or a MonadicError.
        lines.push(
          `if (__tjs.isMonadicError(${paramName})) return ${paramName};`
        )
      }
    }
  }

  if (lines.length === 0) return null

  // Pushed first, popped in a `finally` around checks and body: every exit pops (see above).
  lines.unshift(`__tjs.pushStack(${inQuotes(stackEntry)}); try {`)

  return {
    preamble: lines.join('\n  '),
    suffix: '} finally { __tjs.popStack() }',
  }
}

/**
 * Locate a named function's signature — declaration, arrow, or function expression — and
 * return the `:` return annotation that follows its parameter list.
 *
 * This replaces two regexes that were both anchored on `function\s+NAME\s*\([^)]*\)`,
 * and so shared two defects:
 *
 *   - An ARROW never matched. `const h = (n: 0): 0 => n * 2` got no `returns` metadata,
 *     no signature test, and no `:?` return wrapper — the annotation was parsed by the
 *     preprocessor and thrown away, silently. Arrows are most of real TypeScript.
 *   - `[^)]*` cannot cross a `)`, so a default containing one (`(a = f(1)): 0`) ended the
 *     match early and the annotation was missed. It was also literal-blind.
 *
 * Scans a MASKED view so a signature quoted in a string or comment is not one, and matches
 * the parameter list by balanced parens rather than by "characters that are not `)`".
 */
/** The local binding an anonymous `export default function (…)` is given. */
const ANONYMOUS_DEFAULT = '__tjs_default'

/**
 * A function's return annotation: the example's text (`type`), its marker (`safety`), and
 * where the example begins (`at`). `unread` holds the text after the colon when there is an
 * annotation the example reader could not read, so the caller can say so at its line.
 */
interface SignatureReturn {
  type: string | null
  safety: 'safe' | 'unsafe' | undefined
  at?: number
  unread?: string
}

const NO_RETURN: SignatureReturn = { type: null, safety: undefined }

function findSignatureReturn(
  source: string,
  funcName: string
): SignatureReturn {
  const masked = maskLiterals(source)
  // The anonymous default export has no name in the source to anchor on — its binding is
  // the emitter's own — so it anchors on the declaration itself (0.14.0 final review, m-3:
  // its return type was silently dropped from `types.default` and the `.d.ts`).
  if (funcName === ANONYMOUS_DEFAULT) {
    for (const m of masked.matchAll(
      /export\s+default\s+(?:async\s+)?function\s*\*?\s*\(/g
    )) {
      const found = readSignatureAt(source, masked, m.index! + m[0].length)
      if (found.at !== undefined) return found
    }
    return NO_RETURN
  }
  // A polymorphic VARIANT, `name$N`, exists only after preprocessing renamed the N-th
  // `function name(` declaration (variants are numbered from 1 in source order). Looked up by
  // its own name it found nothing, so every variant lost its return type, and the `.d.ts`
  // overloads built from the variants returned `any` (#4123).
  const variant = /^(.+)\$(\d+)$/.exec(funcName)
  if (variant) {
    const base = variant[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const decls = [
      ...masked.matchAll(new RegExp(`function\\s+${base}\\s*\\(`, 'g')),
    ]
    const m = decls[Number(variant[2]) - 1]
    if (m) return readSignatureAt(source, masked, m.index! + m[0].length)
  }
  const escaped = funcName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // `function NAME(` or `const/let/var NAME = (` — the second covers arrows and function
  // expressions alike, since both put the parameter list right after the `=`.
  //
  // `,` joins the declarator alternatives so a NON-FIRST declarator is reachable:
  // `const a = 1, mk = (x: 0): 0 => x` bound nothing at all, because the pattern demanded
  // `const` immediately before the name.
  const anchor = new RegExp(
    `(?:function\\s+${escaped}\\s*\\(|(?:const|let|var|,)\\s*${escaped}\\s*=\\s*(?:async\\s*)?(?:function\\s*)?\\()`,
    'g'
  )
  // EVERY match is tried, not just the first.
  //
  // A single `exec` took whichever anchor appeared earliest in the file, so an unrelated
  // same-named binding in another scope stole it —
  // `function outer() { const helper = (a) => a }` before `function helper(x: 0): 0`
  // silently cost the real `helper` its `returns` metadata, its `:?` wrapper and its
  // safety marker, with `tjs check` reporting the file clean. A thief has no signature to
  // find, so trying the next candidate costs nothing and recovers the right one.
  //
  // (Anchoring on the acorn node would be more direct, but the node's offsets are relative
  // to the PREPROCESSED source while this reads `cleanSource`, and preprocessing is not
  // length-preserving.)
  for (const m of masked.matchAll(anchor)) {
    const found = readSignatureAt(source, masked, m.index! + m[0].length)
    if (found.at !== undefined) return found
  }
  return NO_RETURN
}

/** Read `): <example>` starting just past an opening paren, or report nothing. */
function readSignatureAt(
  source: string,
  masked: string,
  from: number
): SignatureReturn {
  // Balanced scan from the opening paren.
  let depth = 1
  let i = from
  while (i < masked.length && depth > 0) {
    const c = masked[i]
    if (c === '(') depth++
    else if (c === ')') depth--
    i++
  }
  if (depth !== 0) return NO_RETURN

  while (i < masked.length && /\s/.test(masked[i])) i++
  if (masked[i] !== ':') return NO_RETURN
  i++
  let safety: 'safe' | 'unsafe' | undefined
  if (masked[i] === '?') {
    safety = 'safe'
    i++
  } else if (masked[i] === '!') {
    safety = 'unsafe'
    i++
  }
  while (i < masked.length && /\s/.test(masked[i])) i++
  // The one example reader, which reads a Type's example (#4578). Its own bracket counter
  // ended at the first `{` after any content, so `{ id: '' } | { error: '' }` lost its second
  // member. A top-level `=>` ends it: this reads arrows' annotations too (`(x: 0): 0 => x`).
  const example = readExampleAt(source, i, { defaults: true, endAtArrow: true })
  if (example) return { type: example.value, safety, at: i }
  // Unreadable: the rest of its line stands for it in the warning.
  const eol = source.indexOf('\n', i)
  return {
    type: null,
    safety,
    at: i,
    unread: source
      .slice(i, eol < 0 ? source.length : eol)
      .replace(/\s*\{?\s*$/, ''),
  }
}

/** The return example written in `funcName`'s signature, or `null`. Shared with the linter. */
export function extractFunctionReturnType(
  source: string,
  funcName: string
): string | null {
  return findSignatureReturn(source, funcName).type
}

/** A function as its author knows it: an anonymous default export's binding is the emitter's. */
const namedInDiagnostic = (name: string | undefined): string =>
  name === ANONYMOUS_DEFAULT
    ? 'The default export'
    : name
    ? `'${name}'`
    : 'A function'

/** The diagnostic for a return example the reader could not read: where, and what it costs. */
function unreadReturnDiagnostic(
  name: string | undefined,
  text: string,
  at: { line?: number; column?: number }
): Diagnostic {
  const shown = text.length > 60 ? `${text.slice(0, 57)}…` : text
  return {
    code: 'return-example-unparsed',
    severity: 'warning',
    ...at,
    message:
      `${namedInDiagnostic(name)}: its return example \`${shown}\` could not ` +
      `be read as an example, so the return is unchecked.`,
    remedy:
      `A return example is a value, a type name, or a union of them, as in a Type: ` +
      `\`:! { id: '' } | null\`.`,
  }
}

/**
 * Extract return safety marker for a specific function from source
 * Returns 'safe' for :?, 'unsafe' for :!, undefined for : or no marker
 */
function extractFunctionReturnSafety(
  source: string,
  funcName: string
): 'safe' | 'unsafe' | undefined {
  return findSignatureReturn(source, funcName).safety
}

/**
 * Extract source file annotation from TJS source
 * Looks for: /★ tjs <- path/to/file.ts ★/ at the start (★ = *)
 */
function extractSourceFileAnnotation(source: string): string | undefined {
  const match = source.match(/^\/\*\s*tjs\s*<-\s*([^*]+?)\s*\*\//)
  return match ? match[1].trim() : undefined
}

/**
 * Extract line number annotation for a specific function
 * Looks for: /★ line N ★/ immediately before the function declaration
 */
function extractLineAnnotation(
  source: string,
  funcName: string
): number | undefined {
  // Match: /* line N */ followed by function declaration
  // Allow for async, whitespace variations
  const regex = new RegExp(
    `\\/\\*\\s*line\\s+(\\d+)\\s*\\*\\/\\s*(?:async\\s+)?function\\s+${funcName}\\s*\\(`,
    'm'
  )
  const match = source.match(regex)
  return match ? parseInt(match[1], 10) : undefined
}

/**
 * Transpile TJS source to JavaScript
 *
 * This function handles:
 * - Files with no functions (just statements/tests)
 * - Files with multiple functions
 * - Inline validation (no wrappers)
 * - __tjs metadata inserted immediately after each function
 */
/** Where `prelude: 'import'` output finds the shared prelude factory. */
export const PRELUDE_SPECIFIER = 'tjs-lang/prelude'

// The full-prelude switch: while set, every `needs*` flag in `transpileToJS` is on, so the
// inline runtime it builds is the one with every feature, which is what `tjs-lang/prelude`
// ships. Module state, set and cleared only by `fullPrelude()`, which is synchronous.
let FULL_PRELUDE = false
let capturedPrelude: { inline: string; exports: string[] } | null = null
let fullPreludeMemo: {
  inline: string
  exports: string[]
  hash: string
} | null = null

/**
 * The inline runtime with every feature on: its declarations, the names it hands back, and a
 * content hash identifying exactly this code. `tjs-lang/prelude` is generated from it, and
 * `prelude: 'import'` output asks the factory for this hash, so a module compiled by one copy
 * of the emitter refuses to run on a prelude from another (#3594).
 */
export function fullPrelude(): {
  inline: string
  exports: string[]
  hash: string
} {
  if (fullPreludeMemo) return fullPreludeMemo
  FULL_PRELUDE = true
  capturedPrelude = null
  try {
    transpileToJS('', { runTests: false })
  } finally {
    FULL_PRELUDE = false
  }
  const got = capturedPrelude as { inline: string; exports: string[] } | null
  if (!got)
    throw new Error('tjs internal error: the full prelude was not built')
  const text = got.inline + '\0' + got.exports.join(',')
  // FNV-1a, 32 bits twice (two offsets): an identity for code, not a security property.
  let a = 0x811c9dc5
  let b = 0x01000193 ^ 0x5bd1e995
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x01000193)
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0')
  fullPreludeMemo = { ...got, hash: hex(a) + hex(b) }
  return fullPreludeMemo
}

const preludeHash = () => fullPrelude().hash

/**
 * A Type example that names something this file never declares (#4115). The reference is
 * read when a value is CHECKED, so a misspelt `{ w: Widgit }` passed `tjs check` and accepted
 * anything, with one runtime warning as the only signal. A parameter `x: Widgit` already got a
 * transpile-time warning; this is the same for a Type example. A name bound anywhere in the
 * file (any scope, imports included) or present on the transpiling host's `globalThis` is not
 * reported, so a browser-only global may be: the message says so.
 */
function undeclaredExampleRefs(
  program: any,
  locate: (node: any) => { line?: number; column?: number } = nodeLoc
): Diagnostic[] {
  const refs = new Map<string, { label: string; node: any }>()
  const root = (n: any): any =>
    n?.type === 'MemberExpression' ? root(n.object) : n
  walk.full(program, (n: any) => {
    if (n.type !== 'CallExpression') return
    // `__tjs_rt.__k('ref', "label", () => path)`, as markExampleKinds writes it.
    const c = n.callee
    const [kind, label, thunk] = n.arguments
    if (
      c?.type === 'MemberExpression' &&
      c.object?.type === 'Identifier' &&
      c.object.name === RT_NS &&
      c.property?.name === '__k' &&
      kind?.value === 'ref' &&
      thunk?.type === 'ArrowFunctionExpression'
    ) {
      const r = root(thunk.body)
      if (r?.type === 'Identifier' && !refs.has(r.name))
        refs.set(r.name, { label: String(label?.value ?? r.name), node: r })
    }
  })
  if (!refs.size) return []
  const bound = boundNames(program)
  const out: Diagnostic[] = []
  for (const [name, { label, node }] of refs) {
    if (bound.has(name) || name in globalThis) continue
    out.push({
      code: 'example-ref-undeclared',
      severity: 'warning',
      ...locate(node),
      message:
        `A Type example names '${label}', which this file does not declare or import, so ` +
        `unless it is a global where the code runs, that member is unchecked. Declare it ` +
        `(Type ${name} = …) or import it.`,
    })
  }
  return out
}

/** A node's own 1-based line and column (in the processed source, whose lines are the user's). */
function nodeLoc(node: any): { line?: number; column?: number } {
  const start = node?.loc?.start
  return start ? { line: start.line, column: start.column + 1 } : {}
}

/**
 * Where `Type Name` / `Generic Name` is declared in the user's source. A predicate's
 * verification is reported per declaration, and the declaration is consumed by preprocessing,
 * so the AST has no node for it.
 */
function declarationLoc(
  userSource: string,
  kind: string,
  name: string
): { line?: number; column?: number } {
  const masked = maskLiterals(userSource)
  const m = new RegExp(
    `(?:^|[^\\w$.])(${kind}\\s+${name.replace(/[$]/g, '\\$')})(?![\\w$])`
  ).exec(masked)
  return m ? lineColumnAt(userSource, m.index + m[0].indexOf(m[1])) : {}
}

/** Every name bound anywhere in the file: declarations in any scope, parameters, imports. */
function boundNames(program: any): Set<string> {
  const bound = new Set<string>()
  const bind = (p: any): void => {
    if (!p) return
    if (p.type === 'Identifier') bound.add(p.name)
    else if (p.type === 'ObjectPattern')
      for (const q of p.properties)
        bind(q.type === 'RestElement' ? q.argument : q.value)
    else if (p.type === 'ArrayPattern') p.elements.forEach(bind)
    else if (p.type === 'AssignmentPattern') bind(p.left)
    else if (p.type === 'RestElement') bind(p.argument)
  }
  walk.full(program, (n: any) => {
    switch (n.type) {
      case 'VariableDeclarator':
        bind(n.id)
        break
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        if (n.id) bind(n.id)
        n.params.forEach(bind)
        break
      case 'ClassDeclaration':
      case 'ClassExpression':
        if (n.id) bind(n.id)
        break
      case 'ImportSpecifier':
      case 'ImportDefaultSpecifier':
      case 'ImportNamespaceSpecifier':
        bind(n.local)
        break
      case 'CatchClause':
        bind(n.param)
        break
    }
  })
  return bound
}

/**
 * A `Union` declaration member that names nothing (#45). The declaration form reads a bare
 * name when the union is first CHECKED, as a type member (or a value, if it turns out not to
 * be a runtime type). A name the file never declares or imports would throw a ReferenceError
 * there, which the union cannot tell from a binding still in TDZ, so it would leave itself
 * UNCHECKED. A typo must not do that silently: it is a transpile error. Unlike a Type example's
 * reference (a warning, above), a host global is not accepted by bare name; `globalThis.Name`
 * says where it comes from.
 *
 * Matches only the thunk form (`__tjs_rt.Union('…', () => [ … ])`), which only the declaration
 * transform writes; an all-literal union has no names in it.
 *
 * Returns whether the file needs the FULL inline `Union` (type members, the thunk form, the
 * discriminated form, and `__match`): it does if it has a thunk-form declaration or mentions
 * `Union` itself anywhere — a call, an alias, an argument. A file whose only unions are
 * all-literal declarations (`__tjs_rt.Union('…', [ … ])`, which names no `Union` identifier)
 * gets the small value-only stub, which is all those calls can reach.
 */
function checkUnions(program: any, source: string, filename: string): boolean {
  let bound: Set<string> | null = null
  let full = false
  walk.full(program, (n: any) => {
    if (n.type === 'Identifier' && n.name === 'Union') full = true
    if (n.type !== 'CallExpression') return
    const c = n.callee
    const thunk = n.arguments[1]
    if (
      c?.type !== 'MemberExpression' ||
      c.object?.type !== 'Identifier' ||
      c.object.name !== RT_NS ||
      c.property?.name !== 'Union' ||
      thunk?.type !== 'ArrowFunctionExpression' ||
      thunk.body?.type !== 'ArrayExpression'
    )
      return
    full = true
    for (const m of thunk.body.elements) {
      if (m?.type !== 'Identifier') continue
      if (m.name === 'undefined' || m.name === 'NaN' || m.name === 'Infinity')
        continue
      bound ??= boundNames(program)
      if (bound.has(m.name)) continue
      throw new TJSSyntaxError(
        `Union member '${m.name}' is not declared or imported in this file. A Union ` +
          `member is a literal value ('a', 1, true, null) or the name of a Type: declare ` +
          `it (Type ${m.name} { example: … }) or import it. For a global, write ` +
          `globalThis.${m.name}.`,
        // The declaration's LINE: the transform writes it as one line, so a column in the
        // emitted text would point at nothing the author wrote.
        { line: m.loc?.start?.line ?? 1, column: 0 },
        source,
        filename
      )
    }
  })
  return full
}

/** The import graph of emitted `code`, for its tests: imported `.tjs` compiles with tests off. */
function testImportGraph(
  code: string,
  filename: string,
  moduleLoader: unknown,
  resolvedImports: Record<string, string> = {}
) {
  return collectTestImports(code, {
    importer: filename,
    loader: moduleLoader,
    compile: (importedSource, compileOptions) =>
      transpileToJS(importedSource, { ...compileOptions, runTests: false })
        .code,
    skip: new Set(Object.keys(resolvedImports)),
  })
}

/**
 * The imports a module's tests need, evaluated and bound, for a runner other than the build-time
 * one: the CLI's asynchronous run (a `test` block that awaits) uses it (#4583). `code` is
 * `tjs()`'s output; pass the same `filename` and `moduleLoader`. Pass the code to run through
 * `rewrite` (so each reference to an import reads its current value, the 0.14.1 review's M2)
 * and run it with `context` as the `__tjs_ti` parameter; `explain` adds, to an "X is not
 * defined" error, which import X came from and why it was not loaded. Null when the module
 * imports nothing.
 *
 * When `tjs()` evaluated these imports for its own run and that run never started (its code
 * did not compile: an `await`), they are handed over instead of evaluated again, so an imported
 * module's top-level code runs once per file, not twice. Once only, and only for the same
 * `code`, `filename` and `moduleLoader`.
 */
export function prepareTestImports(
  code: string,
  options: { filename?: string; moduleLoader?: unknown }
): PreparedTestImports | null {
  const filename = options.filename ?? '<source>'
  const loader = options.moduleLoader
  const left = isObject(loader) ? unusedTestImports.get(loader) : undefined
  if (left) {
    unusedTestImports.delete(loader as object)
    if (left.code === code && left.filename === filename) return left.prepared
  }
  const graph = testImportGraph(code, filename, loader)
  return graph ? bindTestImports(graph) : null
}

/**
 * Imports `tjs()` evaluated for a test run that never started, by the loader it was given, for
 * `prepareTestImports`. Weak, so a loader nobody asks about takes its entry with it.
 */
const unusedTestImports = new WeakMap<
  object,
  { code: string; filename: string; prepared: PreparedTestImports }
>()
const isObject = (v: unknown): v is object =>
  (typeof v === 'object' && v !== null) || typeof v === 'function'

export function transpileToJS(
  source: string,
  options: TJSTranspileOptions = {}
): TJSTranspileResult {
  const {
    filename = '<source>',
    runTests = true,
    debug = false,
    resolvedImports = {},
  } = options
  // Every warning, structured: code, severity, the user's line and column (#4585). `warnings`
  // on the result is these as plain strings.
  const diagnostics: Diagnostic[] = []

  // Blank TJS doc comments BEFORE anything else reads the source.
  //
  // `preprocess` does this too, but it runs later — and `extractTests` below is earlier, so a
  // `test '…' { … }` written INSIDE a doc comment was extracted and run. A doc comment exists
  // to quote syntax, so it is the one place in a file most likely to contain the constructs
  // every scanner is hunting for; blanking it at the first point any pass touches the source
  // is what makes the other ~30 passes structurally unable to see into it.
  //
  // FIRST means first (0.14.7 review, M4). The line-comment strip below ran above this until
  // then, on the raw text, where a doc comment's prose is code to the lexer: one apostrophe in
  // it opened a string that ran to the next apostrophe in the file, so in
  // `const url = 'https://x'` further down the `//` was outside every string and the rest of
  // that line, closing quote included, was blanked ("Unterminated string constant"). A URL on
  // the doc comment's own last line blanked its `#/` the same way.
  //
  // A blanked span holds no `/#`, so `preprocess` blanking again finds nothing left of it.
  // `dialect: 'js'` keeps plain-JS semantics, and in plain JS `/#…#/` is a regex. Blanking it
  // there would make legal JavaScript illegal — the subset invariant this syntax was
  // designed around (PRINCIPLES.md invariant 1).
  if (options.dialect !== 'js') source = blankDocComments(source)
  // Compiled again, it would declare its runtime twice, which was reported as a fault of the compiler's
  // own, or be refused for what the compiler wrote in it (#4623).
  if (isCompiledOutput(source))
    throw new TJSSyntaxError(
      'this is JavaScript that tjs has already compiled: use it as it is, or compile the source it came from',
      { line: 1, column: 0 },
      source,
      filename
    )

  // Strip single-line comments early — apostrophes in comments (e.g. "don't")
  // confuse brace matching in test extraction and other transforms
  source = stripLineComments(source)

  // Extract source file annotation if present (from TS transpilation)
  const sourceFileAnnotation = extractSourceFileAnnotation(source)
  const effectiveFilename = sourceFileAnnotation || filename

  // Extract test/mock blocks before parsing (they're not valid JS)
  const { code: cleanSource, tests, mocks } = extractTests(source)

  // Parse the cleaned source (handles TJS syntax like x: 'type' and : ReturnType)
  const {
    ast: program,
    originalSource,
    processedSource,
    requiredParams,
    unsafeFunctions,
  } = parse(cleanSource, {
    filename,
    colonShorthand: true,
    dialect: options.dialect,
    moduleLoader: options.moduleLoader,
    // The tests were extracted above and run by this function's own runner, with the module in
    // scope. The parser's run would repeat each embedded `/*test*/` block in an empty scope, its
    // result unread: once here and once in `preprocess` below (#4719).
    dangerouslySkipTests: true,
  })

  // Find ALL functions in the program
  const functions = findAllFunctions(program)

  // Preprocess source (handles TJS syntax transformations)
  // Pass through the moduleLoader so Phase 3 cross-file wasm composition
  // sees imported `wasm function` declarations.
  const preprocessed = preprocess(cleanSource, {
    dialect: options.dialect,
    moduleLoader: options.moduleLoader,
    filename,
    dangerouslySkipTests: true,
  })

  // Mode violations that are FLAGGED rather than rejected (unsafe `new Function`, the
  // numeric Date statics). They reach the caller as warnings so tooling and the converter
  // can surface them at the site — "turn all doubt into guidance".
  diagnostics.push(...preprocessed.modeDiagnostics)
  // Where the user wrote an AST node, found by aligning the two texts (as the linter does),
  // built only when a warning needs it. A node with no counterpart (generated code) keeps its
  // own position: passes keep lines (#4564), so that is the line of the construct that
  // generated it. Inside a construct preprocessing CONSUMES (a Type's example), only the
  // alignment knows the line.
  let alignment: SourceAlignment | undefined
  const locate = (node: any): { line?: number; column?: number } => {
    const own = nodeLoc(node)
    if (own.line === undefined || typeof node?.start !== 'number') return own
    alignment ??= alignSources(originalSource, processedSource)
    const at = alignment.userOffset(node.start, node.end)
    return at === undefined ? own : lineColumnAt(originalSource, at)
  }
  diagnostics.push(...undeclaredExampleRefs(program, locate))
  const unionFull = checkUnions(program, originalSource ?? source, filename)

  // Mirror unverifiable Type/Generic predicates into `warnings` (they still
  // compile — as plain functions — but aren't fuel-bounded / safe on untrusted
  // data). The full per-predicate status is returned as `predicates`. Under the
  // explicit `TjsStrict` opt-in these escalate to a transpile error (the subset
  // invariant: warn by default, error only when the author asked for strict).
  const unverified = preprocessed.predicates.filter((p) => !p.verified)
  const predicateMsg = (p: PredicateVerification) =>
    `${p.kind} '${
      p.name
    }': predicate is not verifiable, compiled as a plain function (not fuel-bounded, not safe on untrusted data)${
      p.reason ? ` — ${p.reason.replace(/\s+/g, ' ').trim()}` : ''
    }`
  if (unverified.length && preprocessed.tjsModes.tjsStrict) {
    throw new Error(
      `TjsStrict: ${
        unverified.length
      } predicate(s) could not be verified:\n${unverified
        .map(
          (p) =>
            `  ${predicateMsg(p)}${
              p.remedy ? `\n    ${p.remedy.replace(/\n/g, '\n    ')}` : ''
            }`
        )
        .join('\n')}`
    )
  }
  for (const p of unverified)
    diagnostics.push({
      code: 'predicate-unverified',
      severity: 'warning',
      ...declarationLoc(originalSource, p.kind, p.name),
      message: predicateMsg(p),
      ...(p.remedy ? { remedy: p.remedy } : {}),
    })
  const predicateReport = preprocessed.predicates.length
    ? preprocessed.predicates
    : undefined
  const typeExamples = preprocessed.typeExamples.size
    ? Object.fromEntries(preprocessed.typeExamples)
    : undefined

  // Apply the same source-level equality transforms to extracted test/mock
  // bodies so they observe the module's TJS semantics (e.g. structural ==).
  // Test bodies are extracted as raw text before parse(), so they would
  // otherwise run with native JS == coercion regardless of TjsEquals mode.
  // `==` and truthiness are rewritten from the AST, in one pass (bool-coercion.ts).
  const expressionRewrites: RewriteOptions = {
    bool: preprocessed.tjsModes.tjsStandard,
    equality: preprocessed.tjsModes.tjsEquals
      ? { eq: rt('Eq'), notEq: rt('NotEq') }
      : undefined,
  }
  for (const t of tests) {
    t.body = transformIsOperators(t.body)
    if (preprocessed.tjsModes.tjsEquals) t.body = transformTypeofKeyword(t.body)
    if (preprocessed.tjsModes.tjsEquals || preprocessed.tjsModes.tjsStandard) {
      t.body = rewriteBoolCoercionInSource(t.body, expressionRewrites)
    }
  }
  for (const m of mocks) {
    m.body = transformIsOperators(m.body)
    if (preprocessed.tjsModes.tjsEquals) m.body = transformTypeofKeyword(m.body)
    if (preprocessed.tjsModes.tjsEquals || preprocessed.tjsModes.tjsStandard) {
      m.body = rewriteBoolCoercionInSource(m.body, expressionRewrites)
    }
  }
  // Extension calls too (`'x'.shout()` → the local extension), HERE rather than in
  // `runAllTests`, so the runner this function RETURNS has them as well.
  if (preprocessed.extensions.size > 0) {
    for (const t of tests) {
      t.body = transformExtensionCalls(t.body, preprocessed.extensions)
      t.extensionsRewritten = true
    }
    for (const m of mocks)
      m.body = transformExtensionCalls(m.body, preprocessed.extensions)
  }
  // The returned `testRunner` is built from the REWRITTEN bodies. It used to be the one
  // `extractTests` built from raw text, so a caller running it (tosijs-ui's live examples)
  // ran tests with plain-JS semantics and reported passing tests as failing.
  //
  // It also carries the signature examples (#3375): the build checks them in runAllTests, but
  // a host running this runner on a live page never did. Only for native TJS, where a return
  // annotation is a worked example.
  // ONE condition for the build and the runner (#3412): they disagreed under
  // `dialect: 'js'`, where the build failed the transpile on a return example and the runner
  // never ran it. A return annotation is a worked example only in native TJS.
  const runSignatureExamples = !!preprocessed.tjsModes.tjsDate
  const runnerSigInfos = runSignatureExamples
    ? extractSignatureTestInfos(source)
    : []
  const testRunner = generateTestRunner(
    tests,
    mocks,
    signatureRunnerCases(runnerSigInfos)
  )

  /**
   * Bindings imported into this module, taken from the AST rather than a scanner.
   *
   * `ImportDeclaration.specifiers[].local.name` covers default, named and namespace imports
   * exactly, so a `from './x'` inside a string or comment cannot be mistaken for one — the
   * repo's dominant defect class simply has no foothold here.
   */
  const importedNames = new Set<string>()
  for (const node of (program as unknown as { body: unknown[] }).body) {
    const n = node as {
      type?: string
      specifiers?: Array<{ local?: { name?: string } }>
    }
    if (n.type !== 'ImportDeclaration') continue
    for (const spec of n.specifiers ?? []) {
      if (spec.local?.name) importedNames.add(spec.local.name)
    }
  }

  /**
   * Module-level `const X = …` whose initialiser can produce a runtime type: a call
   * (`Union('kind', {…})`, `Nullable(TEmail)`, `Box(0)`), an `await`, a name or a member path; and
   * every name a `const { X } = …` binds, which is what a page makes of an import: its types were
   * named in a warning nobody saw, and checked nothing (#4124). A member the source shows is
   * looked at as if it were declared by itself: `const { size } = { size: 10 }`. An
   * annotation naming one is checked at runtime with the binding's own `.check`, and left
   * unchecked if it turns out not to be a runtime type (`declared-binding`, #45). A literal,
   * object, array or function initialiser cannot be a runtime type, so it still warns.
   */
  const typeBindings = { names: new Set<string>(), used: new Set<string>() }
  for (const node of (program as any).body) {
    const decl =
      node.type === 'VariableDeclaration'
        ? node
        : node.type === 'ExportNamedDeclaration' &&
          node.declaration?.type === 'VariableDeclaration'
        ? node.declaration
        : null
    if (decl?.kind !== 'const') continue
    for (const { id, init } of decl.declarations) {
      for (const name of typeNames(id, init, new Set()))
        if (!preprocessed.declaredTypes?.has(name) && !importedNames.has(name))
          typeBindings.names.add(name)
    }
  }

  // Build types map for all functions
  const allTypes: Record<string, TJSTypeInfo> = {}

  // Collect insertions: { position, text } to be applied in reverse order
  const insertions: { position: number; text: string }[] = []
  // Collect deletions for | union suffixes in param defaults
  // e.g. `x = false | undefined` -> `x = false` (the `| undefined` is type-only)
  const deletions: { start: number; end: number }[] = []
  const relocations: DestructuredRelocation[] = []
  let relocationSeq = 0

  const maskedSource = maskLiterals(preprocessed.source)

  // Process each function
  for (const func of functions) {
    // An anonymous `export default function (…)` has no `id`, and every name-based site
    // below fell back to the literal `anonymous` — so the metadata came out as
    // `anonymous.__tjs = {…}`, a ReferenceError the moment the module evaluated. 105 of
    // zod's suites failed to load on it (every zod locale ends this way).
    //
    // Give it a local binding: `export default function __tjs_default(…)` exports the same
    // hoisted, LIVE function the anonymous form does, and lets the metadata and the `:?`
    // wrapper attach. Its `.name` is set back to `'default'`, which is what JavaScript gives
    // an anonymous default export.
    const anonymousDefault = !func.id && func.type === 'FunctionDeclaration'
    if (anonymousDefault) {
      insertions.push({
        // On the MASKED view: `export default function /* ( */ (a)` would otherwise put the
        // name inside the comment, and the module would fail to load.
        position: maskedSource.indexOf('(', func.start),
        text: ` ${ANONYMOUS_DEFAULT}`,
      })
      ;(func as any).id = { type: 'Identifier', name: ANONYMOUS_DEFAULT }
    }
    const funcName = func.id?.name || 'anonymous'
    const boundName = ((func as any).__binding as string) ?? funcName

    // Extract return type for this specific function from original source. A polymorphic
    // DISPATCHER has none of its own: looked up by name it took the FIRST variant's, so
    // `f(s: 'a'):? 'A'` beside `f(n: 2):? 4` checked `f(2)` against a string and refused it.
    // Each variant carries and checks its own (#4123).
    const isDispatcher = preprocessed.polymorphicNames.has(funcName)
    const signatureReturn = isDispatcher
      ? NO_RETURN
      : findSignatureReturn(cleanSource, funcName)
    const returnTypeStr = signatureReturn.type
    // Where the return example is, in the user's source: `cleanSource` keeps its lines and
    // columns (#4564), and converted TypeScript names its own line (`/* line N */`).
    const returnSite =
      signatureReturn.at === undefined
        ? undefined
        : ((at) => {
            const annotated = extractLineAnnotation(source, funcName)
            return annotated ? { line: annotated, column: 1 } : at
          })(lineColumnAt(cleanSource, signatureReturn.at))
    if (signatureReturn.unread !== undefined)
      diagnostics.push(
        unreadReturnDiagnostic(funcName, signatureReturn.unread, returnSite!)
      )

    // Extract default values from return type (e.g. { value: 0, error = '' })
    let returnDefaults: Record<string, unknown> | undefined
    const returnExample = returnTypeStr
      ? readExample(returnTypeStr, { defaults: true })
      : null
    if (returnExample?.defaults.length) {
      try {
        const parsed = __lit(returnExample.js)
        const defaults: Record<string, unknown> = {}
        for (const key of returnExample.defaults)
          if (key in parsed) defaults[key] = parsed[key]
        if (Object.keys(defaults).length > 0) returnDefaults = defaults
      } catch {
        // A default that is not a literal is not a default the runtime can merge.
      }
    }

    // Determine safety options
    // Module-level "safety none" makes ALL functions unsafe (no validation)
    // `unsafeFunctions` is keyed by NAME, and only the `function` branch of the param
    // transform records it — an arrow has no name at that stage, so `(! a: 0)` was
    // dropped. That was harmless while arrows went unvalidated and became a real bug the
    // moment they didn't: the marker asks for NO checks and got them anyway.
    //
    // The transform already leaves `/* unsafe */` in the parameter list, so read that
    // rather than thread binding names back through the parser — it is the same fact,
    // recorded where both sides can see it.
    //
    // Scanned over `maskLiteralsKeepComments`, NOT raw text. A plain `.includes` here read
    // the marker out of a STRING, so `function h(n: 0, s = '/* unsafe */')` emitted no
    // validation at all for `n`, while the same function without the literal validates.
    // Identical for a template default, and for a nested arrow's default — where it
    // disarmed the OUTER function. This is the literal-blindness class in the one place
    // where getting it wrong turns checks OFF rather than merely garbling output.
    //
    // `maskLiterals` would be wrong here, and wrong in a way that looks right: it blanks
    // comments too, so it erases the very marker being searched for and nothing is ever
    // unsafe. This view blanks literals and KEEPS comments, which is exactly the question
    // being asked — is there a real `/* unsafe */` comment in this parameter list?
    const paramsSrc =
      func.params.length && func.body
        ? maskLiteralsKeepComments(preprocessed.source).slice(
            func.start,
            (func.body as any).start
          )
        : ''
    const isUnsafe =
      preprocessed.moduleSafety === 'none' ||
      unsafeFunctions.has(funcName) ||
      paramsSrc.includes('/* unsafe */')

    // Extract type info for this function
    const { types, warnings: funcWarnings } = extractFunctionTypeInfo(
      func,
      originalSource,
      requiredParams,
      returnTypeStr,
      cleanSource,
      preprocessed.declaredTypes,
      preprocessed.requiredValueOffsets,
      importedNames,
      preprocessed.source,
      typeBindings,
      locate,
      returnSite,
      signatureReturn.safety
    )
    // The shape marker is not code: it leaves the output whether or not checks are emitted.
    // (Inside a defaulted parameter it falls within the span a relocation replaces, and
    // `relocateDestructured` drops it there.)
    for (const param of func.params ?? []) {
      const shapeMark =
        destructuredShapeMarker(param, preprocessed.source) ??
        typedDefaultMarker(param, preprocessed.source)
      if (shapeMark)
        deletions.push({ start: shapeMark.start, end: shapeMark.end })
    }
    // An unsafe (`!`) function asks for NO checks, so "this parameter could not be resolved
    // and is unchecked" tells its author nothing: every WASM example declares
    // `(! arr: Float32Array, …)` and printed it. A checked function keeps the warning.
    diagnostics.push(
      ...(isUnsafe
        ? funcWarnings.filter(
            (w) =>
              w.code !== 'type-unresolved' &&
              w.code !== 'union-member-unresolved'
          )
        : funcWarnings)
    )
    // Keyed by the name a consumer imports: an anonymous default export is `default`, not
    // the internal binding the emitter gave it.
    allTypes[anonymousDefault ? 'default' : funcName] = types
    // What a consumer and an error message call it: the binding is internal.
    const displayName = anonymousDefault ? 'default' : funcName
    if (anonymousDefault) (types as any).name = displayName

    // Cross-reference inference: when a parameter default is a bare
    // identifier referring to a previously-declared TJS function, use that
    // function's signature as the parameter's type. So
    //
    //   function strLength(s: ''): 0 { ... }
    //   function map(arr: [''], counter = strLength) { ... }
    //
    // makes `counter`'s type `(s: string) => integer` (instead of `any`),
    // which means the checkFnShape pass-time check fires when a wrong-
    // shape callback is passed at the call site.
    for (const param of func.params) {
      if (
        param.type === 'AssignmentPattern' &&
        param.left.type === 'Identifier' &&
        param.right.type === 'Identifier'
      ) {
        const localName = param.left.name
        const refName = (param.right as any).name as string
        const refInfo = allTypes[refName]
        if (refInfo && types.params[localName]) {
          const fnParams = Object.entries(refInfo.params).map(([n, p]) => ({
            name: n,
            type: p.type,
          }))
          const fnReturns =
            (refInfo as any).returns ?? ({ kind: 'any' } as TypeDescriptor)
          types.params[localName].type = {
            kind: 'function',
            params: fnParams,
            returns: fnReturns,
          }
        }
      }
    }

    // Clean up param defaults in the emitted JS.
    // After colon→equals transform, `x: false | undefined` becomes
    // `x = false | undefined` in the parsed source.
    // - For required params (`:` syntax), strip the entire `= value` — there's
    //   no JS default for required params, the value is a type annotation only.
    // - For union defaults, strip just the `| suffix` to avoid bitwise OR.
    for (const param of func.params) {
      // Members of a DESTRUCTURED param get the same rule, and used not to: this loop only
      // ever walked top-level params, and `{a: 2, b: 3}` is one ObjectPattern — so every
      // member kept its `= value` and `:` (required) was unenforceable. `f({a: 2})` with a
      // required `b` returned 5 instead of a MonadicError, because `b` had silently
      // defaulted to its own example. The example is a TYPE and a worked value; it is not a
      // default, and conflating the two makes "required" mean nothing in the one parameter
      // shape people actually destructure.
      if (param.type === 'ObjectPattern') {
        for (const prop of (param as any).properties ?? []) {
          if (prop.type !== 'Property') continue
          const key = prop.key?.name ?? prop.key?.value
          if (!key) continue
          if (prop.value?.type !== 'AssignmentPattern') continue
          // Positional, not a module-wide key: `function a({x: 2})` used to delete the
          // default out of `function b({x = 2})` — same name, same literal, same key.
          if (!preprocessed.requiredValueOffsets.has(prop.value.right.end))
            continue
          // `{ b = 3 }` where b was written `b: 3` → emit `{ b }` and let the generated
          // `typeof b !== …` check fire on absence, which it already does correctly.
          deletions.push({
            start: prop.value.left.end,
            end: prop.value.right.end,
          })
        }
        continue
      }

      if (param.type === 'AssignmentPattern') {
        const paramName =
          (param as any).left?.name || (param as any).left?.value
        const paramInfo = paramName ? types.params[paramName] : null

        if (paramInfo?.required && paramInfo.default === null) {
          // Required param — strip entire `= value` from JS output
          deletions.push({
            start: (param as any).left.end,
            end: (param as any).right.end,
          })
        } else {
          const right = (param as any).right
          // Optional param with union — strip just the `| suffix`
          if (
            right.type === 'BinaryExpression' &&
            right.operator === '|' &&
            !preprocessed.typeNameValueOffsets.has(right.end)
          ) {
            // A genuine DEFAULT whose type is a union: `f(x = false | undefined)`. Keep the
            // default, shed the type suffix -> `f(x = false)`.
            deletions.push({ start: right.left.end, end: right.end })
          } else if (
            right.type === 'BinaryExpression' &&
            right.operator === '|'
          ) {
            // Delete the WHOLE annotation, not just the `| undefined` suffix. `x: T |
            // undefined` is a type that spells "or absent"; leaving `x = T` behind turns the
            // type into a DEFAULT, which is a different function.
            //
            // This only showed up once the parameter stopped being recorded as required —
            // before that the required branch above stripped the whole default and hid it.
            // Two mechanisms produced the right output for one shape, so fixing the metadata
            // uncovered the second.
            //
            // Gated on the OFFSET, because two shapes look identical in the AST and mean
            // opposite things:
            //
            //     f(x: false | undefined)   annotation -> f(x)          no default
            //     f(x = false | undefined)  DEFAULT    -> f(x = false)  keeps it
            //
            // Only the parser knows which was written, and it says so by recording the
            // annotation's end offset. Deleting on the AST shape alone destroyed explicit
            // defaults whose type happened to be a union.
            deletions.push({ start: (param as any).left.end, end: right.end })
          } else if (
            right.type === 'Identifier' &&
            preprocessed.typeNameValueOffsets.has(right.end)
          ) {
            // Optional param annotated with a bare TYPE NAME: `n?: number`.
            //
            // The colon shorthand rewrites that to `n = number`, which is right when the
            // annotation is an example (`n?: 0` → `n = 0`) and a DANGLING IDENTIFIER when
            // it is a type — so `g()` threw `number is not defined` at call time. Emitted
            // JavaScript that throws on the happy path, from the single most common shape
            // a TypeScript author pastes.
            //
            // The annotation cannot be dropped earlier: that same string feeds the acorn
            // parse, and inference reads the identifier to learn the type, so stripping it
            // in the parser would silently degrade the param to `any`. Deleting it HERE
            // keeps the type and emits the correct JS — `function g(n)`, whose parameter
            // is genuinely optional, which is exactly what `n?: number` means.
            //
            // Driven by the parser's `typeNameOptionals` set, NOT by inspecting the
            // identifier: `n?: MyThing` and `x = someVar` produce byte-identical AST, and
            // only the parser knows which was an annotation. Testing the name instead
            // deleted genuine JS defaults that happened to reference a variable.
            //
            // The generated check already handles it: `n !== undefined && typeof n !== …`.
            deletions.push({ start: (param as any).left.end, end: right.end })
          }
        }
      }
    }

    const isSafe = preprocessed.safeFunctions.has(funcName)
    // Extract return safety per-function from original source
    // `safety all` checks every result that has an example to be checked by, as `:?` does; `:!` still says
    // not to. It was read and did nothing (#3833).
    const returnSafety = isDispatcher
      ? undefined
      : extractFunctionReturnSafety(cleanSource, funcName) ??
        (preprocessed.moduleSafety === 'all' && returnTypeStr
          ? 'safe'
          : undefined)

    // Get source location - prefer line annotation from TS transpilation
    const annotatedLine = extractLineAnnotation(source, funcName)
    const funcLoc = {
      file: effectiveFilename,
      line: annotatedLine ?? func.loc?.start.line ?? 0,
      column: func.loc?.start.column ?? 0,
    }

    const safetyOptions = {
      unsafe: isUnsafe,
      safe: isSafe,
      returnSafety,
    }

    // Check if this is a polymorphic dispatcher
    const isPolymorphicDispatcher = preprocessed.polymorphicNames.has(funcName)

    // Generate __tjs metadata (to insert after function)
    let typeMetadata: string
    if (isPolymorphicDispatcher) {
      // Build composite metadata referencing variants
      const variantNames: string[] = []
      for (const f of functions) {
        const fn = f.id?.name || ''
        if (fn.startsWith(funcName + '$')) variantNames.push(fn)
      }
      const metadata: any = {
        polymorphic: true,
        variants: variantNames,
      }
      if (funcLoc) {
        metadata.source = `${funcLoc.file}:${funcLoc.line}`
      }
      typeMetadata = `${funcName}.__tjs = ${JSON.stringify(metadata, null, 2)}`
    } else {
      typeMetadata = generateTypeMetadata(boundName, types, safetyOptions, {
        debug,
        source: funcLoc,
        returnDefaults,
      })
    }

    // `:?` return validation, if asked for. Emitted in the SAME insertion as the
    // metadata and before it, because both land at `func.end` and the wrapper rebinds
    // the name — metadata assigned first would attach `__tjs` to the function the
    // wrapper then replaces, silently losing every type descriptor on the file.
    const returnWrapper =
      !isUnsafe && returnSafety === 'safe'
        ? generateReturnValidationWrapper(
            boundName,
            types,
            `${funcLoc.file}:${funcLoc.line}`,
            Boolean((func as any).async),
            Object.keys(returnDefaults ?? {})
          )
        : null

    // The wrapper rebinds the name, so a `const`-declared arrow has to become `let`.
    //
    // `NAME = function (...__a) {…}` is fine for a function DECLARATION (mutable binding)
    // and a TypeError for a `const`. Until arrow return annotations were read, this path
    // could not be reached by an arrow at all, so it crashed the moment it began working —
    // "Attempted to assign to readonly property". Widening the keyword is confined to
    // arrows that actually get a return wrapper, and only in the EMITTED JavaScript: TJS
    // immutability is a compile-time property (`const!`), enforced before this point.
    if (returnWrapper && (func as any).__declKind === 'const') {
      const at = (func as any).__declStart as number
      if (
        typeof at === 'number' &&
        preprocessed.source.startsWith('const', at)
      ) {
        deletions.push({ start: at, end: at + 'const'.length })
        insertions.push({ position: at, text: 'let' })
      }
    }

    // Queue insertion of __tjs after function closing brace — or, for a named arrow,
    // after the `const` statement that binds it (see `__metaEnd`).
    //
    // The RETURN WRAPPER goes to the top of the module for a hoisted `function`
    // declaration, and stays put for a `const` arrow.
    //
    // It reassigns the binding (`name = function (...) { … }`), and that ran only when
    // control reached the closing brace — while the declaration itself is hoisted. So a
    // call ABOVE the declaration got the raw function and no return validation at all:
    //
    //     const early = bad()                       // 'BAD'          — unvalidated
    //     function bad():? 0 { return 'BAD' }
    //     const late  = bad()                       // MonadicError   — validated
    //
    // Same function, same argument, opposite answers, decided by call position. Moving the
    // wrapper up works because every piece it emits is hoisted or captures a hoisted
    // binding. An arrow's `const` is NOT hoisted (it would be a TDZ error), so that case
    // keeps the old position — and an arrow cannot be called above its own declaration
    // anyway, so it never had the hole.
    //
    // Gated on what ACTUALLY hoists — a real `function` declaration — not on "is not
    // `const`". `!== 'const'` is true for `let`, so `let f = (x: 0):? 0 => x` had its
    // wrapper inserted at position 0, emitting `const _tjsret_f = f` above `let f = …`:
    // `ReferenceError: Cannot access 'f' before initialization` at module load, on legal
    // TJS, with an error naming nothing near the cause. A hoisted declaration is the only
    // binding that can be captured before its own text; every declarator form must keep
    // the wrapper after it.
    const wrapperHoists = !!returnWrapper && func.type === 'FunctionDeclaration'
    if (anonymousDefault)
      typeMetadata += `\nObject.defineProperty(${funcName}, 'name', { value: 'default' })`
    const metaAt = (func as any).__metaEnd ?? func.end
    // What follows may be a line that would CONTINUE this one: `;(a || b)()` after an arrow has its
    // `;` taken as the arrow's own, and the `(` then called the metadata (#4711).
    CONTINUES.lastIndex = metaAt
    const end = CONTINUES.test(maskedSource) ? ';' : ''
    insertions.push({
      position: metaAt,
      text:
        returnWrapper && !wrapperHoists
          ? `\n${returnWrapper}\n${typeMetadata}${end}`
          : `\n${typeMetadata}${end}`,
    })
    if (wrapperHoists) {
      insertions.push({ position: 0, text: `${returnWrapper}\n` })
    }

    // Generate inline validation (to insert at start of function body)
    // Skip for unsafe functions and polymorphic dispatchers (they handle routing)
    if (!isUnsafe && !isPolymorphicDispatcher) {
      const sourceStr = `${funcLoc.file}:${funcLoc.line}`
      // A destructured parameter gets a NAME, so it can be checked as the argument it is
      // (#3432). See `DestructuredRelocation`.
      const relocation =
        types.isDestructuredParam && types.destructuredShape
          ? destructuredRelocation(
              func.params.length === 1 ? func.params[0] : undefined,
              DESTRUCTURED_ARG,
              relocationSeq++
            )
          : undefined
      const positional = new Map<
        string,
        {
          relocation: DestructuredRelocation
          members: Record<string, ParameterDescriptor>
          declared: boolean
        }
      >()
      for (const [key, at] of Object.entries(types.destructuredAt ?? {})) {
        const r = destructuredRelocation(
          func.params[at.index],
          at.binding,
          relocationSeq++
        )
        if (r)
          positional.set(key, {
            relocation: r,
            members: at.members,
            declared: at.declared,
          })
      }
      const validation = generateInlineValidationCode(
        displayName,
        types,
        sourceStr,
        preprocessed.tjsModes.tjsDictDefaults,
        relocation && {
          arg: DESTRUCTURED_ARG,
          prologue: relocation.prologue(
            `${sourceStr}:${displayName}`,
            destructuredArgChecks(
              types.destructuredArg,
              `${sourceStr}:${displayName}`
            )
          ),
        },
        positional
      )
      if (validation && relocation) relocations.push(relocation)
      if (validation)
        for (const p of positional.values()) relocations.push(p.relocation)
      if (validation && func.body && func.body.start !== undefined)
        insertValidation(func, validation)
    }
  }

  // Hoisted sentinels for every type declared in this module.
  //
  // A `Type`/`Enum`/`Union`/`Generic` emits as `const X = …`, which is in TDZ until the
  // declaration runs. The parameter guard needs to ask "has this been initialised yet"
  // WITHOUT touching the binding, because `typeof X` on a `const` in TDZ throws the exact
  // ReferenceError the guard exists to avoid — a legal JS ordering (calling a function
  // declared above a type it names, during module evaluation) crashed at module load.
  //
  // `var` hoists and initialises to `undefined`, so the sentinel is readable from scope
  // entry and the guard short-circuits. Emitted immediately AFTER the declaration, so it
  // only becomes true once the type really exists.
  const insertSentinels = (names: Iterable<string>): void => {
    for (const typeName of names) {
      for (const node of program.body as any[]) {
        const decl =
          node.type === 'VariableDeclaration'
            ? node
            : node.type === 'ExportNamedDeclaration' &&
              node.declaration?.type === 'VariableDeclaration'
            ? node.declaration
            : null
        if (!decl) continue
        if (
          !decl.declarations.some((d: any) =>
            patternNames(d.id, new Set()).has(typeName)
          )
        )
          continue
        insertions.push({
          position: node.end,
          text: `\nvar ${sentinelName(typeName)} = true;`,
        })
        break
      }
    }
  }
  insertSentinels(preprocessed.declaredTypes ?? [])

  // Class METHOD parameters get the same treatment, and used not to.
  //
  // `findAllFunctions` collects declarations, exports and named arrows — never methods —
  // so the loop above never saw a single one. `class C { m(value?: string) {} }` shipped
  // as `m(value = string)`: a dangling reference that throws `string is not defined` at
  // call time, on the happy path, from the most common shape a TypeScript author pastes.
  // No collision required, unlike the name-keyed side channel this sits beside; the
  // deletion simply never ran.
  //
  // Deliberately narrow: this strips annotations that would otherwise be RUNTIME ERRORS.
  // Giving methods full metadata and validation is a larger change (they have no entry in
  // `allTypes`, and `wrapClass` is the mechanism for that) and is filed, not smuggled in
  // here as a blocker fix.
  const stripMethodAnnotations = (params: any[] | undefined): void => {
    for (const param of params ?? []) {
      if (param?.type !== 'AssignmentPattern') continue
      const name = param.left?.name
      const right = param.right
      if (!name || !right || typeof right.start !== 'number') continue
      // `x: 0`             — required, so the example is a type and never a default.
      // `x: T | undefined`  — optional, and the whole annotation is a dangling expression.
      //
      // Keyed on the recorded OFFSET alone, with no test of the node's SHAPE. The shape test
      // was `right.type === 'Identifier'`, which covered a bare `T` and silently skipped
      // `T | undefined` — a BinaryExpression — so a method parameter kept it as a runtime
      // default and `string` was evaluated as a value:
      //
      //     assert(value, message = string | undefined)   ->  ReferenceError: string is not defined
      //
      // That is superstruct's `Struct.assert`, and it is why `string().assert(42)` threw the
      // wrong error entirely. The offset is the only reliable signal anyway: `f(x = a | b)`
      // is a genuine default and `f(x: a | b)` is an annotation, and they are the same AST.
      // Only the parser knows which was written, and it says so by recording the offset.
      if (
        !preprocessed.requiredValueOffsets.has(right.end) &&
        !preprocessed.typeNameValueOffsets.has(right.end)
      )
        continue
      const from = param.left.end
      // A function the passes above already processed has its OWN deletion here: the whole
      // annotation (it starts where this one would) or only a union suffix (it ends where
      // this one would). Leave that one alone.
      if (
        deletions.some(
          (d) =>
            d.start < right.end &&
            from < d.end &&
            (d.start <= from || right.end <= d.end)
        )
      )
        continue
      // Any other deletion in the span belongs to a function INSIDE the example:
      // `cb: (x: 0) => 0` holds an arrow with an annotation of its own, deleted when that
      // arrow was visited. It used to count as "already processed", so the outer annotation
      // stayed, as a run-time default: `m()` received the example arrow, and a required
      // parameter passed its own check when nothing was passed. This deletion contains
      // those, so they go (two deletions may not overlap).
      for (let k = deletions.length - 1; k >= 0; k--)
        if (from <= deletions[k].start && deletions[k].end <= right.end)
          deletions.splice(k, 1)
      deletions.push({ start: from, end: right.end })
    }
  }
  // `||` in a parameter annotation's type positions is a compile error naming `|` (#3148).
  // Annotation parameters are the ones `preprocess` recorded an offset for; a real default
  // (`x = a || b`) has none and stays JavaScript.
  walk.simple(program as any, {
    AssignmentPattern(node: any) {
      const right = node.right
      if (
        !right ||
        !(
          preprocessed.requiredValueOffsets.has(right.end) ||
          preprocessed.typeNameValueOffsets.has(right.end)
        )
      )
        return
      const hit = orInType(right)
      if (!hit) return
      // Located by the node, not by searching for its text: the first textual match could be
      // a string earlier in the file. `preprocess` keeps lines, so the line is the author's.
      const text = preprocessed.source.slice(right.start, right.end)
      throw new TJSSyntaxError(
        orInTypeMessage(text),
        locAt(preprocessed.source, right.start),
        source,
        filename
      )
    },
  })

  // A class calling ITSELF from its own body (#3608): `static of(v) { return Box(v) }`.
  // TJS makes a class callable by rebinding its OUTER name to a Proxy; inside the body the
  // name is the class's own immutable binding, the raw class, so the call threw "Cannot call
  // a class constructor without new" (and `new Box` is refused in TJS source). The wrapper
  // records itself on the raw class as `__tjs_callable`, and the call goes through it, so an
  // overloaded constructor still dispatches. Not when a parameter shadows the name, and only
  // where the wrapper exists (native TJS).
  // Which classes the wrapper made callable: read from the wrapper's own statements in the
  // AST (`Object.defineProperty(Name, '__tjs_callable', …)`), never from source text, which a
  // string can spell (rc.10 review: literal blindness).
  const callableClasses = new Set<string>()
  for (const st of (program as any).body ?? []) {
    const e = st.type === 'ExpressionStatement' ? st.expression : null
    if (
      e?.type === 'CallExpression' &&
      e.callee?.type === 'MemberExpression' &&
      e.callee.object?.name === 'Object' &&
      e.callee.property?.name === 'defineProperty' &&
      e.arguments[0]?.type === 'Identifier' &&
      e.arguments[1]?.value === '__tjs_callable'
    )
      callableClasses.add(e.arguments[0].name)
  }
  if (callableClasses.size > 0)
    walk.ancestor(program as any, {
      CallExpression(node: any, _state: unknown, ancestors: any[]) {
        const callee = node.callee
        if (callee?.type !== 'Identifier' || node.optional) return
        const name = callee.name
        if (!callableClasses.has(name)) return
        // Walk out from the call. Any scope on the way that binds `name` shadows the class
        // (rc.10 review: a local `const Box`, a destructured or default param, `catch (Box)`,
        // an inner `function Box` all called `Box.__tjs_callable`, which the local lacks).
        let inBody = false
        // A static field initializer or static block runs WHILE the class is defined, before
        // the wrapper records `__tjs_callable` (#3841: graduating `static zero = new Money(0)`
        // threw). There the call falls back to constructing directly.
        let inStaticInit = false
        for (let i = ancestors.length - 2; i >= 0; i--) {
          const a = ancestors[i]
          if (
            !inBody &&
            ((a.type === 'PropertyDefinition' && a.static) ||
              a.type === 'StaticBlock')
          )
            inStaticInit = true
          if (a.type === 'ClassBody') inBody = true
          if (
            (a.type === 'ClassDeclaration' || a.type === 'ClassExpression') &&
            a.id?.name === name
          ) {
            if (!inBody) return
            if (inStaticInit) {
              // Its OWN: a subclass inherits its parent's, and built the parent (#3992).
              insertions.push({
                position: callee.start,
                text: `(Object.hasOwn(${name}, '__tjs_callable') ? `,
              })
              insertions.push({
                position: callee.end,
                text: `.__tjs_callable : ((...__a) => new ${name}(...__a)))`,
              })
            } else
              insertions.push({ position: callee.end, text: '.__tjs_callable' })
            return
          }
          if (scopeBinds(a, name)) return
        }
      },
    })

  // Class METHODS validate their parameters, the constructor included (#3598, from
  // tosijs-native). They were only stripped of annotations (below), so `class Box {
  // constructor(v: 0) }` built a Box from `Box('s')` and `box.set('x')` was accepted, where the
  // same signature on a function returns a MonadicError. The same preamble a function gets:
  // a constructor that RETURNS an object makes it the result of `new`, so `new Box('s')` is
  // the error; in a derived class the preamble returns only on failure, before `super()`,
  // which JavaScript allows. Getters take no parameters. SETTERS are left alone too: their
  // return value is discarded, so a refusal would silently DROP the assignment, which is
  // worse than accepting it.
  /**
   * The parameter preamble a function gets (checks, dictionary-default merge), for a method:
   * class methods since #3598, object-literal methods since 2026-11-14.
   */
  /**
   * Put a function's validation preamble (and suffix) into its body. Shared by declared
   * functions and object-literal methods and properties, so a concise arrow property
   * (`m: (o = { a: 1 }) => o`) grows a body the same way a `const` arrow does (#4119).
   */
  function insertValidation(
    func: any,
    validation: { preamble: string; suffix?: string }
  ): void {
    if ((func as any).__exprBody || func.body.type !== 'BlockStatement') {
      // A concise arrow body has no braces to insert into, so grow one:
      //   (n: 0) => n   ->   (n: 0) => { <checks> return n }
      //
      // Anchored on the ARROW, not on `func.body`. A parenthesised concise body puts
      // the `(` OUTSIDE the body node's span, so inserting at `body.start` dropped the
      // opening brace inside the parens and the result parsed as an object literal:
      //
      //   (a, b) => ({ a, b })
      //   -> (a, b) => ({ __tjs.pushStack(…); … return { a, b } })   // PARSE ERROR
      //
      // `(x, y) => ({ x, y })` is one of the most ordinary shapes in JavaScript, and
      // it needs no annotation to break — plain JS in a `.tjs` file emitted output
      // that would not parse, which is a PRINCIPLES.md "TJS ⊇ JS" subset violation.
      // `tjs check` reported the file clean; only `tjs run` failed.
      //
      // Inserting just past the `=>` puts the brace outside any parens, so they nest
      // instead of colliding, and the expression is still preserved verbatim —
      // evaluation order and `this` binding are untouched.
      const arrowAt = preprocessed.source.lastIndexOf('=>', func.body.start)
      const openAt = arrowAt === -1 ? func.body.start : arrowAt + 2
      if (validation.suffix) {
        // The preamble opens a `try` and the suffix is its `finally` (the pop), so the
        // expression is returned INSIDE the try and the pop still runs after it.
        insertions.push({
          position: openAt,
          text: ` {\n  ${validation.preamble}\n  return (`,
        })
        insertions.push({
          position: func.end,
          text: `);\n  ${validation.suffix}\n}`,
        })
      } else {
        insertions.push({
          position: openAt,
          text: ` {\n  ${validation.preamble}\n  return (`,
        })
        insertions.push({ position: func.end, text: `)\n}` })
      }
    } else if (validation.suffix && func.body.end - 1 === func.body.start + 1) {
      // An EMPTY body, `{}`: the preamble and the suffix land on one offset, and same-offset
      // insertions apply last-pushed-first (`applyEdits`), so as two insertions the
      // `} finally {` came out BEFORE the `try {` it closes — a module that did not parse,
      // from `function greet(name: 'Alice') {}`. One insertion, in order.
      insertions.push({
        position: func.body.start + 1,
        text: `\n  ${validation.preamble}\n\n  ${validation.suffix}\n`,
      })
    } else {
      // Insert preamble right after the opening brace
      insertions.push({
        position: func.body.start + 1,
        text: `\n  ${validation.preamble}\n`,
      })
      if (validation.suffix) {
        insertions.push({
          position: func.body.end - 1,
          text: `\n  ${validation.suffix}\n`,
        })
      }
    }
  }

  const validateMethodParams = (fn: any, displayName: string): void => {
    const { types } = extractFunctionTypeInfo(
      fn,
      originalSource,
      requiredParams,
      null,
      cleanSource,
      preprocessed.declaredTypes,
      preprocessed.requiredValueOffsets,
      importedNames,
      preprocessed.source,
      typeBindings
    )
    const relocation =
      types.isDestructuredParam && types.destructuredShape
        ? destructuredRelocation(
            fn.params.length === 1 ? fn.params[0] : undefined,
            DESTRUCTURED_ARG,
            relocationSeq++
          )
        : undefined
    const positional = new Map<
      string,
      {
        relocation: DestructuredRelocation
        members: Record<string, ParameterDescriptor>
        declared: boolean
      }
    >()
    for (const [k, at] of Object.entries(types.destructuredAt ?? {})) {
      const r = destructuredRelocation(
        fn.params[at.index],
        at.binding,
        relocationSeq++
      )
      if (r)
        positional.set(k, {
          relocation: r,
          members: at.members,
          declared: at.declared,
        })
    }
    const sourceStr = `${effectiveFilename}:${fn.loc?.start.line ?? 0}`
    const validation = generateInlineValidationCode(
      displayName,
      types,
      sourceStr,
      preprocessed.tjsModes.tjsDictDefaults,
      relocation && {
        arg: DESTRUCTURED_ARG,
        prologue: relocation.prologue(
          `${sourceStr}:${displayName}`,
          destructuredArgChecks(
            types.destructuredArg,
            `${sourceStr}:${displayName}`
          )
        ),
      },
      positional
    )
    if (!validation) return
    if (relocation) relocations.push(relocation)
    for (const q of positional.values()) relocations.push(q.relocation)
    insertValidation(fn, validation)
  }

  walk.ancestor(program as any, {
    MethodDefinition(node: any, _state: unknown, ancestors: any[]) {
      const fn = node.value
      if (
        !fn?.body ||
        node.kind === 'get' ||
        node.kind === 'set' ||
        !fn.params?.length
      )
        return
      if (preprocessed.moduleSafety === 'none') return
      const paramsSrc = maskLiteralsKeepComments(preprocessed.source).slice(
        fn.start,
        fn.body.start
      )
      if (paramsSrc.includes('/* unsafe */')) return
      const cls = [...ancestors]
        .reverse()
        .find(
          (a: any) =>
            a.type === 'ClassDeclaration' || a.type === 'ClassExpression'
        )
      const key =
        node.key?.type === 'Identifier'
          ? node.key.name
          : node.key?.type === 'PrivateIdentifier'
          ? `#${node.key.name}`
          : 'method'
      const className = cls?.id?.name ?? 'class'
      // A polymorphic class's constructor 2..N is a private static method the parser wrote;
      // its errors name it `Class$ctor$N`, as they did when it was a function of that name.
      const variant =
        node.static && node.key?.type === 'PrivateIdentifier'
          ? POLY_CTOR_METHOD.exec(node.key.name)
          : null
      const displayName = variant
        ? polyCtorDisplayName(className, Number(variant[1]))
        : `${className}.${key}`
      validateMethodParams(fn, displayName)
    },
    // Object-literal methods get the same preamble (Tonio 2026-11-14: dictionary defaults apply
    // to them as to declarations and class methods; before, `{ m(o = { a: 1, b: 2 }) {} }`
    // received `{ a: 5 }` unmerged and its parameters were not checked at all). Method
    // shorthand and block-bodied function values; getters and setters are skipped, as for
    // classes, and so are expression-bodied arrows (no body to put a preamble in).
    Property(node: any, _state: unknown, ancestors: any[]) {
      if (node.kind !== 'init' || node.computed) return
      const fn = node.value
      if (
        !(
          fn?.type === 'FunctionExpression' ||
          fn?.type === 'ArrowFunctionExpression'
        ) ||
        !fn.params?.length
      )
        return
      // A function in a REQUIRED parameter's example (`b: { call: (m: '') => null }`) is part
      // of a type, not code that runs: the example leaves the output, so a preamble put in it
      // overlapped that deletion and the emitter refused the file (#4586).
      if (
        ancestors.some(
          (a: any) =>
            a.type === 'AssignmentPattern' &&
            a.right &&
            a.right.start <= node.start &&
            node.end <= a.right.end &&
            preprocessed.requiredValueOffsets.has(a.right.end)
        )
      )
        return
      if (preprocessed.moduleSafety === 'none') return
      const paramsSrc = maskLiteralsKeepComments(preprocessed.source).slice(
        fn.start,
        fn.body.start
      )
      if (paramsSrc.includes('/* unsafe */')) return
      const owner = [...ancestors]
        .reverse()
        .find((a: any) => a.type === 'VariableDeclarator')
      const key =
        node.key?.type === 'Identifier'
          ? node.key.name
          : typeof node.key?.value === 'string'
          ? node.key.value
          : 'method'
      const ownerName =
        owner?.id?.type === 'Identifier' ? owner.id.name : 'object'
      validateMethodParams(fn, `${ownerName}.${key}`)
    },
  })

  // The same sentinels for a `const` an annotation named (`declared-binding`, #45). Only
  // those: every `const x = f()` in a file could be one, and none of the rest needs it.
  // Here, after every function and method has been read, so `used` is complete.
  insertSentinels(typeBindings.used)

  walk.simple(program as any, {
    MethodDefinition(node: any) {
      stripMethodAnnotations(node.value?.params)
    },
    // Every other function EXPRESSION, wherever it sits: an operand, an argument, an array
    // element, a property, a returned arrow (#3147). `findAllFunctions` sees only named
    // ones, so these kept `(x = '' | null)`: an annotation turned into a default that
    // evaluates to 0. Same narrow treatment as methods: strip it, no validation yet.
    ArrowFunctionExpression(node: any) {
      stripMethodAnnotations(node.params)
    },
    FunctionExpression(node: any) {
      stripMethodAnnotations(node.params)
    },
    // And a function DECLARATION inside another function. It was left out, so
    // `function inner(a: 7)` kept `a = 7` as a run-time default: `inner()` was 7 where the
    // same arrow gave undefined, and a required parameter was silently optional. (A
    // top-level declaration has its own deletion already and is left alone.)
    FunctionDeclaration(node: any) {
      stripMethodAnnotations(node.params)
    },
    PropertyDefinition(node: any) {
      const v = node.value
      if (
        v?.type === 'ArrowFunctionExpression' ||
        v?.type === 'FunctionExpression'
      ) {
        stripMethodAnnotations(v.params)
      }
    },
  })

  // A rest parameter's type marker (`REST_TYPE_MARK`) is not code, and it leaves the output
  // of EVERY function: a callback, a nested function, a method, an unsafe one, whether or not
  // the function is checked. One walk over the whole program rather than a deletion beside
  // each reader, so a function no pass above visits cannot keep its marker. Before the
  // boolean rewrite below, which takes the deletions inside the expressions it rewrites.
  //
  // Not a marker already inside a span being deleted: a function in a required parameter's
  // EXAMPLE (`cb: (...xs: [0]) => 0`) leaves the output with the example, and a second edit
  // inside that span is an overlap `applyEdits` refuses (as a preamble there was, #4586).
  // Every deletion that can hold one is pushed above; a destructured parameter being
  // relocated drops the edits inside it (`relocateDestructured`).
  walk.simple(program as any, {
    Function(node: any) {
      for (const param of node.params ?? []) {
        const mark = restTypeMarker(param, preprocessed.source)
        if (
          mark &&
          !deletions.some((d) => d.start <= mark.start && mark.end <= d.end)
        )
          deletions.push({ start: mark.start, end: mark.end })
      }
    },
  })

  // Boolean coercion rewrite (TjsStandard). Rewrites every truthiness
  // context (`if`, `while`, `for`, `do/while`, `!`, `&&`, `||`, `?:`,
  // and `Boolean(x)` calls) to call `__tjs.toBool` so boxed primitives
  // unwrap before coercion. See src/lang/bool-coercion.ts.
  if (preprocessed.tjsModes.tjsStandard || preprocessed.tjsModes.tjsEquals) {
    /**
     * A span already claimed as a TYPE ANNOTATION is not an expression, so no expression
     * rewrite may touch it.
     *
     * `function f(code = '' || null)` is a parameter whose default is `''` and whose type is
     * `string | null`. The union suffix is stripped by the deletions above — but acorn sees a
     * `LogicalExpression`, so `bool-coercion` also rewrites it as a logical OR. Two passes,
     * one span, incompatible readings.
     *
     * That conflict is not new; it was invisible. The old two-phase application deleted both
     * spans against shifting offsets and emitted whatever fell out, and the only reason it
     * was never noticed is that the result happened to stay syntactically valid.
     * `applyEdits` reports it instead, which is how it surfaced.
     */
    const claimed = deletions.map((d) => ({ ...d }))

    // The rewriter applies an annotation deletion INSIDE a node it rewrites (and leaves a
    // node alone when the deletion is its own operator text), so a patch that contains a
    // deletion absorbs it: the deletion is dropped here, not the patch. Dropping the patch
    // instead used to lose every nested rewrite with it, including `==` → `Eq`
    // (0.14.0-rc.5 review m-1). A patch that only PARTLY overlaps a deletion is still
    // dropped: the rewriter cannot express it.
    const rawPatches = rewriteBoolCoercion(program, preprocessed.source, {
      ...expressionRewrites,
      deletions: claimed,
    })
    const inside = (
      d: { start: number; end: number },
      p: { start: number; end: number }
    ) => p.start <= d.start && d.end <= p.end
    const boolPatches = rawPatches.filter(
      (p) =>
        !claimed.some(
          (d) => p.start < d.end && d.start < p.end && !inside(d, p)
        )
    )
    for (let k = deletions.length - 1; k >= 0; k--)
      if (boolPatches.some((p) => inside(deletions[k], p)))
        deletions.splice(k, 1)
    for (const p of boolPatches) {
      deletions.push({ start: p.start, end: p.end })
      insertions.push({ position: p.start, text: p.newText })
    }

    // `switch` KEEPS C SEMANTICS, deliberately. #43 fixed it in place; then the probe
    // measured the result and found the fix was worse than the defect for a reader: shown
    // the identical program as `.js` a model traced it 5/5, shown it as `.tjs` it applied C
    // fallthrough 5/5 CONFIDENTLY. The extension carries nothing, so the only signal is the
    // shape — and the shape was still C's.
    //
    // The fix therefore moved to a construct that LOOKS different, `given` (lowered in
    // `given-transform.ts`), which measures with zero wrong answers. `switch` is left exactly
    // as JavaScript defines it, so nothing silently changes meaning, and instead gets a
    // warning pointing at the replacement. See `docs/case-study-switch.md`.
    if (preprocessed.tjsModes.tjsStandard)
      for (const w of switchAdvice(program, preprocessed.source)) {
        diagnostics.push({
          code: 'switch-advisory',
          severity: 'warning',
          ...locate(w.node),
          message: w.message,
          remedy: w.remedy,
        })
      }
  }

  // Deletions and insertions are ONE ordered edit list, applied left to right.
  //
  // They used to be two phases — delete every span, then insert every fragment with each
  // position adjusted by the deletions before it. That arithmetic cannot express an
  // insertion sitting exactly ON a deleted span's END, which is indistinguishable from one
  // inside it: the full span length is subtracted and the text lands BEFORE the region it
  // was meant to follow. Silently. See `source-edits.ts` for the case that shipped.
  //
  // `applyEdits` has no offsets to adjust, and throws on a genuine overlap rather than
  // emitting something.
  let code = applyEdits(
    preprocessed.source,
    relocateDestructured(preprocessed.source, relocations, [
      // A deletion is a replacement with no text; an insertion is a zero-width one. The
      // long-standing "delete a span and insert at its start" idiom still means replace,
      // because the sort puts the zero-width edit first.
      ...deletions.map((d) => ({ start: d.start, end: d.end, text: '' })),
      ...insertions.map((i) => ({
        start: i.position,
        end: i.position,
        text: i.text,
      })),
    ])
  )

  // The dispatchers rewritten `extend` calls name (#3823), appended after the author's
  // functions were processed, so they are not taken for the author's own.
  if (preprocessed.extensions.size > 0)
    code += extensionDispatchers(
      [code, ...tests.map((t) => t.body), ...mocks.map((m) => m.body)],
      preprocessed.extensions
    )

  // Add __tjs reference for monadic error handling and structural equality
  // The equality, TypeOf and bool helpers are also needed by REWRITTEN test and mock bodies,
  // which run beside the module (the `testRunner` this returns) and fall back to its inline
  // runtime when none is installed: a module that never uses `==` itself omitted `Eq`, and
  // its tests failed with "__tjs_rt.Eq is not a function".
  const helperUse = [
    code,
    ...tests.map((t) => t.body),
    ...mocks.map((m) => m.body),
  ].join('\n')
  // The module parsed once, on demand: by ambientReferences when a candidate appears, and
  // for the alias gate below. `code` is not reassigned between here and there.
  let userNamesMemo: ReturnType<typeof collectNames> | undefined
  const userNames = () =>
    userNamesMemo === undefined
      ? (userNamesMemo = collectNames(code))
      : userNamesMemo
  // Each TJS ambient name the author REFERENCES, called or not (0.14.3 review, M1). The
  // `needs*` tests below look for a call (`Is(`), which is how the emitter's own output uses
  // a helper; `xs.map(TypeOf)`, `const eq = Is` and `{ [tjsEquals](o) {…} }` got no
  // definition while `tjs check` accepted them (TJS_AMBIENT_NAMES is one list for both).
  const ambient = ambientReferences(code, userNames, [
    ...tests.map((t) => t.body),
    ...mocks.map((m) => m.body),
  ])
  // Use createRuntime() for isolated state per-module
  const needsTypeError = FULL_PRELUDE || code.includes('__tjs.typeError(')
  const needsStack = FULL_PRELUDE || code.includes('__tjs.pushStack(')
  const needsIsNot =
    FULL_PRELUDE || helperUse.includes('IsNot(') || ambient.has('IsNot')
  // `IsNot` is implemented AS `!Is(a,b)`, so it needs `Is` emitted — and `'IsNot('` does
  // not contain `'Is('`, so the substring test missed it. An emitted module using `IsNot`
  // without also using `Is` threw `ReferenceError: Is is not defined` on first call, in
  // both Node and Bun. `NotEq` escaped the same fate only by luck: `'NotEq('` DOES contain
  // `'Eq('`.
  //
  // Set before the `__ub` gate below, which is keyed on `needsIs` — otherwise `Is` gets
  // emitted referencing an undefined `__ub` and the crash just moves.
  // `tjsEquals`, the equality hook's key, is defined beside `Is` and exported with it.
  const needsIs =
    FULL_PRELUDE ||
    helperUse.includes('Is(') ||
    needsIsNot ||
    ambient.has('Is') ||
    ambient.has('tjsEquals')
  const needsEq = FULL_PRELUDE || helperUse.includes('Eq(') || ambient.has('Eq')
  const needsNotEq =
    FULL_PRELUDE || helperUse.includes('NotEq(') || ambient.has('NotEq')
  // Legacy equality bridges — emitted only when the author reached for one, which is the
  // point: they are deliberate, greppable escapes back to JavaScript's semantics.
  const legacy = (name: string) =>
    FULL_PRELUDE || code.includes(name + '(') || ambient.has(name)
  const needsLegacyEquals = legacy('DangerousLegacyEquals')
  const needsLegacyNot = legacy('DangerousLegacyNot')
  const needsLegacyExactly = legacy('LegacyExactly')
  const needsLegacyNotExactly = legacy('LegacyNotExactly')
  const needsLegacyDefault = legacy('LegacyDefault')
  const needsLegacyDate = legacy('LegacyDate')
  // JavaScript's own `typeof` (null is 'object'), written out: what conversion emits where a
  // converted file relies on it, so graduation does not change its meaning (#2040's class).
  const needsLegacyTypeOf = legacy('LegacyTypeOf')
  const needsTypeOf =
    FULL_PRELUDE || helperUse.includes('TypeOf(') || ambient.has('TypeOf')
  // A `set` marker checks membership with `__oneOf` — the language's `==`, exactly as a
  // literal-union parameter does.
  const needsOneOf =
    FULL_PRELUDE ||
    code.includes('__oneOf(') ||
    code.includes(`${RT_NS}.__k('set'`) ||
    // Enum and Union test membership with it, so they agree with a literal-union parameter
    // about a boxed value (`Object('n')`): parameters unwrapped it, these did not (2026-11-14).
    /\b(?:Enum|Union)\(/.test(code) ||
    ambient.has('Enum') ||
    ambient.has('Union')
  // Type system constructors (from Type/Generic/FunctionPredicate/Enum/Union declarations)
  const needsType = FULL_PRELUDE || /\bType\(/.test(code) || ambient.has('Type')
  const needsGeneric =
    FULL_PRELUDE || /\bGeneric\(/.test(code) || ambient.has('Generic')
  const needsFunctionPredicate =
    FULL_PRELUDE ||
    /\bFunctionPredicate\(/.test(code) ||
    ambient.has('FunctionPredicate')
  const needsEnum = FULL_PRELUDE || /\bEnum\(/.test(code) || ambient.has('Enum')
  const needsUnion =
    FULL_PRELUDE || /\bUnion\(/.test(code) || ambient.has('Union')
  /** The whole `Union` (types, thunks, discriminated) and the `__match` it uses — see checkUnions. */
  const needsUnionFull = needsUnion && (FULL_PRELUDE || unionFull)
  // Example-kind markers (`markExampleKinds`): what a Type example means where its runtime
  // value cannot say it — `0.0`, `+0`, `a | b`, `string`, a forward reference. Only files
  // that contain one pay for the helpers, and only they get the unwrapping `Type` and the
  // optional-key `__match` — every other file's output is unchanged.
  const needsKind = FULL_PRELUDE || code.includes(`${RT_NS}.__k(`)
  // The recursive-Type SOLVER is needed only where an example can recurse, and recursion is
  // reachable only through a NAMED reference (a `ref` marker): an example without one is a
  // finite tree. Gating the solver on markers in general inlined ~6 KB into every file with a
  // TS `number` field — 4.4x a two-field interface (0.14.0 final review, M-3).
  const needsSolver =
    FULL_PRELUDE || (needsKind && code.includes(`${RT_NS}.__k('ref'`))
  // Resolving a reference in `.default` (#4097) has the same condition: only an example that
  // names a Type needs the lazy default and its cycle rule.
  const needsRefDefaults = needsSolver
  // `.toJSONSchema()` / `.strip()` on a runtime type — only inline the
  // example→schema helper for files that call them, or that EXPORT a type: an exported Type
  // is asked for its schema by the module that imports it, and without the helper that was
  // `toJSONSchema is not a function` (#4119).
  const needsExampleSchema =
    FULL_PRELUDE ||
    /\.(toJSONSchema|strip)\(/.test(code) ||
    (/\bexport\b/.test(code) && /\b__tjs_rt\.(?:Type|Enum|Union)\(/.test(code))
  const needsBang = FULL_PRELUDE || code.includes('__tjs.bang(')
  // checkFnShape and bang both build MonadicErrors, so they pull in the core too
  const needsMonadicCore =
    FULL_PRELUDE ||
    needsTypeError ||
    code.includes('__tjs.checkFnShape(') ||
    code.includes('__tjs.bang(') ||
    // `MonadicError` and `isMonadicError` are public names in a .tjs file (Tonio 2026-11-14),
    // so they exist wherever they are written, not only beside a checked function. A mention
    // in a string or comment also includes them: harmless, a few hundred bytes.
    /\b(?:is)?MonadicError\b/.test(helperUse)
  /**
   * A value-context `&&`/`||` lowers to `__tjs_lt(a)?(b):__tjs_lv` (bool-coercion.ts), whose
   * helper is emitted per module, after `__tjs`, because it calls THIS module's `toBool`.
   */
  const needsLogicalAssign = helperUse.includes(`${LOGICAL_REF_TEST}(`)
  const needsLogical =
    needsLogicalAssign || helperUse.includes(`${LOGICAL_TEST}(`)
  const needsToBool =
    FULL_PRELUDE || helperUse.includes('__tjs.toBool(') || needsLogical
  /** `switch` in native .tjs keys its discriminant — see swKey / switch-transform.ts. */
  const needsSwKey = FULL_PRELUDE || code.includes('__tjs.swKey(')
  /** `Exactly(…)` used as a value — a nested discriminant inside a Type example (#45). */
  const needsExactly =
    FULL_PRELUDE || /\bExactly\s*\(/.test(code) || ambient.has('Exactly')
  /** `wasmBuffer` named outside a file whose wasm installs it: see WASM_BUFFER_STANDIN. */
  const needsWasmBuffer = ambient.has('wasmBuffer')
  /**
   * Whether this file emits the `__ac` projection table and its `__proj` reader.
   *
   * Every comparator consumes projections, so the table is emitted whenever any of them is
   * — including in files with no `extend` at all, where `__ac` is simply empty. That keeps
   * `==`, `Is` and `if (x)` reading ONE table rather than disagreeing about a value.
   */
  const needsProjection =
    FULL_PRELUDE ||
    needsEq ||
    needsIs ||
    needsOneOf ||
    needsToBool ||
    needsSwKey
  const needsCheckFnShape = FULL_PRELUDE || code.includes('__tjs.checkFnShape(')
  /** The dictionary-default merge's checks on an argument's keys (INLINE_DICT). */
  const needsDict = FULL_PRELUDE || code.includes(`${RT_NS}.__badKey(`)
  /** Parameter checks read through `__tv`, so a tosijs proxy is checked as its value. */
  // ... and every type predicate (`__pred`) checks through it too, so `Point.check(model)`
  // agrees with a `Point` parameter given the same model.
  const needsWhy = FULL_PRELUDE || code.includes(`${RT_NS}.__why(`)
  const needsTv =
    FULL_PRELUDE ||
    code.includes(`${RT_NS}.__tv(`) ||
    needsType ||
    needsGeneric ||
    needsEnum ||
    needsUnion ||
    needsExactly ||
    needsFunctionPredicate

  const needsRuntime =
    // Every named escape, each on its own. Only `LegacyDate` was listed, so a file whose one
    // runtime use was `DangerousLegacyEquals(…)` (exactly what a converted file with `==` in it
    // is) got no definition and threw a ReferenceError. `runtime-helpers-alone.test.ts` runs
    // each escape alone, in both dialects, so the next omission fails by name.
    needsLegacyEquals ||
    needsLegacyNot ||
    needsLegacyExactly ||
    needsLegacyNotExactly ||
    needsLegacyDefault ||
    needsLegacyDate ||
    needsLegacyTypeOf ||
    needsTypeError ||
    needsStack ||
    needsIs ||
    needsIsNot ||
    needsEq ||
    needsNotEq ||
    needsTypeOf ||
    needsType ||
    needsGeneric ||
    needsFunctionPredicate ||
    needsEnum ||
    needsUnion ||
    needsExactly ||
    needsBang ||
    needsToBool ||
    needsCheckFnShape ||
    // `switch` lowers to `__tjs.swKey(…)`. It was missing here, and nobody noticed because
    // every function that contained a `switch` also carried validation lines that pulled
    // the runtime in — until error propagation stopped emitting a per-parameter pre-check
    // (0.14.0), and `area(s: any) { switch … }` threw `__tjs is not defined` standalone.
    needsSwKey ||
    needsOneOf ||
    needsTv ||
    needsDict ||
    needsMonadicCore ||
    needsWasmBuffer

  let runtimePrelude = ''
  /** `prelude: 'import'`: [the import block, the inline block it stands for], for tests. */
  let testPreludeSwap: [string, string] | null = null
  if (needsRuntime) {
    // Build standalone preamble — emitted JS must work without any setup.
    // Use globalThis.__tjs if available (shared runtime), otherwise inline
    // a minimal self-contained runtime. Only includes functions actually used.
    const inlineParts: string[] = []

    // Core: MonadicError + typeError + isMonadicError.
    //
    // checkFnShape and bang also need these, and each used to inline its own
    // copy behind `if (!needsTypeError)` — three identical copies of the same
    // source string. Nothing forced them to stay in sync, and if a file ever
    // needed checkFnShape AND bang without typeError, both would have declared
    // `class MonadicError` in the same scope (a SyntaxError). Pushed once, from
    // one definition, so neither drift nor collision is possible.
    if (needsMonadicCore) {
      inlineParts.push(
        INLINE_MONADIC_ERROR,
        INLINE_REFUSE,
        INLINE_TYPE_ERROR,
        INLINE_IS_MONADIC_ERROR
      )
    }

    // Stack tracking — a BOUNDED ring, like the real runtime's.
    //
    // This was `const __stack=[]` with a plain `push`, and the matching `popStack()` is
    // emitted AFTER the `return`, so it never runs. Every call therefore appended one
    // entry, forever: 201,000 calls left 201,000 entries. In a standalone emitted file —
    // which is the shipping configuration, since emitted code calls these bare and the
    // inline stub always wins (`docs/type-identity.md`) — that is an unbounded leak in
    // any long-running program, growing with call count and never released.
    //
    // Two lines above it, the emitter's own comment says "pushStack is a no-op unless
    // callStacks/debug is enabled at runtime" and "the ring buffer tolerates missed
    // popStack". Both are true of `lang/runtime.ts` and neither was true here: the real
    // one is gated off by default AND bounded to STACK_SIZE, and this one was neither. The
    // comment described the runtime that does not run.
    //
    // Bounded rather than removed, because the entries are what a MonadicError's call
    // stack is built from — the ring keeps that at a fixed cost, which is exactly the
    // trade the real runtime already made.
    if (needsStack) {
      inlineParts.push(
        `const __stackSize=64,__stack=new Array(__stackSize);let __stackHead=0,__stackCount=0;` +
          `function pushStack(n){if(!n)return;__stack[__stackHead]=n;__stackHead=(__stackHead+1)%__stackSize;if(__stackCount<__stackSize)__stackCount++}` +
          `function popStack(){if(__stackCount>0){__stackHead=(__stackHead-1+__stackSize)%__stackSize;__stackCount--}}` +
          `function getStack(){const o=[];for(let i=0;i<__stackCount;i++)o.push(__stack[(__stackHead-__stackCount+i+__stackSize)%__stackSize]);return o}`
      )
    }

    // `__ub` is shared by `Eq`, `Is` and `__oneOf`, and is emitted EXACTLY ONCE.
    //
    // Each of the three used to prepend its own copy. Two of them in one file emitted two
    // `function __ub` declarations at module top level — which Bun happily runs and Node
    // REFUSES to load:
    //
    //     SyntaxError: Identifier '__ub' has already been declared
    //
    // So any emitted module using both `==` and `Is` was dead on arrival for a Node
    // consumer while every test here stayed green. Same shape as the `typescript` import
    // a closed-source app hit in production: works in our runtime, broken in theirs.
    // `emitted-module-scope.test.ts` now parses emitted output as a MODULE, where a
    // duplicate top-level declaration is an error rather than a shrug.
    if (needsProjection || needsDict) inlineParts.push(INLINE_OWN)
    if (needsDict) inlineParts.push(INLINE_DICT)
    if (needsProjection) {
      inlineParts.push(UNWRAP_BOXED_SOURCE)
      // `__ac` — the FILE-LOCAL comparison-projection layer.
      //
      // `extend Foo { asCompared() {…} }` in this file registers into `__ac`, and the
      // inline `Eq`/`Is`/`toBool` consult it. Emitting it per file is what makes the
      // chain's leaf local BY CONSTRUCTION: one module's projection cannot reach another's
      // comparators, because they are different functions in different files. A single
      // shared mutable type->behaviour table would be prototype pollution by another name.
      //
      // Beneath `__ac` sits the type's own `asCompared()` method — the layer a Proxy can
      // reach (#33), since it has no internal slot and its `constructor.name` is its
      // target's. `__ac` is the local override and is consulted first.
      //
      // Must project to a primitive or to nothing (number/string/boolean/null/undefined);
      // anything else is ignored rather than thrown, because a hook that breaks `==` for
      // every value is worse than one that does not apply. Mirrors `asCompared` in
      // `lang/runtime.ts` — see `docs/type-system-north-star.md`, and note the five
      // deliberate comparator copies move together.
      inlineParts.push(
        `const __ac=Object.create(null);function __proj(v){if(v===null||v===undefined||typeof v!=='object')return v;` +
          `let k;try{k=v.constructor&&v.constructor.name}catch{return v}` +
          `let f=k&&__own(__ac,k)?__ac[k]:null;` +
          `if(typeof f!=='function'){try{f=v.asCompared}catch{return v}}` +
          `if(typeof f!=='function')return v;let p;try{p=f.call(v)}catch{return v}` +
          `const t=typeof p;return p===null||p===undefined||t==='number'||t==='string'||t==='boolean'?p:v}`
      )
    }

    // Eq/NotEq (honest equality)
    if (needsEq) {
      inlineParts.push(
        `function Eq(a,b){a=__ub(__proj(a));b=__ub(__proj(b));if(a===b)return true;if(typeof a==='number'&&typeof b==='number'&&isNaN(a)&&isNaN(b))return true;if((a===null||a===undefined)&&(b===null||b===undefined))return true;return false}`
      )
    }
    if (needsNotEq) {
      inlineParts.push(`function NotEq(a,b){return!Eq(a,b)}`)
    }

    // Legacy equality — JavaScript's own semantics, by explicit request.
    if (needsLegacyEquals) {
      inlineParts.push(`function DangerousLegacyEquals(a,b){return a==b}`)
    }
    if (needsLegacyNot) {
      inlineParts.push(`function DangerousLegacyNot(a,b){return a!=b}`)
    }
    if (needsLegacyExactly) {
      inlineParts.push(`function LegacyExactly(a,b){return a===b}`)
    }
    if (needsLegacyNotExactly) {
      inlineParts.push(`function LegacyNotExactly(a,b){return a!==b}`)
    }
    if (needsLegacyDefault) {
      inlineParts.push(`function LegacyDefault(v){return v}`)
    }
    // `new Date()` is banned in native TJS — mutable, timezone-dependent — and `Timestamp` is
    // the remedy. This is the deliberate exception, given a NAME instead of the generic
    // `unsafe` marker: named, greppable, and ugly enough to notice in review, like every other
    // escape in the language. See PRINCIPLES.md, "Make stupid stuff stand out".
    if (needsLegacyDate) {
      inlineParts.push(`function LegacyDate(...a){return new Date(...a)}`)
    }
    if (needsLegacyTypeOf) {
      inlineParts.push(`function LegacyTypeOf(v){return typeof v}`)
    }

    // TypeOf (honest typeof)
    if (needsTypeOf) {
      inlineParts.push(`function TypeOf(v){return v===null?'null':typeof v}`)
    }

    // Is/IsNot (structural equality)
    if (needsIs) {
      // #21: past depth 8, __goIs memoizes visited (a,b) pairs (revisit ⇒
      // equal) so shared-reference graphs compare in bounded time instead of
      // O(2^depth), and distinct-but-cyclic graphs terminate instead of
      // overflowing the stack. The threshold keeps flat/shallow compares
      // allocation-free. Mirrors runtime.ts goIs — the two must stay in
      // algorithmic sync (dag-safety.test.ts guards both).
      inlineParts.push(
        `const tjsEquals=Symbol.for('tjs.equals');function Is(a,b){return __goIs(a,b,0,null)}function __goIs(a,b,d,m){if(a!=null&&typeof a==='object'&&typeof a[tjsEquals]==='function')return a[tjsEquals](b)===true;if(b!=null&&typeof b==='object'&&typeof b[tjsEquals]==='function')return b[tjsEquals](a)===true;if(a!=null&&typeof a==='object'&&typeof a.Equals==='function')return a.Equals(b)===true;if(b!=null&&typeof b==='object'&&typeof b.Equals==='function')return b.Equals(a)===true;a=__ub(__proj(a));b=__ub(__proj(b));if(a===b)return true;if(typeof a==='number'&&typeof b==='number'&&isNaN(a)&&isNaN(b))return true;if((a==null)&&(b==null))return true;if(a==null||b==null)return false;if(typeof a!==typeof b)return false;if(typeof a!=='object')return false;if(d>=8){if(m===null)m=new WeakMap();let s=m.get(a);if(s){if(s.has(b))return true}else{s=new WeakSet();m.set(a,s)}s.add(b)}if(a instanceof Set&&b instanceof Set){if(a.size!==b.size)return false;for(const v of a)if(!b.has(v))return false;return true}if(a instanceof Map&&b instanceof Map){if(a.size!==b.size)return false;for(const[k,v]of a)if(!b.has(k)||!__goIs(v,b.get(k),d+1,m))return false;return true}if(a instanceof Date&&b instanceof Date)return a.getTime()===b.getTime();if(a instanceof RegExp&&b instanceof RegExp)return a.toString()===b.toString();if(Array.isArray(a)&&Array.isArray(b)){if(a.length!==b.length)return false;return a.every((v,i)=>__goIs(v,b[i],d+1,m))}if(Array.isArray(a)!==Array.isArray(b))return false;const ka=Object.keys(a),kb=Object.keys(b);if(ka.length!==kb.length)return false;return ka.every(k=>__own(b,k)&&__goIs(a[k],b[k],d+1,m))}`
      )
    }
    if (needsIsNot) {
      inlineParts.push(`function IsNot(a,b){return!Is(a,b)}`)
    }

    // Type system constructors — these need tosijs-schema for full
    // functionality but we provide a working fallback.
    //
    // NOTE these are ALWAYS used, even when a shared runtime is installed: the
    // emitted code calls them bare, and these declarations shadow. Do not
    // "improve" that into `const Type = globalThis.__tjs?.Type ?? …` without
    // reconciling the two implementations first — they are not drop-in
    // equivalents, and swapping silently changes behavior. The real `Type`
    // THROWS on `Type(description)` with no example where the stub is permissive,
    // and the real `FunctionPredicate.check()` returns an error message where the
    // stub returns `false`. Same source, different answers, depending only on
    // whether a runtime happened to be installed.
    //
    // The stubs carry only part of the real type's API.
    // `.toJSONSchema()` / `.strip()` — derived purely from the example value, so
    // the stub can carry them without tosijs-schema. A TJS type that survives to
    // runtime but can't describe itself there isn't much of a runtime type; this
    // is the whole "types are examples that survive" claim, and it did not work
    // from inside .tjs code at all (examples/json-schema.tjs died on
    // `User.toJSONSchema is not a function`). Emitted only when used or when the file
    // exports a type, so other files pay nothing.
    if (needsExampleSchema) {
      inlineParts.push(
        // `__jsDefs` is live during one top-level `.toJSONSchema()`: a named reference that
        // recurses goes into `$defs` and is referenced by `$ref`, instead of the walk stopping
        // after one level with `{}` (#4119).
        `let __jsDefs=null;function __ex2js(v){if(v===null)return{type:'null'};if(v===undefined)return{};const t=typeof v;if(t==='string')return{type:'string'};if(t==='number')return Number.isInteger(v)?{type:'integer'}:{type:'number'};if(t==='boolean')return{type:'boolean'};if(Array.isArray(v))return v.length?{type:'array',items:__ex2js(v[0])}:{type:'array'};if(t==='object'){${
          needsKind ? 'if(v.__k)return __kjs(v,__ex2js);' : ''
        }const p={},r=[],ks=Object.keys(v);if(!ks.length)return{type:'object'};for(const k of ks){p[k]=__ex2js(v[k]);${
          needsKind ? 'if(!__kOpt(v[k]))' : ''
        }r.push(k)}return{type:'object',properties:p,required:r,additionalProperties:false}}return{}}`,
        // A closed set as typed enums (json-schema.ts, `literalSetSchema`): the Type, Enum and
        // Union stubs' schemas were a bare `{ enum }`, which admits `undefined` under
        // tosijs-schema while their checks refuse it (schema-differential.test.ts).
        LITERAL_SET_SCHEMA_SOURCE
      )
    }
    if (needsOneOf) {
      // Literal-union membership. Canonicalises the probe — unwrap boxed primitives, fold
      // `undefined` to `null` — then a plain `indexOf`, which is SameValueZero and
      // therefore already right for `NaN`.
      //
      // The unwrap is the SHARED `__ub`, not a hand-inlined copy. This was the fifth copy
      // of that logic and the only one still missing the fail-soft guard, so it threw
      // where every other copy returns:
      //
      //     function pick(mode: 'a' | 'b') {…}
      //     pick(new Proxy({}, { getPrototypeOf: () => Number.prototype }))
      //     -> TypeError: thisNumberValue called on incompatible object
      //
      // A raw throw out of a TYPE CHECK breaks the language's central promise that errors
      // are returned, not thrown — and it is reachable from any hostile input.
      inlineParts.push(
        // `__proj` before `__ub`, the same chain the comparators walk. `needsOneOf` has
        // always been one of the reasons this file emits `__ac`/`__proj` (see
        // `needsProjection`), but the union check read `__ub` alone — so a file whose only
        // comparator was a union emitted the table and never consulted it, and a value
        // could satisfy `v == 'a'` while FAILING the check `'a' | 'b'`. Literal-union
        // membership is literal comparison; the two must not disagree about one value.
        `function __oneOf(v,ms){v=__ub(__proj(v));if(v===undefined)v=null;return ms.indexOf(v)!==-1}`
      )
    }
    // `__pred` — shared by EVERY constructor below, so it is gated on any of them rather
    // than on `needsType`. It lived inside the Type/Generic block until the 0.14.0 review
    // found the consequence: a file declaring only an `Enum` emitted a `__pred(...)` call
    // with no `__pred` defined, so the module threw `__pred is not defined` at load.
    //
    // A runtime type is a FUNCTION with properties, matching the real runtime (`asPredicate`,
    // src/types/Type.ts). `check` IS the function, so the two cannot drift; `name` is set
    // because it is real introspection (autocomplete, messages) where `length` is not. No
    // prototype chain here — the stub has no `Predicate` to point at, and callability plus
    // the brand is what emitted code can observe.
    //
    // `toJSON` because making types callable would otherwise be a **silent data-loss break**
    // for emitted code: `JSON.stringify` drops functions, so `JSON.stringify(Age)` returned
    // `undefined` and `JSON.stringify({field: Age})` returned `{}` — the key vanishing with no
    // error, which is the worst kind of break. The real runtime got this in `asPredicate` and
    // the stub did not, and the stub IS the shipped semantics for emitted code
    // (docs/type-identity.md), so the fix had to land in both. Same exclusion rule as the real
    // one: `check` is the function itself (spreading it recurses through this method), `toJSON`
    // likewise, `schema` carries cycles, and functions are behaviour that JSON drops anyway.
    // This restores exactly the pre-0.14.0 emitted shape — the output is byte-identical to
    // what a plain-object type stringified to, so it is a regression fix, not a new format.
    // NON-ENUMERABLE, so `Object.keys` and spread match 0.13.13 exactly: as an own enumerable
    // it added a key, and a spread copy carried a toJSON closed over the ORIGINAL, serialising
    // the original's facts instead of its own (0.14.0 re-review). JSON.stringify still finds it.
    if (
      needsType ||
      needsGeneric ||
      needsEnum ||
      needsUnion ||
      needsExactly ||
      needsFunctionPredicate
    ) {
      inlineParts.push(
        `function __pred(t,n){const f=v=>t.check(__tv(v));Object.assign(f,t);f.check=f;if(n)Object.defineProperty(f,'name',{value:n,configurable:true});Object.defineProperty(f,'toJSON',{value:()=>{const o={};for(const [k,v] of Object.entries(f)){if(k==='check'||k==='schema')continue;if(typeof v==='function')continue;o[k]=v}return o},configurable:true,writable:true});return f}`
      )
    }

    // The full `Union` needs the matcher too: a discriminated union's variant is an example
    // shape (#45). `Type` itself is still emitted only for files that declare one.
    if (needsType || needsGeneric || needsUnionFull) {
      // `check` matches the value against the EXAMPLE, structurally.
      //
      // It used to be `typeof v === typeof ex`, which for an object example means
      // *any* object passes: `User.check({ name: 'Alice' })` returned true for a
      // type requiring name+age+email. A validator that answers "yes" to everything
      // is worse than no validator — examples/json-schema.tjs printed
      // "Missing field: true" and looked like it worked.
      inlineParts.push(
        // An INTEGER example narrows: `{ x: 1 }` must not accept `{ x: 1.5 }`. (A float
        // example stays permissive: `1.5` describes any number.) That constraint is
        // derivable from the example VALUE, so the stub enforces it without needing
        // source information — see docs/type-identity.md.
        //
        // EXCESS KEYS ARE FINE (decided 2026-08-14). An earlier version closed a
        // non-empty object example, on the reasoning that describing a shape means
        // describing all of it. That is stricter than anything TypeScript can express:
        // TS's excess-property check fires only on FRESH object literals assigned
        // directly to a typed target, so
        //
        //     const p = { x: 1, y: 2, z: 3 }
        //     f(p)                              // fine in TS
        //     f({ x: 1, y: 2, z: 3 })           // error in TS — freshness only
        //
        // and there is no `Exact<T>` to opt into. Closing therefore rejected values that
        // work in the JavaScript this compiles to, which is the wrong direction for a
        // language whose contract is that it is a superset.
        //
        // It also created a worse anomaly: the OTHER structural checker
        // (`validate(infer(example))`, used whenever a Type carries a predicate) is open,
        // so adding a `predicate` that returns `true` — adding no constraint at all —
        // made a type MORE permissive. A predicate must only ever narrow. Both checkers
        // are open now, so they agree.
        `${
          needsSolver
            ? 'function __match(v,ex){if(__kS)return __kLook(v,ex);if(__kRec(ex))return __kSolve(v,ex);try{return __m0(v,ex)}catch(e){if(e instanceof RangeError)return __kSolve(v,ex);throw e}}function __m0(v,ex){'
            : 'function __match(v,ex){'
        }if(ex===null)return v===null;if(ex===undefined)return true;if(ex&&(typeof ex==='object'||typeof ex==='function')&&ex.__runtimeType&&typeof ex.check==='function')return ${
          needsSolver
            ? '__kS&&!ex.__k&&(ex.__ex===undefined||ex.__pred)?__kExact(ex,v,()=>ex.check(v)):'
            : ''
        }ex.check(v)===true;const t=typeof ex;if(t==='number')return typeof v==='number'&&(Number.isInteger(ex)?Number.isInteger(v):true);if(t==='string'||t==='boolean')return typeof v===t;if(t==='function')return typeof v==='function';if(Array.isArray(ex)){if(!Array.isArray(v))return false;return ex.length?v.every(x=>__match(x,ex[0])):true}if(t==='object'){if(!v||typeof v!=='object'||Array.isArray(v)||(v instanceof Error&&v.name==='MonadicError'))return false;const ks=${
          needsSolver ? '__kKeys(ex)' : 'Object.keys(ex)'
        };return ks.every(k=>${
          needsKind
            ? 'k in v?__match(v[k],ex[k]):__kOpt(ex[k])'
            : 'k in v&&__match(v[k],ex[k])'
        })}return v===ex}`
      )
      if (needsExampleSchema)
        // What a record's example doesn't name is left out, at the top alone; a list's items are each such a
        // top. A name stands for its type's example, and a union for those of its members that the value
        // fits. The keys of the MARKER for one were taken for names, which gave `{}` (#6166), and then nothing
        // was, which left a request's extra fields in for `Type Signup = User` and for `User | null`. An example
        // that names nothing (`any`, `{}`, a Date) takes nothing out.
        inlineParts.push(
          `function __strip(v,ex,d){if(!ex||!v||typeof v!=='object'||d>32)return v;${
            needsKind
              ? `if(ex.__k){if(ex.__k==='ref'){const r=ex.peek();return r===__kUnset?v:__strip(v,r,d+1)}if(ex.__k!=='union')return v;const rs=ex.arg.filter(m=>m!==null&&__match(v,m)).map(m=>__strip(v,m,d+1));if(!rs.length||rs.includes(v))return v;if(rs.length===1||Array.isArray(v))return rs[0];const o={};for(const k of Object.keys(v))if(rs.some(r=>k in r))o[k]=v[k];return o}`
              : ''
          }if(ex.__runtimeType)return __strip(v,ex.__ex===undefined?ex.check&&ex.check.__ex:ex.__ex,d+1);if(Array.isArray(ex))return Array.isArray(v)&&ex.length?v.map(x=>__strip(x,ex[0],d+1)):v;const p=Object.getPrototypeOf(ex),ks=p===Object.prototype||p===null?Object.keys(ex):[];if(!ks.length||Array.isArray(v))return v;const o={};for(const k of ks)if(k in v)o[k]=v[k];return o}`
        )
      const typeExtras = needsExampleSchema
        ? // a type with a predicate has its example on the predicate (#3827)
          `const own=()=>t.__ex===undefined?t.check.__ex:t.__ex;t.toJSONSchema=()=>{const top=!__jsDefs;if(top)__jsDefs={defs:{},rec:new Set()};try{const x=own(),s=x===undefined?{}:__ex2js(x);return top&&Object.keys(__jsDefs.defs).length?{...s,$defs:__jsDefs.defs}:s}finally{if(top)__jsDefs=null}};t.strip=v=>__strip(v,own(),0);`
        : ''
      if (needsKind) {
        // A marker is a runtime type, so `__match` already defers to its `.check`. `Type`
        // unwraps markers for `.default` (the author wrote `0.0`; the default is 0). A Type
        // with a predicate gates on `__match` too (parser-transforms), because an INFERRED
        // schema cannot express a `ref` and let a recursive member through unchecked.
        inlineParts.push(
          // `opt`: the marker admits an ABSENT key — `undefined`, `any`, a union holding
          // either, or a `ref` whose referent's example does (`__kOpt`). Stated, never inferred
          // from `check(undefined)`: an unreadable `ref` accepts everything, and must not make
          // its member optional into the bargain.
          //
          // Recursive types are checked by ITERATIVE REFINEMENT — the textbook way to compute
          // a greatest fixed point, so cyclic data is accepted when every node satisfies its
          // type. Inside a solve, every nested match is a LOOKUP of a (value, subexample) pair,
          // never a recursive call: a new pair is assumed true and queued; a worklist evaluates
          // each pair's own shape once (nested parts by their current status); a pair that
          // fails marks the pairs that consulted it dirty, and those are re-evaluated only once
          // every never-evaluated pair is done. Statuses only go true -> false. Sound because a
          // pair is marked false only when it fails given children that truly fail, and the
          // pairs left true form a set in which each holds assuming the rest.
          //
          // No recursion into the DATA, so the JS stack never decides a verdict (Node's is
          // ~8x smaller than Bun's). Four earlier designs recursed — overflow, path-only
          // memo, rollback, deferral with episodes — and each passed example tests and
          // failed real input. Only an example that can reach a `ref` or another runtime type
          // is solved at all (`__kRec`, cached per example): any other has finite depth, and
          // the direct matcher is exact and ~5x cheaper for it. This one is checked against a
          // brute-force oracle over wide
          // random systems (example-kinds-oracle.test.ts), with mutation checks. A work
          // budget, far above any linear cost, fails CLOSED and is recorded. A user predicate
          // that NEGATES another type's check is non-monotone and can over-reject here.
          // Only a ReferenceError (TDZ, or a name nothing declares) degrades open, recorded.
          `const __kUnset={},__kWF=new WeakMap();function __kWarn(h,f,msg){let o=__kWF.get(h);if(!o)__kWF.set(h,o={});if(o[f])return;o[f]=1;try{__note({source:'type',severity:'warning',message:msg},typeof __tjs!=='undefined'&&__tjs)}catch(e){}}function __kOpt(e,d){d=d|0;if(!e||!e.__k||d>32)return false;if(e.__k==='union')return e.arg.some(x=>__kOpt(x,d+1));if(e.__k!=='ref')return!!e.opt;const r=e.peek();return r!==__kUnset&&!!r&&!!r.__ex&&__kOpt(r.__ex,d+1)}`,
          ...(needsSolver
            ? [
                `let __kS=null,__kRu=0;const __kBudget=4e6,__kRc=new WeakMap(),__kKc=new WeakMap(),__kIP=new WeakMap();function __kObj(x){return x!==null&&(typeof x==='object'||typeof x==='function')}function __kRec(ex){if(!__kObj(ex))return false;const c=__kRc.get(ex);if(c!==undefined)return c;__kRc.set(ex,true);const u0=__kRu;let r;if(ex.__k==='ref'){const t=ex.peek();if(t===__kUnset){__kRu++;r=false}else r=__kRec(t)}else if(ex.__k==='union')r=ex.arg.some(__kRec);else if(ex.__k)r=false;else if(ex.__runtimeType)r=ex.__ex!==undefined&&__kRec(ex.__ex);else if(Array.isArray(ex))r=ex.some(__kRec);else r=Object.keys(ex).some(k=>__kRec(ex[k]));if(__kRu!==u0)__kRc.delete(ex);else __kRc.set(ex,r);return r}function __kKeys(ex){let k=__kKc.get(ex);if(!k){const a=Object.keys(ex);k=a.filter(x=>!__kRec(ex[x])).concat(a.filter(x=>__kRec(ex[x])));__kKc.set(ex,k)}return k}function __kNorm(t){for(let i=0;i<64&&__kObj(t);i++){if(t.__k==='ref'){const r=t.peek();if(r===__kUnset){__kWarn(t,'wu','A Type example names \\''+t.name+'\\', which is not defined (or is undefined) where the type is checked, so that member is UNCHECKED.');return __kUnset}t=r}else if(t.__runtimeType&&!t.__k&&t.__ex!==undefined&&!t.__pred)t=t.__ex;else break}return t}function __kExact(key,v,run){if(__kObj(v)){const s=__kIP.get(v);if(s&&s.has(key))return true}const S=__kS;let s;if(__kObj(v)){s=__kIP.get(v);if(!s)__kIP.set(v,s=new Set());s.add(key)}__kS=null;try{return run()===true}catch(e){if(e instanceof RangeError){__kWarn(key,'wr','A type check ran out of stack inside a nested runtime check, and the value was REJECTED.');return false}throw e}finally{__kS=S;if(s)s.delete(key)}}function __kNode(S,x,t){let e=S.m.get(t);if(!e)S.m.set(t,e={o:new WeakMap(),p:new Map()});const tb=__kObj(x)?e.o:e.p;let n=tb.get(x);if(!n){S.w++;n={x,t,ok:true,p:null,ps:null,dirty:false,pv:undefined,pq:false};tb.set(x,n);S.f.push(n)}return n}function __kPar(n,c){if(!c||c===n||n.p===c)return;if(!n.p){n.p=c;return}(n.ps||(n.ps=new Set())).add(c)}function __kFlip(S,n){n.ok=false;const q=p=>{if(p.ok&&!p.dirty){p.dirty=true;S.d.push(p)}};if(n.p)q(n.p);if(n.ps)for(const p of n.ps)q(p)}function __kLeaf(e){e=__kNorm(e);return !(__kObj(e)&&(Array.isArray(e)||e.__k==='union'))}function __kNA(e){e=__kNorm(e);if(!__kObj(e)||Array.isArray(e))return !Array.isArray(e);return e.__k==='union'?e.arg.every(__kNA):true}function __kLook(x,t){t=__kNorm(t);if(t===__kUnset)return true;if(!__kObj(t)||!__kRec(t))return __m0(x,t);if(Array.isArray(t)&&t.length&&__kNA(t[0]))return Array.isArray(x)&&x.every(e=>__match(e,t[0]));if(t.__k==='union'&&t.arg.every(__kLeaf))return t.arg.some(e=>__match(x,e));if(!t.__k&&!t.__runtimeType&&!Array.isArray(t)){if(!x||typeof x!=='object'||Array.isArray(x)||(x instanceof Error&&x.name==='MonadicError'))return false;for(const k of __kKeys(t)){if(__kRec(t[k]))break;if(!(k in x)||!__m0(x[k],t[k]))return false}}const S=__kS,n=__kNode(S,x,t);__kPar(n,S.cur);return n.ok}function __kEval(S,n){const t=n.t;if(t.__pred){const ok=__kLook(n.x,t.__ex);if(ok&&n.pv===undefined&&!n.pq){n.pq=true;S.pend.push(n)}return ok&&n.pv!==false}if(t.__k==='union')return t.arg.some(e=>__match(n.x,e));return __m0(n.x,t)}function __kSolve(v,ex){const t=__kNorm(ex);if(t===__kUnset)return true;const S=__kS={m:new Map(),f:[],d:[],pend:[],cur:null,w:0};try{const root=__kNode(S,v,t);for(;;){while((S.f.length||S.d.length)&&root.ok){const n=S.f.length?S.f.pop():S.d.pop();n.dirty=false;if(!n.ok)continue;if(++S.w>__kBudget){__kWarn(t,'wb','A value too large to check against a recursive Type was REJECTED.');return false}S.cur=n;let ok;try{ok=__kEval(S,n)}finally{S.cur=null}if(!ok)__kFlip(S,n)}if(!root.ok)return false;let ran=false;while(S.pend.length){const n=S.pend.pop();n.pq=false;if(!n.ok||n.pv!==undefined)continue;n.pv=__kExact(n.t,n.x,()=>!!n.t.__pred(n.x));ran=true;if(!n.pv){__kFlip(S,n);break}}if(!ran&&!S.f.length&&!S.d.length)return root.ok}}finally{__kS=null}}`,
              ]
            : []),
          `function __k(t,v,a){const m={__runtimeType:true,__k:t,arg:a};if(t==='ref'){m.name=v;m.peek=()=>{try{const r=a();return r===undefined?__kUnset:r}catch(e){if(e instanceof ReferenceError)return __kUnset;throw e}};m.check=x=>{const r=m.peek();if(r===__kUnset){__kWarn(m,'wu','A Type example names \\''+v+'\\', which is not defined (or is undefined) where the type is checked, so that member is UNCHECKED.');return true}return __match(x,r)};m.opt=false}else{m.value=v;m.check=t==='float'?x=>typeof x==='number':t==='nonneg'?x=>typeof x==='number'&&Number.isInteger(x)&&x>=0:t==='undef'?x=>x===undefined:t==='pred'?x=>a(x)===true:t==='set'?x=>__oneOf(x,a):t==='union'?x=>a.some(e=>__match(x,e)):()=>true;m.opt=t==='undef'||t==='any'}return m}`,
          // Only `__ex2js` (`.toJSONSchema()`) reads a marker's schema.
          ...(needsExampleSchema
            ? [
                `function __kjs(m,sub){const t=m.__k;if(t==='float')return{type:'number'};if(t==='nonneg')return{type:'integer',minimum:0};if(t==='set')return __setjs(m.arg);if(t==='union'){const s=m.arg.filter(e=>!(e&&e.__k==='undef')).map(sub);if(s.length<m.arg.length)s.push({type:'null','x-tjs-undefined':true});return s.length===1?s[0]:s.length?{anyOf:s}:{}}if(t==='ref'){const ref={$ref:'#/$defs/'+m.name};if(m.__busy){if(!__jsDefs)return{};__jsDefs.rec.add(m.name);return ref}m.__busy=true;try{const r=m.peek();if(r===__kUnset)return{};const s=r&&typeof r.toJSONSchema==='function'?r.toJSONSchema():sub(r);if(__jsDefs&&__jsDefs.rec.has(m.name)){__jsDefs.defs[m.name]=s;return ref}return s}finally{m.__busy=false}}return{}}`,
              ]
            : []),
          needsRefDefaults
            ? `const __kCycle={},__kDB=new Set();function __kDefault(T,x){if(__kDB.has(T))return __kCycle;__kDB.add(T);try{return __unk(x)}finally{__kDB.delete(T)}}function __unk(v){if(!v||typeof v!=='object')return v;if(v.__k){if(v.__k==='union'){for(const m of v.arg){const y=__unk(m);if(y!==__kCycle)return y}return __kCycle}if(v.__k!=='ref')return v.value;const r=v.peek();if(r===__kUnset)return __kCycle;return r&&r.__runtimeType?('default' in r?r.default:__kCycle):__unk(r)}if(Array.isArray(v)){let c=false;const a=[];for(const x of v){const y=__unk(x);if(y!==x)c=true;if(y!==__kCycle)a.push(y)}return c?a:v}if(Object.getPrototypeOf(v)!==Object.prototype)return v;let c=false;const o={};for(const k of Object.keys(v)){const y=__unk(v[k]);if(y!==v[k])c=true;if(y!==__kCycle)o[k]=y}return c?o:v}`
            : `function __unk(v){if(!v||typeof v!=='object')return v;if(v.__k){if(v.__k==='union')return __unk(v.arg[0]);if(v.__k!=='ref')return v.value;const r=v.peek();return r===__kUnset?undefined:__unk(r)}if(Array.isArray(v)){let c=false;const a=v.map(x=>{const y=__unk(x);if(y!==x)c=true;return y});return c?a:v}if(Object.getPrototypeOf(v)!==Object.prototype)return v;let c=false;const o={};for(const k of Object.keys(v)){const y=__unk(v[k]);if(y!==v[k])c=true;o[k]=y}return c?o:v}`
        )
      }
      // With markers, `.default` is a GETTER (#4097): a reference resolves to the referenced
      // Type's default, read when asked for, so a Type declared later is found; a cycle (a
      // Type whose default is being computed) is dropped from an array, omitted from an
      // object and skipped in a union, so `Node { kids: [Node], next: Node | null }` defaults
      // to `{ kids: [], next: null }`. It held the referenced Type object itself.
      const defaultOf = (x: string) =>
        needsRefDefaults ? '' : `t.default=${needsKind ? `__unk(${x})` : x};`
      const lazyDefault = (x: string) =>
        needsRefDefaults
          ? `Object.defineProperty(f,'default',{get(){const y=__kDefault(f,${x});return y===__kCycle&&!__kDB.size?undefined:y},enumerable:true,configurable:true});`
          : ''
      if (needsType || needsGeneric)
        inlineParts.push(
          `function Type(d,p,e){const t={description:d,__runtimeType:true};let dx;if(typeof p==='function'){t.check=p;dx=e??null;${defaultOf(
            'dx'
          )}${
            needsSolver
              ? 'if(p.__g&&p.__ex!==undefined){t.__pred=p.__g;t.__ex=p.__ex}'
              : ''
          }}else{const ex=e??p;dx=ex;${defaultOf(
            'ex'
          )}t.__ex=ex;t.check=v=>__match(v,ex)}${typeExtras}const f=__pred(t,d);${lazyDefault(
            'dx'
          )}return f}`
        )
    }
    if (needsGeneric) {
      // A generic's predicate receives (value, ...typeChecks) — its type params
      // arrive as CHECK FUNCTIONS, not as the raw type arguments. That is the
      // whole point of the form:
      //
      //   Generic Box<T> { predicate(obj, T) { … && T(obj.value) } }
      //   const StringBox = Box('')
      //
      // The real `Generic` (src/types/Type.ts) runs each type argument through
      // `typeParamToCheck` first. This fallback used to spread the raw args
      // straight into the predicate, so `T` was the string `''` and calling it
      // threw "checkT is not a function" — every generic in emitted standalone
      // code was dead on arrival (examples/generic-demo.tjs).
      //
      // A raw example type argument checks through `__match`, exactly as the inline
      // `Type` fallback does. It used to be `typeof v === typeof a`, which is the
      // weakest answer available: `Box(0)` accepted `1.5`, because both are 'number'.
      // That was the documented blocker for `Box<int>` — the syntax was never the
      // problem — and it is fixed by reusing the matcher rather than by a second
      // hand-rolled comparison, which is how the two drifted apart in the first place.
      // A RuntimeType defers to its own `.check`; a bare predicate function is used as-is.
      inlineParts.push(
        `function Generic(tp,pred,d){const c=a=>{if(a===null||a===undefined)return()=>true;if(a.__runtimeType&&typeof a.check==='function')return v=>a.check(v)===true;if(typeof a==='function')return v=>a(v)===true;return v=>__match(v,a)};const f=(...args)=>{const ck=args.map(c);const t={description:d||'generic',__runtimeType:true,check:v=>pred(v,...ck)};return __pred(t,t.description)};f.__runtimeType=true;f.description=d;return f}`
      )
    }
    if (needsFunctionPredicate) {
      inlineParts.push(
        `function FunctionPredicate(n,s,b){if(Array.isArray(s)&&b){const f=(...a)=>FunctionPredicate(n,b(...a));f.typeParamNames=s.map(p=>Array.isArray(p)?p[0]:p);f.description=n;f.__runtimeType=true;return f}const spec=typeof s==='function'?{}:s||{};return __pred({description:n,params:spec.params||{},returns:spec.returns,returnContract:spec.returnContract||'assertReturns',check:v=>typeof v==='function',__runtimeType:true},n)}`
      )
    }
    // An enum/union is a closed set of values, so its schema is just that set.
    const setSchema = needsExampleSchema
      ? `,toJSONSchema:()=>__setjs(vals)`
      : ''
    if (needsEnum) {
      inlineParts.push(
        // `members`/`names`/`keys` as well as `values` — the real `Enum` documents
        // `Color.members.Red` as THE way to reference a member, and the stub carried only
        // `values`, so that documented access returned `undefined` in every emitted file.
        // The stub is not a fallback (it always wins in emitted code), so a field it omits
        // is a field the language does not have — see docs/type-identity.md.
        `function Enum(d,m){const mm=typeof m==='object'&&m?m:{};const vals=Object.values(mm);const names={};for(const k of Object.keys(mm))names[mm[k]]=k;const p=__pred({description:d,check:v=>__oneOf(v,vals),values:vals,members:mm,names,keys:Object.keys(mm),__runtimeType:true${setSchema}},d);for(const k of Object.keys(mm)){const v=mm[k];if(!(k in p))Object.defineProperty(p,k,{value:v});if(typeof v==='number'&&!(String(v) in p))Object.defineProperty(p,String(v),{value:k})}return p}`
      )
    }
    if (needsUnion) {
      // "Is this one of these?" (#45) — the same rules as the library's `Union`
      // (src/types/Type.ts), held to one corpus by discriminated-union.test.ts:
      //
      //   Union(d, [members])        a member that is a runtime type is checked with its own
      //                              `.check`; any other member is a value, compared with
      //                              `__oneOf` (the language's `==`). Mixed lists accept either.
      //   Union(d, () => [members])  what `Union Shape 'd' { Circle, Rect }` compiles to: read
      //                              when first checked, so a member Type may be declared
      //                              after the union. Still in TDZ there: unchecked, recorded.
      //   Union(key, { tag: shape }) a discriminated union. Only an object whose `[key]` is a
      //                              string naming an OWN variant, and which satisfies that
      //                              variant (`__match`: an example shape or a runtime type).
      //                              `null` and non-objects are refused, never thrown on.
      //
      // The block form used to read `{ Circle, Rect }` as two VALUES, so no shape was ever a
      // member; the function form was a one-member value union whose member was the variants
      // object, so it accepted nothing.
      // The top-level `$defs` frame `Type.toJSONSchema` keeps (#4119), as statements.
      const J = (body: string) =>
        `const top=!__jsDefs;if(top)__jsDefs={defs:{},rec:new Set()};try{const s=${body};return top&&Object.keys(__jsDefs.defs).length?{...s,$defs:__jsDefs.defs}:s}finally{if(top)__jsDefs=null}`
      const discSchema = needsExampleSchema
        ? `,toJSONSchema:()=>{${J(
            `{oneOf:ks.map(k=>{const m=o[k],s=T(m)?(typeof m.toJSONSchema==='function'?m.toJSONSchema():{}):__ex2js(m),c={const:k};return s&&s.type==='object'&&s.properties?{...s,properties:{[d]:c,...s.properties,[d]:c},required:[d,...(s.required||[]).filter(q=>q!==d)]}:{allOf:[s,{type:'object',properties:{[d]:c},required:[d]}]}})}`
          )}}`
        : ''
      const memberSchema = needsExampleSchema
        ? `,toJSONSchema:()=>{if(!r())return{};if(!ts.length)return __setjs(vs);${J(
            `(()=>{const a=__setjs(vs,1);for(const m of ts)a.push(typeof m.toJSONSchema==='function'?m.toJSONSchema():{});return a.length===1?a[0]:{anyOf:a}})()`
          )}}`
        : ''
      // A file whose only unions are all-literal declarations gets the value-only stub: those
      // calls carry literals and nothing else (see checkUnions). Same value rule as the full
      // one — `__oneOf`, `undefined` read as `null` — which discriminated-union.test.ts pins.
      if (!needsUnionFull)
        inlineParts.push(
          `function Union(d,...v){const vals=v.flat(),vs=vals.map(m=>m===undefined?null:m);return __pred({description:d,check:x=>__oneOf(x,vs),values:vals,__runtimeType:true${
            needsExampleSchema ? ',toJSONSchema:()=>__setjs(vs)' : ''
          }},d)}`
        )
      else
        inlineParts.push(
          `function Union(d,...v){const o=v.length===1?v[0]:void 0,T=m=>!!m&&(typeof m==='object'||typeof m==='function')&&!!m.__runtimeType&&typeof m.check==='function';` +
            `if(o&&typeof o==='object'&&!Array.isArray(o)&&!o.__runtimeType&&(Object.getPrototypeOf(o)===Object.prototype||Object.getPrototypeOf(o)===null)){const ks=Object.keys(o),ds=d+': '+ks.join(' | ');return __pred({description:ds,discriminant:d,variants:o,__runtimeType:true,check:x=>{if(!x||typeof x!=='object'||Array.isArray(x))return false;const g=__ub(__proj(x[d]));return typeof g==='string'&&ks.indexOf(g)!==-1&&__match(x,o[g])}${discSchema}},ds)}` +
            `const lz=typeof o==='function'&&!o.__runtimeType?o:null;let ms=null,vs=[],ts=[],w=0,ux;const r=()=>{if(ms)return true;let a;if(lz){try{a=[].concat(lz())}catch(e){if(e instanceof ReferenceError)return false;throw e}}else a=v.flat();ms=a;vs=a.filter(m=>!T(m)).map(m=>m===undefined?null:m);ts=a.filter(T);${
              needsKind
                ? "ux=__k('union',void 0,vs.length?ts.concat(__k('set',vs[0],vs)):ts);"
                : ''
            }return true};r();` +
            `const f=__pred({description:d,check:x=>{if(!r()){if(!w){w=1;try{__note({source:'type',severity:'warning',message:'Union \\''+d+'\\' names a member that is not initialised yet where it is checked, so the union is UNCHECKED there.'},typeof __tjs!=='undefined'&&__tjs)}catch(e){}}return true}return __oneOf(x,vs)||ts.some(m=>m.check(x)===true)},__runtimeType:true${memberSchema}},d);` +
            `Object.defineProperty(f,'values',{get:()=>r()?ms:[],enumerable:true,configurable:true});${
              // Seen through by the recursive-Type solver (`__kNorm` reads a runtime type's
              // `__ex`), so `Union Tree 'a tree' { Leaf, Branch }` with `kids: [Tree]` in
              // `Branch` checks deep and cyclic data as `Type Tree = Leaf | Branch` does,
              // instead of recursing on the JS stack. Only where markers exist: a union can
              // recur only through a `ref` marker in a member's example.
              needsKind
                ? "Object.defineProperty(f,'__ex',{get:()=>r()?ux:void 0,configurable:true});"
                : ''
            }return f}`
        )
    }
    // Exactly — a closed set of VALUES, for literals and discriminants. Emitted as a value
    // (not just a type annotation) because it appears INSIDE a Type's example object, which
    // is evaluated at runtime.
    if (needsExactly) {
      inlineParts.push(
        `function Exactly(...v){const vals=v.flat();const d='exactly '+vals.map(x=>JSON.stringify(x)).join(' | ');return __pred({description:d,check:x=>vals.includes(x),values:vals,__runtimeType:true${setSchema}},d)}`
      )
    }
    // __tv — what a parameter's checks read: the value a tosijs proxy wraps, else the value
    // itself. Never throws: a proxy whose key read throws is checked as itself.
    if (needsTv) {
      inlineParts.push(UNWRAP_TOSI_SOURCE)
    }
    // __why — on the FAILURE path of a declared Type's check, where the value and the
    // example first disagree: `products[1].kind: expected string, got number` (#3597). The
    // check answers only yes or no, so a config type whose one bad field was deep inside
    // reported `Expected Config …, got object` and nothing about where. Never throws (an
    // explanation must not become a second error), and depth-capped.
    if (needsWhy) inlineParts.push(WHY_SOURCE)
    // toBool — honest truthiness (unwraps boxed primitives)
    if (needsToBool) {
      inlineParts.push(`function toBool(v){return Boolean(__ub(__proj(v)))}`)
    }

    // swKey — the comparison key `switch` dispatches on (native .tjs, #43).
    // Same chain as Eq (`__proj` then `__ub`), plus the two clauses `===` cannot express:
    // undefined and null are ONE key, and NaN gets a sentinel so `case NaN:` matches.
    // Literal cases stay literal, so the engine can still build a jump table.
    if (needsSwKey) {
      inlineParts.push(
        `const __swNaN=Symbol.for('tjs.switch.NaN');function swKey(v){v=__ub(__proj(v));if(v===undefined)return null;if(typeof v==='number'&&v!==v)return __swNaN;return v}`
      )
    }

    // checkFnShape — pass-time shape check for function-typed params
    // (MonadicError/typeError already inlined above via needsMonadicCore)
    if (needsCheckFnShape) {
      inlineParts.push(
        `function checkFnShape(fn,expectedParams,expectedReturn,path){if(typeof fn!=='function')return fn;const meta=fn.__tjs;if(!meta||!meta.params)return fn;const entries=Object.entries(meta.params);for(let i=0;i<expectedParams.length;i++){const e=expectedParams[i];if(e==='any')continue;const a=entries[i];if(!a)continue;const ak=a[1]&&a[1].type&&a[1].type.kind;if(!ak||ak==='any')continue;if(ak!==e)return __refuse(new MonadicError("Expected (...arg"+i+": "+e+", ...) for '"+path+"', but callback declares arg"+i+" as "+ak,path+"(arg"+i+")",e,ak),fn)}if(expectedReturn!=='any'&&meta.returns){const ar=(meta.returns.type&&meta.returns.type.kind)||meta.returns.kind;if(ar&&ar!=='any'&&ar!==expectedReturn)return __refuse(new MonadicError("Expected callback returning "+expectedReturn+" for '"+path+"', but callback returns "+ar,path+"(return)",expectedReturn,ar),fn)}return fn}`
      )
    }

    // Bang access (!.) — asserted non-null member access
    // (MonadicError/typeError already inlined above via needsMonadicCore)
    if (needsBang) {
      inlineParts.push(
        `function bang(o,p,c){const e=o===null||o===undefined?typeError('bang.'+p,'non-null',o):isMonadicError(o)?o:undefined;if(e)return c?()=>e:e;const m=o[p];return c&&typeof m==='function'?(...a)=>Reflect.apply(m,o,a):m}`
      )
    }

    // Whatever reports to the recorder brings the reporter (see INLINE_NOTE).
    if (inlineParts.some((part) => part.includes('__note(')))
      inlineParts.unshift(INLINE_NOTE)

    // Build preamble: the inline runtime is declared inside ONE IIFE bound to `__tjs_rt`,
    // and generated code reaches it through that name.
    //
    // These declarations used to sit at MODULE scope under their plain names, which put
    // `Eq`, `Is`, `Type`, `MonadicError` and a dozen more into the user's own namespace. A
    // file that imported any of them and also used the corresponding syntax got two
    // top-level bindings of one name — a `SyntaxError` at LOAD time in Node, before a line
    // of it runs (#39; the dogfood gate counted thirteen such names and ten suites that
    // failed to load at all). Wrapping them changes nothing about the bodies: they call
    // each other by bare name inside the IIFE exactly as before, so `NotEq` still reaches
    // `Eq` and `Eq` still reaches `__ub`/`__proj`.
    //
    // See `../rt-namespace.ts` for why this cannot be a rename applied afterwards, and why
    // the namespace is NOT `__tjs` (which is the shared runtime when one is installed —
    // routing through it would silently change which implementation runs).
    const inlineBlock =
      inlineParts.length > 0 ? inlineParts.join(';\n') + ';\n' : ''

    // Build __tjs object from inlined functions (fallback when no shared runtime)
    const fallbackEntries: string[] = []
    // One source of truth: whoever pulled in the core gets it in the fallback.
    if (needsMonadicCore) fallbackEntries.push('typeError', 'isMonadicError')
    if (needsStack) fallbackEntries.push('pushStack', 'popStack', 'getStack')
    if (needsEq) fallbackEntries.push('Eq')
    if (needsNotEq) fallbackEntries.push('NotEq')
    if (needsTypeOf) fallbackEntries.push('TypeOf')
    if (needsIs) fallbackEntries.push('Is', 'tjsEquals')
    if (needsIsNot) fallbackEntries.push('IsNot')
    if (needsType) fallbackEntries.push('Type')
    if (needsGeneric) fallbackEntries.push('Generic')
    if (needsFunctionPredicate) fallbackEntries.push('FunctionPredicate')
    if (needsEnum) fallbackEntries.push('Enum')
    if (needsUnion) fallbackEntries.push('Union')
    if (needsToBool) fallbackEntries.push('toBool')
    if (needsSwKey) fallbackEntries.push('swKey')
    if (needsCheckFnShape) fallbackEntries.push('checkFnShape')
    if (needsBang) fallbackEntries.push('bang')

    // What the IIFE hands back. Mirrors the `needs*` flags above one-for-one, exactly as
    // `fallbackEntries` does — and is kept honest by `rt-namespace.test.ts`, which parses
    // the emitted preamble and fails if anything declared inside is not reachable through
    // `__tjs_rt`. A silently-unexported helper would be a `ReferenceError` at first call,
    // which is the failure mode this whole change exists to remove.
    const rtExports: string[] = []
    if (needsMonadicCore)
      rtExports.push('MonadicError', 'typeError', 'isMonadicError')
    if (needsStack) rtExports.push('pushStack', 'popStack', 'getStack')
    // `__proj` is reached from OUTSIDE the IIFE by the two `__tjs` rebindings below.
    if (needsProjection)
      rtExports.push('__ubxv', '__ubxp', '__ub', '__proj', '__ac')
    if (needsTv) rtExports.push('__xv', '__xp', '__tv')
    if (needsProjection || needsDict) rtExports.push('__own')
    if (needsDict) rtExports.push('__badKey', '__likeDict')
    if (needsWhy) rtExports.push('__why')
    if (needsEq) rtExports.push('Eq')
    if (needsNotEq) rtExports.push('NotEq')
    if (needsLegacyEquals) rtExports.push('DangerousLegacyEquals')
    if (needsLegacyNot) rtExports.push('DangerousLegacyNot')
    if (needsLegacyExactly) rtExports.push('LegacyExactly')
    if (needsLegacyNotExactly) rtExports.push('LegacyNotExactly')
    if (needsLegacyDefault) rtExports.push('LegacyDefault')
    if (needsLegacyDate) rtExports.push('LegacyDate')
    if (needsLegacyTypeOf) rtExports.push('LegacyTypeOf')
    if (needsTypeOf) rtExports.push('TypeOf')
    if (needsIs) rtExports.push('Is', 'tjsEquals')
    if (needsIsNot) rtExports.push('IsNot')
    if (needsExampleSchema) rtExports.push('__ex2js', '__setjs')
    if (needsOneOf) rtExports.push('__oneOf')
    if (needsType || needsGeneric || needsUnionFull) rtExports.push('__match')
    if (needsType) rtExports.push('Type')
    // Mirrors the DEFINITION condition exactly (the helpers live in the matcher's block).
    // `needsKind` is a substring test, so a file that merely MENTIONS `__tjs_rt.__k(` in a
    // string had these names exported undefined — a ReferenceError at load.
    if (needsKind && (needsType || needsGeneric || needsUnionFull)) {
      rtExports.push('__k', '__unk')
      if (needsExampleSchema) rtExports.push('__kjs')
    }

    if (needsGeneric) rtExports.push('Generic')
    if (needsFunctionPredicate) rtExports.push('FunctionPredicate')
    if (needsEnum) rtExports.push('Enum')
    if (needsUnion) rtExports.push('Union')
    if (needsExactly) rtExports.push('Exactly')
    if (needsToBool) rtExports.push('toBool')
    if (needsSwKey) rtExports.push('swKey')
    if (needsCheckFnShape) rtExports.push('checkFnShape')
    if (needsBang) rtExports.push('bang')

    if (FULL_PRELUDE)
      capturedPrelude = { inline: inlineBlock, exports: rtExports }
    // `prelude: 'import'` (#3594): the CODE comes from the shared factory, once per bundle,
    // and this module still gets its own instance, so per-file state (`__ac`) stays per file.
    // Everything below (aliases, the `__tjs` fallback) is built from this file's flags as
    // before; only where the functions live changes. See docs/runtime-fusion.md §8.
    const inlineRtBlock = `const ${RT_NS} = (() => {\n${inlineBlock}return {${rtExports.join(
      ','
    )}};\n})();\n`
    const rtBlock =
      options.prelude === 'import'
        ? `import { createPrelude as __tjs_createPrelude } from '${PRELUDE_SPECIFIER}';\n` +
          `const ${RT_NS} = __tjs_createPrelude('${preludeHash()}');\n`
        : inlineRtBlock
    // Transpile-time tests run beside the module text, where an `import` cannot resolve, so
    // they get the inline form. Same functions either way (prelude.test.ts's differential
    // corpus); without this every example was inconclusive and a wrong one passed the build.
    if (rtBlock !== inlineRtBlock) testPreludeSwap = [rtBlock, inlineRtBlock]

    // Bare aliases for the ambient surface — emitted ONLY for names this module does not
    // already bind at top level.
    //
    // TJS's user-facing surface includes callables the author never imports: `Is(a, b)` and
    // `IsNot(a, b)`, `DangerousLegacyEquals(a, b)`, `LegacyDefault({…})`, `Exactly('a')`,
    // and the `Type`/`Generic`/`Enum`/`Union`/`FunctionPredicate` family are all documented
    // as simply available (`TJS-SYNTAX.md`). They were available precisely BECAUSE
    // the preamble declared them at module scope, so moving the declarations inside the
    // IIFE would have silently deleted a documented part of the language. The aliases put
    // it back — for every file except the ones where it would collide.
    //
    // The `!topBound` gate is the whole fix, and it works because it asks a decidable
    // question. "Is this `Eq(` ours or the author's?" is undecidable once preamble and user
    // code are one string; "did the author bind `Eq` at top level?" is a fact about their
    // AST. Generated call sites go through `__tjs_rt` either way, so declining an alias
    // never changes what compiled code does — it only stops offering a binding the author
    // has already taken.
    //
    // `__`-prefixed helpers get no alias: those are the emitter's own namespace, never part
    // of the surface, and nothing outside the preamble referred to them by bare name.
    //
    // On a parse failure `collectNames` returns null and every alias is emitted, which is
    // exactly what this code did before there was a gate. Output that does not parse is
    // already broken; this is not the pass that should start editing it.
    const userTopBound = userNames()?.topBound ?? new Set<string>()
    const aliased = rtExports.filter(
      (n) => !n.startsWith('__') && !userTopBound.has(n)
    )
    const aliasBlock = aliased.length
      ? aliased.map((n) => `const ${n} = ${RT_NS}.${n};`).join('') + '\n'
      : ''

    // Every `__tjs.X(` the emitted code calls must be provided by the fallback. `needsRuntime`
    // and the `needs*` flags are hand-kept, and a missing one is a ReferenceError at CALL
    // time in standalone output (`given` → `__tjs.swKey` shipped that way, masked for months
    // because other lines happened to pull the runtime in). Derived from the code and
    // enforced here, so the next omission fails the TRANSPILE, not a user's call.
    // Only the EMITTER's own helper vocabulary: user code may legitimately call the
    // installed runtime (`__tjs.errors()`, `__tjs.clearErrors()`), and `extend` guards its
    // `__tjs?.registerExtension` itself.
    const EMITTED_HELPERS = [
      'typeError',
      'isMonadicError',
      'pushStack',
      'popStack',
      'getStack',
      'Eq',
      'NotEq',
      'TypeOf',
      'Is',
      'IsNot',
      'Type',
      'Generic',
      'FunctionPredicate',
      'Enum',
      'Union',
      'toBool',
      'swKey',
      'checkFnShape',
      'bang',
    ]
    for (const [, name] of code.matchAll(/(?<![\w$.])__tjs\.(\w+)\(/g)) {
      if (EMITTED_HELPERS.includes(name) && !fallbackEntries.includes(name))
        throw new Error(
          `tjs internal error: emitted code calls __tjs.${name}() but the inline runtime ` +
            `does not provide it — add it to the needs*/fallbackEntries lists in emitters/js.ts`
        )
    }

    const fallbackObj =
      fallbackEntries.length > 0
        ? `{${fallbackEntries.map((n) => `${n}:${RT_NS}.${n}`).join(',')}}`
        : 'undefined'

    const preamble =
      rtBlock +
      aliasBlock +
      (needsWasmBuffer ? WASM_BUFFER_STANDIN : '') +
      // An installed runtime is used only if it speaks this file's ABI (`RUNTIME_ABI`):
      // an older one would silently change what a failed check returns.
      `const __tjs = (globalThis.__tjs?.abi >= ${RUNTIME_ABI} ? globalThis.__tjs.createRuntime?.() : undefined) ?? ${fallbackObj};\n` +
      // Bind truthiness to THIS FILE's projection table.
      //
      // `__tjs` is a fresh per-module runtime instance, but its `toBool` is the SHARED
      // implementation, which cannot see `__ac`. So `==` and `Is` (emitted bare, reading
      // `__ac`) honoured a projection while `if (x)` did not — inside one module, for one
      // value. The first attempt at fixing that fed a process-GLOBAL table instead, which
      // made one module's `extend` silently change an unrelated module's control flow.
      //
      // Overriding the instance's own method is the fix that keeps both properties: all
      // three comparators read one table, and the table is this file's.
      (needsProjection
        ? `const __tjsToBool = __tjs.toBool; __tjs.toBool = function(v){ return __tjsToBool(${RT_NS}.__proj(v)) };\n`
        : '') +
      // Same rebinding, same reason: a shared `swKey` cannot see this file's `__ac`, so a
      // `switch` would dispatch on an unprojected value while `==` in the same file did not.
      (needsSwKey
        ? `const __tjsSwKey = __tjs.swKey; __tjs.swKey = function(v){ return __tjsSwKey(${RT_NS}.__proj(v)) };\n`
        : '') +
      // After the rebinding above, so `&&`/`||` test with this module's projection too.
      (needsLogical ? LOGICAL_HELPER_SOURCE + '\n' : '') +
      (needsLogicalAssign ? LOGICAL_ASSIGN_HELPER_SOURCE + '\n' : '')

    runtimePrelude = preamble
    code = preamble + code
  }

  // Import `Eval`/`SafeFunction` if and only if the emitted code actually calls them as
  // FREE identifiers, and import only the ones used. This is what makes the old
  // `TjsSafeEval` mode unnecessary: it existed solely so the import was opt-in, and usage
  // detection answers that question exactly rather than asking the author to.
  //
  // Decided from the AST, not a regex. The regex version (`\bEval\s*\(` over a masked copy)
  // shipped broken in three ways, all of them emitting JavaScript that does not parse:
  //   - `import { Eval } from 'tjs-lang/eval'` — the DOCUMENTED form, and the one `fromTS`
  //     faithfully preserves from a TypeScript file that must import it to typecheck — got
  //     a second, duplicate import. So the documented TS → TJS → JS chain produced a module
  //     that could not be loaded, and there was no correct authoring path for the feature.
  //   - `function Eval(x) { … }` — legal JavaScript, and legal under `dialect: 'js'` too —
  //     got an import placed above the declaration. A TJS ⊇ JS violation (PRINCIPLES.md).
  //   - `o.Eval(x)` matched, because `\b` matches after a `.`, pulling a spurious import
  //     into output that is supposed to be standalone.
  code = addSafeEvalImports(code)

  // Compile WASM blocks at transpile time and embed in output. BEFORE the transpile-time
  // tests: a block that cannot compile is a compile error, and running the tests first let a
  // failing signature example report instead, hiding why the block was refused (pre-tag review
  // m3). The tests then also run the WASM that ships, not only the fallback.
  let wasmCompiled:
    | { id: string; success: boolean; error?: string; byteLength?: number }[]
    | undefined
  if (preprocessed.wasmBlocks.length > 0) {
    const wasmBootstrap = generateWasmBootstrap(preprocessed.wasmBlocks)
    if (wasmBootstrap.code) {
      code = wasmBootstrap.code + '\n' + code
    }
    wasmCompiled = wasmBootstrap.results
    // A block that cannot COMPILE is a hard error. `wasm { }` is a request for WASM; this used
    // to compile to the block's `fallback {}` with a warning (and before that, silently), so a
    // "fast path" could ship as JavaScript. The fallback is for a RUNTIME that cannot run WASM
    // (an old engine, a CSP, an engine refusing to compile under memory pressure), not for
    // code the compiler cannot compile: that is the author's to fix, or ours, and says which.
    const failed = wasmCompiled.filter((w) => !w.success)
    if (failed.length > 0) {
      // Locate each block at its own keyword, over a literal-masked view: inline blocks are
      // the `wasm {` / `wasm(…) {` sites in source order (extraction order), a declaration is
      // `wasm function NAME`. Searching for body TEXT pointed two blocks that share a first line
      // at the same place, and a repeated body at the previous block's `fallback {}`. An
      // imported `wasm function` has no body here: point at the import that brought it in
      // (pre-tag review m6).
      const masked = maskLiterals(source)
      const inlineSites = [
        ...masked.matchAll(/\bwasm\s*(\([^)]*\))?\s*\{/g),
      ].map((m) => m.index!)
      const located = new Map<string, { line: number; column: number }>()
      let nextInline = 0
      for (const b of preprocessed.wasmBlocks) {
        let i: number
        if (b.name) {
          i = masked.search(new RegExp(`\\bwasm\\s+function\\s+${b.name}\\b`))
          if (i < 0)
            i = masked.search(new RegExp(`\\bimport\\b[^;\\n]*\\b${b.name}\\b`))
        } else i = inlineSites[nextInline++] ?? -1
        if (i >= 0) located.set(b.id, locAt(source, i))
      }
      const describe = (w: { id: string; error?: string }) => {
        const block = preprocessed.wasmBlocks.find((b) => b.id === w.id)
        const what = block?.name
          ? `\`wasm function ${block.name}\``
          : 'A `wasm` block'
        const where = located.get(w.id)
        return `${what}${
          where ? ` (line ${where.line})` : ''
        } did not compile: ${w.error ?? 'unknown error'}.`
      }
      const loc = located.get(failed[0].id) ?? { line: 1, column: 0 }
      // A `wasm function` has no wrapper to drop and no JavaScript fallback: its remedy is a
      // plain `function` (#4121).
      const allFunctions = failed.every(
        (w) => preprocessed.wasmBlocks.find((b) => b.id === w.id)?.name
      )
      throw new TJSSyntaxError(
        failed.map(describe).join('\n') +
          `\n\nRewrite it within the supported subset (DOCS-WASM, "Supported subset"), or ` +
          (allFunctions
            ? `declare it as a plain \`function\` to run it as JavaScript.`
            : `drop the \`wasm { }\` wrapper to run it as JavaScript.`),
        loc,
        source,
        filename
      )
    }
    // Compile-time wasm lints (e.g. i32/i32 integer division — UI-#4).
    for (const w of wasmBootstrap.warnings)
      diagnostics.push({
        code: 'wasm-warning',
        severity: 'warning',
        message: `wasm{}: ${w}`,
      })
  }

  // The output must PARSE, as the ES module it is (#4238). A defect in any source-rewriting
  // pass that produces unparseable JavaScript used to surface only when something loaded
  // the file: the transpile-time test run treats a module it cannot execute as INCONCLUSIVE
  // (correctly, for user code), so `tjs check` printed ✓ over output that Bun refused with
  // `Expected ":" but found ")"`, pointing at a line the author never wrote. One acorn parse
  // of the output costs 1–4% of the transpile (measured on the repo's largest modules), and
  // turns that whole class into an error at the compiler, naming the compiler.
  const emitError = emittedModuleError(code)
  if (emitError)
    throw Object.assign(new Error(emitError), { code: 'internal-error' })

  // Run tests at transpile time if enabled
  let testResults: TestResult[] | undefined
  let unusedImports: PreparedTestImports | undefined

  if (runTests) {
    // Extract signature tests info (doesn't execute yet) — native TJS only, as for the
    // runner above (#3412).
    const sigTestInfos = runSignatureExamples
      ? extractSignatureTestInfos(source)
      : []

    const testedCode = testPreludeSwap
      ? code.replace(testPreludeSwap[0], () => testPreludeSwap![1])
      : code

    // The modules this one imports, so its tests can call them (#40, #4583). Loaded only with a
    // loader from the host (the CLI and the Bun plugins pass one), and only when there are tests
    // to run; without one the graph only records why each import is missing, for the messages.
    // Each imported module is transpiled with its tests OFF, so nothing recurses.
    const importGraph =
      tests.length > 0 || sigTestInfos.length > 0
        ? testImportGraph(
            testedCode,
            filename,
            options.moduleLoader,
            resolvedImports
          )
        : undefined

    // Run all tests in a single execution context. Imports it evaluated for a run that never
    // started are kept for the asynchronous runner (`prepareTestImports`).
    testResults = runAllTests(
      tests,
      mocks,
      sigTestInfos,
      testedCode,
      resolvedImports,
      preprocessed.extensions,
      importGraph,
      (prepared) => {
        unusedImports = prepared
      }
    )

    // Check for failures and throw only if runTests === true (strict mode)
    // 'only' and 'report' modes return results without throwing.
    // Inconclusive results (a test that couldn't *run* — undefined refs like AJS
    // atoms, or a module the harness can't execute) never block transpilation:
    // that would turn subset-legal code illegal. See PRINCIPLES.md.
    const failures = testResults.filter((r) => !r.passed && !r.inconclusive)
    if (failures.length > 0 && runTests === true) {
      const errorLines = failures.map((f) => {
        const loc = f.line ? ` (line ${f.line})` : ''
        if (f.isSignatureTest) {
          return `  Function signature example is inconsistent${loc}:\n    ${f.error}`
        }
        return `  Test '${f.description}'${loc} failed:\n    ${f.error}`
      })
      throw new Error(`Transpile-time test failures:\n${errorLines.join('\n')}`)
    }
  }

  // If runTests === 'only', return minimal result
  if (runTests === 'only') {
    return {
      code: '',
      prelude: '',
      body: '',
      types: allTypes,
      metadata: allTypes,
      testResults,
      testCount: testResults?.length,
      predicates: predicateReport,
      typeExamples,
    }
  }

  // The `#!` line travels BESIDE the code, never inside it.
  //
  // `preprocess` blanks it so acorn accepts the source and every later offset still points
  // at the right column. Something has to put it back, or `tjs emit` writes a file opening
  // with 19 spaces and `./bin.js` dies with a shell syntax error.
  //
  // 0.13.1 put it back HERE, and `code` is a FRAGMENT — so that broke every embedder at
  // once: `tjsx` (a published bin), the `new Function(result.code)` idiom CLAUDE.md
  // documents, and the playground preview, all with `Invalid character: '#'`, an error
  // naming neither the shebang nor the file.
  //
  // Two seams, one of them right. Whoever writes a FILE re-attaches it; whoever embeds a
  // fragment does not. `emit` and `convert` are the file writers.
  const hashbang = hashbangOf(source)

  // Blanked regions (doc comments, test blocks, the hashbang) are padding while offsets
  // matter; in the output they are only bytes (pre-tag review m1).
  const finalCode = trimTrailingWhitespace(code)
  if (unusedImports && isObject(options.moduleLoader))
    unusedTestImports.set(options.moduleLoader, {
      code: finalCode,
      filename,
      prepared: unusedImports,
    })
  const prelude = runtimePrelude ? trimTrailingWhitespace(runtimePrelude) : ''
  const at = prelude ? finalCode.indexOf(prelude) : 0
  if (at < 0)
    throw new Error(
      'tjs internal error: the runtime prelude is not a contiguous part of the emitted code'
    )

  return {
    code: finalCode,
    prelude,
    body: prelude
      ? finalCode.slice(0, at) + finalCode.slice(at + prelude.length)
      : finalCode,
    hashbang: hashbang || undefined,
    types: allTypes,
    metadata: allTypes, // alias for runtime compatibility
    warnings:
      diagnostics.length > 0 ? diagnostics.map(diagnosticText) : undefined,
    diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
    predicates: predicateReport,
    typeExamples,
    testRunner:
      tests.length > 0 || runnerSigInfos.length > 0 ? testRunner : undefined,
    testCount: tests.length > 0 ? tests.length : undefined,
    testResults,
    wasmCompiled,
    tjsModes: preprocessed.tjsModes,
  }
}

/**
 * Why `code` — the emitter's OUTPUT — does not parse as an ES module, or `null` if it does.
 *
 * The source has already parsed by the time anything is emitted, so a failure here is never
 * the author's mistake: it is a rewriting pass that broke valid code. The message says so,
 * and quotes the emitted line, because the location is in output the author has not seen.
 */
export function emittedModuleError(code: string): string | null {
  try {
    acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' })
    return null
  } catch (e: any) {
    const loc = e?.loc as { line: number; column: number } | undefined
    const reason = String(e?.message ?? e).replace(/\s*\(\d+:\d+\)$/, '')
    const line = loc ? code.split('\n')[loc.line - 1] ?? '' : ''
    const excerpt = line.length > 160 ? line.slice(0, 160) + '…' : line
    return (
      `tjs internal error: the emitted JavaScript does not parse as an ES module — ` +
      `${reason}${
        loc ? ` (emitted line ${loc.line}, column ${loc.column})` : ''
      }. ` +
      `The source is valid; a tjs rewriting pass produced this. Please report it with the ` +
      `source.` +
      (excerpt ? `\n  emitted: ${excerpt.trim()}` : '')
    )
  }
}

/** Text that would be read as more of the statement before it. Sticky, over a view with comments blank. */
const CONTINUES = /\s*[([`+\-/]/y

/**
 * Find ALL function declarations in the AST
 * Includes functions inside export declarations
 */
function findAllFunctions(program: Program): FunctionDeclaration[] {
  const functions: FunctionDeclaration[] = []

  /**
   * `const f = (n: 0) => n` — an arrow or function expression bound to a name.
   *
   * These used to be skipped entirely, so the SAME annotation was enforced or ignored
   * depending only on which spelling you used. Arrows are most of real TypeScript, which
   * made this the largest silent hole in the language: it parsed, it looked typed, and it
   * checked nothing.
   *
   * Two things differ from a declaration, and both are recorded on the node:
   *   `__metaEnd` — `NAME.__tjs = {…}` must land after the whole STATEMENT. The arrow's
   *     own `end` is inside the `const`, so appending there would splice metadata into the
   *     initializer.
   *   `__exprBody` — a concise body (`=> n`) has no braces to insert a preamble into, so
   *     the emitter has to grow one.
   */
  const collectNamed = (decl: any, stmtEnd: number): void => {
    if (decl?.type !== 'VariableDeclaration') return
    for (const d of decl.declarations) {
      const init = d.init
      if (
        d.id?.type !== 'Identifier' ||
        (init?.type !== 'ArrowFunctionExpression' &&
          init?.type !== 'FunctionExpression')
      ) {
        continue
      }
      // The name the MODULE sees. `const f = function g(…)` has two, and `g` is in scope only inside
      // the function: metadata set on it was a ReferenceError when the module loaded (#5557).
      init.__binding = d.id.name
      // An arrow has `id: null`; the binding name is the only name it has.
      if (!init.id) init.id = d.id
      init.__metaEnd = stmtEnd
      init.__exprBody = init.body?.type !== 'BlockStatement'
      // Where the binding was declared, and with what keyword. The return-safety wrapper
      // rebinds the name (`NAME = function (...) {…}`), which a `const` forbids — and
      // that path was unreachable for arrows until their return annotations started being
      // read, so it crashed the moment it started working. Recorded here so the emitter
      // can widen `const` to `let` for exactly the arrows that get wrapped.
      init.__declKind = decl.kind
      init.__declStart = decl.start
      functions.push(init as FunctionDeclaration)
    }
  }

  for (const node of program.body) {
    if (node.type === 'FunctionDeclaration') {
      functions.push(node)
    } else if (
      node.type === 'ExportNamedDeclaration' &&
      node.declaration?.type === 'FunctionDeclaration'
    ) {
      functions.push(node.declaration as FunctionDeclaration)
    } else if (
      node.type === 'ExportDefaultDeclaration' &&
      node.declaration?.type === 'FunctionDeclaration'
    ) {
      functions.push(node.declaration as FunctionDeclaration)
    } else if (node.type === 'VariableDeclaration') {
      collectNamed(node, node.end)
    } else if (node.type === 'ExportNamedDeclaration') {
      collectNamed(node.declaration, node.end)
    }
  }

  return functions
}

/**
 * Serialize a TypeDescriptor to JSON-compatible object
 * Preserves full type structure (shape, items, members)
 */
/**
 * How each TypeDescriptor field reaches the emitted `__tjs`. Keyed by `keyof TypeDescriptor`, so
 * a field added to the descriptor fails to COMPILE here until someone decides. It was a hand
 * list, which dropped `typeName`, `params` and `returns` without anyone deciding (rc.10 review:
 * the second fix of that class).
 */
const SERIALIZED_FIELDS: Record<
  keyof TypeDescriptor,
  'copy' | 'type' | 'types' | 'shape' | 'params' | 'omit'
> = {
  // Iteration order is emission order: the original fields first, as they always were.
  kind: 'copy',
  nullable: 'copy',
  pattern: 'copy',
  flags: 'copy',
  items: 'type',
  shape: 'shape',
  members: 'types',
  values: 'copy',
  typeName: 'copy',
  unresolved: 'copy',
  unexamined: 'copy',
  params: 'params',
  returns: 'type',
  promise: 'type',
  // A destructured parameter's members are emitted as the parameter's own `destructured`
  // metadata (see generateTypeMetadata), not inside its type.
  destructuredParams: 'omit',
}

function serializeType(t: TypeDescriptor): any {
  const result: any = {}
  for (const key of Object.keys(
    SERIALIZED_FIELDS
  ) as (keyof TypeDescriptor)[]) {
    const v = (t as any)[key]
    // Falsy values were never written (`nullable: false`, an empty pattern), and readers
    // test presence; kept so the emitted metadata is unchanged.
    if (!v && key !== 'kind') continue
    switch (SERIALIZED_FIELDS[key]) {
      case 'copy':
        result[key] = v
        break
      case 'type':
        result[key] = serializeType(v)
        break
      case 'types':
        result[key] = v.map(serializeType)
        break
      case 'shape':
        result[key] = Object.fromEntries(
          Object.entries(v).map(([k, x]) => [
            k,
            serializeType(x as TypeDescriptor),
          ])
        )
        break
      case 'params':
        result[key] = v.map((p: any) => ({
          name: p.name,
          type: serializeType(p.type),
        }))
        break
    }
  }
  // `flags` only ever travelled with a `pattern`.
  if (!t.pattern) delete result.flags
  return result
}

/**
 * Safety options for metadata generation
 */
interface SafetyOptions {
  /** Function marked with (!) - never validate inputs */
  unsafe?: boolean
  /** Function marked with (?) - always validate inputs */
  safe?: boolean
  /** Return type safety: 'safe' (:?) or 'unsafe' (:!) */
  returnSafety?: 'safe' | 'unsafe'
}

/**
 * Debug options for metadata generation
 */
interface DebugOptions {
  /** Include source locations in metadata */
  debug?: boolean
  /** Source location of the function */
  source?: {
    file: string
    line: number
    column: number
  }
  /** Default values for optional return type keys */
  returnDefaults?: Record<string, unknown>
}

/**
 * Generate type metadata code
 *
 * @param funcName - Function name
 * @param types - Type information
 * @param safety - Safety flags for the function
 * @param debugOpts - Debug options (source locations)
 */
function generateTypeMetadata(
  funcName: string,
  types: TJSTypeInfo,
  safety: SafetyOptions = {},
  debugOpts: DebugOptions = {}
): string {
  const paramsObj: Record<string, any> = {}

  for (const [name, param] of Object.entries(types.params)) {
    paramsObj[name] = {
      type: serializeType(param.type),
      required: param.required,
    }
    if (param.default !== undefined) {
      paramsObj[name].default = param.default
    }
    if (param.description) {
      paramsObj[name].description = param.description
    }
  }

  const metadata: any = {
    params: paramsObj,
  }
  // A lone destructured parameter: `params` lists its MEMBERS, and the function takes ONE
  // object. Said explicitly so a reader (`wrap`) need not guess from argument shapes, which
  // cannot tell `({ w, h })` from `(r: { w, h })` (#3496).
  if (types.isDestructuredParam) metadata.destructured = true

  if (types.returns) {
    metadata.returns = {
      type: serializeType(types.returns),
    }
    if (debugOpts.returnDefaults) {
      metadata.returns.defaults = debugOpts.returnDefaults
    }
    // Add return safety flags
    if (safety.returnSafety === 'safe') {
      metadata.safeReturn = true // :? forces output validation
    } else if (safety.returnSafety === 'unsafe') {
      metadata.unsafeReturn = true // :! skips output validation
    }
  }

  if (types.description) {
    metadata.description = types.description
  }

  // Mark unsafe functions - they skip runtime input validation
  if (safety.unsafe) {
    metadata.unsafe = true
  }

  // Mark safe functions - they force runtime input validation
  if (safety.safe) {
    metadata.safe = true
  }

  // Always include source location for error reporting
  if (debugOpts.source) {
    const { file, line } = debugOpts.source
    metadata.source = `${file}:${line}`
  }

  return `${funcName}.__tjs = ${JSON.stringify(
    metadata,
    metadataKindForRuntimes,
    2
  )}`
}

/**
 * The EMITTED metadata names a parameter typed by a top-level `const` (`declared-binding`, #45)
 * as `declared-import`. Both mean the same to a runtime: a named type the function checks
 * inline, whose metadata carries only the name, so `wrap()`/`checkType` pass it. A 0.14.0
 * shared runtime knows `declared-import` and returns `false` for any kind it does not know,
 * so on a page mixing it with this module, `wrap(fn, fn.__tjs)` refused every call (0.14.1
 * review). The emitter keeps the distinction internally (a `const` needs a TDZ guard). Pinned
 * by src/lang/metadata-abi.test.ts against the kinds v0.14.0's runtime handles.
 */
function metadataKindForRuntimes(key: string, value: unknown): unknown {
  return key === 'kind' && value === 'declared-binding'
    ? 'declared-import'
    : value
}

/**
 * Check if this function can use inline validation (the fast path)
 *
 * Two patterns qualify:
 * 1. Single destructured object param: function foo({ x: 0, y: '' }) { ... }
 * 2. Single named object param: function foo(input: { x: 0, y: '' }) { ... }
 *
 * These can be validated with fast inline checks instead of schema interpretation.
 */
function canUseInlineValidation(types: TJSTypeInfo): boolean {
  // Destructured params always qualify
  if (types.isDestructuredParam && types.destructuredShape) {
    return true
  }

  // Any function with params can use inline validation
  // (we generate typeof checks for primitives too)
  return Object.keys(types.params).length > 0
}

/**
 * Generate inline validation code for single-arg object types
 *
 * This is ~20x faster than schema-based validation because:
 * 1. No schema interpretation at runtime
 * 2. No object iteration
 * 3. JIT can inline the checks
 *
 * Generated code looks like:
 *   if (typeof input !== 'object' || input === null ||
 *       typeof input.x !== 'number' ||
 *       typeof input.y !== 'number') {
 *     return __tjs.typeError('funcName.input', 'object', input)
 *   }
 */
export function generateInlineValidation(
  funcName: string,
  paramName: string,
  shape: Record<string, TypeDescriptor>,
  requiredFields: Set<string>
): string {
  const checks: string[] = []
  const path = `${funcName}.${paramName}`

  // Check it's an object
  checks.push(`typeof ${paramName} !== 'object'`)
  checks.push(`${paramName} === null`)

  // Check each field
  for (const [fieldName, fieldType] of Object.entries(shape)) {
    const fieldPath = `${paramName}.${fieldName}`
    const isRequired = requiredFields.has(fieldName)

    const typeCheck = generateTypeCheck(fieldPath, fieldType)
    if (typeCheck) {
      if (isRequired) {
        // Required: must exist and have correct type
        checks.push(typeCheck)
      } else {
        // Optional: only check type if defined
        checks.push(`(${fieldPath} !== undefined && ${typeCheck})`)
      }
    }
  }

  if (checks.length === 0) return ''

  return `if (${checks.join(' || ')}) {
  return __tjs.typeError(${inQuotes(path)}, 'object', ${paramName})
}`
}

/**
 * Generate a type check expression for a single field
 * Returns null if no check needed (e.g., 'any' type)
 */
/**
 * Generate a type check expression for a single field
 * Returns an expression that evaluates to true when type is INVALID
 * Returns null if no check needed (e.g., 'any' type)
 */
/**
 * Stage 1 of dictionary defaults (docs/dictionary-defaults.md): the
 * TjsDictDefaults mode. `(args = {x: 0, y: 0})` in native tjs gets
 * WebIDL-dictionary semantics — per-member defaults with merge-on-partial —
 * emitted as SHAPE-SPECIALIZED code (Spike B: the generic walker costs ~2x the
 * hand-written merge; specialization is how the feature reaches parity while
 * also validating).
 *
 * The JS signature default is kept: by the time this preamble runs, a missing/
 * undefined argument has already become a fresh full literal (JS evaluates
 * default expressions per call), which IS the spec's §5.5 no-arg semantics.
 * The preamble therefore only: validates object-ness, scans members
 * (validate present / fill absent from inlined literals), refuses a key a later
 * merge could reach a prototype through (`__badKey`), passes every other key
 * through, and rebuilds — or, when the payload is complete
 * and clean, leaves it untouched (identity, zero allocation — I3).
 *
 * Fills are INLINED literals (JSON of the parsed default value), so every fill
 * is fresh by construction — there is no shared template object to corrupt
 * (the spec's hoisted-template + deep-freeze machinery is unnecessary in the
 * specialized path; I1/I2 hold by construction).
 */
function assertPureDictTemplate(
  displayPath: string,
  type: TypeDescriptor,
  template: any
): void {
  const ALLOWED = new Set([
    'string',
    'number',
    'integer',
    'non-negative-integer',
    'bigint',
    'boolean',
    'null',
    // `undefined` is as clonable as `null` (#3591, from tosijs-native): it is how "absent
    // means use the global" is spelled, and refusing it forced `null`, which then read as
    // "a null value" to every other tool.
    'undefined',
    'array',
    'object',
  ])
  if (type.kind !== 'object' || !type.shape) return
  for (const [key, member] of Object.entries(type.shape)) {
    const mpath = `${displayPath}.${key}`
    const impure =
      !ALLOWED.has(member.kind) ||
      template === null ||
      typeof template !== 'object' ||
      !(key in template)
    if (impure) {
      throw new Error(
        `Dictionary default for '${mpath}' must be a pure literal — ` +
          `member '${key}' is not a clonable literal value. Compute impure ` +
          `values inside the function body, or use a colon-form (required) ` +
          `parameter. For JavaScript's atomic default, wrap it in ` +
          `LegacyDefault(…).`
      )
    }
    if (member.kind === 'object' && member.shape) {
      assertPureDictTemplate(mpath, member, template[key])
    }
  }
}

function generateDictMergeLines(
  paramName: string,
  displayPath: string,
  type: TypeDescriptor,
  template: any,
  uidCounter: { n: number }
): string[] {
  assertPureDictTemplate(displayPath, type, template)
  const lines: string[] = []
  const uid = () => `__dd${uidCounter.n++}`

  // Post-JS-default, the param is never undefined — check object-ness flat out.
  lines.push(
    // A MonadicError is an object, but never the options bag a dictionary declares: without
    // this it passed, was MERGED with the defaults, and the body ran on the result.
    `if (typeof ${paramName} !== 'object' || ${paramName} === null || Array.isArray(${paramName}) || __tjs.isMonadicError(${paramName})) return __tjs.typeError(${inQuotes(
      displayPath
    )}, 'object', ${paramName});`
  )
  emitDictLevel(
    paramName,
    displayPath,
    type.shape!,
    template,
    lines,
    uid,
    paramName,
    null
  )
  return lines
}

function emitDictLevel(
  access: string,
  displayPath: string,
  shape: Record<string, TypeDescriptor>,
  template: any,
  lines: string[],
  uid: () => string,
  reassignTarget: string,
  parentChangedVar: string | null,
  /** The dictionary ARGUMENT — error propagation is decided on it (see `typeError`). */
  root: string = access
): void {
  const keys = Object.keys(shape)
  const p = uid()

  // A key a later merge could reach a prototype through is refused; every other key is data. There
  // is no excess-key census any more — see the rebuild below.
  lines.push(
    `const ${p}k = ${rt('__badKey')}(${access});`,
    `if (${p}k) return __tjs.typeError(${inQuotes(
      `${displayPath}.`
    )} + ${p}k[0], 'safe key', ${p}k[0], ${p}k[1], ${root});`
  )
  lines.push(`let ${p}f = 0;`)
  lines.push(`let ${p}c = false;`)

  const memberVars: Array<[string, string]> = []
  for (const key of keys) {
    const member = shape[key]
    const acc = memberAccess(access, key)
    const mpath = `${displayPath}.${key}`
    const v = uid()
    memberVars.push([key, v])
    const fillLiteral = JSON.stringify(template[key])

    lines.push(`let ${v} = ${acc};`)
    lines.push(
      `if (${v} === undefined) { ${v} = ${fillLiteral}; ${p}f++; ${p}c = true; }`
    )

    if (member.kind === 'object' && member.shape) {
      lines.push(
        `else if (typeof ${v} !== 'object' || ${v} === null || Array.isArray(${v}) || __tjs.isMonadicError(${v})) return __tjs.typeError(${inQuotes(
          mpath
        )}, 'object', ${v}, undefined, ${root});`
      )
      lines.push(`else {`)
      emitDictLevel(
        v,
        mpath,
        member.shape,
        template[key],
        lines,
        uid,
        v,
        `${p}c`,
        root
      )
      lines.push(`}`)
    } else if (member.kind === 'null' || member.kind === 'undefined') {
      // §5.2: example-null member admits any value (nullable any) — no check. An
      // `undefined` member means the same (#3591): any value, defaulting to undefined.
    } else {
      const check = generateTypeCheckExpr(v, member)
      if (check) {
        lines.push(
          `else if (${check}) return __tjs.typeError(${inQuotes(
            mpath
          )}, ${inQuotes(expectedLabel(member))}, ${v}, undefined, ${root});`
        )
      }
    }
  }

  // Rebuild ONLY when a member was filled or a nested level changed.
  //
  // Excess keys used to force a rebuild so they could be dropped, with a once-per-site
  // recorder notice. They are now PASSED THROUGH (2026-08-14), which makes this both
  // simpler and cheaper: a complete payload that merely carries extra keys is now the
  // untouched-identity path (I3) instead of a silent copy.
  //
  // Stripping was WebIDL dictionary semantics, and WebIDL strips because a dictionary is
  // a wire format. A TJS `= {…}` parameter is an options bag, and options bags in
  // JavaScript routinely carry more than the callee declares. Dropping the caller's data
  // on the floor is the surprising half of that trade, and it disagreed with every other
  // structural check in the language once those were opened.
  //
  // The spread comes FIRST so declared members always win: a resolved member (validated,
  // or filled from the default) overrides whatever the payload had. Object spread creates own
  // data properties, so no key in a payload can reach a prototype here. An argument with no
  // prototype is rebuilt without one: its keys are data, and a lookup must not find `toString`.
  const rebuild = `${rt('__likeDict')}(${access}, { ...${access}, ${memberVars
    .map(([k, v]) => `${propKey(k)}: ${v}`)
    .join(', ')} })`
  lines.push(`if (${p}f > 0 || ${p}c) {`)
  lines.push(`  ${reassignTarget} = ${rebuild};`)
  if (parentChangedVar) lines.push(`  ${parentChangedVar} = true;`)
  lines.push(`}`)
}

/**
 * Stage 0 of dictionary defaults (docs/dictionary-defaults.md): member-level
 * checks for REQUIRED (colon-form) object params.
 *
 * `args: {x: 0, y: 0}` has always documented a member contract, but the
 * emitted check was typeof-only — partials, wrong member types, and garbage
 * members passed while the full shape sat unused in fn.__tjs.params (measured
 * 2026-07-18). These lines enforce it, one statement per member so every error
 * carries a precise path ('fn.args.pos.y'), mirroring typeMatches / the
 * inline Type.check semantics: declared members required + type-checked,
 * EXCESS members ignored (excess policy belongs to the merge mode, OQ2).
 *
 * Scope: required params only. The `=` form is JS-legal syntax and keeps
 * atomic-JS default semantics until the merge MODE lands (spec §3) — do not
 * extend this to defaulted params without that gating.
 *
 * Ordering matters: the caller emits the parent object-ness check FIRST, and
 * nested member lines recurse after their own object-ness line, so deeper
 * accesses (`args.pos.x`) are always guarded by an earlier return.
 */
function generateMemberCheckLines(
  accessExpr: string,
  displayPath: string,
  type: TypeDescriptor,
  /** The ARGUMENT these members belong to — error propagation is decided on it. */
  rootExpr: string = accessExpr
): string[] {
  const lines: string[] = []
  if (type.kind !== 'object' || !type.shape) return lines
  for (const [key, memberType] of Object.entries(type.shape)) {
    const memberExpr = memberAccess(accessExpr, key)
    const memberPath = `${displayPath}.${key}`
    const check = seeThrough(memberExpr, memberType)
    if (check) {
      // The contract, not the mechanism: `Book`, not `declared` (#3407).
      const expected = expectedLabel(memberType)
      lines.push(
        // Described as the value a tosijs proxy wraps (failure path only), so the message
        // says what it really is, not "object".
        `if (${check}) return __tjs.typeError(${inQuotes(
          memberPath
        )}, ${inQuotes(expected)}, ${rt(
          '__tv'
        )}(${memberExpr}), undefined, ${rootExpr});`
      )
    }
    if (memberType.kind === 'object' && memberType.shape) {
      lines.push(
        ...generateMemberCheckLines(
          memberExpr,
          memberPath,
          memberType,
          rootExpr
        )
      )
    }
  }
  // A NULLABLE shape (`{…} | null`, and what `fromTS` emits for TS's `T | null`) admits
  // `null` at the object-ness check, so its member reads need their own guard — without it
  // `f(null)` THREW `null is not an object` rather than running (0.14.0 final review, M-1).
  // Recursion puts the guard at every nullable level.
  if (type.nullable && lines.length) {
    return [`if (${accessExpr} != null) {`, ...lines, '}']
  }
  return lines
}

/**
 * The failure-path walk for a list parameter (#3407): the first element that fails, reported
 * at `path[i]` (and, for a shape, at the member that failed), carrying the whole list as
 * `received`. Empty when the elements need no check of their own. Runs only after the
 * list-level check has already failed, so the happy path pays nothing.
 */
function listElementDiagnosis(cv: string, path: string, type: any): string {
  const items = type?.kind === 'array' ? type.items : undefined
  if (!items) return ''
  const check = seeThrough('__e', items)
  if (!check) return ''
  // The index is known when the check runs: `'f.xs[' + __i + '].t'` (see `inQuotes`).
  const at = `${path}[${ELEMENT_INDEX}]`
  const members = generateMemberCheckLines('__e', at, items, cv).join(' ')
  return `if (Array.isArray(${cv})) for (let __i = 0; __i < ${cv}.length; __i++) { const __e = ${cv}[__i]; if (${check}) return __tjs.typeError(${inQuotes(
    at
  )}, ${inQuotes(expectedLabel(items))}, ${rt(
    '__tv'
  )}(__e), undefined, ${cv}); ${members} } `
}

/** In a path, the place of the index of the element being checked: the loop's `__i`. */
const ELEMENT_INDEX = '\0i\0'

/**
 * Text as a string literal of the output. Every name, path, key and label the emitter writes into a
 * check goes through this: pasted between quotes by hand, a folder called `it's`, a Windows path or a
 * parameter typed `"it's" | 'no'` gave a module that did not parse (#4597).
 */
function inQuotes(text: unknown): string {
  return `'${JSON.stringify(String(text))
    .slice(1, -1)
    .replace(/\\"/g, '"')
    .replace(/'/g, "\\'")
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replaceAll(JSON.stringify(ELEMENT_INDEX).slice(1, -1), "' + __i + '")}'`
}

/**
 * What a type error says it EXPECTED.
 *
 * "Expected literal-union" or "Expected declared" names the mechanism instead of the
 * contract, which tells the reader nothing they can act on. A literal union reports its
 * members, so the message is the fix.
 */
function expectedLabel(t: any): string {
  if (t?.kind === 'literal-union' && Array.isArray(t.values)) {
    return t.values.map((v: unknown) => JSON.stringify(v)).join(' | ')
  }
  if (t?.kind === 'union' && Array.isArray(t.members)) {
    const labels = t.members.map((m: any) => expectedLabel(m))
    // `'x' | null | undefined` is a nullable union: the null isn't one of its members
    if (t.nullable && !labels.includes('null'))
      labels.splice(labels.indexOf('undefined') >>> 0, 0, 'null')
    return labels.join(' | ')
  }
  // An ARRAY names its element type. `sum(['a','b'])` used to report "Expected array …
  // got object" — wrong twice over: it IS an array, and `typeof []` is 'object'. The
  // actual side is fixed in the runtime's `describeActual`; this is the expected side,
  // so the pair now reads "Expected array of integer …, got array", which says what is
  // actually wrong.
  if (t?.kind === 'array' && t.items) {
    return `array of ${expectedLabel(t.items)}`
  }
  return t?.typeName ?? t?.kind
}

/**
 * A member or element check that sees through a tosijs proxy (#3406), at no cost on the
 * happy path. A parameter is unwrapped once (`__cv_<name> = __tv(name)`), but a proxy held
 * INSIDE a plain object or list (`{ a: calculator.x }`, `[calculator.x]`) was checked raw
 * and refused. The check is a FAILURE condition, so "fails as-is AND fails unwrapped" only
 * reaches the unwrap after the raw check has already failed. Objects and lists need nothing:
 * `typeof` and `Array.isArray` see through a Proxy, and their members and elements get this
 * same treatment.
 */
function seeThrough(expr: string, type: TypeDescriptor): string | null {
  const raw = generateTypeCheckExpr(expr, type)
  if (!raw) return null
  if (
    type.kind === 'object' ||
    type.kind === 'array' ||
    type.kind === 'function'
  )
    return raw
  const unwrapped = generateTypeCheckExpr('__u', type)
  return `(${raw} && ((__u) => ${unwrapped})(${rt('__tv')}(${expr})))`
}

/**
 * A value's check INCLUDING its members, as one expression (true = invalid): for a list's
 * elements, which cannot use the per-member `if … return` lines a lone object gets
 * (`generateMemberCheckLines`). Recursive, so nested shapes and nested lists are covered; a
 * nullable shape guards its member reads, as `generateMemberCheckLines` does.
 */
function elementCheckExpr(expr: string, type: TypeDescriptor): string | null {
  const own = seeThrough(expr, type)
  if (type.kind !== 'object' || !type.shape) return own
  const members = Object.entries(type.shape)
    .map(([key, memberType]) =>
      elementCheckExpr(memberAccess(expr, key), memberType)
    )
    .filter((c): c is string => !!c)
  if (members.length === 0) return own
  const anyMemberFails = members.join(' || ')
  const guarded = type.nullable
    ? `(${expr} != null && (${anyMemberFails}))`
    : `(${anyMemberFails})`
  return own ? `(${own} || ${guarded})` : guarded
}

/** The name a destructured parameter's argument gets in emitted code (#3432). */
const DESTRUCTURED_ARG = '__tjs_arg'

/**
 * A destructured parameter, moved into the body so its ARGUMENT has a name (#3432).
 *
 *     function d({ w, h }) { … }
 *  -> function d(__tjs_arg) { <check __tjs_arg is an object>; var { w, h } = __tjs_arg; <member checks> … }
 *
 * In the parameter list the argument had no name, so it could not be checked as what it is:
 * an error passed in became a new "got undefined" error instead of passing through, `null`
 * THREW ("Cannot destructure"), and a type error could carry only a member, not the thing
 * passed. Destructuring in the body runs after the checks.
 *
 * The pattern's text is MOVED, not regenerated: the emitter edits inside it (an example
 * default is deleted, a real default kept), so `relocateDestructured` applies the edits that
 * fall inside the pattern (and the default) to that text, and the body receives the result
 * through a marker. `var`, so a body that reassigns a destructured name still can. The
 * default (`({ a = 1 } = {})`) is applied in the body when the argument is `undefined`, and
 * the parameter is written `__tjs_arg = undefined` so `.length` stays 0, as before.
 *
 * One difference, by construction: that default is now evaluated in the BODY's scope, so a
 * default expression naming something the body also declares sees the body's binding (or its
 * TDZ). And a body function declaration that shares a destructured name is overwritten by
 * the `var`, where the parameter would have lost to it. Both are pathological shapes.
 */
interface DestructuredRelocation {
  /** The name the argument gets */
  arg: string
  param: [number, number]
  pattern: [number, number]
  dflt?: [number, number]
  patternMark: string
  defaultMark: string
  prologue: (path: string, declared?: string[]) => string[]
}

function destructuredRelocation(
  param: any,
  A: string,
  id: number
): DestructuredRelocation | undefined {
  if (!param) return undefined
  const pattern = param.type === 'AssignmentPattern' ? param.left : param
  if (pattern?.type !== 'ObjectPattern' && pattern?.type !== 'ArrayPattern')
    return undefined
  const isArray = pattern.type === 'ArrayPattern'
  const dflt = param.type === 'AssignmentPattern' ? param.right : undefined
  const patternMark = `\u0000tjsPattern${id}\u0000`
  const defaultMark = `\u0000tjsDefault${id}\u0000`
  const cv = checkAlias(A)
  return {
    arg: A,
    param: [param.start, param.end],
    pattern: [pattern.start, pattern.end],
    dflt: dflt ? [dflt.start, dflt.end] : undefined,
    patternMark,
    defaultMark,
    prologue: (path, declared = []) => [
      ...(dflt ? [`if (${A} === undefined) ${A} = (${defaultMark});`] : []),
      `const ${cv} = ${rt('__tv')}(${A});`,
      // `({ w, h }: Shape)`: checked against its declared type first, for the better message.
      ...declared,
      // A monadic error is refused here and `typeError` hands it back unchanged.
      isArray
        ? `if (!Array.isArray(${cv})) return __tjs.typeError(${inQuotes(
            path
          )}, 'array', ${A});`
        : `if (typeof ${cv} !== 'object' || ${cv} === null || Array.isArray(${cv}) || __tjs.isMonadicError(${cv})) return __tjs.typeError(${inQuotes(
            path
          )}, 'object', ${A});`,
      `var ${patternMark} = ${A};`,
    ],
  }
}

/**
 * Move each relocated pattern's text into its marker (see `DestructuredRelocation`): the
 * edits inside a pattern or default are applied to that text alone and removed from the
 * list, and the parameter becomes `__tjs_arg`. Returns the edits for `applyEdits`, with the
 * marker replacements appended as edits on the text that holds them.
 */
function relocateDestructured(
  source: string,
  relocations: DestructuredRelocation[],
  edits: SourceEdit[]
): SourceEdit[] {
  if (relocations.length === 0) return edits
  // A zero-width edit exactly ON a boundary belongs outside (text before or after the
  // parameter); anything else touching the range must lie wholly inside a moved part.
  const within = (e: SourceEdit, [s, t]: [number, number]) =>
    e.start === e.end ? e.start > s && e.start < t : e.start >= s && e.end <= t
  const touches = (e: SourceEdit, [s, t]: [number, number]) =>
    e.start === e.end ? e.start > s && e.start < t : e.start < t && e.end > s
  let rest = edits
  const marks: Array<[string, string]> = []
  for (const r of relocations) {
    const moved = (range: [number, number]) => {
      const mine = rest.filter((e) => within(e, range))
      rest = rest.filter((e) => !within(e, range))
      return applyEdits(
        source.slice(range[0], range[1]),
        mine.map((e) => ({
          start: e.start - range[0],
          end: e.end - range[0],
          text: e.text,
        }))
      )
    }
    marks.push([r.patternMark, moved(r.pattern)])
    if (r.dflt) marks.push([r.defaultMark, moved(r.dflt)])
    // Anything else inside the parameter (the shape marker of `({ a }: T = {})`) goes with
    // the text it was in; only an edit crossing the parameter's edge is a conflict.
    rest = rest.filter((e) => !within(e, r.param))
    const stray = rest.find((e) => touches(e, r.param))
    if (stray)
      throw new Error(
        `tjs internal: an edit at ${stray.start}-${stray.end} straddles a destructured parameter being moved (${r.param[0]}-${r.param[1]})`
      )
    rest.push({
      start: r.param[0],
      end: r.param[1],
      text: r.dflt ? `${r.arg} = undefined` : r.arg,
    })
  }
  // The markers sit inside inserted preamble text; replace them in those edits.
  return rest.map((e) => {
    if (!e.text.includes('\u0000')) return e
    let text = e.text
    for (const [mark, value] of marks) text = text.split(mark).join(value)
    return { ...e, text }
  })
}

/**
 * The shape marker the parser leaves after a TS-style destructured pattern,
 * `({ w, h } <marker comment holding "__tjs_shape:Shape">)`: its text, its span, and the
 * pattern as a label.
 */
function destructuredShapeMarker(
  param: any,
  source: string
): { text: string; start: number; end: number; label: string } | undefined {
  if (!param) return undefined
  const pattern = param.type === 'AssignmentPattern' ? param.left : param
  if (pattern?.type !== 'ObjectPattern' && pattern?.type !== 'ArrayPattern')
    return undefined
  const after = source.slice(pattern.end)
  const m = after.match(/^\s*\/\*([^]*?)\*\//)
  if (!m || !m[1].startsWith(DESTRUCTURED_SHAPE_MARK)) return undefined
  const lead = m[0].indexOf('/*')
  return {
    text: fromMarkerText(m[1].slice(DESTRUCTURED_SHAPE_MARK.length).trim()),
    start: pattern.end + lead,
    end: pattern.end + m[0].length,
    label: source.slice(pattern.start, pattern.end).replace(/\s+/g, ' '),
  }
}

/**
 * The marker the parser leaves for `name: Type = default` (#3596), between the name and its
 * default: its text and span.
 */
function typedDefaultMarker(
  param: any,
  source: string
): { text: string; start: number; end: number } | undefined {
  if (param?.type !== 'AssignmentPattern' || param.left?.type !== 'Identifier')
    return undefined
  const between = source.slice(param.left.end, param.right.start)
  const m = between.match(/\/\*([^]*?)\*\//)
  if (!m || !m[1].startsWith(TYPED_DEFAULT_MARK)) return undefined
  const start = param.left.end + (m.index ?? 0)
  return {
    text: fromMarkerText(m[1].slice(TYPED_DEFAULT_MARK.length).trim()),
    start,
    end: start + m[0].length,
  }
}

/**
 * The marker the parser leaves in a rest parameter, `...<marker "__tjs_rest:[0]">xs`: its text
 * and span. Looked for between the `...` and what it collects, so inside this parameter's own
 * node: it is this parameter's and no other's.
 */
function restTypeMarker(
  param: any,
  source: string
): { text: string; start: number; end: number } | undefined {
  if (param?.type !== 'RestElement' || !param.argument) return undefined
  const from = param.start + '...'.length
  const m = /^\/\*([^]*?)\*\//.exec(source.slice(from, param.argument.start))
  if (!m || !m[1].startsWith(REST_TYPE_MARK)) return undefined
  return {
    text: fromMarkerText(m[1].slice(REST_TYPE_MARK.length)),
    start: from,
    end: from + m[0].length,
  }
}

/** The checks of `({ w, h }: Shape)`'s argument against `Shape`, as for any parameter. */
function destructuredArgChecks(
  type: TypeDescriptor | undefined,
  path: string,
  A: string = DESTRUCTURED_ARG
): string[] {
  if (!type) return []
  const cv = checkAlias(A)
  const check = generateTypeCheckExpr(cv, type)
  return [
    ...(check
      ? [
          // A failing list names its element, as an ordinary list parameter does (#3407).
          `if (${check}) { ${listElementDiagnosis(
            cv,
            path,
            type
          )}return __tjs.typeError(${inQuotes(path)}, ${inQuotes(
            expectedLabel(type)
          )}, ${A}); }`,
        ]
      : []),
    ...generateMemberCheckLines(cv, path, type, A),
  ]
}

/**
 * A destructured parameter's NAME in the metadata: its binding pattern with the names only,
 * `{ w, h }` (a rename by its key, a rest as `...rest`). Not the source text, whose members
 * carry examples (`{ w = 0 }` after preprocessing), which a `.d.ts` may not contain.
 */
function patternLabel(pattern: any): string {
  if (pattern.type === 'ArrayPattern')
    return `[ ${(pattern.elements ?? [])
      .map((e: any) =>
        !e
          ? ''
          : e.type === 'RestElement'
          ? `...${e.argument?.name ?? 'rest'}`
          : e.type === 'AssignmentPattern'
          ? e.left?.name ?? '_'
          : e.name ?? '_'
      )
      .join(', ')} ]`
  const names = (pattern.properties ?? []).map((p: any) =>
    p.type === 'RestElement'
      ? `...${p.argument?.name ?? 'rest'}`
      : p.key?.type === 'Identifier'
      ? p.key.name
      : JSON.stringify(String(p.key?.value))
  )
  return `{ ${names.join(', ')} }`
}

/**
 * The type a TS-style destructured annotation names (`{ w: 0 }`, `R`, `R | null`), read the
 * way an ordinary parameter's example is: `parseParameter` on `(__tjs_arg = <text>) => 0`.
 * `undefined` when the text does not parse.
 */
function annotationType(text: string): TypeDescriptor | undefined {
  try {
    const expr: any = parseExpressionAt(
      `(${DESTRUCTURED_ARG} = ${text}) => 0`,
      0,
      { ecmaVersion: 'latest' }
    )
    return parseParameter(expr.params[0], new Set([DESTRUCTURED_ARG])).type
  } catch {
    return undefined
  }
}

/**
 * The member checks of a destructured parameter, run after its argument was checked and
 * destructured, so the members are in scope. A failure carries the ARGUMENT (`arg`) as
 * `received`. Shared by a lone destructured parameter and one beside others.
 */
function destructuredMemberLines(
  members: Record<string, TypeDescriptor>,
  required: Set<string>,
  pathBase: string,
  arg?: string
): string[] {
  const lines: string[] = []
  const root = arg ? `, undefined, ${arg}` : ''
  for (const [fieldName, fieldType] of Object.entries(members)) {
    const path = `${pathBase}.${fieldName}`
    // Checked through `__tv`, so a tosijs proxy is checked as the value it wraps; the body
    // still receives the field itself.
    const cv = checkAlias(fieldName)
    const typeCheck = generateTypeCheckExpr(cv, fieldType)
    if (!typeCheck) continue
    const expectedType = expectedLabel(fieldType)
    lines.push(`const ${cv} = ${rt('__tv')}(${fieldName});`)
    if (required.has(fieldName)) {
      lines.push(
        `if (${typeCheck}) return __tjs.typeError(${inQuotes(path)}, ${inQuotes(
          expectedType
        )}, ${cv}${root});`,
        ...generateMemberCheckLines(cv, path, fieldType, arg)
      )
    } else {
      lines.push(
        `if (${cv} !== undefined && ${typeCheck}) return __tjs.typeError(${inQuotes(
          path
        )}, ${inQuotes(expectedType)}, ${cv}${root});`
      )
    }
  }
  return lines
}

/**
 * A default's declared Types as VALUES (#3411): each `{ unresolved: 'Book' }` naming a Type
 * declared in this module becomes "a Type" (checked as a function, which a Type is), through
 * lists, shapes and unions. Everything else is left as it was.
 */
function typeValuesIn(t: any, declaredTypes: Set<string>): any {
  if (!t || typeof t !== 'object') return t
  if (t.unresolved && declaredTypes.has(String(t.unresolved)))
    // `typeName` is only the label ("Expected Type"); the check is the function check.
    return {
      kind: 'function',
      typeName: 'Type',
      ...(t.nullable ? { nullable: true } : {}),
    }
  if (t.kind === 'array' && t.items)
    return { ...t, items: typeValuesIn(t.items, declaredTypes) }
  if (t.kind === 'object' && t.shape)
    return {
      ...t,
      shape: Object.fromEntries(
        Object.entries(t.shape).map(([k, v]) => [
          k,
          typeValuesIn(v, declaredTypes),
        ])
      ),
    }
  if (t.kind === 'union' && Array.isArray(t.members))
    return {
      ...t,
      members: t.members.map((m: any) => typeValuesIn(m, declaredTypes)),
    }
  return t
}

/** `__why` and its helpers, inlined into emitted code that names a declared Type (#3597). */
// DESCEND FIRST, then ask (#3619, rc.10 review). This asked `__match(v, ex)` -- does the whole
// subtree pass? -- at every named Type BEFORE descending, so a rejection cost subtree x depth
// (37x the accept at depth 60). Now the shape walk goes first: a mismatch it finds is the
// answer, with no `__match` on the way down. `__match` is asked only where the walk found
// nothing (a predicate refusing a well-shaped value), and at most 16 times per explanation:
// past that the explainer says nothing for that node, so the error keeps its plain message.
// An explanation is best-effort; its cost has to be a promise. Oracle: why-cost.test.ts.
export const WHY_SOURCE =
  "function __gotK(v){return v===null?'null':Array.isArray(v)?'array':typeof v}function __why(T,v){try{if(!T||typeof T.check!=='function')return;const r=T.check(v);if(r===true)return;if(typeof r==='string')return r;return T.__ex!==undefined?__whyEx(v,T.__ex,'',0,{m:16}):undefined}catch(e){return}}function __whyMatch(v,ex,b){return b.m-->0?__match(v,ex):undefined}function __whyEx(v,ex,at,d,b){const no=m=>at?at+': '+m:undefined;if(d>64||ex===undefined)return;if(ex===null)return v===null?undefined:no('expected null, got '+__gotK(v));if(ex&&typeof ex==='object'&&ex.__k){if(ex.__k==='ref'){const t=typeof ex.peek==='function'?ex.peek():undefined;if(t&&(typeof t==='object'||typeof t==='function')&&t!==ex){const w=__whyEx(v,t,at,d+1,b);if(w)return w}return __whyMatch(v,ex,b)===false?no('expected '+ex.name):undefined}return __whyMatch(v,ex,b)===false?no('no alternative matched, got '+__gotK(v)):undefined}if(ex&&(typeof ex==='object'||typeof ex==='function')&&ex.__runtimeType){if(ex.__ex!==undefined){const w=__whyEx(v,ex.__ex,at,d+1,b);if(w)return w}return __whyMatch(v,ex,b)===false?no('expected '+(ex.description||'a matching value')):undefined}const t=typeof ex;if(t==='number'){if(typeof v!=='number')return no('expected number, got '+__gotK(v));if(Number.isInteger(ex)&&!Number.isInteger(v))return no('expected integer, got '+v);return}if(t==='string'||t==='boolean')return typeof v===t?undefined:no('expected '+t+', got '+__gotK(v));if(t==='function')return typeof v==='function'?undefined:no('expected function, got '+__gotK(v));if(Array.isArray(ex)){if(!Array.isArray(v))return no('expected array, got '+__gotK(v));if(!ex.length)return;for(let i=0;i<v.length;i++){const w=__whyEx(v[i],ex[0],at+'['+i+']',d+1,b);if(w)return w}return}if(t==='object'){if(!v||typeof v!=='object'||Array.isArray(v))return no('expected object, got '+__gotK(v));for(const k of Object.keys(ex)){const kat=at?at+'.'+k:k;if(!(k in v)){if(typeof __kOpt==='function'&&__kOpt(ex[k]))continue;return kat+': missing'}const w=__whyEx(v[k],ex[k],kat,d+1,b);if(w)return w}return}return v===ex?undefined:no('expected '+JSON.stringify(ex))}"

/** The name a parameter's checks read (see `__tv`): `p` → `__cv_p`. */
function checkAlias(name: string): string {
  return `__cv_${name}`
}

function generateTypeCheckExpr(
  fieldPath: string,
  type: TypeDescriptor
): string | null {
  let check: string | null

  switch (type.kind) {
    case 'string':
      // A regexp-derived string type checks BOTH stringness and the pattern.
      check = type.pattern
        ? `(typeof ${fieldPath} !== 'string' || !new RegExp(${JSON.stringify(
            type.pattern
          )}, ${JSON.stringify(type.flags ?? '')}).test(${fieldPath}))`
        : `typeof ${fieldPath} !== 'string'`
      break
    case 'number':
      check = `typeof ${fieldPath} !== 'number'`
      break
    case 'integer':
      check = `(typeof ${fieldPath} !== 'number' || !Number.isInteger(${fieldPath}))`
      break
    case 'non-negative-integer':
      check = `(typeof ${fieldPath} !== 'number' || !Number.isInteger(${fieldPath}) || ${fieldPath} < 0)`
      break
    // A bigint is NOT a number: `typeof 10n === 'bigint'`, and the two do not mix under
    // arithmetic. Mapping it to `number` (as this did) rejected every bigint AND accepted
    // every number — inverted in both directions at once.
    case 'bigint':
      check = `typeof ${fieldPath} !== 'bigint'`
      break
    case 'boolean':
      check = `typeof ${fieldPath} !== 'boolean'`
      break
    case 'null':
      return `${fieldPath} !== null` // nullable doesn't apply to null itself
    case 'undefined':
      return `${fieldPath} !== undefined`
    case 'array': {
      // Always require an Array. If item type is known and non-trivial,
      // also validate every item — `arr: [0]` means "array of integers",
      // not "any array". Without this, a function returning
      // `[MonadicError, MonadicError]` would pass the `: [0]` return-
      // type check (it's an array) and surface a confusing array-of-
      // errors to the caller.
      //
      // An element that is an object SHAPE is checked member by member, as a lone object
      // parameter is (#3403): `[{ title: '', pages: 0 }]` used to check only that each
      // element was an object, so `[{ title: 'C' }]` passed.
      const itemCheck =
        type.items && type.items.kind !== 'any'
          ? elementCheckExpr('__a', type.items)
          : null
      if (itemCheck) {
        check = `(!Array.isArray(${fieldPath}) || ${fieldPath}.some(__a => ${itemCheck}))`
      } else {
        check = `!Array.isArray(${fieldPath})`
      }
      break
    }
    case 'object':
      // For nested objects, just check it's an object (deep validation is separate). A
      // MonadicError is an object, but never an object SHAPE: without this, `o: {}` and an
      // all-optional shape ran their bodies on an upstream error instead of propagating it.
      check = `(typeof ${fieldPath} !== 'object' || ${fieldPath} === null || Array.isArray(${fieldPath}) || __tjs.isMonadicError(${fieldPath}))`
      break
    case 'function':
      // Shape isn't validated at call time (we don't introspect arity or
      // call the function with probes) — just check it IS callable.
      check = `typeof ${fieldPath} !== 'function'`
      break
    case 'literal-union': {
      const vals = (type as any).values as unknown[]
      if (!vals?.length) return null
      // Membership is the language's `==`, so this cannot be a `Set.has` or a `===` chain:
      // both are SameValueZero and would reject `new String('yes')` for `'yes' | 'no'`,
      // and `undefined` for a union containing `null`. `__oneOf` canonicalises the probe
      // the same way the members were canonicalised at inference time.
      check = `!${RT_NS}.__oneOf(${fieldPath}, ${JSON.stringify(vals)})`
      break
    }
    case 'union': {
      const members = (type as any).members as TypeDescriptor[]
      const checks = members.map((m) => generateTypeCheckExpr(fieldPath, m))
      // ALL OR NOTHING. These are FAILURE conditions ANDed together, so the value is
      // rejected only when it fails every member — and dropping an uncheckable member
      // therefore makes the union STRICTER, rejecting values that member would have
      // allowed. Silently narrowing a type is worse than not checking it, and it breaks
      // TJS ⊇ JS: legal code would start returning errors.
      if (checks.length === 0 || checks.some((c) => c === null)) return null
      check = `(${checks.join(' && ')})`
      break
    }
    case 'declared':
      // A `Type X {…}` declared in this module. `X.check(v)` already composes the
      // example-inferred structure with the declared predicate — structure first, so the
      // predicate can assume the shape rather than defending itself — and it gets `null`
      // right, which a raw `typeof v === 'object'` does not.
      //
      // Guarded on the binding being INITIALISED, because a Type declared after the
      // function that names it is in TDZ for any call made during module evaluation. The
      // intent is to degrade to "unchecked" there — a legal JS ordering must not become a
      // crash (TJS ⊇ JS).
      //
      // `typeof X` did NOT do that. `typeof` is only safe for an UNDECLARED identifier; a
      // declared `const` in TDZ throws `ReferenceError: Cannot access 'X' before
      // initialization` from the `typeof` itself. So the guard threw the very error it was
      // written to prevent, at module load, and the comment describing the behaviour sat
      // directly above the code contradicting it.
      //
      // The sentinel is a hoisted `var`, emitted immediately after each declared type (see
      // `declaredTypeSentinels`). `var` initialises to `undefined` at scope entry, so
      // reading it before the declaration is falsy rather than fatal, and the check
      // short-circuits before it can touch the type binding. Zero runtime cost — no
      // closure, no try/catch on a path that runs per argument per call.
      check = type.typeName
        ? `(typeof ${sentinelName(
            type.typeName
          )} !== 'undefined' && ${sentinelName(type.typeName)} && !${
            type.typeName
          }.check(${fieldPath}))`
        : null
      break
    case 'declared-import': {
      // A Type IMPORTED from another module (#46).
      //
      // `declaredTypes` is populated per-module, so an imported name was not promotable and
      // the annotation degraded to `any` — an imported predicate could be CALLED but not
      // used as a type. That is the difference between publishing predicate helpers and
      // publishing a type LIBRARY, and it capped `Matches`/`Range`/`Within` at being
      // built-ins nobody else could write.
      //
      // Checked at RUNTIME rather than resolved statically, deliberately: knowing the type
      // at build time would need cross-module analysis, and the alternative to paying for a
      // runtime check is degrading to `any`, which is how this got missed in the first
      // place.
      //
      // No sentinel here — those are emitted per declared type in THIS module. An import
      // binding is initialised before any function in the module body can run, so reading
      // it inside a call is safe; the shape guard covers a binding that turns out not to be
      // a runtime type at all (a plain function, a value) rather than throwing on it.
      const n = (type as { typeName?: string }).typeName
      check = n
        ? `(${n} && typeof ${n}.check === 'function' && ${n}.check(${fieldPath}) !== true)`
        : null
      break
    }
    case 'declared-binding': {
      // A module-level `const` that may hold a runtime type (#45): the import's runtime shape
      // guard, behind the `declared` sentinel, because unlike an import binding a `const` is
      // in TDZ until its line runs (see the `declared` case for why `typeof` cannot guard it).
      const n = (type as { typeName?: string }).typeName
      check = n
        ? `(typeof ${sentinelName(n)} !== 'undefined' && ${sentinelName(
            n
          )} && ${n} && typeof ${n}.check === 'function' && ${n}.check(${fieldPath}) !== true)`
        : null
      break
    }
    case 'any':
      return null // No check needed
    default:
      return null
  }

  // If type is nullable, allow null to pass
  if (check && type.nullable) {
    check = `(${fieldPath} !== null && ${check})`
  }

  return check
}

// Alias for backward compatibility with other functions that use this
const generateTypeCheck = generateTypeCheckExpr

/** Kinds checkType can validate by string name (no RuntimeType needed). */
const SIMPLE_KINDS = new Set([
  'string',
  'number',
  'integer',
  'non-negative-integer',
  'bigint',
  'boolean',
  'function',
  'any',
  'undefined',
  'null',
  'object', // checkType handles this via typeof
])

/**
 * Generate a `__tjs.checkFnShape(...)` call that validates a passed-in
 * function's declared shape against the expected shape ONCE at pass time.
 * On mismatch the param is reassigned to a MonadicError; the
 * `if (__tjs.isMonadicError(param)) return param` emitted right after it
 * propagates it. On match the param is unchanged. Untyped functions
 * (no `__tjs` metadata — anonymous arrows) pass through unchanged.
 *
 * Returns null when the expected shape can't be represented as simple
 * TypeSpec strings, or when there's nothing useful to check (all-`any`).
 */
function generateFunctionShapeCheck(
  paramName: string,
  type: TypeDescriptor,
  path: string
): string | null {
  const fnParams = (type.params ?? []) as Array<{
    name: string
    type: TypeDescriptor
  }>
  const fnReturns = type.returns ?? { kind: 'any' as const }
  const paramKinds = fnParams.map((p) => p.type?.kind)
  const allSimple =
    paramKinds.every((k) => k && SIMPLE_KINDS.has(k)) &&
    SIMPLE_KINDS.has(fnReturns.kind)
  const hasUsefulCheck =
    paramKinds.some((k) => k !== 'any') || fnReturns.kind !== 'any'
  if (!allSimple || !hasUsefulCheck) return null
  const paramTypesJson = JSON.stringify(paramKinds)
  return `if (typeof ${paramName} === 'function') ${paramName} = __tjs.checkFnShape(${paramName}, ${paramTypesJson}, ${inQuotes(
    fnReturns.kind
  )}, ${inQuotes(path)});`
}

/**
 * Generate the complete function wrapper with inline validation
 *
 * For destructured object params, this generates:
 *
 *   const _original_funcName = funcName
 *   funcName = function(__input) {
 *     if (typeof __input !== 'object' || __input === null || ...) {
 *       return __tjs.typeError('funcName.input', 'object', __input)
 *     }
 *     return _original_funcName.call(this, __input)
 *   }
 *
 * For single named object params, same pattern with the actual param name.
 */
/**
 * `:?` — validate the RETURN value at runtime.
 *
 * This used to emit nothing. `:?` set `safeReturn: true` in the `__tjs` metadata and
 * that was all: the flag was descriptive, nothing read it, and
 * `function bad(x: 0):? 0 { return 'not a number' }` returned the string at runtime.
 * The build-time signature test caught it, so the failure was invisible to anyone
 * reading the docs, which describe `:?` as "runs the test AND runtime validation".
 *
 * It is the output half of the cheap-validation pattern: an O(1) refinement on the way
 * in (`things: NonEmpty`) plus an O(1) check on the way out is a COMPLETE guarantee
 * about what the function contributes to the program, at a fraction of the cost of
 * scanning every element. That argument only holds if the return is actually checked.
 *
 * Emitted as a wrapper rather than by rewriting `return` statements: every exit path is
 * covered without touching the body, which keeps source positions intact.
 *
 * A `MonadicError` passes through unchecked — an error is a legitimate return value in
 * this language, and re-reporting it as a type error would bury the original cause.
 */
function generateReturnValidationWrapper(
  funcName: string,
  types: TJSTypeInfo,
  sourceStr: string,
  isAsync: boolean,
  /** Keys written `key = value` in the return type: optional, may be absent */
  defaultKeys: string[] = []
): string | null {
  if (!types.returns) return null

  // Checked as the value a tosijs proxy wraps (#3406); the caller still receives `__r`
  // itself, so a returned model stays live.
  const check = generateTypeCheckExpr('__rv', types.returns)
  if (!check) return null // `any` and friends — nothing to assert

  // The label parameters use (`Book`, `array of Book`, a union's members), not the
  // descriptor's kind (`declared`).
  const expected = expectedLabel(types.returns)
  const path = `${sourceStr}:${funcName}:return`
  // Member checks too (#3408). The return check tested only the outer kind, so
  // `:? { top: 0 }` returned `{ top: 'x' }` unrefused, and so did `:? { top: Book }`.
  // A key written `key = value` (a return DEFAULT) may be absent: its type, or undefined.
  const shape = types.returns.shape
  const memberType =
    shape && defaultKeys.length
      ? {
          ...types.returns,
          shape: Object.fromEntries(
            Object.entries(shape).map(([k, t]) => [
              k,
              defaultKeys.includes(k)
                ? ({
                    kind: 'union',
                    members: [t, { kind: 'undefined' }],
                  } as TypeDescriptor)
                : t,
            ])
          ),
        }
      : types.returns
  const memberLines = generateMemberCheckLines('__rv', path, memberType, '__r')

  // Only unwrap for a DECLARED async function. Duck-typing any thenable would silently
  // check the resolved value of a sync function that legitimately returns a promise,
  // which is a different assertion than the one written.
  const call = `_tjsret_${funcName}.apply(this, __a)`
  const body = isAsync
    ? `const __p = ${call}\n  return __p && typeof __p.then === 'function' ? __p.then(__validate_${funcName}) : __validate_${funcName}(__p)`
    : `return __validate_${funcName}(${call})`

  return `
const _tjsret_${funcName} = ${funcName}
function __validate_${funcName}(__r) {
  if (__tjs.isMonadicError(__r)) return __r
  const __rv = ${rt('__tv')}(__r)
  if (${check}) return __tjs.typeError(${inQuotes(path)}, ${inQuotes(
    expected
  )}, __rv, undefined, __r)
  ${memberLines.join('\n  ')}
  return __r
}
${funcName} = function (...__a) {
  ${body}
}
`.trim()
}

export function generateInlineWrapper(
  funcName: string,
  types: TJSTypeInfo,
  safety: SafetyOptions = {}
): string | null {
  // Check if we can use inline validation
  if (!canUseInlineValidation(types)) return null

  // Unsafe functions don't need wrappers
  if (safety.unsafe) return null

  // Destructured params: use __input as the wrapper param name
  if (types.isDestructuredParam && types.destructuredShape) {
    const paramName = '__input'
    const shape = types.destructuredShape
    const requiredFields = types.destructuredRequired || new Set()

    const validation = generateInlineValidation(
      funcName,
      paramName,
      shape,
      requiredFields
    )
    if (!validation) return null

    return `
const _original_${funcName} = ${funcName}
${funcName} = function(${paramName}) {
  ${validation}
  return _original_${funcName}.call(this, ${paramName})
}
`.trim()
  }

  // Positional params path (primitives or single object param)
  const params = Object.entries(types.params)

  // Check if it's a single object param with shape
  if (params.length === 1) {
    const [paramName, param] = params[0]
    if (param.type.kind === 'object' && param.type.shape) {
      // Single named object param
      const shape = param.type.shape
      const requiredFields = new Set<string>()
      for (const [fieldName] of Object.entries(shape)) {
        requiredFields.add(fieldName)
      }

      const validation = generateInlineValidation(
        funcName,
        paramName,
        shape,
        requiredFields
      )
      if (!validation) return null

      return `
const _original_${funcName} = ${funcName}
${funcName} = function(${paramName}) {
  ${validation}
  return _original_${funcName}.call(this, ${paramName})
}
`.trim()
    }
  }

  // Generate validation for positional primitive params
  const validation = generatePositionalValidation(funcName, params)
  if (!validation) return null

  const paramNames = params.map(([name]) => name).join(', ')
  return `
const _original_${funcName} = ${funcName}
${funcName} = function(${paramNames}) {
  ${validation}
  return _original_${funcName}.call(this, ${paramNames})
}
`.trim()
}

/**
 * Generate validation for positional (primitive) params
 */
function generatePositionalValidation(
  funcName: string,
  params: [string, ParameterDescriptor][]
): string | null {
  const lines: string[] = []

  for (const [paramName, param] of params) {
    const typeCheck = generateTypeCheck(paramName, param.type)
    if (typeCheck) {
      const path = `${funcName}.${paramName}`
      const expectedType = param.type.typeName ?? param.type.kind
      if (param.required) {
        lines.push(
          `if (${typeCheck}) return __tjs.typeError(${inQuotes(
            path
          )}, ${inQuotes(expectedType)}, ${paramName});`
        )
      } else {
        lines.push(
          `if (${paramName} !== undefined && ${typeCheck}) return __tjs.typeError(${inQuotes(
            path
          )}, ${inQuotes(expectedType)}, ${paramName});`
        )
      }
    }
  }

  if (lines.length === 0) return null

  return lines.join('\n  ')
}

// =============================================================================
// Transpile-time Test Execution
// =============================================================================

/**
 * Fuzzy comparison for floating point numbers
 */

/**
 * Prepend `import { Eval, SafeFunction } from 'tjs-lang'` — but only for names the module
 * actually CALLS and does not already have a binding for.
 *
 * Two conditions, and both are load-bearing:
 *
 *  1. **Called as a bare identifier.** `Eval(x)` qualifies; `o.Eval(x)` does not, and
 *     neither does the mere word `Eval` appearing as an argument or a property name.
 *  2. **Not already bound anywhere in the module.** An import, a function declaration, a
 *     `const`/`let`/`var`, a class, or a parameter with that name all mean the author has
 *     their own `Eval` and injecting ours would be a duplicate declaration — a hard
 *     SyntaxError, not a subtle bug.
 *
 * Condition 2 is deliberately whole-module rather than scope-precise. A local binding named
 * `Eval` in one function alongside a genuine free `Eval()` call in another is vanishingly
 * rare; emitting a module that does not parse is not. When the two conflict, decline to
 * inject: the author gets an "Eval is not defined" naming exactly what to import, which is
 * a diagnosis. A duplicate-declaration SyntaxError in generated code is a puzzle.
 *
 * If the code cannot be parsed we inject nothing. It is about to fail to parse for the
 * caller too, and adding an import to broken output only obscures where the break is.
 */
/**
 * Every name the module BINDS, and every name it CALLS as a bare identifier.
 *
 * Returns `null` when the source cannot be parsed — which callers must treat as "I do not
 * know", never as "nothing is bound". The distinction matters: this drives two decisions
 * (whether to inject an import, whether to emit a runtime alias) and both must decline
 * rather than guess, because guessing produces a module that does not load.
 *
 * `bound` is scope-INSENSITIVE (a name bound anywhere counts) and drives the import
 * decision. `topBound` is only the module's own top-level bindings, and drives the runtime
 * aliases — because a module-scope `const Is = …` collides with a top-level binding and
 * nothing else. A nested `function f(Type) {…}` shadows harmlessly inside `f` and must not
 * cost the file its ambient `Type`, which is what the coarser set would have done.
 */
function collectNames(code: string): {
  bound: Set<string>
  called: Set<string>
  topBound: Set<string>
  /** Every identifier the walk reaches: references and bindings, never a non-computed
   *  property key or member name, a label, or a string. */
  referenced: Set<string>
} | null {
  let program: Program
  try {
    program = acornParse(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowReturnOutsideFunction: true,
    }) as unknown as Program
  } catch {
    return null
  }

  const bound = new Set<string>()
  const called = new Set<string>()
  const referenced = new Set<string>()

  const bindPattern = (node: any): void => {
    if (!node) return
    switch (node.type) {
      case 'Identifier':
        bound.add(node.name)
        break
      case 'ObjectPattern':
        for (const p of node.properties) {
          bindPattern(p.type === 'RestElement' ? p.argument : p.value)
        }
        break
      case 'ArrayPattern':
        for (const el of node.elements) bindPattern(el)
        break
      case 'AssignmentPattern':
        bindPattern(node.left)
        break
      case 'RestElement':
        bindPattern(node.argument)
        break
    }
  }

  walk.full(program, (node: any) => {
    switch (node.type) {
      case 'ImportSpecifier':
      case 'ImportDefaultSpecifier':
      case 'ImportNamespaceSpecifier':
        bound.add(node.local.name)
        break
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ClassDeclaration':
        if (node.id) bound.add(node.id.name)
        if (node.params) for (const p of node.params) bindPattern(p)
        break
      case 'ArrowFunctionExpression':
        for (const p of node.params) bindPattern(p)
        break
      case 'VariableDeclarator':
        bindPattern(node.id)
        break
      case 'CallExpression':
        if (node.callee?.type === 'Identifier') called.add(node.callee.name)
        break
      case 'Identifier':
        referenced.add(node.name)
        break
    }
  })

  // Top-level bindings only — the set a module-scope `const` can actually collide with.
  const topBound = new Set<string>()
  const bindTop = (node: any): void => {
    if (!node) return
    const seen = new Set<string>()
    const collect = (p: any): void => {
      if (!p) return
      switch (p.type) {
        case 'Identifier':
          seen.add(p.name)
          break
        case 'ObjectPattern':
          for (const q of p.properties)
            collect(q.type === 'RestElement' ? q.argument : q.value)
          break
        case 'ArrayPattern':
          for (const el of p.elements) collect(el)
          break
        case 'AssignmentPattern':
          collect(p.left)
          break
        case 'RestElement':
          collect(p.argument)
          break
      }
    }
    switch (node.type) {
      case 'ImportDeclaration':
        for (const s of node.specifiers) topBound.add(s.local.name)
        return
      case 'FunctionDeclaration':
      case 'ClassDeclaration':
        if (node.id) topBound.add(node.id.name)
        return
      case 'VariableDeclaration':
        for (const d of node.declarations) collect(d.id)
        break
      case 'ExportNamedDeclaration':
      case 'ExportDefaultDeclaration':
        bindTop(node.declaration)
        return
    }
    for (const n of seen) topBound.add(n)
  }
  for (const stmt of (program as any).body ?? []) bindTop(stmt)

  return { bound, called, topBound, referenced }
}

/**
 * `wasmBuffer` for a file that names it without being the file whose wasm installs it
 * (`globalThis.wasmBuffer`, js-wasm.ts, emitted only where a wasm block uses memory). It
 * defers to that one at CALL time, so load order does not matter, and otherwise allocates an
 * ordinary typed array: what the installed one does when wasm memory is unavailable.
 */
const WASM_BUFFER_STANDIN =
  'const wasmBuffer = function (Ctor, len) { const w = globalThis.wasmBuffer; ' +
  'return typeof w === "function" && w !== wasmBuffer ? w(Ctor, len) : new Ctor(len) };\n'

/**
 * Matches a TJS ambient name standing as an identifier: not after a word character, a dollar
 * sign or a dot, and not followed by a word character or a dollar sign. `__tjs` is left out:
 * the emitter's own output references it, a module with a runtime binds it, and otherwise it
 * is the installed runtime's global.
 */
const AMBIENT_REF = new RegExp(
  `(?<![\\w$.])(?:${[...TJS_AMBIENT_NAMES]
    .filter((n) => n !== '__tjs')
    .join('|')})(?![\\w$])`,
  'g'
)

/**
 * The TJS ambient names (TJS_AMBIENT_NAMES) the module and its test and mock bodies reference.
 * A regex finds candidates, usually none, so most files are never parsed for this. In the
 * module the AST decides, so a name in a string or a comment, or one the file binds at top
 * level, pulls nothing in. Test and mock bodies are fragments: scanned with literals and
 * comments masked. Over-inclusion (a local binding of the name) costs bytes, never behaviour.
 */
function ambientReferences(
  code: string,
  names: () => ReturnType<typeof collectNames>,
  bodies: string[]
): Set<string> {
  const out = new Set<string>()
  const inCode = new Set(code.match(AMBIENT_REF) ?? [])
  if (inCode.size) {
    const n = names()
    for (const name of inCode)
      if (!n || (n.referenced.has(name) && !n.topBound.has(name))) out.add(name)
  }
  for (const body of bodies)
    for (const name of maskLiterals(body).match(AMBIENT_REF) ?? [])
      out.add(name)
  return out
}

function addSafeEvalImports(code: string): string {
  const CANDIDATES = ['Eval', 'SafeFunction'] as const

  // Cheap pre-filter: skip the parse entirely for the overwhelming majority of modules.
  if (!CANDIDATES.some((n) => code.includes(n))) return code

  const names = collectNames(code)
  if (!names) return code

  // Referenced, not only called (0.14.3 review, M1): `const run = Eval` needs it too.
  const needed = CANDIDATES.filter(
    (n) => names.referenced.has(n) && !names.bound.has(n)
  )
  return needed.length
    ? `import { ${needed.join(', ')} } from 'tjs-lang';\n` + code
    : code
}

/** What a constant may be given that turns out to be a runtime type. See `typeBindings`. */
const MAY_GIVE_A_TYPE = new Set([
  'CallExpression',
  'AwaitExpression',
  'Identifier',
  'MemberExpression',
])

/** The names a `const` pattern declares that may hold a type, as far as its value can be read in the source. */
function typeNames(p: any, init: any, out: Set<string>): Set<string> {
  if (p?.type === 'Identifier')
    return MAY_GIVE_A_TYPE.has(init?.type) ? out.add(p.name) : out
  const written = init?.properties ?? init?.elements
  if (
    !p ||
    (p.type === 'ObjectPattern'
      ? init?.type !== 'ObjectExpression'
      : p.type !== 'ArrayPattern' || init?.type !== 'ArrayExpression') ||
    written.some(
      (x: any) =>
        x?.type === 'SpreadElement' || x?.computed || x?.kind === 'get'
    )
  )
    return patternNames(p, out)
  const keyOf = (x: any) => String(x.key.name ?? x.key.value)
  for (const [i, part] of (p.properties ?? p.elements).entries()) {
    // (one with a default may hold either)
    const target = part?.type === 'Property' ? part.value : part
    if (target?.type === 'RestElement' || target?.type === 'AssignmentPattern')
      patternNames(target, out)
    else if (part?.computed) patternNames(target, out)
    else
      typeNames(
        target,
        p.type === 'ArrayPattern'
          ? written[i]
          : written.findLast((x: any) => keyOf(x) === keyOf(part))?.value,
        out
      )
  }
  return out
}

/** Names a binding pattern declares: `a`, `{ a, b: c }`, `[a, ...b]`, `a = 1`. */
function patternNames(p: any, out: Set<string>): Set<string> {
  if (!p) return out
  if (p.type === 'Identifier') out.add(p.name)
  else if (p.type === 'ObjectPattern')
    for (const prop of p.properties)
      patternNames(
        prop.type === 'RestElement' ? prop.argument : prop.value,
        out
      )
  else if (p.type === 'ArrayPattern')
    for (const el of p.elements) patternNames(el, out)
  else if (p.type === 'RestElement') patternNames(p.argument, out)
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out)
  return out
}

/** Does this one scope node bind `name` (params, its own name, declarations in it)? */
function scopeBinds(a: any, name: string): boolean {
  switch (a.type) {
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      if (a.type === 'FunctionExpression' && a.id?.name === name) return true
      const params = new Set<string>()
      for (const p of a.params) patternNames(p, params)
      // Declarations in the body are its BlockStatement's, checked as that ancestor. No
      // `var` hoisting to model: native TJS refuses `var`, and only native TJS wraps classes.
      return params.has(name)
    }
    case 'CatchClause':
      return patternNames(a.param, new Set()).has(name)
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement': {
      const d = a.type === 'ForStatement' ? a.init : a.left
      return (
        d?.type === 'VariableDeclaration' &&
        d.declarations.some((x: any) => patternNames(x.id, new Set()).has(name))
      )
    }
    case 'BlockStatement':
    case 'StaticBlock':
    case 'Program':
      return a.body.some(
        (st: any) =>
          (st.type === 'VariableDeclaration' &&
            st.declarations.some((x: any) =>
              patternNames(x.id, new Set()).has(name)
            )) ||
          ((st.type === 'FunctionDeclaration' ||
            st.type === 'ClassDeclaration') &&
            st.id?.name === name)
      )
    case 'SwitchStatement':
      return a.cases.some((c: any) =>
        c.consequent.some(
          (st: any) =>
            (st.type === 'VariableDeclaration' &&
              st.declarations.some((x: any) =>
                patternNames(x.id, new Set()).has(name)
              )) ||
            ((st.type === 'FunctionDeclaration' ||
              st.type === 'ClassDeclaration') &&
              st.id?.name === name)
        )
      )
    default:
      return false
  }
}
