/**
 * Parser source transforms
 *
 * All source-to-source text transforms used by the preprocess pipeline.
 * These operate on raw source strings before Acorn parsing.
 */

import { SyntaxError } from './types'
import { findTestBlocks, findEmbeddedTests } from './test-blocks'
import { lineColumnAt, type Diagnostic } from './diagnostics'
import {
  blankKeepingNewlines,
  countNewlines,
  keepLineCount,
  replaceKeepingLines,
  findUnsafeSpans,
  maskLiterals,
  isEscapedAt,
  scanLiterals,
  matchingBrace,
  splitTopLevelTrimmed,
  stripComments,
  isRegexStart,
  findRegexEnd,
} from '../strip-comments'
import {
  constructsDeclaredClass,
  declaredClassNames,
  newExpressionPattern,
} from './declared-classes'
import { PARAM_REQUIRED_MARKER, stripParamMarkers } from './parser-params'
import { rt, RT_NS, WASM_JS_MARKER } from './rt-namespace'
import {
  inferTypeFromValue,
  literalUnionValues,
  refuseNonNegativeDecimal,
  typeArgumentSource,
  typeNameExample,
} from './inference'
import { readExample, readExampleAt } from './example-reader'
import type { TypeDescriptor } from './types'

import type {
  WasmBlock,
  TestBlock,
  PolyVariant,
  TokenizerState,
} from './parser-types'
// Aliased: this module is concatenated with `parser.ts` into one scope by the self-hosting
// canary (`bootstrap.test.ts`), where a bare `parse` is the TJS parser's own — so the
// type-expression readers got the wrong parser and rejected every example.
import { parse as parseJS } from 'acorn'
import { emitVerifiedPredicate, type PredicateDiagnostic } from './predicate'
import {
  atTopLevel,
  moduleConstants,
  type ModuleConstants,
} from './module-constants'
import type { PredicateVerification } from './types'
import { typeSignatureFor } from './type-signature'

/**
 * If a `Type`/`FunctionPredicate` predicate body verifies as predicate-safe
 * (pure, synchronous, no loops/IO), return a self-contained fuel-bounded guard
 * **expression** to inline in place of the raw arrow; otherwise return null so
 * the caller falls back to the unverified body (never rejects — see
 * PRINCIPLES.md, TJS ⊇ JS). This is the transpile-time consumer of the predicate
 * engine: a safe predicate "earns" the native fast path and DoS-safe validation.
 */
function verifiedGuardExpr(
  name: string,
  kind: 'Type' | 'Generic',
  params: string,
  body: string,
  knownPredicates?: string[],
  report?: PredicateVerification[],
  /** The module's constants (`moduleConstants`), and whether this declaration is top-level. */
  constants?: { info: ModuleConstants; topLevel: boolean }
): string | null {
  // Synthesize a named declaration the verifier can analyze. The body has
  // already been through the TJS equality/typeof rewrites (Eq/NotEq/Is/IsNot/
  // TypeOf), all whitelisted as pure in the verifier. `knownPredicates` lets a
  // Generic predicate compose with its type-param checks (`checkT(x[0])`) — the
  // verifier treats those calls as composition with another safe predicate.
  //
  // The entry function is named per-declaration (`__pred_<Type>`), not a fixed
  // `__pred`: the guard IIFEs are inlined into the module, and two identically-
  // named nested `function __pred`s would be picked up by the polymorphic-merge
  // transform (which runs after this one) as ambiguous overloads. Type/Generic
  // names are unique within a module, so this is collision-free and deterministic.
  const entry = `__pred_${name}`
  const fnSource = `function ${entry}(${params}) { ${body} }`
  // Only a top-level declaration reads module constants: there a name cannot mean another
  // binding (see module-constants.ts).
  const vouched = constants?.topLevel ? constants.info.vouched : undefined
  // A constant whose literal is an array is bound, in the guard, to an array: `NAMES.includes(x)`
  // on it is the array's own method, and is emitted as written (see predicate-strings.ts).
  const vouchedArrays = vouched
    ? [...vouched].filter(([, literal]) => literal.trimStart().startsWith('['))
    : []
  const r = emitVerifiedPredicate(fnSource, entry, {
    ...(knownPredicates ? { knownPredicates: new Set(knownPredicates) } : {}),
    ...(vouched?.size ? { constants: new Set(vouched.keys()) } : {}),
    ...(vouchedArrays.length
      ? { constantArrays: new Set(vouchedArrays.map(([name]) => name)) }
      : {}),
  })
  if (r.safe) {
    report?.push({ name, kind, verified: true })
    // The guard reads its OWN copy of each constant it mentions, bound around it, never the
    // module's binding: no write anywhere in the module can change what a verified predicate
    // reads or make it call anything (0.14.2 review, M1 re-check). One line, like the guard.
    const mentioned = new Set(
      maskLiterals(body).match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) ?? []
    )
    const used = vouched
      ? [...vouched.keys()].filter((n) => mentioned.has(n))
      : []
    if (!used.length) return r.code!
    return `((${used.join(', ')}) => ${r.code})(${used
      .map((n) => vouched!.get(n))
      .join(', ')})`
  }
  report?.push({
    name,
    kind,
    verified: false,
    ...typePredicateReason(r, kind, constants),
  })
  return null
}

/**
 * The verifier speaks to a `$predicate` cluster ("not declared in this predicate… the source's
 * functions and constants"), but a TJS predicate is verified alone, so to its author a module
 * constant or helper IS declared (review 0.14.2, M3). Say what the rule is for a Type predicate,
 * which line broke it when the name is a module constant, and how to meet it; drop the
 * line:column, which points into the synthesized wrapper.
 */
function typePredicateReason(
  r: { diagnostics: PredicateDiagnostic[] },
  kind: 'Type' | 'Generic',
  constants?: { info: ModuleConstants; topLevel: boolean }
): { reason: string; remedy?: string } {
  const moduleNames = new Set<string>()
  let regex = false
  const lines = r.diagnostics.map((d) => {
    const free =
      /^'([\w$]+)' is not declared in this predicate/.exec(d.message) ??
      /^unknown reference '([\w$]+)'/.exec(d.message)
    if (free) {
      const n = free[1]!
      moduleNames.add(n)
      const why = constants?.info.refused.get(n)
      if (why)
        return `'${n}' is a module constant, but ${why}, so a ${kind} predicate cannot read it (it reads its own copy of the literal, which would not match)`
      if (constants && !constants.topLevel && constants.info.vouched.has(n))
        return `'${n}' is a module constant, but this ${kind} is declared inside a function or block, where the name could mean another binding: declare the ${kind} at the top level`
      return `'${n}' is not something a ${kind} predicate can read: it may use its parameters and locals, the pure built-ins, and a module constant only if it is a top-level const holding a flat JSON literal that the module only reads`
    }
    if (/^regex /.test(d.message)) regex = true
    return d.message.replace(/__pred_/g, '')
  })
  const remedy: string[] = []
  if (moduleNames.size)
    remedy.push(
      `A ${kind} predicate is verified on its own, so the module bindings it can read are top-level`,
      'consts, declared once, holding a flat JSON literal (strings, numbers, booleans, null, or a flat',
      'array or object of them), that the module only reads (NAMES.includes(x), NAMES[k], k in NAMES,',
      'for (… of NAMES), [...NAMES]); the verified predicate reads its own copy of the literal:',
      "  const NAMES = ['a', 'b']     // not Object.freeze([...]), not nested, not a regex",
      `  ${kind} Name 'a' { predicate(x) { return NAMES.includes(x) } }`,
      'Move a helper function into the predicate body. Or accept a plain-function predicate:',
      `  // tjs-ignore predicate-unverified: <why>`
    )
  if (regex && !moduleNames.size)
    remedy.push(
      'Or accept a plain-function predicate:',
      `  // tjs-ignore predicate-unverified: <why>`
    )
  return {
    reason: lines.join('; '),
    ...(remedy.length ? { remedy: remedy.join('\n') } : {}),
  }
}

export function transformTryWithoutCatch(source: string): string {
  let result = ''
  let i = 0

  // Scanned over a MASKED view: a `{`/`}` inside a string, template, regex or comment is
  // not structure. Counting them raw put the "closing brace" of a try block INSIDE a
  // string literal — for `'  const re = /[}]/'` (a brace in a character class in a string)
  // the depth hit zero early, no `catch` followed, and the generated monadic handler was
  // spliced into the middle of the literal:
  //
  //   '  const re = /[}]/'  ->  '  const re = /[}…__tjs?.getStack?.()) }]/'
  //
  // Third instance of this defect class found in one day. The masked view is computed
  // once; `result` is still built from the ORIGINAL source, so literals are preserved.
  //
  // `source.slice(i).match(…)` also allocated a copy of the remaining source on EVERY
  // character — quadratic in file size for a scan that only ever needed to look at four
  // characters. It reads the masked view in place now.
  const masked = maskLiterals(source)
  const tryAt = (at: number): number => {
    // Length of `try\s*{` at `at`, or 0.
    if (!masked.startsWith('try', at)) return 0
    if (at > 0 && /[A-Za-z0-9_$]/.test(masked[at - 1])) return 0
    let k = at + 3
    while (k < masked.length && /\s/.test(masked[k])) k++
    return masked[k] === '{' ? k + 1 - at : 0
  }

  while (i < source.length) {
    // Look for 'try' keyword followed by '{'
    const tryLen = tryAt(i)
    if (tryLen) {
      // Found 'try {', now find the matching closing brace
      const startBrace = i + tryLen - 1
      const bodyStart = startBrace + 1
      let depth = 1
      let j = bodyStart

      while (j < masked.length && depth > 0) {
        const char = masked[j]
        if (char === '{') depth++
        else if (char === '}') depth--
        j++
      }

      if (depth !== 0) {
        // Unbalanced braces, let the parser handle the error
        result += source[i]
        i++
        continue
      }

      // Check what comes after the closing brace
      const afterTry = masked.slice(j).match(/^\s*(catch|finally)\b/)

      if (afterTry) {
        // Has catch or finally - leave it alone, copy the try block as-is
        result += source.slice(i, j)
        i = j
      } else {
        // No catch or finally - add monadic error handler
        // Returns MonadicError to maintain monadic flow (propagates through function chains)
        const body = source.slice(bodyStart, j - 1)
        // The module's OWN runtime's MonadicError (always emitted when named), not
        // `__tjs?.MonadicError ?? Error`: with no shared runtime installed that built a plain
        // Error, which isMonadicError rejects and a checked callee replaced instead of passing
        // on (#4116).
        result += `try {${body}} catch (__try_err) { return new ${rt(
          'MonadicError'
        )}(__try_err?.message || String(__try_err), 'try', undefined, undefined, __tjs?.getStack?.()) }`
        i = j
      }
    } else {
      result += source[i]
      i++
    }
  }

  return result
}

/**
 * Extract WASM blocks from source and replace with runtime dispatch code
 *
 * Simple form (body used as both WASM source and JS fallback):
 *   wasm {
 *     for (let i = 0; i < arr.length; i++) { arr[i] *= 2 }
 *   }
 *
 * With explicit fallback (when you need different JS code):
 *   wasm {
 *     // WASM-optimized version
 *   } fallback {
 *     // Different JS implementation
 *   }
 *
 * Output:
 *   (globalThis.__tjs_wasm_a1b2c3_0
 *     ? globalThis.__tjs_wasm_a1b2c3_0(captures...)
 *     : (() => { body })())
 *
 * Variables are auto-captured from the body.
 *
 * The `a1b2c3` is a content hash of the module (see `moduleTag`). Inline blocks
 * used to be numbered by a per-FILE counter — `__tjs_wasm_0`, `__tjs_wasm_1` —
 * so EVERY module's first block claimed `globalThis.__tjs_wasm_0`. Two modules
 * with an inline wasm block silently overwrote each other's binding, and since
 * the emitted call site guards the wasm path on that global merely *existing*,
 * module B could look up the name, find module A's compiled function, and call
 * it with B's captures. Salting with the module's content hash makes the id
 * unique per module while staying fully deterministic (same source ⇒ same id),
 * which the metadata cache and the tests both rely on.
 *
 * Named `wasm function` declarations are salted the same way
 * (`__tjs_wasm_<tag>_<name>`, #4109). Cross-file composition matches on the
 * block's `name`, never its id, so importing a wasm function by name still works.
 */

/**
 * FNV-1a over the source, base36 — a short, stable, dependency-free tag that
 * distinguishes one module's inline blocks from another's. Not cryptographic:
 * it only needs to make accidental collisions between two hand-written source
 * files vanishingly unlikely, not resist an attacker.
 */
function moduleTag(source: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < source.length; i++) {
    h ^= source.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(36)
}

/**
 * Mask the BODY of every inline `wasm { ... }` block behind an operator-free
 * comment placeholder, so the source-level operator transforms (`==`→`Eq()`,
 * `Is`/`IsNot`→calls) don't rewrite wasm code — the wasm compiler can't compile
 * `Eq(a,b)` and would silently fall back to JS (L807). Only the wasm body is
 * masked; a following `fallback { ... }` is JS and keeps its normal rewrite.
 * Pair with `unmaskWasmBodies` after the operator transforms; the real
 * `extractWasmBlocks` (run later, post paren/poly transforms for correct
 * variable capture) then sees the restored bodies untouched.
 */
export function maskWasmBodies(source: string): {
  source: string
  masks: string[]
} {
  const masks: string[] = []
  let result = ''
  let i = 0
  // Detect openers and count braces over a LITERAL-MASKED view; slice bodies out of the
  // real source. Scanning raw source made `const open = 'wasm {'` a wasm block: brace
  // counting then ran past the string, and the two lines of real code that followed were
  // swallowed into the "body" and replaced by the placeholder. No error — the result still
  // parsed — so the code simply vanished, and the round-trip did not restore it.
  //
  // This function is new in 471ee6e and is a REGRESSION: before it existed the `==` → `Eq`
  // rewrite ran first, so the affected source was transpiled correctly.
  const masked = maskLiterals(source)
  while (i < source.length) {
    const m = masked.slice(i).match(/^\bwasm\s*\{/)
    if (m) {
      const bodyStart = i + m[0].length
      let depth = 1
      let j = bodyStart
      while (j < masked.length && depth > 0) {
        const c = masked[j]
        if (c === '{') depth++
        else if (c === '}') depth--
        j++
      }
      if (depth === 0) {
        const id = masks.length
        masks.push(source.slice(bodyStart, j - 1))
        // `wasm {` + operator-free comment placeholder + `}` — balanced braces,
        // nothing for the operator transforms to touch. No padding spaces: they made the
        // round-trip lossy (two spaces appeared in every restored body), which is a
        // needless way for a masking pass to change the code it is only meant to hide.
        result += `${m[0]}/*__WASM_MASK_${id}__*/}`
        i = j
        continue
      }
    }
    result += source[i]
    i++
  }
  return { source: result, masks }
}

/** Restore the wasm bodies masked by `maskWasmBodies`. */
export function unmaskWasmBodies(source: string, masks: string[]): string {
  let result = source
  for (let id = 0; id < masks.length; id++) {
    // Function replacer so `$` in a wasm body isn't treated as a replacement token.
    result = result.replace(`/*__WASM_MASK_${id}__*/`, () => masks[id])
  }
  return result
}

/**
 * The first statement in a `wasm` body that computes a value and throws it away.
 *
 * A wasm block is a JavaScript block: it returns only with `return`. The WASM QuickStart's
 * first example ended in a bare `a + b`, which compiled to a function with NO result, so it
 * returned `undefined` while its fallback returned 7. A statement whose whole subtree has no
 * effect (no call, assignment, update or `delete`) can only be that mistake, so it is refused
 * here, with the fix, rather than compiled. (ASSUMPTIONS L6 decided this in 2026-08; it was
 * never built.)
 */
export function findDiscardedValue(
  body: string
): { text: string; offset: number } | null {
  const prefix = 'function __wasm_body__() {'
  let program: any
  try {
    program = parseJS(`${prefix}${body}\n}`, { ecmaVersion: 2022 })
  } catch {
    return null // not plain JS (the compiler reports its own errors)
  }
  const hasEffect = (node: any): boolean => {
    if (!node || typeof node !== 'object') return false
    if (Array.isArray(node)) return node.some(hasEffect)
    // Calls to the PURE intrinsics only compute: `f32x4_*` (except `f32x4_store`, which
    // writes memory) and `Math.*`. Counting them as effects let the dot-product shape —
    // `f32x4_extract_lane(acc, 0) + …` as the last statement — through.
    if (node.type === 'CallExpression') {
      const c = node.callee
      const pure =
        (c?.type === 'Identifier' &&
          c.name.startsWith('f32x4_') &&
          c.name !== 'f32x4_store') ||
        (c?.type === 'MemberExpression' &&
          c.object?.type === 'Identifier' &&
          c.object.name === 'Math')
      if (!pure) return true
      return hasEffect(node.arguments)
    }
    if (
      node.type === 'NewExpression' ||
      node.type === 'AssignmentExpression' ||
      node.type === 'UpdateExpression' ||
      node.type === 'AwaitExpression' ||
      (node.type === 'UnaryExpression' && node.operator === 'delete')
    )
      return true
    return Object.keys(node).some(
      (k) => k !== 'loc' && typeof node[k] === 'object' && hasEffect(node[k])
    )
  }
  const visit = (stmt: any): any => {
    if (!stmt) return null
    if (stmt.type === 'ExpressionStatement')
      return hasEffect(stmt.expression) ? null : stmt.expression
    for (const child of [
      ...(stmt.type === 'BlockStatement' ? stmt.body : []),
      stmt.body?.type ? stmt.body : null,
      stmt.consequent,
      stmt.alternate,
    ]) {
      const hit = child && visit(child)
      if (hit) return hit
    }
    return null
  }
  const hit = visit(program.body[0].body)
  return hit
    ? {
        text: body.slice(hit.start - prefix.length, hit.end - prefix.length),
        offset: hit.start - prefix.length,
      }
    : null
}

/** Refuse a wasm body that discards a value (see `findDiscardedValue`). */
function assertNoDiscardedValue(
  source: string,
  body: string,
  bodyStart: number
): void {
  const hit = findDiscardedValue(body)
  if (!hit) return
  throw new SyntaxError(
    `\`${hit.text}\` in a \`wasm\` block computes a value and throws it away. A wasm ` +
      `block returns only with \`return\`, as in any JavaScript block: write ` +
      `\`return ${hit.text}\`.`,
    locAt(source, bodyStart + hit.offset)
  )
}

export function extractWasmBlocks(source: string): {
  source: string
  blocks: WasmBlock[]
} {
  const blocks: WasmBlock[] = []
  const tag = moduleTag(source)
  let result = ''
  let i = 0
  let blockId = 0

  // Detect openers and count braces over a LITERAL-MASKED view; slice bodies from the real
  // source. Scanning raw source meant a `wasm { ... }` written inside a DOC COMMENT was
  // extracted and compiled — and the flagship `wasm-functions` playground example, whose
  // intro prose necessarily says "Inline `wasm { ... }` blocks live inside a specific JS
  // function", printed "did not compile — running the fallback{} (JS)" on every single
  // run. The one place the syntax is guaranteed to appear in prose is the documentation
  // for the syntax.
  //
  // Sibling of the same fix in `maskWasmBodies`; both scanners had the same blind spot,
  // and fixing one of them would have left this one broken in exactly this way.
  const masked = maskLiterals(source)

  while (i < source.length) {
    // Look for 'wasm {' or 'wasm{' - simple block without params
    const wasmMatch = masked.slice(i).match(/^\bwasm\s*\{/)
    if (wasmMatch) {
      const matchStart = i

      // Find the body
      const bodyStart = i + wasmMatch[0].length
      let braceDepth = 1
      let j = bodyStart

      while (j < masked.length && braceDepth > 0) {
        const char = masked[j]
        if (char === '{') braceDepth++
        else if (char === '}') braceDepth--
        j++
      }

      if (braceDepth !== 0) {
        result += source[i]
        i++
        continue
      }

      const body = source.slice(bodyStart, j - 1)
      assertNoDiscardedValue(source, body, bodyStart)
      let fallbackBody: string | undefined
      let matchEnd = j
      /** Where the code the dispatch runs as JavaScript begins (see `dispatch` below). */
      let jsStart = bodyStart

      // Check for optional 'fallback {' block
      const fallbackMatch = source.slice(j).match(/^\s*fallback\s*\{/)
      if (fallbackMatch) {
        const fallbackStart = j + fallbackMatch[0].length
        braceDepth = 1
        let k = fallbackStart

        while (k < source.length && braceDepth > 0) {
          const char = source[k]
          if (char === '{') braceDepth++
          else if (char === '}') braceDepth--
          k++
        }

        if (braceDepth === 0) {
          fallbackBody = source.slice(fallbackStart, k - 1)
          matchEnd = k
          jsStart = fallbackStart
        }
      }

      // Auto-detect captured variables from the body
      const captureNames = detectCaptures(body)

      // Try to find type annotations from enclosing function parameters
      // Look backwards from matchStart to find the function signature
      const captures = captureNames.map((name) => {
        const typeAnnotation = findParameterType(source, matchStart, name)
        return typeAnnotation ? `${name}: ${typeAnnotation}` : name
      })

      // Create the block record
      const block: WasmBlock = {
        id: `__tjs_wasm_${tag}_${blockId}`,
        body,
        fallback: fallbackBody,
        captures,
        start: matchStart,
        end: matchEnd,
      }
      blocks.push(block)

      // Generate runtime dispatch code:
      // The fallback is the body itself (or explicit fallback if provided)
      const fallbackCode = fallbackBody ?? body
      // Strip type annotations from captures for runtime args (e.g., "xs: Float32Array" -> "xs")
      const captureArgNames = captures.map((c) => c.split(':')[0].trim())
      const captureArgs =
        captureArgNames.length > 0 ? captureArgNames.join(', ') : ''

      // For WASM: pass captures as arguments
      // For fallback: just run inline (captures are in scope)
      const wasmCall =
        captureArgNames.length > 0
          ? `globalThis.${block.id}(${captureArgs})`
          : `globalThis.${block.id}()`

      // `globalThis.__tjs_wasm_enabled === false` forces the fallback path even
      // when the WASM is instantiated — a public toggle for A/B benchmarking
      // (WASM vs JS) without poking the internal `__tjs_wasm_<id>` globals (UI-#3).
      // An IMPLICIT fallback (the wasm body run as JS) is marked with an unused parameter so
      // the emitter's `==` rewrite leaves it alone: it must compare as the WASM does, and
      // `f64.ne` says NaN != NaN where TJS `!=` does not. An explicit `fallback {}` is the
      // author's own JavaScript and keeps TJS semantics.
      const fallbackFn =
        fallbackBody === undefined ? `(${WASM_JS_MARKER}) =>` : '() =>'
      // The JavaScript it runs starts on the line it was written on (#4564): the lines before
      // it (`wasm {`, and with an explicit fallback the whole wasm body) are carried as
      // newlines ahead of the fallback function. Dropping them moved every later line up.
      const dispatch = `((globalThis.__tjs_wasm_enabled !== false && globalThis.${
        block.id
      }) ? ${wasmCall} : ${'\n'.repeat(
        countNewlines(source.slice(matchStart, jsStart))
      )}(${fallbackFn} {${fallbackCode}})())`

      result += keepLineCount(source.slice(matchStart, matchEnd), dispatch)
      i = matchEnd
      blockId++
    } else {
      result += source[i]
      i++
    }
  }

  return { source: result, blocks }
}

/**
 * Extract top-level `wasm function NAME(params): RetType { body }` declarations.
 *
 * Unlike `extractWasmBlocks` (which finds `wasm { ... }` blocks nested inside
 * regular tjs functions with auto-captured variables), this extractor finds
 * top-level wasm function declarations with explicit parameters and an
 * optional return type. The body is the wasm-subset source.
 *
 * Each declaration becomes a `WasmBlock` whose `captures` array holds the
 * function's parameters with their type annotations (e.g. `['a: Float32Array',
 * 'b: Float32Array', 'n: i32']`). The block ID is derived from the function
 * name (`__tjs_wasm_<name>`), so the JS-side wrapper can reference it.
 *
 * The declaration is replaced in source with a regular JS function that
 * forwards its args to the wasm export, preserving the `export` modifier
 * if present:
 *
 *   (export)? wasm function dot(a: Float32Array, b: Float32Array, n: f64): f64 {
 *     <wasm-source>
 *   }
 *
 *   becomes:
 *
 *   (export)? function dot(a, b, n) { return globalThis.__tjs_wasm_<tag>_dot(a, b, n) }
 *
 * This runs BEFORE `extractWasmBlocks` so its output (a regular JS function
 * wrapper) isn't disturbed by the inline-block scanner.
 *
 * DETECTED over `maskLiterals`, bodies sliced from the real source. Scanning raw text meant
 * a `wasm function` written inside a STRING was compiled as if it were real code — and a
 * language's own test suite is mostly source held in strings, so this hit four of its own
 * suites at once. `flight-recorder-wasm.test.ts` had its entire fixture replaced by the
 * wrapper the fixture was supposed to produce; `vector-search.bench.test.ts` lost all three
 * of its fixtures; `wasm-ready.test.ts` got a real compiled WebAssembly module emitted into
 * the test file itself. The damage is invisible at the site: the file still parses, still
 * runs, and asserts against a fixture that is no longer the fixture.
 *
 * Same class, and the same pair of defects, as `extractAndRunTests`: an unmasked scan, plus
 * a `^\b` word-boundary check that is not one. `\b` at the START of a sliced string is
 * satisfied whenever the next character is a word character, so it never looked at what
 * PRECEDED the match and `mywasm function f()` matched — which is precisely what the comment
 * claiming otherwise said it prevented.
 *
 * Return-type note: the underlying wasm bytecode builder currently emits f64
 * or void return types only. The declared `: RetType` annotation is parsed
 * and preserved on the block, but not yet validated against the backend's
 * capabilities — `: f64` and omitted-return work today; other types (`: i32`,
 * `: f32`, `: v128`) will be supported when the bytecode builder grows
 * per-function return-type encoding.
 */
export function extractWasmFunctions(source: string): {
  source: string
  blocks: WasmBlock[]
} {
  const tag = moduleTag(source)
  const blocks: WasmBlock[] = []
  let result = ''
  let i = 0

  // Literals AND comments blanked, offsets preserved. Detection and every brace/paren scan
  // below run over this; text is always sliced from `source`.
  const masked = maskLiterals(source)

  while (i < source.length) {
    // Match: `(export )?wasm function NAME(` (with leading whitespace allowed)
    const declRe = /^(export\s+)?wasm\s+function\s+(\w+)\s*\(/
    const m = masked.slice(i).match(declRe)
    // The word-boundary check the `^\b` in this regex never actually performed: look at the
    // character BEFORE the match, in the real source.
    if (!m || (i > 0 && /[\w$]/.test(source[i - 1]!))) {
      result += source[i]
      i++
      continue
    }

    const hasExport = !!m[1]
    const name = m[2]
    const matchStart = i

    // After the opening `(`: scan balanced parens for the params block
    const parensStart = i + m[0].length
    let parenDepth = 1
    let j = parensStart
    while (j < masked.length && parenDepth > 0) {
      if (masked[j] === '(') parenDepth++
      else if (masked[j] === ')') parenDepth--
      j++
    }
    if (parenDepth !== 0) {
      // Unmatched parens — leave source alone and move on
      result += source[i]
      i++
      continue
    }
    const paramsSource = source.slice(parensStart, j - 1)
    // j now points just past the closing `)`

    // Phase 2: detect `(!` — reserved syntax for unsafe wasm functions
    // (will allow host-import calls, side-effecting globals, etc.).
    // Implementation deferred; for now we reject with a clear message so
    // users either remove the bang or know to wait.
    const unsafeMatch = paramsSource.match(/^\s*!/)
    if (unsafeMatch) {
      throw new SyntaxError(
        `Unsafe wasm functions (with \`!\` marker) are reserved for a ` +
          `future phase. Remove the bang from \`wasm function ${name}\` ` +
          `to declare it as a regular (pure) wasm function, or wait until ` +
          `the unsafe variant is implemented.`,
        locAt(source, matchStart)
      )
    }

    // Optional return-type annotation: `: TYPE`, a single identifier (`f64`) or a numeric
    // example (`0`, `0.0`, `-1.5`). `\w+` alone matched the `0` of `: 0.0`, missed the brace
    // after `.0`, and passed the declaration through as JavaScript.
    // Pointer-style annotations like `Ptr<f32>` are reserved for a follow-up.
    let returnType: string | undefined
    let afterReturnType = j
    const retMatch = masked.slice(j).match(/^\s*:\s*([+-]?\d+(?:\.\d+)?|\w+)/)
    if (retMatch) {
      returnType = retMatch[1]
      afterReturnType = j + retMatch[0].length
    }

    // Expect `{` next (with leading whitespace)
    const braceMatch = masked.slice(afterReturnType).match(/^\s*\{/)
    if (!braceMatch) {
      // Not a wasm function decl after all — pass through
      result += source[i]
      i++
      continue
    }

    // Find body via balanced braces
    const bodyStart = afterReturnType + braceMatch[0].length
    let braceDepth = 1
    let k = bodyStart
    while (k < masked.length && braceDepth > 0) {
      if (masked[k] === '{') braceDepth++
      else if (masked[k] === '}') braceDepth--
      k++
    }
    if (braceDepth !== 0) {
      result += source[i]
      i++
      continue
    }
    const body = source.slice(bodyStart, k - 1)
    assertNoDiscardedValue(source, body, bodyStart)
    // k now points just past the closing `}`

    // Parse params into the existing `captures` shape used by the wasm
    // compiler: each entry is either `name` or `name: type`.
    const captures = parseWasmFunctionParams(paramsSource)
    // An i64 parameter cannot be called: a JavaScript number does not convert to one (the
    // call threw `Invalid argument type in ToBigInt`), and a body that used it emitted invalid
    // WebAssembly. Refused here, by name, until i64 is supported end to end (#4117).
    const i64Param = captures.find((c) => /:\s*i64\s*$/.test(c))
    if (i64Param) {
      throw new SyntaxError(
        `\`wasm function ${name}\` parameter \`${i64Param
          .split(':')[0]
          .trim()}\` is i64, which is not supported yet: a JavaScript number cannot be ` +
          `passed as one. Use i32 for a 32-bit integer or f64 for a number.`,
        locAt(source, matchStart)
      )
    }

    // Salted with the module's tag, as inline blocks are: a bare `__tjs_wasm_<name>` let two
    // modules declaring `wasm function f` bind the same global, so loading the second rebound
    // the first module's `f` to the second's body (#4109). Cross-file composition matches on
    // `name` and carries the library block's `id` over, so it is unaffected.
    const id = `__tjs_wasm_${tag}_${name}`
    const block: WasmBlock = {
      id,
      name, // enables Phase 3 cross-file matching against imported symbols
      returnType, // undefined when the user wrote no `: T` annotation
      body,
      captures,
      start: matchStart,
      end: k,
    }
    blocks.push(block)

    // Generate the JS wrapper function. The wasm runtime sets globalThis[id]
    // (with type-aware marshalling already baked into the wrapper); we just
    // forward args. Preserve `export` if present.
    const argNames = captures.map((c) => c.split(':')[0].trim())
    const exportKeyword = hasExport ? 'export ' : ''
    const wrapper = `${exportKeyword}function ${name}(${argNames.join(
      ', '
    )}) { return globalThis.${id}(${argNames.join(', ')}) }`

    // One line in place of the declaration's several, padded with the lines it covered so
    // everything after it keeps its line number (#4564).
    result += keepLineCount(source.slice(matchStart, k), wrapper)
    i = k
  }

  return { source: result, blocks }
}

/**
 * Phase 3: cross-file wasm-function composition.
 *
 * Scans the consumer's source for `import { name1, name2, ... } from 'spec'`
 * statements. For each, resolves the spec via the supplied ModuleLoader; if
 * the imported file is tjs/ts and one of the imported names corresponds to a
 * `wasm function` declared there, the function's WasmBlock is pulled into the
 * consumer's compilation and replaced in source by a local JS wrapper. The
 * import statement is rewritten to remove the satisfied names (or removed
 * entirely if every imported name was wasm-composed).
 *
 * This is the heart of the cross-file composition story: imported wasm
 * functions become local functions in the consumer's single WebAssembly.Module
 * (via the Phase 0.5 consolidated-module path). The library's transpiled .js
 * is NOT involved — the source is consumed at transpile time.
 *
 * Caller is responsible for providing a configured ModuleLoader. When no
 * loader is supplied (the common case before Phase 3 is fully wired up), this
 * function returns the source unchanged with an empty blocks array.
 *
 * @param source the consumer's source (after extractWasmFunctions on its own
 *               wasm functions, before transformParenExpressions)
 * @param options.loader the ModuleLoader to resolve imports through
 * @param options.importerPath the path of the file being transpiled (used as
 *               the resolver's importer context); optional
 * @returns updated source + the list of imported wasm function blocks
 */
export function composeImportedWasmFunctions(
  source: string,
  options: {
    loader?: {
      /** False: compose nothing, as with no loader (`ModuleLoaderOptions.composeWasm`). */
      composeWasm?: boolean
      load(
        specifier: string,
        importerPath?: string
      ): {
        parseResult: { wasmBlocks: WasmBlock[] }
      } | null
    }
    importerPath?: string
  }
): { source: string; blocks: WasmBlock[] } {
  const { loader, importerPath } = options
  if (!loader || loader.composeWasm === false) return { source, blocks: [] }

  const composedBlocks: WasmBlock[] = []
  // Track imported names that have been composed, so we don't pull the same
  // wasm function in twice if it's imported from multiple specifiers.
  const composedNames = new Set<string>()

  /**
   * Pull a wasm function into the consumer's composition and recursively
   * pull in any other wasm functions it calls from the same source module.
   *
   * Transitive walking is required for correctness: if `outer` calls
   * `inner` and the consumer only imports `outer`, we still need `inner`
   * in the consumer's wasm module — otherwise outer's body's
   * `call <inner-index>` instruction would reference a function index
   * that doesn't exist. The wasm compiler would (correctly) reject the
   * call at body-compile time.
   *
   * The body scan uses word-boundary regex against the known wasm-function
   * names in the source module. False positives (matching a method call
   * `obj.inner(x)` or a shadowed local) only cause bloat — not correctness
   * problems — and TJS wasm bodies don't use either of those forms anyway.
   */
  function pullInTransitively(
    block: WasmBlock,
    sourceModuleFns: Map<string, WasmBlock>
  ): void {
    if (composedNames.has(block.id)) return
    composedBlocks.push(block)
    composedNames.add(block.id)
    // Scan the body for calls to other wasm functions in this source module
    for (const [name, target] of sourceModuleFns) {
      if (name === block.name) continue // self isn't transitive
      if (composedNames.has(target.id)) continue
      const callRe = new RegExp(`\\b${name}\\s*\\(`)
      if (callRe.test(block.body)) {
        pullInTransitively(target, sourceModuleFns)
      }
    }
  }

  // Match `import { ... } from 'spec'` or `import { ... } from "spec"`.
  // Default imports, namespace imports, and side-effect imports are left
  // alone — only named-bindings are candidates for wasm composition.
  // Multiline imports are supported via the [^}]*? non-greedy match.
  const importRe =
    /^(\s*)import\s*\{([^}]*?)\}\s*from\s*(['"])([^'"]+)\3\s*;?\s*$/gm

  const replaced = source.replace(
    importRe,
    (match, indent: string, bindings: string, _quote, spec: string) => {
      const mod = loader.load(spec, importerPath)
      if (!mod) return match // not a loadable tjs/ts module — leave as-is

      const importedWasmFunctions = new Map<string, WasmBlock>()
      for (const b of mod.parseResult.wasmBlocks) {
        if (b.name) importedWasmFunctions.set(b.name, b)
      }
      if (importedWasmFunctions.size === 0) return match // no wasm here

      // Parse the bindings list: `{ a, b as c, d }`
      // Each binding is `name` or `name as local` (we keep `local` as the
      // local name; for wasm-composed names, `local` must equal the wasm
      // function name since the local wrapper uses the original name).
      const parts = bindings
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p.length > 0)

      const wrappers: string[] = []
      const remainingBindings: string[] = []

      for (const part of parts) {
        const m = part.match(/^(\w+)(?:\s+as\s+(\w+))?$/)
        if (!m) {
          // Couldn't parse — be conservative and keep it as-is
          remainingBindings.push(part)
          continue
        }
        const imported = m[1]
        const local = m[2] ?? m[1]
        const wasmBlock = importedWasmFunctions.get(imported)
        if (!wasmBlock) {
          // Not a wasm function in the source module — keep the import
          remainingBindings.push(part)
          continue
        }
        // Composed: pull the block in (with any transitive callees from
        // the same source module) and emit a local wrapper that uses the
        // LOCAL name (in case of `as` renames) but forwards to the wasm
        // export's original id. Transitive walking is what makes
        // `import { outer } from 'lib'` work when outer internally calls
        // inner — both end up in the consumer's composed module.
        pullInTransitively(wasmBlock, importedWasmFunctions)
        const argNames = wasmBlock.captures.map((c) => c.split(':')[0].trim())
        wrappers.push(
          `function ${local}(${argNames.join(', ')}) { return globalThis.${
            wasmBlock.id
          }(${argNames.join(', ')}) }`
        )
      }

      // Wrappers share a line, and the statement keeps the lines it covered (the pattern's
      // `\s*` edges can take blank lines with it): a line added or dropped here moved every
      // diagnostic below the import (#4564). Joined by `; `, not a space: the emitter appends
      // each function's metadata right after its closing brace, and that expression statement
      // needs a terminator before the next declaration on the same line.
      const wrapperBlock = wrappers.join('; ')

      if (remainingBindings.length === 0) {
        // All names were composed — drop the import statement entirely
        return keepLineCount(match, `${indent}${wrapperBlock}`)
      }
      // Some names remain — keep them as a smaller import
      const trimmedImport = `${indent}import { ${remainingBindings.join(
        ', '
      )} } from '${spec}'`
      return keepLineCount(
        match,
        wrapperBlock ? `${trimmedImport}; ${wrapperBlock}` : trimmedImport
      )
    }
  )

  return { source: replaced, blocks: composedBlocks }
}

/**
 * Split a parameter list source into individual param strings.
 * Returns entries like `name` (no type) or `name: type` (with type).
 * Type values are single identifiers (`i32`, `Float32Array`, etc.) — generic
 * forms like `Ptr<f32>` are reserved for a follow-up phase.
 */
function parseWasmFunctionParams(paramsSource: string): string[] {
  const trimmed = paramsSource.trim()
  if (!trimmed) return []
  // Simple comma split is fine for the current type syntax (no generics yet).
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

/** Check if an identifier is a WASM SIMD intrinsic (not a captured variable) */
export function isWasmIntrinsic(name: string): boolean {
  return name.startsWith('f32x4_') || name.startsWith('v128_')
}

/**
 * Detect variables captured from enclosing scope
 *
 * Finds identifiers that are:
 * - Used in the body
 * - Not declared within the body (let, const, var, function params)
 *
 * This is a simple heuristic - a full implementation would use proper AST analysis
 */
function detectCaptures(body: string): string[] {
  // Comments AND literal bodies removed, via the shared scanner. A raw
  // `.replace(/\/\/[^\n]*/g, '')` reads a `//` inside a template literal as a comment and
  // truncates the line — the ASI bug (c64bcd3). It would also extract capture names from
  // inside strings, which is the thing this strip exists to prevent.
  const bodyWithoutComments = maskLiterals(body)

  // Collect identifiers that appear as property accesses (after a dot)
  const propertyOnly = new Set<string>()
  const propPattern = /\.([a-zA-Z_$][a-zA-Z0-9_$]*)\b/g
  let match
  while ((match = propPattern.exec(bodyWithoutComments)) !== null) {
    propertyOnly.add(match[1])
  }

  // Find all identifiers used in the body (not after a dot)
  const identifierPattern = /(?<!\.)(\b[a-zA-Z_$][a-zA-Z0-9_$]*)\b/g
  const allIdentifiers = new Set<string>()
  while ((match = identifierPattern.exec(bodyWithoutComments)) !== null) {
    allIdentifiers.add(match[1])
  }

  // Remove identifiers that ONLY appear as property accesses
  for (const prop of propertyOnly) {
    if (!allIdentifiers.has(prop)) continue
    // Check if this identifier is also used standalone (not just as .prop)
    const standalonePattern = new RegExp(`(?<!\\.)\\b${prop}\\b`, 'g')
    const dotPattern = new RegExp(`\\.${prop}\\b`, 'g')
    const standaloneMatches =
      bodyWithoutComments.match(standalonePattern)?.length || 0
    const dotMatches = bodyWithoutComments.match(dotPattern)?.length || 0
    // If every occurrence is a property access, remove it
    if (standaloneMatches <= dotMatches) {
      allIdentifiers.delete(prop)
    }
  }

  // Find identifiers declared in the body
  const declared = new Set<string>()

  // let/const/var declarations
  const declPattern = /\b(?:let|const|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/g
  while ((match = declPattern.exec(bodyWithoutComments)) !== null) {
    declared.add(match[1])
  }

  // for loop variables: for (let i = ...)
  const forPattern =
    /\bfor\s*\(\s*(?:let|const|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/g
  while ((match = forPattern.exec(bodyWithoutComments)) !== null) {
    declared.add(match[1])
  }

  // function declarations and parameters would go here for full impl

  // JS keywords and builtins to exclude
  const reserved = new Set([
    'if',
    'else',
    'for',
    'while',
    'do',
    'switch',
    'case',
    'break',
    'continue',
    'return',
    'function',
    'let',
    'const',
    'var',
    'new',
    'this',
    'true',
    'false',
    'null',
    'undefined',
    'typeof',
    'instanceof',
    'in',
    'of',
    'try',
    'catch',
    'finally',
    'throw',
    'async',
    'await',
    'class',
    'extends',
    'super',
    'import',
    'export',
    'default',
    'from',
    'as',
    'static',
    'get',
    'set',
    'yield',
    // Common globals
    'console',
    'Math',
    'Array',
    'Object',
    'String',
    'Number',
    'Boolean',
    'Date',
    'JSON',
    'Promise',
    'Map',
    'Set',
    'WeakMap',
    'WeakSet',
    'Float32Array',
    'Float64Array',
    'Int8Array',
    'Int16Array',
    'Int32Array',
    'Uint8Array',
    'Uint16Array',
    'Uint32Array',
    'BigInt64Array',
    'BigUint64Array',
    'ArrayBuffer',
    'DataView',
    'Error',
    'TypeError',
    'RangeError',
    'length',
    'push',
    'pop',
    'shift',
    'unshift',
    'slice',
    'splice',
    'map',
    'filter',
    'reduce',
    'forEach',
    'find',
    'findIndex',
    'indexOf',
    'includes',
    'globalThis',
    'window',
    'document',
    'Infinity',
    'NaN',
    'isNaN',
    'isFinite',
    'parseInt',
    'parseFloat',
    'encodeURI',
    'decodeURI',
    'eval',
    'wasmBuffer',
  ])

  // Return identifiers that are used but not declared or reserved
  const captures: string[] = []
  for (const id of allIdentifiers) {
    if (!declared.has(id) && !reserved.has(id) && !isWasmIntrinsic(id)) {
      captures.push(id)
    }
  }

  return captures.sort()
}

/**
 * Find the type annotation for a parameter in the enclosing function
 *
 * Looks backwards from wasmBlockStart to find the function signature,
 * then extracts the type annotation for the given parameter name.
 *
 * Supports:
 * - TJS colon syntax: `param: Float32Array`
 * - TypeScript syntax: `param: Float32Array`
 */
function findParameterType(
  source: string,
  wasmBlockStart: number,
  paramName: string
): string | undefined {
  // Look backwards to find the function signature
  // Find the nearest 'function' keyword before the wasm block
  const beforeBlock = source.slice(0, wasmBlockStart)

  // Match function declaration with parameters
  // This regex finds function signatures and captures the parameter list
  const funcPattern = /function\s+\w+\s*\(([^)]*)\)\s*(?:->.*?)?\s*\{[^}]*$/
  const match = beforeBlock.match(funcPattern)

  if (!match) {
    // Try arrow function or method syntax
    const arrowPattern =
      /(?:const|let|var)?\s*\w+\s*=\s*(?:async\s*)?\(([^)]*)\)\s*(?:=>|->)?\s*\{[^}]*$/
    const arrowMatch = beforeBlock.match(arrowPattern)
    if (!arrowMatch) return undefined
    return extractTypeFromParams(arrowMatch[1], paramName)
  }

  return extractTypeFromParams(match[1], paramName)
}

/**
 * Extract the type annotation for a specific parameter from a parameter list string
 */
function extractTypeFromParams(
  paramsStr: string,
  paramName: string
): string | undefined {
  // Split by comma (handling nested structures)
  const params = paramsStr.split(',').map((p) => p.trim())

  for (const param of params) {
    // Match patterns like:
    // - `name: Float32Array`
    // - `name: number`
    // - `name = Float32Array` (TJS example syntax)
    const colonMatch = param.match(
      new RegExp(`^${paramName}\\s*:\\s*([A-Za-z][A-Za-z0-9]*)`)
    )
    if (colonMatch) {
      return colonMatch[1]
    }

    // Match TypeScript-style with equals (default value that's a type constructor)
    const equalsMatch = param.match(
      new RegExp(
        `^${paramName}\\s*=\\s*(Float32Array|Float64Array|Int32Array|Uint8Array|Int8Array|Int16Array|Uint16Array|Uint32Array)`
      )
    )
    if (equalsMatch) {
      return equalsMatch[1]
    }
  }

  return undefined
}

/**
 * Transform Is/IsNot infix operators to function calls
 *
 * Syntax:
 *   a Is b      -> Is(a, b)
 *   a IsNot b   -> IsNot(a, b)
 *
 * This enables structural equality with a clean syntax.
 *
 * MATCHED over `maskLiterals`, spliced into the real source. These were plain
 * `source.replace(...)` calls, so `a Is b` written INSIDE a string was rewritten as if it
 * were code — the last failure standing on the dogfood behaviour gate, in
 * `eval-no-transpile-execution.test.ts`, whose whole job is to hold TJS constructs as data
 * and check which ones reach the AJS path. A scanner that edits its fixtures makes that
 * suite measure itself.
 *
 * Masking is safe for the operands even though the pattern accepts string literals:
 * `maskLiterals` blanks a literal's INTERIOR and keeps its quotes, so `c Is 'lit'` still
 * matches (as `c Is '   '`) while `'x Is y'` no longer does. The matched TEXT always comes
 * from `source` via the match indices, never from the mask.
 */
export function transformIsOperators(source: string): string {
  // Operands are found by STRUCTURE (#3830). The pattern was `[\w][\w.\[\]()]*`, which
  // treated parentheses as identifier characters, unbalanced: `console.log(a Is b)` became
  // `Is(console.log(a, b))`, a different program with no error. Now an operand is a postfix
  // chain (names, `.`/`?.` steps, balanced `(…)`/`[…]`) or a bracketed literal, and where
  // another operator touches an operand, so that precedence would decide the meaning, this
  // REFUSES with the remedy rather than guess. One occurrence at a time, leftmost first, so
  // an `Is` inside another's operand is rewritten on a later pass over balanced text.
  const KEYWORDS = new Set([
    'return',
    'case',
    'yield',
    'await',
    'throw',
    'else',
    'do',
    'typeof',
    'void',
    'delete',
    'new',
    'in',
    'of',
    'instanceof',
    'const',
    'let',
    'var',
    'function',
  ])
  const ident = (c: string | undefined) => c !== undefined && /[\w$]/.test(c)
  for (let guard = 0; guard < 10_000; guard++) {
    const masked = maskLiterals(source)
    const strings = scanLiterals(source).filter(
      (r) => r.kind === 'string' || r.kind === 'template' || r.kind === 'regex'
    )
    const kw = /(?<=\s)(IsNot|Is)(?=\s)/g
    let found: {
      start: number
      end: number
      text: string
    } | null = null
    let m: RegExpExecArray | null
    while ((m = kw.exec(masked)) !== null) {
      const word = m[1]!
      // LEFT operand: walk back over a postfix chain.
      let e = m.index - 1
      while (e >= 0 && /\s/.test(masked[e]!)) e--
      const leftEnd = e + 1
      let i = e
      let lastWasGroup = false
      const walkBack = (): boolean => {
        // one primary or postfix step ending at i; moves i before it
        const c = masked[i]
        lastWasGroup = false
        if (c === ')' || c === ']' || c === '}') {
          const open = c === ')' ? '(' : c === ']' ? '[' : '{'
          let depth = 0
          for (; i >= 0; i--) {
            if (masked[i] === c) depth++
            else if (masked[i] === open && --depth === 0) break
          }
          if (i < 0) return false
          i--
          lastWasGroup = c !== '}'
          return true
        }
        const lit = strings.find((r) => r.end - 1 === i)
        if (lit) {
          i = lit.start - 1
          return true
        }
        if (ident(c)) {
          while (i >= 0 && ident(masked[i])) i--
          return true
        }
        return false
      }
      if (!walkBack()) continue
      // Continue the chain leftwards: `x.` / `x?.` before a step, or a callee / object
      // directly before a call or index group (`f(x)`, `a[0]`, `f(x)(y)`).
      for (;;) {
        if (masked[i] === '.') {
          i--
          if (masked[i] === '?') i--
          if (!walkBack()) break
          continue
        }
        if (
          lastWasGroup &&
          (ident(masked[i]) || /[)\]]/.test(masked[i] ?? ''))
        ) {
          if (!walkBack()) break
          continue
        }
        break
      }
      const leftStart = i + 1
      const left = source.slice(leftStart, leftEnd)
      if (!left || KEYWORDS.has(left)) continue // not infix (e.g. `const Is = …`)
      // RIGHT operand: walk forward over a postfix chain.
      let k = m.index + word.length
      while (k < masked.length && /[ \t]/.test(masked[k]!)) k++
      const rightStart = k
      const walkFwd = (): boolean => {
        const c = masked[k]
        if (c === '(' || c === '[' || c === '{') {
          const close = matchingBrace(masked, k)
          if (close < 0) return false
          k = close + 1
          return true
        }
        const lit = strings.find((r) => r.start === k)
        if (lit) {
          k = lit.end
          return true
        }
        if (ident(c)) {
          while (k < masked.length && ident(masked[k])) k++
          return true
        }
        return false
      }
      if (!walkFwd()) continue
      for (;;) {
        if (masked[k] === '.' || (masked[k] === '?' && masked[k + 1] === '.')) {
          k += masked[k] === '?' ? 2 : 1
          if (!walkFwd()) break
          continue
        }
        if (masked[k] === '(' || masked[k] === '[') {
          if (!walkFwd()) break
          continue
        }
        break
      }
      const rightEnd = k
      const right = source.slice(rightStart, rightEnd)
      if (!right || KEYWORDS.has(right)) continue
      // Boundaries: only operators that bind LOOSER than equality may touch the operands.
      let p = leftStart - 1
      let crossedLine = false
      while (p >= 0 && /\s/.test(masked[p]!)) {
        if (masked[p] === '\n') crossedLine = true
        p--
      }
      let before = p < 0 ? '' : masked[p]!
      if (ident(before)) {
        let q = p
        while (q >= 0 && ident(masked[q])) q--
        before = masked.slice(q + 1, p + 1)
      }
      const beforeOk =
        before === '' ||
        // A new statement: in TJS a newline ends one, and so does a closing brace.
        // (but not when the previous line ends in an operator: that line continues)
        (crossedLine && !/^[-+*/%<>=&|^!~?:.]$/.test(before)) ||
        before === '}' ||
        /^[([{,;?:]$/.test(before) ||
        (before === '=' && !/[=!<>]/.test(masked[p - 1] ?? '')) ||
        (before === '>' && masked[p - 1] === '=') ||
        ((before === '&' || before === '|' || before === '?') &&
          masked[p - 1] === before) ||
        ['return', 'case', 'yield', 'throw', 'else', 'do'].includes(before)
      let n = rightEnd
      while (n < masked.length && /[ \t]/.test(masked[n]!)) n++
      const after = masked.slice(n, n + 2)
      const afterOk =
        n >= masked.length ||
        /^[\n\r)\]},;:]/.test(after) ||
        (after[0] === '?' && after !== '?.') ||
        after === '&&' ||
        after === '||'
      if (!beforeOk || !afterOk) {
        const fn = word
        // The WIDER reading takes everything back to the statement's boundary and forward to
        // its end: for `a + 1 Is b` that is `Is(a + 1, b)`. Offering only the narrow one,
        // `Is(1, b)`, suggested the reading the author was least likely to mean (#4121).
        let ws = leftStart
        let depth = 0
        while (ws > 0) {
          const c = masked[ws - 1]!
          if (c === ')' || c === ']' || c === '}') depth++
          else if (c === '(' || c === '[' || c === '{') {
            if (depth === 0) break
            depth--
          } else if (
            depth === 0 &&
            (c === '\n' ||
              c === ',' ||
              c === ';' ||
              // an ASSIGNMENT `=`, not one inside `==`, `!=`, `<=`, `>=` or `=>`
              (c === '=' &&
                !/[=!<>]/.test(masked[ws - 2] ?? '') &&
                masked[ws] !== '=' &&
                masked[ws] !== '>'))
          )
            break
          ws--
        }
        let we = rightEnd
        depth = 0
        while (we < masked.length) {
          const c = masked[we]!
          if (c === '(' || c === '[' || c === '{') depth++
          else if (c === ')' || c === ']' || c === '}') {
            if (depth === 0) break
            depth--
          } else if (depth === 0 && (c === '\n' || c === ',' || c === ';'))
            break
          we++
        }
        const wideLeft = source
          .slice(ws, leftStart + left.length)
          .replace(/^\s*(?:return|throw|yield|case)\b/, '')
          .trim()
        const wideRight = source.slice(rightStart, we).trim()
        const readings = [`${fn}(${left}, ${right})`]
        const wide = `${fn}(${wideLeft || left}, ${wideRight || right})`
        if (wide !== readings[0]) readings.unshift(wide)
        throw new SyntaxError(
          `Infix ${fn}: another operator touches \`${left} ${fn} ${right}\`, so precedence ` +
            `would decide what it compares. Write the call with the operands you mean: ` +
            `${readings.join(' or ')}.`,
          locAt(source, m.index)
        )
      }
      found = {
        start: leftStart,
        end: rightEnd,
        text: `${rt(word)}(${left}, ${right})`,
      }
      break
    }
    if (!found) return source
    source = source.slice(0, found.start) + found.text + source.slice(found.end)
  }
  return source
}

const isIdentChar = (c: string | undefined) =>
  c !== undefined && /[\w$\u0080-\uffff]/.test(c)

/**
 * A predicate over the comment- and literal-MASKED source: does the text ending at offset `end`
 * (inclusive) close a control statement's HEADER — `if (…)`, `while (…)`, `for (…)`,
 * `for await (…)`, `with (…)`, or the keywords `else` / `do` — so that the next line is its BODY?
 *
 * Decided from the parenthesis STRUCTURE, not from one line: the `)` is matched to its `(` (in a
 * table built once, so a header spanning lines resolves to its keyword), and the word before that
 * `(` is the keyword. That is what makes `if (a &&\n b)`, `outer: for (…)` and `for await (…)`
 * headers too (rc.2 eighth re-review M2) — the single-line version saw none of them, and a `;`
 * inserted after a header BECOMES its body: `if (a &&\n b)\n [r] = [1]` ran the assignment
 * unconditionally. `if (a) foo(b)` also ends in `)`, but that `)` belongs to a call, so it is not
 * a header and the line after it keeps its guard.
 */
function controlHeaderEndingAt(
  masked: string,
  end: number,
  openOf: Map<number, number>
): boolean {
  let e = end
  while (e >= 0 && /\s/.test(masked[e])) e--
  if (e < 0) return false
  const wordBefore = (at: number): [string, number] => {
    let j = at
    while (j >= 0 && /\s/.test(masked[j])) j--
    const stop = j
    while (j >= 0 && isIdentChar(masked[j])) j--
    // a member (`x.if`, `obj.do`) is not a keyword
    if (masked[j] === '.' || masked[j] === '#') return ['', j]
    return [masked.slice(j + 1, stop + 1), j]
  }
  if (masked[e] === ')') {
    const open = openOf.get(e)
    if (open === undefined) return false
    const [word, before] = wordBefore(open - 1)
    if (word === 'if' || word === 'while' || word === 'for' || word === 'with')
      return true
    return word === 'await' && wordBefore(before)[0] === 'for'
  }
  const [word] = wordBefore(e)
  return word === 'else' || word === 'do'
}

/** Every `)` in the masked source, mapped to its `(`. One pass, so lookups are O(1). */
function parenTable(masked: string): Map<number, number> {
  const openOf = new Map<number, number>()
  const stack: number[] = []
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '(') stack.push(i)
    else if (masked[i] === ')' && stack.length) openOf.set(i, stack.pop()!)
  }
  return openOf
}

/**
 * Insert semicolons to prevent ASI footguns (TjsStandard mode)
 *
 * JavaScript's ASI (Automatic Semicolon Insertion) has notorious footguns:
 *
 *   foo          // Intended: call foo, then IIFE
 *   (() => {})() // Actual: foo(...)(...) - calls foo with IIFE as argument!
 *
 * TjsStandard prevents this by treating newlines as statement terminators
 * (like Go, Swift, Kotlin). When a line starts with a problematic character
 * that could continue the previous line, we insert a semicolon.
 *
 * Problematic line starts: ( [ / + - `
 *
 * We only insert when the previous line doesn't already end with:
 * - A semicolon
 * - An opening brace/bracket/paren (multi-line expression)
 * - A comma (array/object literal or params)
 * - An operator that clearly continues (+, -, *, /, =, etc.)
 * - A keyword that expects continuation (return, throw, etc. followed by value)
 */
export function insertAsiProtection(
  source: string,
  warnings?: Diagnostic[]
): string {
  // Characters that can continue a previous expression (ASI footguns)
  // Only (, [, and ` — these are the real hazards where ASI causes bugs.
  // +, -, / at line start are continuations or literals, not footguns.
  const continuationStarts = /^[\s]*[([`]/

  // Characters/patterns that indicate the previous line expects continuation
  // (don't insert semicolon after these)
  const expectsContinuation = /[{([,;:+\-*/%=&|?<>!~^]\s*$|^\s*$/

  // Keywords that expect an expression to follow on same or next line
  const continueKeywords =
    /\b(return|throw|yield|await|case|default|extends|new|typeof|void|delete|in|of|instanceof)\s*$/

  const lines = source.split('\n')
  /**
   * The same lines with STRING AND TEMPLATE CONTENT blanked out.
   *
   * The previous line has to be inspected for a trailing operator, and doing that on raw
   * text with `replace(/\/\/.*$/, '')` reads a `//` inside a template literal as a
   * comment. For
   *
   *     const m = `a // b` +
   *       `c`
   *
   * that truncated the line to ``const m = `a``, which no longer ends in `+`, so this
   * transform inserted a defensive semicolon and split one expression in two —
   * ``+\n  ;`c` `` — which then failed to parse.
   *
   * Masked once for the whole source, not per line, because a template can span lines and
   * a single line cannot tell whether it opened inside one.
   */
  const masked = maskLiterals(source)
  const maskedLines = masked.split('\n')
  const lineEnds: number[] = []
  for (let i = 0; i < masked.length; i++)
    if (masked[i] === '\n') lineEnds.push(i)
  let openOf: Map<number, number> | undefined

  /**
   * Lines whose first non-whitespace character is INSIDE a literal — content or closing
   * delimiter — and which therefore must never be touched.
   *
   * Masking alone is not enough here, and that is the subtlety the first fix missed:
   * `maskLiterals` blanks a literal's CONTENT but keeps its DELIMITERS, so the closing
   * backtick of a multi-line template still looks like a line-initial backtick. Both of
   * these matched the raw test and had a `;` spliced into the string's value:
   *
   *     const s = `line one          const b = `a
   *     (two) three`                 `
   *
   * The range is `[innerStart, end)` deliberately — content and closing delimiter, but NOT
   * the opening one. A line that legitimately BEGINS a statement with a backtick
   * (`` `template`.length ``) starts at `region.start`, is therefore not protected, and
   * still gets its defensive semicolon. Protecting `[start, end)` would have silently
   * dropped that case.
   */
  const literalLines = new Set<number>()
  {
    const lineOfOffset: number[] = new Array(source.length + 1)
    let ln = 0
    for (let i = 0; i <= source.length; i++) {
      lineOfOffset[i] = ln
      if (source[i] === '\n') ln++
    }
    const lineStart: number[] = [0]
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '\n') lineStart.push(i + 1)
    }
    const firstNonWs = (i: number): number => {
      let p = lineStart[i]
      const limit = i + 1 < lineStart.length ? lineStart[i + 1] : source.length
      while (p < limit && (source[p] === ' ' || source[p] === '\t')) p++
      return p
    }
    for (const region of scanLiterals(source)) {
      const from = lineOfOffset[region.innerStart] ?? 0
      const to =
        lineOfOffset[Math.max(region.innerStart, region.end - 1)] ?? from
      for (let i = from; i <= to && i < lines.length; i++) {
        const p = firstNonWs(i)
        if (p >= region.innerStart && p < region.end) literalLines.add(i)
      }
    }
  }

  const result: string[] = []
  let inBlockComment = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const prevLine = i > 0 ? lines[i - 1] : ''

    // Track block comment state
    if (inBlockComment) {
      result.push(line)
      if (line.includes('*/')) inBlockComment = false
      continue
    }

    // Check if this line opens a block comment
    const commentOpen = line.indexOf('/*')
    const commentClose = line.indexOf('*/')
    if (
      commentOpen !== -1 &&
      (commentClose === -1 || commentClose < commentOpen)
    ) {
      inBlockComment = true
      result.push(line)
      continue
    }

    // Check if this line starts with a problematic character.
    //
    // Tested against the MASKED line, not the raw one. A template literal spans lines and
    // its interior is DATA: `c64bcd3` made the PREVIOUS-line test literal-aware and left
    // this one raw, so the second physical line of a multi-line template starting with
    // `(`, `[` or a backtick had a `;` spliced into the string's VALUE — and the warning
    // told the author the opposite of what happened. `const b = \`a\n\`` evaluated to
    // "a\n;". Masked, a line inside a literal is blank and cannot match.
    if (i > 0 && !literalLines.has(i) && continuationStarts.test(line)) {
      // The previous line, comment- and literal-free. `maskLiterals` already removed
      // comments AND blanked literal bodies, so a `//` inside a template cannot be
      // mistaken for one — which is exactly what used to happen.
      const prevNoComment = maskedLines[i - 1] ?? prevLine

      // Don't insert if prev line clearly expects continuation — or is a bare control HEADER,
      // whose next line is its BODY: a `;` there BECAME the body (an empty statement), and
      // `if (c)\n  [a, b] = …\nelse …` orphaned the `else`.
      if (
        !expectsContinuation.test(prevNoComment) &&
        !continueKeywords.test(prevNoComment) &&
        !controlHeaderEndingAt(
          masked,
          lineEnds[i - 1] - 1,
          (openOf ??= parenTable(masked))
        )
      ) {
        // Insert semicolon at start of this line (preserving whitespace).
        //
        // This is the ONE place TJS and JavaScript disagree about statement boundaries,
        // so it is also the one place worth telling the author about. JS would have joined
        // these two lines — `const x = g` / `(a)` calls `g(a)` — and TJS does not. Nobody
        // writes that deliberately (the idiom is a leading `;(…)`, precisely because the
        // bare form is a trap), but "nobody" is not "no one", so say it at the site rather
        // than changing meaning in silence.
        const match = line.match(/^(\s*)/)
        const indent = match ? match[1] : ''
        warnings?.push({
          code: 'asi-hazard',
          severity: 'warning',
          line: i + 1,
          column: indent.length + 1,
          message:
            `This line starts with \`${
              line.trim()[0]
            }\`, which JavaScript would join to ` +
            `the previous line. TJS treats them as separate statements, as a leading \`;\` ` +
            `would make them in JavaScript. If you meant the continuation, join the two lines.`,
        })
        const rest = line.slice(indent.length)
        result.push(indent + ';' + rest)
        continue
      }
    }

    result.push(line)
  }

  return result.join('\n')
}

/** Is the `typeof` at `at` the operator, rather than a property's name or the end of a word? */
function isTypeofKeyword(source: string, at: number): boolean {
  if (!source.startsWith('typeof', at) || !/[\s(]/.test(source[at + 6] ?? ''))
    return false
  if (at > 0 && /[\w$]/.test(source[at - 1])) return false
  const before = source.slice(Math.max(0, at - 40), at).trimEnd()
  return !before.endsWith('.') || before.endsWith('...')
}

const skipBlank = (masked: string, at: number): number => {
  while (at < masked.length && /\s/.test(masked[at])) at++
  return at
}

/**
 * Where the operand of a `typeof` ends, or `from` when JavaScript's own `typeof` will do: the
 * operand is a literal, or the result of an operator, neither of which is ever `null`.
 *
 * The operand is the WHOLE member expression. This has been cut short twice, and each time the
 * `typeof` silently answered for the object instead of the member:
 *
 *   typeof obj[k] !== 'function'   ->   TypeOf(obj)[k] !== 'function'     (#29, back to 0.8.1)
 *   typeof a?.b?.[k] == 'string'   ->   TypeOf(a?.b)?.[k] == 'string'     (until 0.14.12)
 *
 * `TypeOf(obj)` is the string 'object', `'object'[k]` is `undefined`, and the comparison has one
 * answer whatever the value is: no parse error, no type error, no warning. So every way JavaScript
 * continues a member expression is here, over the MASKED view, where a bracket in a string is not
 * structure, and `typeof-operand.test.ts` holds each to JavaScript's answer.
 */
function typeofOperandEnd(masked: string, from: number): number {
  let at = from
  // `await x` and `new X()` can be operands; what they wait for or build may be continued.
  for (;;) {
    const prefix = /^(?:await|new)\b/.exec(masked.slice(at, at + 6))
    if (!prefix || /[\w$]/.test(masked[at + prefix[0].length] ?? '')) break
    at = skipBlank(masked, at + prefix[0].length)
  }
  if (masked[at] === '(') {
    const close = matchingBrace(masked, at)
    if (close === -1) return from
    at = close + 1
  } else {
    const name = /^[A-Za-z_$][\w$]*/.exec(masked.slice(at, at + 200))?.[0]
    if (!name || /^(?:void|typeof|delete|function|class|async)$/.test(name))
      return from
    at += name.length
    while (/[\w$]/.test(masked[at] ?? '')) at++
  }
  for (;;) {
    let next = skipBlank(masked, at)
    const optional = masked.startsWith('?.', next)
    // `a ? .5 : b` has a space in it, and `a?.5:b` a digit after it: neither is `?.`.
    if (optional && /\d/.test(masked[next + 2] ?? '')) return at
    if (optional) next = skipBlank(masked, next + 2)
    else if (masked[next] === '.' && masked[next + 1] !== '.')
      next = skipBlank(masked, next + 1)
    const name = /^#?[A-Za-z_$]/.test(masked.slice(next, next + 2))
    if (name && masked.slice(at, next).trimEnd().endsWith('.')) {
      at = next + 1
      while (/[\w$]/.test(masked[at] ?? '')) at++
    } else if (masked[next] === '[' || masked[next] === '(') {
      // On the next line it is a statement of its own, unless `?.` came before it.
      if (!optional && masked.slice(at, next).includes('\n')) return at
      const close = matchingBrace(masked, next)
      if (close === -1) return at
      at = close + 1
    } else if (masked[next] === '`' && next === at) {
      const close = masked.indexOf('`', next + 1)
      if (close === -1) return at
      at = close + 1
    } else return at
  }
}

/**
 * Replace `typeof X` with `TypeOf(X)` outside string/template/comment/regex bodies. X is a name,
 * a member of one, a call, or anything in parentheses (`typeofOperandEnd`); of anything else
 * (`typeof 'x'`, `typeof void 0`) JavaScript's `typeof` is right already.
 */
export function transformTypeofKeyword(source: string): string {
  type Match = { keywordStart: number; operandEnd: number; operand: string }
  // For `matchingBrace` when consuming a computed access or a call — a bracket inside a
  // string is not structure. `scanLiterals` is memoized, so this is a lookup.
  const masked = maskLiterals(source)
  const matches: Match[] = []
  let i = 0
  let state: TokenizerState = 'normal'
  const templateStack: number[] = []
  // The masked view blanks a whole template, `${…}` included. An operand in there is read from a
  // view of its own, from where the innermost `${` opened to where the outermost template ends.
  const opened: number[] = []
  const viewAt = (at: number): { masked: string; base: number } => {
    const base = opened.at(-1)
    if (base === undefined) return { masked, base: 0 }
    const template = scanLiterals(source).find(
      (region) => region.start < at && region.end > at
    )
    return {
      masked: maskLiterals(source.slice(base, template?.end)),
      base,
    }
  }

  while (i < source.length) {
    const char = source[i]
    const nextChar = source[i + 1]

    switch (state) {
      case 'single-string':
        if (char === '\\' && i + 1 < source.length) {
          i += 2
          continue
        }
        if (char === "'") state = 'normal'
        i++
        continue
      case 'double-string':
        if (char === '\\' && i + 1 < source.length) {
          i += 2
          continue
        }
        if (char === '"') state = 'normal'
        i++
        continue
      case 'template-string':
        if (char === '\\' && i + 1 < source.length) {
          i += 2
          continue
        }
        if (char === '$' && nextChar === '{') {
          i += 2
          templateStack.push(1)
          opened.push(i)
          state = 'normal'
          continue
        }
        if (char === '`') state = 'normal'
        i++
        continue
      case 'line-comment':
        if (char === '\n') state = 'normal'
        i++
        continue
      case 'block-comment':
        if (char === '*' && nextChar === '/') {
          i += 2
          state = 'normal'
          continue
        }
        i++
        continue
      case 'regex':
        if (char === '\\' && i + 1 < source.length) {
          i += 2
          continue
        }
        if (char === '[') {
          i++
          while (i < source.length && source[i] !== ']') {
            if (source[i] === '\\' && i + 1 < source.length) i += 2
            else i++
          }
          if (i < source.length) i++
          continue
        }
        if (char === '/') {
          i++
          while (i < source.length && /[gimsuy]/.test(source[i])) i++
          state = 'normal'
          continue
        }
        i++
        continue
      case 'normal':
        if (templateStack.length > 0) {
          if (char === '{') {
            templateStack[templateStack.length - 1]++
          } else if (char === '}') {
            templateStack[templateStack.length - 1]--
            if (templateStack[templateStack.length - 1] === 0) {
              templateStack.pop()
              opened.pop()
              i++
              state = 'template-string'
              continue
            }
          }
        }
        if (char === "'") {
          i++
          state = 'single-string'
          continue
        }
        if (char === '"') {
          i++
          state = 'double-string'
          continue
        }
        if (char === '`') {
          i++
          state = 'template-string'
          continue
        }
        if (char === '/' && nextChar === '/') {
          i += 2
          state = 'line-comment'
          continue
        }
        if (char === '/' && nextChar === '*') {
          i += 2
          state = 'block-comment'
          continue
        }
        if (char === '/' && isRegexStart(source.slice(0, i))) {
          i++
          state = 'regex'
          continue
        }

        if (char === 't' && isTypeofKeyword(source, i)) {
          const view = viewAt(i)
          const from = skipBlank(view.masked, i + 6 - view.base)
          const to = typeofOperandEnd(view.masked, from)
          // `{ typeof(x) { … } }` is a method of that name.
          const isMethod =
            view.masked[from] === '(' &&
            view.masked[skipBlank(view.masked, to)] === '{'
          if (to > from && !isMethod) {
            const operandStart = from + view.base
            const operandEnd = to + view.base
            matches.push({
              keywordStart: i,
              operandEnd,
              operand: source.slice(operandStart, operandEnd),
            })
            i = operandEnd
            continue
          }
        }
        break
    }
    i++
  }

  if (matches.length === 0) return source

  // Apply replacements from end to start so earlier positions remain valid.
  let result = source
  for (let k = matches.length - 1; k >= 0; k--) {
    const m = matches[k]
    // A bare identifier may not be DECLARED at all, and `TypeOf(x)` evaluates `x`: the
    // feature-detection idiom `typeof window === 'undefined'` threw a ReferenceError where
    // JavaScript answers 'undefined' (#3822; TJS must accept every JS program). JavaScript's
    // own `typeof` is safe on an undeclared name, so it is asked first; a declared name still
    // gets TJS's `TypeOf` (null is 'null').
    //
    // The question goes INSIDE the call. Written as `(typeof x === … ? … : TypeOf(x))`, a
    // statement that began with `typeof x` began with `(`, and with no semicolon above it the
    // line above was called with it (until 0.14.12). The statement rules have run by now.
    const op = /^\(*\s*([A-Za-z_$][\w$]*)\s*\)*$/.exec(m.operand)?.[1]
    const mayNotExist = op && !/^(?:null|undefined|true|false|this)$/.test(op)
    const replacement = mayNotExist
      ? `${rt('TypeOf')}(typeof ${op} === 'undefined' ? undefined : ${op})`
      : `${rt('TypeOf')}(${m.operand})`
    // Padded with any line break between `typeof` and its operand, which the rebuilt call
    // would otherwise drop (#4564).
    result =
      result.slice(0, m.keywordStart) +
      keepLineCount(source.slice(m.keywordStart, m.operandEnd), replacement) +
      result.slice(m.operandEnd)
  }
  return result
}

/**
 * A `predicate` written in a form we do not recognise must be an ERROR, never ignored.
 *
 * `predicate(x) { … }` is the only implemented spelling. The two shorter forms that were
 * DECIDED but not built — `predicate => expr` and `predicate { return expr }` — parsed
 * cleanly and fell through to a Type with no predicate at all, i.e. one that **accepts
 * every value**. Measured: `predicate => Even % 2 === 0` returned `true` for 3.
 *
 * That is the drift hazard pointed forwards instead of backwards. A form that silently
 * accepts everything looks like it works, lands in an example, ships in the playground,
 * and then becomes something we must either implement or break. An abandoned form that
 * still parses is bad; an UNBUILT form that still parses is the same trap with a shorter
 * fuse, because the person writing it has been told it is the recommended spelling.
 *
 * So fail loudly and name the form that exists. When the short forms are implemented this
 * guard narrows rather than disappears — it should still catch the next unrecognised one.
 */
/**
 * Derive a parameterized type's predicate from its example.
 *
 *   Type Box<T> { example: { value: T } }
 *     -> (v, T) => v !== null && typeof v === 'object' && … && T(v?.["value"])
 *
 * The example already says WHERE the parameter goes, so requiring
 * `predicate(x, T) { return T(x.value) }` alongside it is asking the author to state the
 * same thing twice — and until this existed, omitting it produced `Generic([…], () => true)`,
 * a parameterized type that accepted every value while looking like it checked one.
 *
 * A type parameter arrives as a CHECK FUNCTION (`Generic` maps its arguments through
 * `typeParamToCheck` first), so `T` at a slot compiles to a call at that slot.
 *
 * Returns `null` when the example contains no type parameter at all — there is nothing a
 * derived predicate would add over the ordinary example schema, and replacing a
 * well-tested mechanism with an equivalent one is how they drift apart.
 */
export function genericPredicateFromExample(
  example: string,
  typeParams: string[]
): string | null {
  if (!typeParams.length) return null
  const params = new Set(typeParams)
  let usesParam = false

  const walk = (node: any, path: string): string => {
    if (node.type === 'Identifier' && params.has(node.name)) {
      usesParam = true
      return `${node.name}(${path})`
    }
    if (node.type === 'ObjectExpression') {
      const parts = [
        `${path} !== null && typeof ${path} === 'object' && !Array.isArray(${path})`,
      ]
      const keys: string[] = []
      for (const p of node.properties) {
        if (p.type !== 'Property' || p.computed) continue
        const key =
          p.key.type === 'Identifier' ? p.key.name : String(p.key.value)
        keys.push(key)
        const sub = `${path}?.[${JSON.stringify(key)}]`
        parts.push(`${JSON.stringify(key)} in ${path}`)
        parts.push(walk(p.value, sub))
      }
      // A described shape is closed, matching `__match` and the real runtime.
      if (keys.length) {
        parts.push(
          `Object.keys(${path}).every((k) => ${JSON.stringify(
            keys
          )}.includes(k))`
        )
      }
      return `(${parts.filter((p) => p !== 'true').join(' && ')})`
    }
    if (node.type === 'ArrayExpression') {
      const first = node.elements[0]
      if (!first) return `Array.isArray(${path})`
      return `(Array.isArray(${path}) && ${path}.every((__e) => ${walk(
        first,
        '__e'
      )}))`
    }
    const isUnary = node.type === 'UnaryExpression'
    const lit = isUnary ? node.argument : node
    if (lit?.type === 'Literal') {
      const val = lit.value
      if (val === null) return `${path} === null`
      if (typeof val === 'number') {
        const base = `typeof ${path} === 'number'`
        if (!Number.isInteger(val)) return base
        const int = `${base} && Number.isInteger(${path})`
        return isUnary && node.operator === '+'
          ? `(${int} && ${path} >= 0)`
          : `(${int})`
      }
      return `typeof ${path} === ${JSON.stringify(typeof val)}`
    }
    return 'true' // an element we cannot read must not constrain
  }

  try {
    const parsed = parseJS(`(${example})`, { ecmaVersion: 2022 }) as any
    const expr = parsed.body[0]?.expression
    if (!expr) return null
    const body = walk(expr, 'v')
    if (!usesParam) return null
    return `(v, ${typeParams.join(', ')}) => ${body}`
  } catch (e) {
    // An example we cannot parse is one we must not narrow — but a bare `catch` here
    // once swallowed a ReferenceError from a missing import and returned `null`, which
    // is indistinguishable from "nothing to derive". Only syntax errors are expected.
    if (!(e instanceof globalThis.SyntaxError)) throw e
    return null
  }
}

/**
 * Rewrite the short predicate spelling into the function form the rest of the pipeline
 * already understands.
 *
 *   predicate { BODY }         ->  predicate(TypeName) { BODY }
 *
 * (`predicate => EXPR` was a third spelling. It was removed before 0.14.0 final: it saved
 * only `{ return }` over this form, and is refused by `assertPredicateFormRecognized` with a
 * message naming the replacement.)
 *
 * The type name binds to the value under test, which is the decided design: it reads as
 * "an `Even` is a value where `Even % 2 === 0`". Normalising here rather than teaching the
 * emitter a second shape means the short forms inherit predicate VERIFICATION, fuel
 * bounding and the `$predicate` schema path for free — three places a parallel
 * implementation would have had to be kept in step.
 *
 * On a generic, the type parameters follow the value, matching `predicate(x, T)`.
 *
 * Literal-aware, because this file's dominant defect class is scanning raw source for a
 * keyword and finding one inside a string.
 */
export function normalizePredicateForms(
  body: string,
  typeName: string,
  typeParams: string[] = []
): string {
  const params = [typeName, ...typeParams].join(', ')
  let out = body
  for (let guard = 0; guard < 8; guard++) {
    const masked = maskLiterals(out)
    // Only a BLOCK MEMBER, never a key inside an example value — same reason as
    // `topLevelPredicateOffsets`. `predicate(` is the function form and must not match
    // here either; the pattern requires the next non-space character to be `{`.
    const start = topLevelPredicateOffsets(out).find((i) =>
      /^predicate\s*\{/.test(masked.slice(i))
    )
    if (start === undefined) return out
    const m = masked.slice(start).match(/^predicate\s*\{/)!
    const after = start + m[0].length
    // Brace-match on the MASKED view so a `}` inside a string cannot end the body.
    let depth = 1
    let j = after
    while (j < masked.length && depth > 0) {
      if (masked[j] === '{') depth++
      else if (masked[j] === '}') depth--
      j++
    }
    if (depth !== 0) return out // unbalanced — leave it for the recognizer to reject
    const end = j
    const inner = out.slice(after, j - 1).trim()
    out = `${out.slice(0, start)}predicate(${params}) { ${inner} }${out.slice(
      end
    )}`
  }
  return out
}

/**
 * Mark what a `Type` example MEANS where its runtime value cannot say it.
 *
 * A `Type` example is evaluated at runtime and matched by value. Inline parameter types read
 * the example's AST instead (`inferTypeFromValue`), so everything the source says survives
 * there — and was lost here:
 *
 *   - `0.0 === 0`, so a float example narrowed to INTEGER: `Type Price = 0.0` rejected 9.99.
 *     `fromTS` maps every TypeScript `number` to `0.0`, so every converted interface with a
 *     number field rejected every non-integer.
 *   - `+0 === 0`, so `{ count: +0 }` accepted -1.
 *   - `'' | undefined` is a union to the parameter path and BITWISE OR to a value — it
 *     evaluated to `0`, so the member became a required integer.
 *   - `string`, `any` — honoured as types in a parameter, a `ReferenceError` in a value.
 *   - a reference to another type is TDZ when declared later, and a recursive type cannot
 *     name itself at all — which is why `fromTS` used to write `null` (= "must be null").
 *
 * All were latent because converted TypeScript did not validate until `TjsStrict` was made
 * to mean "full TJS". This reads the same AST with the same rules and wraps exactly those
 * nodes as `__tjs_rt.__k(kind, value, arg)` — a runtime type whose `.check` states the
 * meaning, which `Type` unwraps again for `.default`:
 *
 *   `float` `0.0`, `nonneg` `+N`, `undef` `undefined`, `pred` a TS type name
 *   (`typeArgumentSource`), `union` `a | b` (members checked by `__match`; an all-literal
 *   union stays a closed SET, as `literalUnionValues` rules), and `ref` — any other
 *   identifier, as a thunk: read when CHECKED, not when declared, so a forward or recursive
 *   reference works, and one that still cannot be read (TDZ, undeclared) degrades to
 *   unchecked instead of crashing the module (TJS ⊇ JS). An initialised binding means
 *   exactly what it meant before.
 *
 * Only TYPE positions are walked — the top level, object property values, array elements,
 * union members. A literal inside a call or a computed key is a value, not a type. An
 * example with nothing to mark comes back byte-identical, so no other emitted code changes.
 */
/**
 * The names a Type is an ALIAS for — when its example is nothing but names, `null` and
 * `undefined` joined by `|` (`Type A = B | null`) — else null. Used to reject a type defined
 * only in terms of itself: under coinduction `Type T = T` holds for EVERY object, which is
 * never what was meant. Sound type names (`string`) are not aliases.
 */
function aliasTargets(example: string): string[] | null {
  let ast: any
  try {
    ast = parseJS(`(${example})`, { ecmaVersion: 'latest' })
  } catch {
    return null
  }
  const names: string[] = []
  const walk = (n: any): boolean => {
    if (n.type === 'BinaryExpression' && n.operator === '|')
      return walk(n.left) && walk(n.right)
    if (n.type === 'Literal' && n.value === null) return true
    if (n.type === 'Identifier') {
      if (n.name === 'undefined') return true
      if (
        typeNameExample(n.name) !== null ||
        typeArgumentSource(n.name) !== null
      )
        return false
      names.push(n.name)
      return true
    }
    return false
  }
  return walk(ast.body[0]?.expression) && names.length ? names : null
}

/** `a.b.c`: dotted names only — no computed key, no optional chaining, no call. */
function isMemberChain(n: any): boolean {
  if (n.type === 'Identifier') return true
  return (
    n.type === 'MemberExpression' &&
    !n.computed &&
    !n.optional &&
    n.property.type === 'Identifier' &&
    isMemberChain(n.object)
  )
}

export function markExampleKinds(example: string): string {
  let ast: any
  try {
    ast = parseJS(`(${example})`, { ecmaVersion: 'latest' })
  } catch {
    return example // not a plain expression — leave it exactly as it was
  }
  // Offsets are into `(${example})`, hence the -1. Every splice below is by OFFSET — never
  // `String.replace`, whose replacement string interprets `$&` and `$$`.
  const text = (n: any) => example.slice(n.start - 1, n.end - 1)
  const k = (kind: string, value = 'undefined', arg = '') =>
    `${rt('__k')}('${kind}', ${value}${arg ? `, ${arg}` : ''})`
  const isNum = (n: any) => n?.type === 'Literal' && typeof n.value === 'number'
  const lossyFloat = (n: any) =>
    isNum(n) && String(n.raw).includes('.') && Number.isInteger(n.value)
  const unionMembers = (n: any): any[] =>
    n.type === 'BinaryExpression' && n.operator === '|'
      ? [...unionMembers(n.left), ...unionMembers(n.right)]
      : [n]
  const isNullish = (n: any) =>
    (n.type === 'Literal' && n.value === null) ||
    (n.type === 'Identifier' && n.name === 'undefined')
  /** The `typeof` a literal member contributes to a closed set, or null if it is not one. */
  const literalKind = (n: any): string | null => {
    if (n.type === 'Literal' && !n.regex && n.value !== null)
      return typeof n.value
    // `+1` and `1` are the same VALUE, so `+0 | +1` is the set {0, 1}, as it is for a
    // parameter (`literalUnionValues`). Recognising only `-` read `+0 | +1` as a union of
    // two non-negative-integer TYPES, which admits every non-negative integer (#4667).
    if (
      n.type === 'UnaryExpression' &&
      (n.operator === '-' || n.operator === '+') &&
      isNum(n.argument)
    ) {
      if (n.operator === '+') refuseNonNegativeDecimal(n.argument.raw) // #4113
      return 'number'
    }
    return null
  }

  /** The node's source with its lossy parts marked; `null` when nothing needed marking. */
  const mark = (n: any): string | null => {
    if (!n) return null
    if (n.type === 'UnaryExpression' && isNum(n.argument)) {
      if (n.operator === '+') {
        refuseNonNegativeDecimal(n.argument.raw) // `+1.5` in a Type example too (#4113)
        return k('nonneg', text(n))
      }
      if (n.operator === '-' && lossyFloat(n.argument))
        return k('float', text(n))
      return null
    }
    if (lossyFloat(n)) return k('float', text(n))
    if (n.type === 'Identifier') {
      const name = n.name
      if (name === 'undefined') return k('undef')
      if (name === 'NaN' || name === 'Infinity') return null
      const example = typeNameExample(name)
      if (example !== null) return markExampleKinds(example)
      const pred = typeArgumentSource(name)
      if (pred !== null)
        return pred === '(() => true)' ? k('any') : k('pred', 'undefined', pred)
      // The name is passed as the value so a `ref` that cannot be read can SAY which one.
      return k('ref', JSON.stringify(name), `() => ${name}`)
    }
    // A member chain (`shapes.Cell`) is a reference too, read when CHECKED, for the same
    // reasons a name is (#4052). As a plain value it was worse than wrong: a Type has no
    // `.example`, so `cells: [Cell.example]` evaluated to `[undefined]` and accepted
    // anything, silently. `X.example` means the type `X`, which is what a reader means by
    // it. A computed member (`xs[0]`) or a call stays a value: those compute an example.
    if (n.type === 'MemberExpression') {
      if (!isMemberChain(n)) return null
      if (
        n.object.type === 'Identifier' &&
        n.property.name === 'example' &&
        n.object.name !== 'undefined'
      )
        return mark(n.object)
      return k('ref', JSON.stringify(text(n)), `() => ${text(n)}`)
    }
    if (n.type === 'BinaryExpression' && n.operator === '|') {
      const members = unionMembers(n)
      // An all-literal union is a closed SET — `literalUnionValues`' rule — and so is the
      // literal part of one that is also nullable: `'a' | 'b' | undefined` is "a, b, or
      // absent", not "any string or absent". Built from the members' SOURCE, so a bigint
      // member needs no serialisation and a RegExp can never be one.
      const nullish = members.filter(isNullish)
      const rest = members.filter((m) => !isNullish(m))
      const kinds = new Set(rest.map(literalKind))
      const isSet =
        rest.length > 0 &&
        !kinds.has(null) &&
        kinds.size === 1 &&
        (nullish.length === 0
          ? literalUnionValues(n) !== null
          : rest.length > 1)
      if (isSet) {
        const set = k('set', text(rest[0]), `[${rest.map(text).join(', ')}]`)
        if (!nullish.length) return set
        return k(
          'union',
          'undefined',
          `[${[set, ...nullish.map((m) => mark(m) ?? text(m))].join(', ')}]`
        )
      }
      return k(
        'union',
        'undefined',
        `[${members.map((m) => mark(m) ?? text(m)).join(', ')}]`
      )
    }
    if (n.type === 'ArrayExpression' || n.type === 'ObjectExpression') {
      const parts: { start: number; end: number; out: string }[] = []
      if (n.type === 'ArrayExpression') {
        for (const c of n.elements) {
          const out = c && mark(c)
          if (out != null) parts.push({ start: c.start, end: c.end, out })
        }
      } else {
        for (const p of n.properties) {
          if (p.type !== 'Property' || p.computed || p.kind !== 'init') continue
          const out = mark(p.value)
          if (out == null) continue
          // `{ x }` is a key AND a value in one token: rewriting the value alone would
          // produce `{ __tjs_rt.__k(…) }`, which is not JavaScript.
          if (p.shorthand)
            parts.push({
              start: p.start,
              end: p.end,
              out: `${text(p.key)}: ${out}`,
            })
          else parts.push({ start: p.value.start, end: p.value.end, out })
        }
      }
      if (!parts.length) return null
      let src = text(n)
      for (const p of parts.sort((x, y) => y.start - x.start))
        src =
          src.slice(0, p.start - n.start) + p.out + src.slice(p.end - n.start)
      return src
    }
    return null
  }
  return mark(ast.body[0]?.expression) ?? example
}

/**
 * Offsets of `predicate` appearing as a BLOCK MEMBER — brace-depth 0 within the body.
 *
 * A `Type` block's members sit at depth 0; anything deeper belongs to a VALUE. That
 * distinction is load-bearing, and missing it broke conversion of four of our own files:
 * a TypeScript interface with a field named `predicate` converts to
 *
 *     Type PredicateSchema { example: { predicate: '', description: '' } }
 *
 * and a depth-blind scan reads that nested key as a malformed predicate declaration.
 * `maskLiterals` does not help — it is an object key, not a string — so the fix is
 * structural rather than another masking pass.
 *
 * Caught by the full gate's converter stage, which is exactly the lane `test:fast` skips.
 */
function topLevelPredicateOffsets(body: string): number[] {
  return topLevelMemberOffsets(body, 'predicate')
}

/** Offsets of `word` as a depth-0 member of a block body (see `topLevelPredicateOffsets`). */
function topLevelMemberOffsets(body: string, word: string): number[] {
  const masked = maskLiterals(body)
  const out: number[] = []
  let depth = 0
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '{' || c === '(' || c === '[') depth++
    else if (c === '}' || c === ')' || c === ']') depth--
    else if (depth === 0 && masked.startsWith(word, i)) {
      const before = masked[i - 1] ?? ' '
      const after = masked[i + word.length] ?? ' '
      if (!/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after))
        out.push(i)
    }
  }
  return out
}

function assertPredicateFormRecognized(
  typeName: string,
  body: string,
  matched: RegExpMatchArray | null,
  source: string,
  offset: number
): void {
  if (matched) return
  // Mask literals AND require brace-depth 0: a `predicate` inside an example string, a
  // description, or an example VALUE (`example: { predicate: '' }`) is not a declaration.
  const offsets = topLevelPredicateOffsets(body)
  if (offsets.length === 0) return
  const masked = maskLiterals(body)
  if (offsets.some((i) => /^predicate\s*=>/.test(masked.slice(i))))
    throw new SyntaxError(
      `\`${typeName}\`: \`predicate => …\` is not TJS. Write the block form, where the type ` +
        `name is the value under test and \`return\` is required, as in JavaScript:\n\n` +
        `    predicate { return /* … */ }\n\n` +
        `  or the function form: predicate(x) { return /* … */ }`,
      locAt(source, offset)
    )
  throw new SyntaxError(
    `\`${typeName}\` declares a \`predicate\` in a form TJS does not implement yet, so it ` +
      `would be IGNORED and the type would accept every value.\n\n` +
      `  The forms that exist:\n` +
      `    predicate(x) { return /* … */ }   // function form\n` +
      `    predicate { return /* … */ }      // block; the type name IS the value\n\n` +
      `  Anything else is rejected rather than ignored, precisely so a type that checks ` +
      `nothing cannot ship looking like one that does.`,
    locAt(source, offset)
  )
}

/**
 * Transform Type block declarations
 *
 * Syntax forms:
 *   Type Foo 'example'                    -> const Foo = Type('Foo', 'example')
 *   Type Foo { example: 'value' }         -> const Foo = Type('Foo', 'value')
 *   Type Foo 'description' { example: 'value' }
 *                                         -> const Foo = Type('description', 'value')
 *   Type Foo 'description' { example: 0, predicate(x) { return x > 0 } }
 *                                         -> const Foo = Type('description', (x) => { ... }, 0)
 *
 * When predicate + example: auto-generate type guard from example
 */
/**
 * Match a declaration header at `i` — DETECTED on the literal-masked view, CAPTURED from
 * the real source.
 *
 * The five declaration scanners (`Type`, `FunctionPredicate`, `Generic`, `Union`, `Enum`)
 * each hand-rolled `source.slice(i).match(…)` over raw text, so each read TJS syntax
 * written inside a string as a declaration. That is not theoretical for a language whose
 * own documentation, tests and playground examples are full of illustrative declarations:
 *
 *     const doc = `Type Age { example: +0 }`
 *     // emitted: const doc = `const Age = Type('Age', (v) => typeof v === 'number' && …)`
 *
 * — the user's string CONTENTS rewritten, silently. The single-quoted form was worse: it
 * injected unescaped quotes and failed to parse, so legal JavaScript was REJECTED, under
 * `dialect: 'js'` too. That is a JS ⊆ TJS breach (`PRINCIPLES.md`), not merely a bug.
 *
 * Masking is length-preserving and keeps delimiters (`'abc'` → `'   '`), so the masked
 * match's offsets and lengths are the real ones and can be used directly. Only groups that
 * capture a string literal's CONTENTS come back blank — those go through `text(n)`, which
 * slices the original using the match's `indices` (hence the `d` flag on the regexes that
 * need it). Modelled on `transformExtendDeclarations`, which already worked this way.
 */
function matchDeclHeader(
  masked: string,
  source: string,
  i: number,
  re: RegExp
): { m: RegExpMatchArray; text: (group: number) => string } | null {
  // The keyword must start at a real word boundary.
  //
  // Every pattern here is anchored `^\bType…` and applied to `masked.slice(i)` — where `\b`
  // is VACUOUS, because position 0 of a slice has no preceding character to compare against.
  // So the scan matched the `Type` inside `EntityType`, and
  //
  //     export * as EntityType from "./EntityType.js"
  //
  // became `export * as Entityconst from = Type('from', "./EntityType.js")`. Silent
  // corruption, not a parse error. It was unreachable while declaration names had to be
  // capitalised (`from` is lowercase); allowing any identifier — correct in itself — made it
  // reachable. The slice hides the context the pattern is asking about; supply it.
  if (i > 0 && /[A-Za-z0-9_$]/.test(masked[i - 1])) return null
  const m = masked.slice(i).match(re)
  if (!m) return null
  const indices = (m as { indices?: Array<[number, number] | undefined> })
    .indices
  return {
    m,
    text: (group: number) => {
      const span = indices?.[group]
      return span ? source.slice(i + span[0], i + span[1]) : m[group]
    },
  }
}

/**
 * Keeps a declaration rewrite's line count equal to its source's (#3404). A `Type`,
 * `Generic`, `FunctionPredicate`, `Union` or `Enum` block becomes ONE line of output, so every
 * line after it moved up, and a runtime error named the wrong line (`<source>:2:area…` for a
 * function on line 5).
 *
 * Every append goes through it: `keep.emit(text)` for a replacement (or an inner copy), and
 * `keep.copy(i)` for the main loop's copy of `source[i]`, which first pads with the newlines
 * the replaced text consumed, so the character lands on its own line number.
 *
 * It counts what it is HANDED and never reads the output. The output is a rope built by
 * appending, and reading it (`charCodeAt`, `slice`) flattens the whole string: a first version
 * that did so per character made the transform quadratic (the dogfood conversion overran its
 * 180s budget), and per declaration it was still superlinear (247ms vs 75ms at 718KB).
 */
export function lineKeeper(source: string) {
  let srcPos = 0
  let srcLines = 0
  let outLines = 0
  return {
    emit(text: string): string {
      outLines += countNewlines(text)
      return text
    },
    copy(i: number): string {
      for (; srcPos < i; srcPos++)
        if (source.charCodeAt(srcPos) === 10) srcLines++
      let pad = ''
      if (outLines < srcLines) {
        pad = '\n'.repeat(srcLines - outLines)
        outLines = srcLines
      }
      if (source.charCodeAt(i) === 10) outLines++
      return pad + source[i]
    },
  }
}
export function transformTypeDeclarations(
  source: string,
  report?: PredicateVerification[],
  /**
   * Out-param: every `Type`/`Generic` name declared here.
   *
   * The emitter needs it to decide whether `n: EvenNumber` names a real runtime type.
   * Without it a declared Type is built, verified and fuel-bounded — and then the
   * annotation that names it degrades to `any`, so the function checks nothing while
   * looking checked. Collected at the declaration sites rather than re-scanned from the
   * transformed source, because re-scanning would be one more literal-blind pass.
   */
  declaredTypes?: Set<string>,
  /**
   * Out-param: each `Type`'s example (or, without one, its default) read as a TYPE, by name,
   * by the reader a return example goes through too (#4578). The transpile result carries it
   * as `typeExamples`, so a tool need not re-read the source with a reader of its own, and
   * sees what an arrow in the example says about its parameters and return (#4586).
   */
  typeExamples?: Map<string, TypeDescriptor>
): string {
  // Read once, on the first predicate verified: the constants a predicate may read (#4621).
  let constants: ModuleConstants | undefined
  /** The module's constants, and whether the declaration starting at `at` is top-level. */
  const constantsAt = (at: number) => ({
    info: (constants ??= moduleConstants(source)),
    topLevel: atTopLevel(source, at),
  })
  /** The example as the value to emit; its type goes to `typeExamples`. */
  const exampleValue = (name: string, text: string): string => {
    const ex = readExample(text)
    if (!ex) return text
    typeExamples?.set(name, inferTypeFromValue(ex.node))
    return ex.js
  }
  // `Type X = Y` edges, checked for cycles once every declaration has been seen.
  const aliasOf = new Map<string, { targets: string[]; at: number }>()
  const noteAlias = (name: string, text: string, at: number) => {
    const targets = aliasTargets(text)
    if (targets) aliasOf.set(name, { targets, at })
  }
  let result = ''
  const keep = lineKeeper(source)
  let i = 0
  // Detection on the masked view; every slice from the real source. See matchDeclHeader.
  const masked = maskLiterals(source)

  while (i < source.length) {
    // Look for 'Type' keyword followed by identifier
    const typeHeader = matchDeclHeader(
      masked,
      source,
      i,
      // `$` is a valid JavaScript identifier character, and every declaration form here
      // rejected it — `\w` and `[a-zA-Z0-9_]` cover `_` but not `$`. zod names most of its
      // internals `$ZodType`, `$ZodConfig`, `$replace`, so the converter emitted
      // `export Type $ZodErrorClass { … }` and our own parser refused to read it. The same
      // class as the generator and destructuring gaps: valid input the converter produces and
      // the language cannot parse. Applied to Type, FunctionPredicate, Generic, Union, Enum.
      /^\bType\s+([A-Za-z_$][a-zA-Z0-9_$]*)\s*/
    )
    const typeMatch = typeHeader?.m
    if (typeMatch) {
      const declStart = i
      const typeName = typeMatch[1]
      let j = i + typeMatch[0].length

      // Check for optional description string
      // Only treat as description if followed by = or {
      let description = typeName
      let descriptionWasExplicit = false
      // The description is a string LITERAL, so it is blank in the masked view — matched
      // there for correct length (masking handles escapes; this regex does not), read
      // from the source through `text()`.
      const descHeader = matchDeclHeader(
        masked,
        source,
        j,
        /^(['"`])([^]*?)\1\s*/d
      )
      const descStringMatch = descHeader?.m ?? null
      /** The quoted contents, as they appear in the SOURCE. */
      const descInner = descHeader ? descHeader.text(2) : ''
      if (descStringMatch) {
        const afterString = j + descStringMatch[0].length
        const nextChar = source[afterString]
        // Check if this looks like end of statement (not followed by = or {)
        // Note: the \s* in the regex consumes trailing whitespace including newlines
        const isEndOfStatement =
          nextChar === undefined ||
          afterString >= source.length ||
          (nextChar !== '=' && nextChar !== '{')

        if (nextChar === '=' || nextChar === '{') {
          // It's a description followed by = or { block
          description = inSingleQuotes(descInner, descHeader!.text(1))
          descriptionWasExplicit = true
          j = afterString
        } else if (isEndOfStatement) {
          // Old simple form: Type Name 'value' - value is both example and default.
          // Read with the SAME reader as every other type expression: it took only the
          // string, so `Type Foo 'a' + 'b'` emitted `Type('Foo', 'a') + 'b'`.
          const ext = readExampleAt(source, j)
          if (!ext)
            throw new SyntaxError(
              `\`${typeName}\` has a value that could not be read as one expression.`,
              locAt(source, j)
            )
          declaredTypes?.add(typeName)
          result += keep.emit(
            `const ${typeName} = ${rt(
              'Type'
            )}('${typeName}', ${markExampleKinds(
              exampleValue(typeName, ext.value)
            )})`
          )
          i = ext.end
          continue
        }
      }

      // Check for = default value
      let defaultValue: string | undefined
      let posAfterDefault = j // Track position right after the default value
      const equalsMatch = source.slice(j).match(/^=\s*/)
      if (equalsMatch) {
        j += equalsMatch[0].length
        // The default is a VALUE EXPRESSION — possibly a union. This was a one-token regex:
        // `Type Opt = '' | undefined` emitted `Type('Opt', '') | undefined` (bitwise OR, so
        // `Opt` was the number 0), an object default stopped at its FIRST `}`, and a negative
        // number or a type name matched nothing at all.
        const extracted = readExampleAt(source, j)
        // Unreadable is an ERROR, as for `example:` — falling through to the legacy one-token
        // regex is how `Type X = 'a' |\n 0` became `Type(…, 'a') | 0`.
        if (!extracted)
          throw new SyntaxError(
            `\`${typeName}\` has a \`= …\` default that could not be read as one ` +
              `expression, so the type would check the wrong thing. A default is a value, a ` +
              `type name, or a union of them: \`Type X = 0\`, \`Type X = A | null\`.`,
            locAt(source, j)
          )
        if (extracted) {
          defaultValue = exampleValue(typeName, extracted.value)
          j = extracted.end
          posAfterDefault = j // Save position before consuming whitespace
          // Skip whitespace after default (only to check for block)
          const wsMatch = source.slice(j).match(/^\s*/)
          if (wsMatch) j += wsMatch[0].length
        }
      }

      // Check for block { ... }
      if (source[j] === '{') {
        // Block form: Type Foo 'desc'? = default? { ... }
        const bodyStart = j + 1
        let depth = 1
        let k = bodyStart

        // Find matching closing brace, over the MASKED view: a brace in a string, a regex or
        // a comment (`description: 'a } here'`) is not the block's (#5185's neighbour)
        while (k < source.length && depth > 0) {
          const char = masked[k]
          if (char === '{') depth++
          else if (char === '}') depth--
          k++
        }

        if (depth !== 0) {
          // Unbalanced - just copy and continue
          result += keep.emit(source[i])
          i++
          continue
        }

        let blockBody = source.slice(bodyStart, k - 1).trim()
        const blockEnd = k

        // Parse block body for description (old syntax fallback), example, predicate
        const descInside = memberString(blockBody, 'description')
        if (descInside !== null && !descriptionWasExplicit) {
          description = descInside
        }

        // Extract example value using state machine for nested structures
        let example: string | undefined
        // Found on the MASKED view, so `example:` inside a description string is not the
        // member; read with the same reader as the `=` form.
        const exampleKeyword = maskLiterals(blockBody).match(/\bexample\s*:\s*/)
        if (exampleKeyword) {
          const valueStart = exampleKeyword.index! + exampleKeyword[0].length
          const extracted = readExampleAt(blockBody, valueStart)
          if (!extracted) {
            // Located at the example itself, not at the `Type` keyword lines above it.
            // `blockBody` is the block trimmed, so its offsets start past the leading space.
            const raw = source.slice(bodyStart, blockEnd - 1)
            const at =
              bodyStart + raw.length - raw.trimStart().length + valueStart
            throw new SyntaxError(
              `\`${typeName}\` has an \`example:\` that could not be read as one ` +
                `expression, so the type would check NOTHING. An example is a value, a ` +
                `type name, or a union of them: \`example: { a: 0 } \`, \`example: A | null\`.`,
              locAt(source, at)
            )
          }
          example = exampleValue(typeName, extracted.value)
        }

        // A `default:` MEMBER is not a form — a block's default is written before the
        // block, `Type T = 0 { … }`. It was never read, so it was silently dropped, and a
        // block holding nothing else compiled to `Type('T')`, which accepts every value.
        if (
          topLevelMemberOffsets(blockBody, 'default').some((o) =>
            /^default\s*:/.test(blockBody.slice(o))
          )
        )
          throw new SyntaxError(
            `\`${typeName}\` declares \`default:\` inside its block, which TJS does not ` +
              `read — the type would silently ignore it.\n\n` +
              `  A default is written before the block, or on its own:\n\n` +
              `    Type ${typeName} = <value> { example: … }\n` +
              `    Type ${typeName} = <value>\n`,
            locAt(source, i)
          )

        // `predicate { … }` becomes the function form before anything
        // else looks at the body, so every downstream stage sees one shape.
        blockBody = normalizePredicateForms(blockBody, typeName)
        const predicateMatch = blockBody.match(
          /predicate\s*\(([^)]*)\)\s*\{([^]*)\}/
        )
        assertPredicateFormRecognized(
          typeName,
          blockBody,
          predicateMatch,
          source,
          i
        )

        // Build Type() call with appropriate arguments
        // Type(description, predicateOrExample, example?, default?)
        if (predicateMatch && example) {
          // Predicate + example: the example is the base schema, the predicate
          // refines it. Verify the predicate → fuel-bounded native guard; the
          // example schema check stays as an outer gate (constructed once via an
          // IIFE, not per call). Falls back to the raw arrow when unverifiable.
          const params = predicateMatch[1].trim()
          const body = predicateMatch[2].trim()
          const defaultArg = defaultValue ? `, ${defaultValue}` : ''
          // Structure-then-predicate: the example gives the shape, the predicate refines
          // it — which is what lets a predicate be written tersely without re-checking
          // the shape it can already assume.
          //
          // It must fail OPEN when no full runtime is installed. Emitted `.js` is
          // documented to work standalone with only the inline stub, and the stub has no
          // `validate`/`infer` (they are tosijs-schema). Optional-chaining to `undefined`
          // made the gate falsy, so the whole check returned false and the type rejected
          // EVERY value — `double(4)` errored in a standalone file while working under the
          // full runtime. Unchecked-but-working is the correct degradation here (TJS ⊇ JS);
          // rejecting valid input is not, and it only became reachable once annotations
          // started routing through declared types.
          // An EMPTY example carries no structural information, so it must not constrain.
          //
          // `example: {}` says "an object"; it does not say "an object with no
          // properties". But `infer({})` produces a closed empty schema, and once
          // tosijs-schema 1.5.0 started enforcing `additionalProperties` correctly that
          // schema began rejecting every object with any key at all — so a type whose
          // structural half was meant to be "it's an object" silently became "it's the
          // empty object", and the predicate never got a chance to run.
          //
          // Exactly the defect fixed in `parametersToJsonSchema` the same day, in the
          // sibling function twenty lines away, which I did not check. Empty shape =
          // unconstrained, in both places.
          //
          // A NON-empty example still closes the object: excess keys are a real error
          // when the author described a shape.
          //
          // The schema is derived ONCE, lazily, and cached — it used to be re-derived on
          // every single `.check()`, because the IIFE below hoists the predicate and the
          // schema expression sat inside the per-call arrow. Measured on a declared type
          // with an example and a predicate: **3232 ns/call**, against 19.8 ns for
          // example-only and 6.8 ns for a plain `n: 0` — roughly 97% of the cost was
          // re-computing a compile-time constant. This is the release's headline
          // declared-Type path, so it is the slowest thing on the feature being advertised.
          //
          // Lazy rather than hoisted to module scope because it must still fail OPEN when
          // no full runtime is installed (see above): `globalThis.__tjs` may not exist when
          // the module evaluates, and it is not our business to require that it does. The
          // first call decides, and every later call reads the cache.
          const emptyExample = /^\{\s*\}$/.test(example.trim())
          // The GATE keeps exactly its original shape — only the schema behind it is
          // memoized, via `__schema()`. A first attempt inlined the memo as a comma
          // expression and it was silently broken: the truthiness rewrite turns
          // `toBool(a, b)` into a two-ARGUMENT call, so the second half was discarded and
          // the gate always passed, letting the predicate run on `null`. Emitting a comma
          // expression into a position that will be wrapped is not safe here.
          const schemaGate = emptyExample
            ? 'true'
            : `(globalThis.__tjs?.validate ? globalThis.__tjs.validate(${params}, __schema(), { strict: false }) : true)`
          // `infer` sees VALUES, so a marked example cannot go through it: it narrowed `0.0`
          // to integer exactly as the matcher used to, and — worse — an inferred schema cannot
          // express a `ref`, so a recursive member degraded to `{}` and a predicate that
          // narrowed NOTHING made the type accept `{ next: 5 }`. A marked example gates on the
          // same coinductive `__match` the example-only form uses; it needs no runtime, so it
          // also stops failing open where none is installed.
          // EVERY non-empty example gates on `__match` — it needs no runtime. It used to
          // gate only a MARKED example, so whether a predicate Type enforced its example
          // standalone depended on `0` vs `0.0`, and a predicate that narrowed nothing widened
          // the type. The inferred schema stays as an EXTRA check when a runtime is installed
          // (never for a marked example: `infer` sees values and cannot express a `ref`). It
          // samples a long list, as it always did: `__match` has looked at every item already.
          const marked = markExampleKinds(example)
          const schemaMemo = emptyExample
            ? ''
            : `const __ex = ${marked};` +
              (marked === example
                ? ` let __sc, __scInit = false; const __schema = () => { if (!__scInit) { __scInit = true; __sc = (globalThis.__tjs.inferOpen ?? globalThis.__tjs.infer)(${example}) } return __sc };`
                : '')
          const gate = emptyExample
            ? 'true'
            : marked === example
            ? `(${rt('__match')}(${params}, __ex) && ${schemaGate})`
            : `${rt('__match')}(${params}, __ex)`
          const guard = verifiedGuardExpr(
            typeName,
            'Type',
            params,
            body,
            undefined,
            report,
            constantsAt(declStart)
          )
          // The raw predicate (`__g`) and the structural example (`__ex`) ride on the check
          // function, so the Type can expose them SEPARATELY to the recursive solver: it
          // settles the structure first and runs the predicate only on values that are
          // structurally valid at the fixed point — never on one whose match is merely
          // assumed (which let `x.n` run on `null` and throw).
          const expose = emptyExample ? '' : ' __f.__g = __g; __f.__ex = __ex;'
          const fn = guard
            ? `(__g => { ${schemaMemo} const __f = (${params}) => (${gate} ? __g(${params}) : false);${expose} return __f })(${guard})`
            : `(() => { ${schemaMemo} const __g = (${params}) => { ${body} }; const __f = (${params}) => (${gate} ? __g(${params}) : false);${expose} return __f })()`
          declaredTypes?.add(typeName)
          result += keep.emit(
            `const ${typeName} = ${rt(
              'Type'
            )}('${description}', ${fn}, ${marked}${defaultArg})`
          )
        } else if (predicateMatch) {
          // Predicate only: verify → fuel-bounded native guard, else raw arrow.
          const params = predicateMatch[1].trim()
          const body = predicateMatch[2].trim()
          const defaultArg = defaultValue ? `, undefined, ${defaultValue}` : ''
          const guard = verifiedGuardExpr(
            typeName,
            'Type',
            params,
            body,
            undefined,
            report,
            constantsAt(declStart)
          )
          const fn = guard ?? `(${params}) => { ${body} }`
          declaredTypes?.add(typeName)
          result += keep.emit(
            `const ${typeName} = ${rt(
              'Type'
            )}('${description}', ${fn}${defaultArg})`
          )
        } else if (example) {
          // Example only (becomes validation schema)
          const defaultArg = defaultValue ? `, ${defaultValue}` : ''
          declaredTypes?.add(typeName)
          // A numeric example's KIND is a fact about the source, not about the value
          // (`+0 === 0`, `0.0 === 0`), so it is marked here, the only place that can see
          // it. This used to be `numericNarrowingPredicate`, which handled a top-level `+0`
          // but returned nothing for `0.0` and never looked inside an object or array.
          result += keep.emit(
            `const ${typeName} = ${rt('Type')}('${description}', undefined, ${
              (noteAlias(typeName, example, i), markExampleKinds(example))
            }${defaultArg})`
          )
        } else if (defaultValue) {
          // Default only (infer schema from default)
          declaredTypes?.add(typeName)
          result += keep.emit(
            `const ${typeName} = ${rt('Type')}('${description}', ${
              (noteAlias(typeName, defaultValue, i),
              markExampleKinds(defaultValue))
            })`
          )
        } else {
          // A block that declares NOTHING checkable — no example, no predicate, no
          // default — cannot be a type. It was emitted as `Type('Name')`, where the
          // inline stub accepts EVERY value and the real runtime throws at construction
          // ("requires a predicate, schema, or example"). Both are wrong, and the stub's
          // wrongness is the shipped one, silently:
          //
          //     Type User { name: '' \n age: 0 }   // interface style — NOT a TJS form
          //     User.check(42)      -> true
          //     User.check(null)    -> true
          //     greet(42)           -> undefined, no error
          //
          // The interface spelling is the reason this matters: it is what a TypeScript
          // author writes first, it parses, and it produces a type that validates
          // nothing while looking like it describes a shape. Same rule as the predicate
          // forms above — rejected rather than ignored, and the message carries the fix
          // as code, since a worked example repairs measurably more than prose
          // (ASSUMPTIONS.md A1).
          // `description` etc are TJS's OWN keys, not member declarations — diagnosing
          // `Type T { description: 'x' }` as "you wrote an interface" would be a
          // confidently wrong hint, which is worse than a generic one.
          const TJS_KEYS = /^(description|example|predicate|default)\s*:/
          const members = blockBody
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith('//') && !TJS_KEYS.test(l))
          const looksLikeInterface = members.some((l) =>
            /^\w+\s*:\s*\S/.test(l)
          )

          // An EMPTY or comments-only block is the converter's deliberate degradation
          // marker, not a mistake: `fromTS` emits `Type X { // TS: <original> }` for a
          // TypeScript type it cannot express, and `generateDTS` reads that comment back
          // to emit a real type alias. "We could not express this, so it accepts
          // anything" is an honest statement; "you described a shape and it accepts
          // anything" is not. Only the second is rejected.
          if (members.length === 0) {
            declaredTypes?.add(typeName)
            result += keep.emit(
              `const ${typeName} = ${rt('Type')}('${description}')`
            )
            i = blockEnd
            continue
          }

          throw new SyntaxError(
            `\`${typeName}\` declares no example, predicate or default, so it would ` +
              `accept EVERY value.\n\n` +
              (looksLikeInterface
                ? `  Member declarations are TypeScript's spelling, not TJS's. Put the ` +
                  `shape in an \`example\` — the example IS the type:\n\n` +
                  `    Type ${typeName} {\n` +
                  `      example: { ${members
                    .slice(0, 3)
                    .map((l) => l.replace(/,$/, ''))
                    .join(', ')} }\n` +
                  `    }\n`
                : `  Give it an example, or a predicate:\n\n` +
                  `    Type ${typeName} { example: { /* … */ } }\n` +
                  `    Type ${typeName} { predicate(v) { return /* … */ } }\n`),
            locAt(source, i)
          )
        }

        i = blockEnd
        continue
      } else if (defaultValue) {
        // Simple form with default: Type Foo = 'value' or Type Foo 'desc' = 'value'
        declaredTypes?.add(typeName)
        result += keep.emit(
          `const ${typeName} = ${rt('Type')}('${description}', ${
            (noteAlias(typeName, defaultValue, i),
            markExampleKinds(defaultValue))
          })`
        )
        i = posAfterDefault // Use position before whitespace was consumed
        continue
      } else if (!descStringMatch) {
        // No description, no default, no block - look for old simple form: Type Foo 'value'
        const valueMatch = source
          .slice(j)
          .match(
            /^(['"`][^]*?['"`]|\+?\d+(?:\.\d+)?|true|false|null|\{[^]*?\}|\[[^]*?\])/
          )
        if (valueMatch) {
          const example = markExampleKinds(valueMatch[0])
          declaredTypes?.add(typeName)
          result += keep.emit(
            `const ${typeName} = ${rt('Type')}('${typeName}', ${example})`
          )
          i = j + valueMatch[0].length
          continue
        }
      }
    }

    result += keep.copy(i)
    i++
  }

  // A cycle of pure aliases (`Type A = B`, `Type B = A`, or `Type T = T | null`) constrains
  // nothing: the greatest fixed point accepts every object. Reject it by name.
  for (const [name, { at }] of aliasOf) {
    const seen = new Set<string>()
    const stack = [...aliasOf.get(name)!.targets]
    while (stack.length) {
      const t = stack.pop()!
      if (t === name)
        throw new SyntaxError(
          `\`${name}\` is defined only in terms of itself (${[
            ...seen,
            name,
          ].join(
            ' → '
          )}), so it would accept every object. Give it a shape: an example object, a ` +
            `primitive, or a predicate.`,
          locAt(source, at)
        )
      if (seen.has(t)) continue
      seen.add(t)
      stack.push(...(aliasOf.get(t)?.targets ?? []))
    }
  }
  return result
}

/**
 * Transform FunctionPredicate declarations
 *
 * Block form:
 *   FunctionPredicate Callback {
 *     params: { x: 0, y: '' }
 *     returns: false
 *   }
 *   → const Callback = FunctionPredicate('Callback', { params: { x: 0, y: '' }, returns: false })
 *
 * Generic block form:
 *   FunctionPredicate Creator<T = {}> {
 *     params: { contents: [null] }
 *     returns: T
 *   }
 *   → const Creator = FunctionPredicate('Creator', [['T', {}]], (T) => ({ params: { contents: [null] }, returns: T }))
 *
 * Function form:
 *   FunctionPredicate Handler(existingFn, 'description')
 *   → const Handler = FunctionPredicate('description', existingFn)
 */

/**
 * A description is a string literal in the source, written with any of the three quotes, and
 * is emitted between SINGLE quotes. This is its text as it has to be written there, given the
 * text between its own quotes: an apostrophe it could write bare is escaped, and a line break
 * a template could hold is written `\\n`. Every escape is kept as written, because an escape
 * means the same thing in all three kinds of string. A `${` stays text.
 *
 * Every declaration form spliced the source text between single quotes unchanged, so
 * `"it's"` was emitted as `'it's'` (#5185). One function, for every site that emits one.
 */
export function inSingleQuotes(raw: string, quote: string): string {
  if (quote === "'") return raw
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (c === '\\') {
      // the escape and what it escapes; a line continuation may be two characters long
      const n = raw[i + 1] === '\r' && raw[i + 2] === '\n' ? 2 : 1
      out += raw.slice(i, i + 1 + n)
      i += n
    } else if (c === "'") out += "\\'"
    else if (quote === '`' && (c === '\n' || c === '\r')) {
      if (c === '\r' && raw[i + 1] === '\n') i++
      out += '\\n'
    } else out += c
  }
  return out
}

/**
 * The string literal that is member `key`'s value at the top level of a declaration's block
 * (`description: 'it\\'s'`), as text for single quotes. Found by the literal scanner, so an
 * escaped quote does not end it and a `key:` inside another member's value is not it. Each
 * block form used a lazy regex over the raw body, which ended the string at its first quote
 * character, escaped or not (#5185).
 */
function memberString(body: string, key: string): string | null {
  const masked = maskLiterals(body)
  let depth = 0
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '{' || c === '(' || c === '[') depth++
    else if (c === '}' || c === ')' || c === ']') depth--
    else if (depth === 0 && masked.startsWith(key, i)) {
      if (i > 0 && /[A-Za-z0-9_$]/.test(masked[i - 1])) continue
      const after = /^\s*:\s*/.exec(masked.slice(i + key.length))
      if (!after) continue
      const start = i + key.length + after[0].length
      const literal = scanLiterals(body).find((r) => r.start === start)
      if (literal?.kind !== 'string' && literal?.kind !== 'template')
        return null
      return inSingleQuotes(
        body.slice(literal.innerStart, literal.innerEnd),
        body[start]
      )
    }
  }
  return null
}

/**
 * A block member's value, found only at the TOP level of the block body.
 *
 * `blockBody.match(/returns\s*:\s*(.+?)/)` takes the first occurrence anywhere, and a
 * `FunctionPredicate` value nests the same key names:
 *
 *     FunctionPredicate Cb {
 *       params: { cte: FunctionPredicate('f', { params: { n: null }, returns: null }) }
 *       returns: null
 *     }
 *
 * so `returns` matched the INNER one, captured `null }) }`, and the lowering came out with
 * stray braces. kysely's `cte-builder.ts` is exactly this shape.
 *
 * The value runs to the end of its line, but only counting a newline that is itself at depth
 * zero — a member written across lines stays whole. Literals are masked so a brace inside a
 * string cannot move the depth.
 */
function topLevelMemberValue(body: string, key: string): string | null {
  const masked = maskLiterals(body)
  let depth = 0
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '{' || c === '(' || c === '[') depth++
    else if (c === '}' || c === ')' || c === ']') depth--
    else if (depth === 0 && masked.startsWith(key, i)) {
      if (i > 0 && /[A-Za-z0-9_$]/.test(masked[i - 1])) continue
      const after = /^\s*:/.exec(masked.slice(i + key.length))
      if (!after) continue
      const start = i + key.length + after[0].length
      let d = 0
      let j = start
      for (; j < masked.length; j++) {
        const ch = masked[j]
        if (ch === '{' || ch === '(' || ch === '[') d++
        else if (ch === '}' || ch === ')' || ch === ']') d--
        else if (ch === '\n' && d === 0) break
      }
      return body.slice(start, j).trim()
    }
  }
  return null
}

export function transformFunctionPredicateDeclarations(source: string): string {
  let result = ''
  const keep = lineKeeper(source)
  let i = 0

  // Detection on the masked view; every slice from the real source. See matchDeclHeader.
  const masked = maskLiterals(source)

  while (i < source.length) {
    const fpMatch = matchDeclHeader(
      masked,
      source,
      i,
      /^\bFunctionPredicate\s+([A-Za-z_$][a-zA-Z0-9_$]*)\s*(?:<([^>]+)>)?\s*/
    )?.m
    if (fpMatch) {
      const fpName = fpMatch[1]
      const typeParamsStr = fpMatch[2] // undefined if no <...>
      const j = i + fpMatch[0].length

      // Check for block form: FunctionPredicate Name { ... } or FunctionPredicate Name<T> { ... }
      if (source[j] === '{') {
        // Find matching closing brace, over the MASKED view (a brace in a literal is not it)
        let depth = 1
        let k = j + 1
        while (k < source.length && depth > 0) {
          if (masked[k] === '{') depth++
          else if (masked[k] === '}') depth--
          k++
        }

        if (depth === 0) {
          const blockBody = source.slice(j + 1, k - 1).trim()

          // `params: { … }`, read like the other members: at the TOP level of the block, and
          // with its closing brace found over the masked view. It was the first `params: {`
          // anywhere in the body and a count over the raw text, so `params: { close: '}' }`
          // ended at the brace in the string (0.14.7 review, m5).
          const paramsValue = topLevelMemberValue(blockBody, 'params')
          const paramsEnd = paramsValue?.startsWith('{')
            ? matchingBrace(maskLiterals(paramsValue), 0)
            : -1
          const paramsObject =
            paramsValue && paramsEnd > 0
              ? paramsValue.slice(0, paramsEnd + 1)
              : null
          // Members are read at the TOP LEVEL only — a `FunctionPredicate` value nests the
          // same key names, and matching anywhere grabbed the inner one. See
          // `topLevelMemberValue`.
          const returnsValue = topLevelMemberValue(blockBody, 'returns')
          const contractValue = topLevelMemberValue(blockBody, 'returnContract')
          const contractMatch = contractValue
            ? /^['"](\w+)['"]/.exec(contractValue)
            : null
          const descInside = memberString(blockBody, 'description')

          const spec: string[] = []
          if (paramsObject) spec.push(`params: ${paramsObject}`)
          if (returnsValue) spec.push(`returns: ${returnsValue}`)
          if (contractMatch) {
            spec.push(`returnContract: '${contractMatch[1]}'`)
          }

          const desc = descInside ?? fpName

          if (typeParamsStr) {
            // Generic form — emit factory with type params
            const typeParams = parseGenericTypeParams(typeParamsStr).entries
            const paramNames = typeParamsStr
              .split(',')
              .map((p) => p.trim().split('=')[0].trim())
            result += keep.emit(
              `const ${fpName} = ${rt(
                'FunctionPredicate'
              )}('${desc}', [${typeParams.join(', ')}], (${paramNames.join(
                ', '
              )}) => ({ ${spec.join(', ')} }))`
            )
          } else {
            // Non-generic form
            result += keep.emit(
              `const ${fpName} = ${rt(
                'FunctionPredicate'
              )}('${desc}', { ${spec.join(', ')} })`
            )
          }
          i = k
          continue
        }
      }

      // Check for function form: FunctionPredicate Name(fn, 'desc')
      if (source[j] === '(') {
        // Find matching closing paren
        let depth = 1
        let k = j + 1
        while (k < source.length && depth > 0) {
          if (source[k] === '(') depth++
          else if (source[k] === ')') depth--
          k++
        }

        if (depth === 0) {
          const args = source.slice(j + 1, k - 1).trim()
          // Split on comma: fn, 'description'
          const commaIdx = args.indexOf(',')
          if (commaIdx !== -1) {
            const fnRef = args.slice(0, commaIdx).trim()
            const desc = args.slice(commaIdx + 1).trim()
            result += keep.emit(
              `const ${fpName} = ${rt('FunctionPredicate')}(${desc}, ${fnRef})`
            )
          } else {
            // Just a function reference, name as description
            result += keep.emit(
              `const ${fpName} = ${rt(
                'FunctionPredicate'
              )}('${fpName}', ${args})`
            )
          }
          i = k
          continue
        }
      }
    }

    result += keep.copy(i)
    i++
  }

  return result
}

/**
 * Transform Generic block declarations
 *
 * Syntax:
 *   Generic Pair<T, U> { description: '...', predicate(obj, T, U) { ... } }
 *   Generic Container<T, U = ''> { ... }  // U has default
 *
 * Transforms to:
 *   const Pair = Generic(['T', 'U'], (obj, checkT, checkU) => { ... }, '...')
 *   const Container = Generic(['T', ['U', '']], (obj, checkT, checkU) => { ... }, '...')
 */
export function transformGenericDeclarations(
  source: string,
  report?: PredicateVerification[],
  declaredTypes?: Set<string>
): string {
  let constants: ModuleConstants | undefined
  /** The module's constants, and whether the declaration starting at `at` is top-level. */
  const constantsAt = (at: number) => ({
    info: (constants ??= moduleConstants(source)),
    topLevel: atTopLevel(source, at),
  })
  let result = ''
  const keep = lineKeeper(source)
  let i = 0

  // Detection on the masked view; every slice from the real source. See matchDeclHeader.
  const masked = maskLiterals(source)

  while (i < source.length) {
    // Look for 'Generic' keyword followed by identifier and type params
    // `Type X<T> { … }` and `Generic X<T> { … }` are the SAME declaration. TypeScript
    // has one keyword (`type Box<T> = …`) and so does TJS now; `Generic` survives only as
    // a deprecated alias. Two keywords made `type` → `Type` conversion non-mechanical —
    // the converter would have to switch keyword on arity, and the downgrade switch back —
    // which is disposal tax for no information, since `<T>` already says it is parameterized.
    const genericMatch = matchDeclHeader(
      masked,
      source,
      i,
      /^\b(Generic|Type)\s+([A-Za-z_$][a-zA-Z0-9_$]*)\s*<([^>]+)>\s*\{/
    )?.m
    if (genericMatch) {
      const declStart = i
      const genericName = genericMatch[2]
      const typeParamsStr = genericMatch[3]
      declaredTypes?.add(genericName)
      const blockStart = i + genericMatch[0].length - 1
      const bodyStart = blockStart + 1
      let depth = 1
      let k = bodyStart

      // Find matching closing brace, over the MASKED view (a brace in a literal is not it)
      while (k < source.length && depth > 0) {
        const char = masked[k]
        if (char === '{') depth++
        else if (char === '}') depth--
        k++
      }

      if (depth !== 0) {
        // Unbalanced - just copy and continue
        result += keep.emit(source[i])
        i++
        continue
      }

      const blockBody = source.slice(bodyStart, k - 1).trim()
      const blockEnd = k

      // Parse type params: T, U = Default
      const typeParams = parseGenericTypeParams(typeParamsStr).entries

      // Parse the block body
      // Strip declaration { ... } block before parsing (it's .d.ts metadata, not runtime)
      let parsedBody = blockBody
      const declIdx = parsedBody.search(/\bdeclaration\s*\{/)
      if (declIdx !== -1) {
        // Find matching closing brace for the declaration block
        const declBraceStart = parsedBody.indexOf('{', declIdx)
        let dDepth = 1
        let dj = declBraceStart + 1
        while (dj < parsedBody.length && dDepth > 0) {
          if (parsedBody[dj] === '{') dDepth++
          else if (parsedBody[dj] === '}') dDepth--
          dj++
        }
        // Remove the declaration block
        parsedBody = parsedBody.slice(0, declIdx) + parsedBody.slice(dj)
      }

      // The example is what lets a parameterized type check its parameter without a
      // hand-written predicate restating where that parameter goes.
      let genericExample: string | undefined
      // The same reader as the `Type` sites (`readExampleAt`, src/lang/example-reader.ts) —
      // this was the third one-token copy, and `example: { value: T } | null` read only the
      // object.
      const exKeyword = maskLiterals(parsedBody).match(/\bexample\s*:\s*/)
      if (exKeyword) {
        const extracted = readExampleAt(
          parsedBody,
          exKeyword.index! + exKeyword[0].length
        )
        if (!extracted) {
          // At the example itself: the first `example:` member of the block in the source.
          const inBlock = maskLiterals(source)
            .slice(bodyStart, blockEnd)
            .match(/\bexample\s*:\s*/)
          throw new SyntaxError(
            `\`${genericName}\` has an \`example:\` that could not be read as one ` +
              `expression, so the generic would check NOTHING.`,
            locAt(
              source,
              inBlock ? bodyStart + inBlock.index! + inBlock[0].length : i
            )
          )
        }
        genericExample = readExample(extracted.value)?.js ?? extracted.value
      }
      const descInside = memberString(parsedBody, 'description')
      // Same normalisation as the `Type` site. On a generic the type parameters follow
      // the value, so `predicate { return T(Box.value) }` becomes `predicate(Box, T) { … }` —
      // matching the function form's `predicate(x, T)`.
      parsedBody = normalizePredicateForms(
        parsedBody,
        genericName,
        typeParamsStr
          .split(',')
          .map((p) => p.trim().split('=')[0].trim())
          .filter(Boolean)
      )
      const predicateMatch = parsedBody.match(
        /predicate\s*\(([^)]*)\)\s*\{([^]*)\}/
      )
      assertPredicateFormRecognized(
        genericName,
        parsedBody,
        predicateMatch,
        source,
        i
      )

      const description = descInside ?? genericName

      if (predicateMatch) {
        const params = predicateMatch[1]
          .trim()
          .split(',')
          .map((s) => s.trim())
        let body = predicateMatch[2].trim()

        // First param is the value, rest are type params
        const valueParam = params[0] || 'x'
        const typeParamNames = params.slice(1)
        const typeCheckParams = typeParamNames.map((p) => `check${p}`)

        // Replace type param names with check functions in body
        // e.g., T(x[0]) becomes checkT(x[0])
        typeParamNames.forEach((name, idx) => {
          body = body.replace(
            new RegExp(`\\b${name}\\s*\\(`, 'g'),
            `${typeCheckParams[idx]}(`
          )
        })

        // Verify the (type-param-rewritten) body, composing with the type-param
        // checks; safe → fuel-bounded native guard, else the raw arrow.
        const paramList = [valueParam, ...typeCheckParams].join(', ')
        const guard = verifiedGuardExpr(
          genericName,
          'Generic',
          paramList,
          body,
          typeCheckParams,
          report,
          constantsAt(declStart)
        )
        const fn = guard ?? `(${paramList}) => { ${body} }`
        result += keep.emit(
          `const ${genericName} = ${rt('Generic')}([${typeParams.join(
            ', '
          )}], ${fn}, '${description}')`
        )
      } else {
        // No predicate: derive one from the example, which already says where each type
        // parameter goes. Falls back to always-passing only when there is nothing to
        // derive from — a parameterized type with no example and no predicate really
        // does constrain nothing.
        const derived = genericExample
          ? genericPredicateFromExample(
              genericExample,
              typeParamsStr
                .split(',')
                .map((p) => p.trim().split('=')[0].trim())
                .filter(Boolean)
            )
          : null
        result += keep.emit(
          `const ${genericName} = ${rt('Generic')}([${typeParams.join(
            ', '
          )}], ${derived ?? '() => true'}, '${description}')`
        )
      }

      i = blockEnd
      continue
    }

    result += keep.copy(i)
    i++
  }

  return result
}

/**
 * Transform Union declarations
 *
 * Syntax:
 *   Union Direction 'cardinal direction' {
 *     'up' | 'down' | 'left' | 'right'
 *   }
 *   Union Shape 'a 2D shape' { Circle, Rect }
 *
 * Transforms to:
 *   const Direction = Union('cardinal direction', ['up', 'down', 'left', 'right'])
 *   const Shape = Union('a 2D shape', () => [Circle, Rect])
 *
 * Also supports inline form:
 *   Union Direction 'cardinal direction' 'up' | 'down' | 'left' | 'right'
 *
 * Members are separated by `|`, `,` or newlines. A LITERAL member (`'up'`, `1`, `true`,
 * `null`, `undefined`) is a value; any other member — the name of a Type, an imported binding,
 * `shapes.Circle` — is read when the union is first CHECKED (the thunk form), so a member Type
 * may be declared after the union, and at runtime it is a type member if it is a runtime type
 * and a value otherwise (#45). The emitter refuses a bare member name the file never declares
 * or imports (`checkUnions` in emitters/js.ts). An all-literal union compiles to
 * the eager form it always had.
 */
export function transformUnionDeclarations(
  source: string,
  /** Same registration as `Enum` above — a declared union is a runtime type. */
  declaredTypes?: Set<string>
): string {
  let result = ''
  const keep = lineKeeper(source)
  let i = 0

  // Detection on the masked view; every slice from the real source. See matchDeclHeader.
  const masked = maskLiterals(source)

  while (i < source.length) {
    // Look for 'Union' keyword followed by identifier and description
    const unionHeader = matchDeclHeader(
      masked,
      source,
      i,
      /^\bUnion\s+([A-Za-z_$][a-zA-Z0-9_$]*)\s+(['"`])([^]*?)\2\s*/d
    )
    const unionMatch = unionHeader?.m
    if (unionMatch && unionHeader) {
      const unionName = unionMatch[1]
      // Blank in the masked view — read the description from the source.
      const description = inSingleQuotes(
        unionHeader.text(3),
        unionHeader.text(2)
      )
      const j = i + unionMatch[0].length

      // Check what follows: block or inline values
      if (source[j] === '{') {
        // Block form: Union Foo 'desc' { ... }. The brace is matched on the MASKED view, so a
        // `}` inside a string member does not end the block.
        const close = matchingBrace(masked, j)
        if (close === -1) {
          result += keep.emit(source[i])
          i++
          continue
        }

        const blockBody = source.slice(j + 1, close).trim()
        declaredTypes?.add(unionName)
        result += keep.emit(
          `const ${unionName} = ${rt('Union')}('${description}', ${unionMembers(
            blockBody
          )})`
        )
        i = close + 1
        continue
      } else {
        // Inline form: Union Foo 'desc' 'a' | 'b' | 'c'
        // Find the end of the line or statement
        // The same extent rule as every other type expression (`readExampleAt`): it ended at
        // the first NEWLINE, so `Union U 'u' 'a'\n | 'b'` silently lost `'b'`.
        const ext = readExampleAt(source, j)
        let lineEnd = ext ? ext.end : source.indexOf('\n', j)
        if (lineEnd === -1) lineEnd = source.length
        const inlineValues = source
          .slice(j, lineEnd)
          .trim()
          .replace(/^\|\s*/, '')

        if (inlineValues) {
          declaredTypes?.add(unionName)
          result += keep.emit(
            `const ${unionName} = ${rt(
              'Union'
            )}('${description}', ${unionMembers(inlineValues)})`
          )
          i = lineEnd
          continue
        }
      }
    }

    result += keep.copy(i)
    i++
  }

  return result
}

/** Parses as exactly one expression. A trailing newline keeps a line comment from eating `)`. */
function parseMember(text: string): any | null {
  try {
    return (parseJS(`(${text}\n)`, { ecmaVersion: 2022 }) as any).body[0]
      .expression
  } catch {
    return null
  }
}

/**
 * A member that is a VALUE written as a literal: a string, number, boolean, `null`, bigint or
 * regex literal, a signed number, a template with no substitutions, or `undefined`/`NaN`/
 * `Infinity`. Anything else names or computes something, and is read when checked.
 */
function isLiteralMember(n: any): boolean {
  if (!n) return true // unparseable: emitted as written, so acorn reports it where it is
  if (n.type === 'Literal') return true
  if (
    n.type === 'UnaryExpression' &&
    (n.operator === '-' || n.operator === '+') &&
    n.argument.type === 'Literal' &&
    (typeof n.argument.value === 'number' ||
      typeof n.argument.value === 'bigint')
  )
    return true
  if (n.type === 'TemplateLiteral') return n.expressions.length === 0
  return (
    n.type === 'Identifier' &&
    (n.name === 'undefined' || n.name === 'NaN' || n.name === 'Infinity')
  )
}

/**
 * The member list of a `Union` declaration, as the JavaScript for `Union`'s second argument:
 * `[…]` when every member is a literal, `() => […]` otherwise (see the transform above).
 *
 * Split on `|` and `,` at the top level of the MASKED view, so a member like `'a|b'` stays one
 * member (it used to be `input.split('|')`), then on newlines where a piece does not parse as
 * one expression: `{\n  Circle\n  Rect\n}` is two members, `shapes\n  .Circle` is one.
 */
function unionMembers(input: string): string {
  const members: string[] = []
  for (const bar of splitTopLevelTrimmed(input, '|'))
    for (const piece of splitTopLevelTrimmed(bar, ',')) {
      const text = stripComments(piece).trim()
      if (!text) continue
      const lines = splitTopLevelTrimmed(text, '\n')
      if (
        lines.length > 1 &&
        !parseMember(text) &&
        lines.every((l) => parseMember(l))
      )
        members.push(...lines)
      else members.push(text)
    }
  const list = `[${members.join(', ')}]`
  return members.every((m) => isLiteralMember(parseMember(m)))
    ? list
    : `() => ${list}`
}

/**
 * Transform Enum declarations
 *
 * Syntax:
 *   Enum Status 'task status' {
 *     Pending
 *     Active
 *     Done
 *   }
 *
 *   Enum Color 'CSS color' {
 *     Red = 'red'
 *     Green = 'green'
 *     Blue = 'blue'
 *   }
 *
 * Transforms to:
 *   const Status = Enum('task status', { Pending: 0, Active: 1, Done: 2 })
 *   const Color = Enum('CSS color', { Red: 'red', Green: 'green', Blue: 'blue' })
 */
export function transformEnumDeclarations(
  source: string,
  /**
   * Registers the enum name as a runtime type.
   *
   * Without it, `function f(c: Color)` degraded to `any` and emitted NO check, while
   * warning that `Color` "could not be resolved to a runtime type" — the type the file
   * declares three lines above. `Color.check()` worked the whole time; nothing asked it.
   * Same omission as `Type`/`Generic` had, and the same fix: the declaration transform is
   * the only place that knows the name exists.
   */
  declaredTypes?: Set<string>
): string {
  let result = ''
  const keep = lineKeeper(source)
  let i = 0

  // Detection on the masked view; every slice from the real source. See matchDeclHeader.
  const masked = maskLiterals(source)

  while (i < source.length) {
    // Look for 'Enum' keyword followed by identifier and description
    const enumHeader = matchDeclHeader(
      masked,
      source,
      i,
      /^\bEnum\s+([A-Za-z_$][a-zA-Z0-9_$]*)\s+(['"`])([^]*?)\2\s*\{/d
    )
    const enumMatch = enumHeader?.m
    if (enumMatch && enumHeader) {
      const enumName = enumMatch[1]
      // Blank in the masked view — read the description from the source.
      const description = inSingleQuotes(enumHeader.text(3), enumHeader.text(2))
      const blockStart = i + enumMatch[0].length - 1
      const bodyStart = blockStart + 1
      let depth = 1
      let k = bodyStart

      // Find matching closing brace, over the MASKED view (a brace in a literal is not it)
      while (k < source.length && depth > 0) {
        const char = masked[k]
        if (char === '{') depth++
        else if (char === '}') depth--
        k++
      }

      if (depth !== 0) {
        result += keep.emit(source[i])
        i++
        continue
      }

      const blockBody = source.slice(bodyStart, k - 1).trim()
      const blockEnd = k

      // Parse enum members
      const members = parseEnumMembers(
        blockBody,
        enumName,
        locAt(source, bodyStart)
      )
      const membersStr = members
        .map(([key, value]) => `${key}: ${value}`)
        .join(', ')

      declaredTypes?.add(enumName)
      result += keep.emit(
        `const ${enumName} = ${rt('Enum')}('${description}', { ${membersStr} })`
      )
      i = blockEnd
      continue
    }

    result += keep.copy(i)
    i++
  }

  return result
}

/**
 * Parse enum members from block body
 * Handles: Pending, Active = 5, Done, Name = 'value'
 * Returns array of [key, value] pairs
 */
function parseEnumMembers(
  input: string,
  enumName: string,
  loc: { line: number; column: number } = { line: 1, column: 0 }
): [string, string][] {
  const members: [string, string][] = []
  let currentNumericValue = 0

  // Split on newlines and commas, but not on one inside a value: `Full = 'Last, First'` (#4163)
  const masked = maskLiterals(input)
  const parts: string[] = []
  let from = 0
  for (let i = 0; i <= input.length; i++)
    if (i === input.length || masked[i] === '\n' || masked[i] === ',') {
      parts.push(input.slice(from, i))
      from = i + 1
    }
  const lines = parts
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//'))

  for (const line of lines) {
    // Match: Name or Name = value
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*(.+))?$/)
    // A line that is not a member was skipped silently, so an enum written with colons
    // (`A: 'a'`, the object-literal habit) came out EMPTY with no error (#4130).
    if (!match)
      throw new SyntaxError(
        /^[A-Za-z_][A-Za-z0-9_]*\s*:/.test(line)
          ? `Enum ${enumName}: write members with =, not : (\`${line.replace(
              /\s*:\s*/,
              ' = '
            )}\`)`
          : `Enum ${enumName}: '${line}' is not a member (write Name, or Name = value)`,
        loc
      )
    if (match) {
      const key = match[1]
      const explicitValue = match[2]?.trim()

      if (explicitValue !== undefined) {
        members.push([key, explicitValue])
        // If it's a number, update the counter
        const numVal = Number(explicitValue)
        if (!isNaN(numVal)) {
          currentNumericValue = numVal + 1
        }
      } else {
        // Auto-increment numeric value
        members.push([key, String(currentNumericValue)])
        currentNumericValue++
      }
    }
  }

  return members
}

/**
 * Extension info for a single extend block
 */

export function transformExtendDeclarations(source: string): {
  source: string
  extensions: Map<string, Set<string>>
} {
  const extensions = new Map<string, Set<string>>()
  let result = ''
  let i = 0

  // Detection runs over the literal-masked view (offsets preserved); every slice comes from
  // the real source. Otherwise an `extend Foo { … }` written inside a `/*# … *\/` doc
  // comment — i.e. the documentation for this feature — is transformed as if it were code.
  const maskedSource = maskLiterals(source)

  while (i < source.length) {
    // Look for 'extend' keyword at statement boundary
    const remaining = maskedSource.slice(i)
    const extendMatch = remaining.match(/^(\s*)extend\s+([A-Z]\w*)\s*\{/)

    if (!extendMatch) {
      // Check if we're at start of line or after semicolon/brace
      const lineStart =
        i === 0 ||
        source[i - 1] === '\n' ||
        source[i - 1] === ';' ||
        source[i - 1] === '}'

      if (lineStart) {
        const afterWS = remaining.match(/^(\s*)extend\s+([A-Z]\w*)\s*\{/)
        if (afterWS) {
          // Already handled above, fall through
        }
      }
      result += source[i]
      i++
      continue
    }

    const typeName = extendMatch[2]
    const blockStart = i + extendMatch[0].length - 1 // position of {

    // Find matching closing brace
    const blockEnd = findFunctionBodyEnd(source, blockStart)

    // Parse methods from the block body
    // Match: methodName(params) { body } or async methodName(params) { body }
    // `start`/`end` locate each method in `bodySource`, so the replacement can be laid out
    // line for line (#4564).
    const methods: {
      name: string
      isAsync: boolean
      fullText: string
      start: number
      end: number
    }[] = []
    let j = 0
    const bodySource = source.slice(blockStart + 1, blockEnd - 1)
    const bodyMasked = maskedSource.slice(blockStart + 1, blockEnd - 1)
    // Anything in the block that is not a method used to be skipped a character at a time, so
    // `first: () => 1` compiled to nothing, silently, and `get size() {…}` became a plain
    // method `size` (#3823). Refused, with the form that works.
    const refuseMember = (at: number): never => {
      const text = bodySource.slice(at).split('\n')[0].trim()
      throw new SyntaxError(
        `'${text}' is not a method, and an extend block holds only methods (extend ${typeName}). ` +
          `Write it as one, so it gets 'this':\n  name(params) { … }`,
        locAt(source, blockStart + 1 + at)
      )
    }

    while (j < bodySource.length) {
      const methodRemaining = bodySource.slice(j)
      const methodMatch = methodRemaining.match(/^(\s*)(async\s+)?(\w+)\s*\(/)

      if (!methodMatch) {
        if (!/[\s,;]/.test(bodyMasked[j] ?? ' ')) refuseMember(j)
        j++
        continue
      }

      const isAsync = !!methodMatch[2]
      const methodName = methodMatch[3]

      // Reject arrow functions — they don't bind `this`
      // We'll check after finding the body

      // Find the opening paren
      const parenStart = j + methodMatch[0].length - 1
      let parenDepth = 1
      let k = parenStart + 1
      while (k < bodySource.length && parenDepth > 0) {
        if (bodySource[k] === '(') parenDepth++
        if (bodySource[k] === ')') parenDepth--
        k++
      }
      const paramsStr = bodySource.slice(parenStart + 1, k - 1)

      // Skip whitespace to find { or =>
      let afterParams = k
      while (
        afterParams < bodySource.length &&
        /\s/.test(bodySource[afterParams])
      ) {
        afterParams++
      }

      // Check for arrow function
      if (
        bodySource[afterParams] === '=' &&
        bodySource[afterParams + 1] === '>'
      ) {
        const loc = locAt(source, blockStart + 1 + j)
        throw new SyntaxError(
          `Arrow functions are not allowed in extend blocks (method '${methodName}' in extend ${typeName}). ` +
            `Use regular function syntax instead, as extension methods need 'this' binding.`,
          loc
        )
      }

      if (bodySource[afterParams] !== '{')
        refuseMember(j + (methodMatch[1]?.length ?? 0))

      // Find matching closing brace for the method body
      const methodBodyEnd = findFunctionBodyEnd(bodySource, afterParams)

      // Build: methodName: function(params) { body }
      // Transform TJS colon params (name: value) to JS defaults (name = value)
      const transformedParams = paramsStr
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p.length > 0)
        .map((p) => {
          // name: value -> name = value (TJS colon shorthand)
          const colonMatch = p.match(/^(\w+)\s*:\s*(.+)$/)
          if (colonMatch) return `${colonMatch[1]} = ${colonMatch[2]}`
          return p
        })
        .join(', ')
      const asyncPrefix = isAsync ? 'async ' : ''
      const methodBody = bodySource.slice(afterParams + 1, methodBodyEnd - 1)
      const start = j + methodMatch[1].length
      methods.push({
        name: methodName,
        isAsync,
        // The head is rebuilt (params on one line), padded with the lines it covered, and the
        // body is copied as written — so the body keeps its line numbers (#4564).
        fullText:
          keepLineCount(
            bodySource.slice(start, afterParams + 1),
            `${methodName}: ${asyncPrefix}function(${transformedParams}) {`
          ) + `${methodBody}}`,
        start,
        end: methodBodyEnd,
      })

      j = methodBodyEnd
    }

    // Track extensions
    const isFirstForType = !extensions.has(typeName)
    if (isFirstForType) {
      extensions.set(typeName, new Set())
    }
    const extSet = extensions.get(typeName)!
    for (const m of methods) {
      extSet.add(m.name)
    }

    // Generate the __ext object (or merge into existing: Object.assign(__ext_TypeName, {…})),
    // LINE FOR LINE (#4564). The block used to be re-emitted with a line per method, a line
    // for its close, and a line per registration call, so every diagnostic below an `extend`
    // named the wrong line. Now each method sits where it was written (with a trailing comma,
    // which an object literal allows), the text between methods keeps its newlines, and the
    // registration calls follow the closing brace on its own line.
    // The leading whitespace (`extendMatch[1]`, newlines included) is kept verbatim.
    let replacement = replaceKeepingLines(
      source.slice(i, blockStart + 1),
      isFirstForType
        ? `const __ext_${typeName} = {`
        : `Object.assign(__ext_${typeName}, {`
    )
    let at = 0
    for (const m of methods) {
      replacement +=
        blankKeepingNewlines(bodySource.slice(at, m.start)) + m.fullText + ','
      at = m.end
    }
    replacement +=
      blankKeepingNewlines(bodySource.slice(at)) +
      (isFirstForType ? '};' : '});')

    // Generate registration calls
    for (const m of methods) {
      replacement += ` if (__tjs?.registerExtension) { __tjs.registerExtension('${typeName}', '${m.name}', __ext_${typeName}.${m.name}) }`
      // `asCompared` ALSO lands in the file-local projection table, unconditionally.
      //
      // The line above is gated on a shared runtime being installed; a standalone emitted
      // file has none, and `asCompared` is read by the inline comparators in that same
      // file. Emitting it locally is what makes the chain's leaf local by construction —
      // and what stops this being a feature that silently only works when someone happens
      // to have called `installRuntime()`.
      if (m.name === 'asCompared') {
        replacement += ` if (typeof ${RT_NS} !== 'undefined' && ${RT_NS}.__ac) { ${RT_NS}.__ac['${typeName}'] = __ext_${typeName}.asCompared }`
      }
    }

    result += replacement
    i = blockEnd
  }

  // Append any remaining source
  if (i <= source.length && result.length < source.length) {
    // Already handled character by character
  }

  return { source: result, extensions }
}

/**
 * Rewrite calls to `extend` methods so they run on any receiver of the extended type:
 *   xs.last()  ->  __tjs_ext_last(xs)
 * (see `rewriteExtensionCallsByAst`). The literal-only rewrite remains as the fallback for a
 * source that does not parse at this stage.
 */
export function transformExtensionCalls(
  source: string,
  extensions: Map<string, Set<string>>
): string {
  if (extensions.size === 0) return source
  const viaAst = rewriteExtensionCallsByAst(source, extensions)
  if (viaAst !== null) return viaAst
  return rewriteExtensionCallsOnLiterals(source, extensions)
}

/**
 * The index of the first character at or after `at` that is not whitespace or inside a comment.
 * Forward only: comments do not nest, so a forward scan is unambiguous, where a backward one
 * mistook a `/*` inside a comment for the comment's start (0.14.0 remediation re-review).
 */
function skipTrivia(source: string, at: number): number {
  let i = at
  for (;;) {
    while (i < source.length && /\s/.test(source[i])) i++
    if (source.startsWith('/*', i)) {
      const close = source.indexOf('*/', i + 2)
      i = close === -1 ? source.length : close + 2
    } else if (source.startsWith('//', i)) {
      const nl = source.indexOf('\n', i)
      i = nl === -1 ? source.length : nl + 1
    } else return i
  }
}

/** How an extended type is recognised at the call site (#3823). */
function extensionTypeCheck(typeName: string, r: string): string {
  switch (typeName) {
    case 'Array':
      return `Array.isArray(${r})`
    case 'String':
      return `(typeof ${r} === 'string' || ${r} instanceof String)`
    case 'Number':
      return `(typeof ${r} === 'number' || ${r} instanceof Number)`
    case 'Boolean':
      return `(typeof ${r} === 'boolean' || ${r} instanceof Boolean)`
    case 'BigInt':
      return `typeof ${r} === 'bigint'`
    case 'Function':
      return `typeof ${r} === 'function'`
    case 'Object':
      return `(${r} !== null && typeof ${r} === 'object')`
    default:
      return `(typeof ${typeName} === 'function' && ${r} instanceof ${typeName})`
  }
}

/**
 * Every call `R.m(…)` whose method `m` an `extend` block in this file declares becomes a call
 * through a dispatcher, `__tjs_ext_m(R, …)`, which runs the extension when `R` is of an extended
 * type and `R.m(…)` otherwise (#3823). The rewrite used to match only LITERAL receivers in the
 * text (`[1, 2].last()`), so `const xs = [1, 2]; xs.last()` threw "not a function", and since it
 * was textual, a call written inside a string could be rewritten. Done on the parsed program, so
 * any receiver works (a variable, a parameter, a call's result) and no prototype is touched.
 * `R?.m(…)` keeps its short-circuit: the arguments are not evaluated when `R` is nullish.
 *
 * Returns null when the source does not parse here, and the literal rewrite runs instead.
 */
function rewriteExtensionCallsByAst(
  source: string,
  extensions: Map<string, Set<string>>
): string | null {
  const methodToTypes = new Map<string, string[]>()
  for (const [typeName, methods] of extensions)
    for (const m of methods) {
      if (!methodToTypes.has(m)) methodToTypes.set(m, [])
      methodToTypes.get(m)!.push(typeName)
    }
  let ast: any
  try {
    ast = parseJS(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowHashBang: true,
    })
  } catch {
    return null
  }
  // [position, depth, text]: inserted text, applied from the end; at one position the OUTER
  // call's prefix goes first.
  const edits: { at: number; end: number; depth: number; text: string }[] = []
  const used = new Set<string>()
  const visit = (node: any, depth: number): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const c of node) visit(c, depth)
      return
    }
    if (typeof node.type !== 'string') return
    if (node.type === 'CallExpression') {
      const callee = node.callee
      const name =
        callee?.type === 'MemberExpression' &&
        !callee.computed &&
        callee.property?.type === 'Identifier'
          ? callee.property.name
          : null
      const recv = callee?.object
      if (
        name &&
        methodToTypes.has(name) &&
        recv.type !== 'Super' &&
        !(recv.type === 'Identifier' && recv.name.startsWith('__ext_'))
      ) {
        const optional = !!(callee.optional || node.optional)
        // Positions come from the RAW source, stepping over whitespace and comments from the
        // AST's own offsets. A literal-masked view blanks a template's `${…}` too, so inside a
        // template the search ran past the call and cut unrelated source (0.14.0 final review M1).
        // The `(` follows the callee; the `.` (or `?.`) precedes the method name, which a
        // parenthesised receiver, `(7).clamp()`, needs (its node ends before its `)`).
        // Forward scans only (comments do not nest, so forward is unambiguous), stepping over
        // the `)` of a parenthesised receiver, `(7).clamp`, or callee, `((7).clamp)(0, 5)`.
        const past = (from: number): number => {
          let i = skipTrivia(source, from)
          while (source[i] === ')') i = skipTrivia(source, i + 1)
          return i
        }
        let open = past(callee.end)
        if (source.startsWith('?.', open)) open = skipTrivia(source, open + 2)
        const dot = past(recv.end)
        // A PARENTHESISED callee, `((7).clamp)(0, 5)`, is not spliced: removing `.clamp)(`
        // would leave the callee's opening `(` unmatched. It is left as written.
        const spliceable =
          source[skipTrivia(source, callee.end)] !== ')' &&
          source[open] === '(' &&
          (source[dot] === '.' || source.startsWith('?.', dot))
        const first = node.arguments[0]
        const fn = `__tjs_ext_${name}`
        used.add(name)
        if (!spliceable) {
          // A shape this rewrite cannot splice: the call is left exactly as written.
        } else if (!optional) {
          edits.push({ at: node.start, end: node.start, depth, text: `${fn}(` })
          edits.push({
            at: dot,
            end: open + 1,
            depth,
            text: first ? ', ' : '',
          })
        } else {
          edits.push({
            at: node.start,
            end: node.start,
            depth,
            text: `__tjs_ext_q(`,
          })
          edits.push({
            at: dot,
            end: open + 1,
            depth,
            text: `, (__r) => ${fn}(__r${first ? ', ' : ''}`,
          })
          edits.push({ at: node.end, end: node.end, depth: -depth, text: ')' })
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue
      visit(node[key], depth + 1)
    }
  }
  visit(ast, 0)
  if (used.size === 0) return source
  edits.sort((a, b) => b.at - a.at || b.depth - a.depth)
  let out = source
  for (const e of edits) out = out.slice(0, e.at) + e.text + out.slice(e.end)
  return out
}

/**
 * The dispatchers the rewritten calls name (#3823), for the EMITTER to append after it has
 * processed the author's functions: written into the source, they were taken for the author's
 * own and got validation, call-stack entries and a place in `types` and the `.d.ts`.
 * `texts` are the emitted module and every test body that runs beside it.
 */
export function extensionDispatchers(
  texts: string[],
  extensions: Map<string, Set<string>>
): string {
  const methodToTypes = new Map<string, string[]>()
  for (const [typeName, methods] of extensions)
    for (const m of methods) {
      if (!methodToTypes.has(m)) methodToTypes.set(m, [])
      methodToTypes.get(m)!.push(typeName)
    }
  const used = new Set<string>()
  let optional = false
  for (const t of texts) {
    for (const m of t.matchAll(/\b__tjs_ext_(\w+)\(/g))
      if (m[1] === 'q') optional = true
      else if (methodToTypes.has(m[1])) used.add(m[1])
  }
  const out = [...used].map((m) => {
    const branches = methodToTypes
      .get(m)!
      .map(
        (t) =>
          `if (${extensionTypeCheck(
            t,
            'r'
          )}) return __ext_${t}.${m}.apply(r, a);`
      )
      .join(' ')
    return `function __tjs_ext_${m}(r, ...a) { ${branches} return r.${m}(...a) }`
  })
  if (optional)
    out.push(
      `function __tjs_ext_q(r, f) { return r == null ? undefined : f(r) }`
    )
  return out.length ? `\n${out.join('\n')}\n` : ''
}

/** The literal-receiver rewrite, for a source that does not parse at this stage. */
function rewriteExtensionCallsOnLiterals(
  source: string,
  extensions: Map<string, Set<string>>
): string {
  // Build a map of method names to possible type names for quick lookup
  const methodToTypes = new Map<string, string[]>()
  for (const [typeName, methods] of extensions) {
    for (const method of methods) {
      if (!methodToTypes.has(method)) {
        methodToTypes.set(method, [])
      }
      methodToTypes.get(method)!.push(typeName)
    }
  }

  let result = source

  // Rewrite calls on string literals: 'str'.method(...) or "str".method(...)
  for (const [method, typeNames] of methodToTypes) {
    if (!typeNames.includes('String')) continue

    // Match string literal followed by .method(
    // Single-quoted strings
    const singleQuotePattern = new RegExp(
      `('(?:[^'\\\\]|\\\\.)*')\\.(${method})\\((\\))?`,
      'g'
    )
    result = result.replace(singleQuotePattern, (_, str, meth, closeParen) => {
      return closeParen
        ? `__ext_String.${meth}.call(${str})`
        : `__ext_String.${meth}.call(${str}, `
    })

    // Double-quoted strings
    const doubleQuotePattern = new RegExp(
      `("(?:[^"\\\\]|\\\\.)*")\\.(${method})\\((\\))?`,
      'g'
    )
    result = result.replace(doubleQuotePattern, (_, str, meth, closeParen) => {
      return closeParen
        ? `__ext_String.${meth}.call(${str})`
        : `__ext_String.${meth}.call(${str}, `
    })

    // Template literals (backtick) — simple case only (no nested templates)
    const templatePattern = new RegExp(
      '(`(?:[^`\\\\]|\\\\.)*`)\\.' + method + '\\((\\))?',
      'g'
    )
    result = result.replace(templatePattern, (_, str, closeParen) => {
      return closeParen
        ? `__ext_String.${method}.call(${str})`
        : `__ext_String.${method}.call(${str}, `
    })
  }

  // Rewrite calls on array literals: [1,2,3].method(...)
  for (const [method, typeNames] of methodToTypes) {
    if (!typeNames.includes('Array')) continue

    // Match array literal [...].method(
    // This is tricky — we need to find balanced brackets
    // Simple approach: find ].method( and walk backward to find matching [
    const methodDot = `].${method}(`
    let searchFrom = 0
    let idx: number
    while ((idx = result.indexOf(methodDot, searchFrom)) !== -1) {
      // Walk backward from idx to find matching [
      let bracketDepth = 1
      let k = idx - 1
      let inStr: string | false = false
      while (k >= 0 && bracketDepth > 0) {
        const ch = result[k]
        if (inStr) {
          if (ch === inStr && !isEscapedAt(result, k)) {
            inStr = false
          }
        } else {
          if (ch === ']') bracketDepth++
          if (ch === '[') bracketDepth--
          if (ch === "'" || ch === '"' || ch === '`') inStr = ch
        }
        k--
      }

      if (bracketDepth === 0) {
        const arrayLiteral = result.slice(k + 1, idx + 1)
        const before = result.slice(0, k + 1)
        const after = result.slice(idx + methodDot.length)
        // Check if no-args call: next char is )
        if (after[0] === ')') {
          result = `${before}__ext_Array.${method}.call(${arrayLiteral})${after.slice(
            1
          )}`
        } else {
          result = `${before}__ext_Array.${method}.call(${arrayLiteral}, ${after}`
        }
      }

      searchFrom = idx + 1
    }
  }

  // Rewrite calls on number literals: (42).method(...)
  for (const [method, typeNames] of methodToTypes) {
    if (!typeNames.includes('Number')) continue

    const numPattern = new RegExp(
      `(\\d+(?:\\.\\d+)?)\\.(${method})\\((\\))?`,
      'g'
    )
    result = result.replace(numPattern, (_, num, meth, closeParen) => {
      return closeParen
        ? `__ext_Number.${meth}.call(${num})`
        : `__ext_Number.${meth}.call(${num}, `
    })
  }

  return result
}

/**
 * Compute {line, column} from a character offset in source.
 */
export function locAt(
  source: string,
  pos: number
): { line: number; column: number } {
  let line = 1
  let column = 0
  for (let i = 0; i < pos && i < source.length; i++) {
    if (source[i] === '\n') {
      line++
      column = 0
    } else {
      column++
    }
  }
  return { line, column }
}

/**
 * Info about a single function variant for polymorphic dispatch
 */

/**
 * The members of an object example as [key, example source] pairs, or null when it is not a
 * plain literal (a spread, a computed key, a method): the dispatcher then checks only that the
 * value is an object.
 */
function objectExampleMembers(example: string): [string, string][] | null {
  let ast: any
  try {
    ast = parseJS(`(${example})`, { ecmaVersion: 'latest' })
  } catch {
    return null
  }
  const obj = ast.body[0]?.expression
  if (obj?.type !== 'ObjectExpression') return null
  const out: [string, string][] = []
  for (const p of obj.properties) {
    if (p.type !== 'Property' || p.computed || p.kind !== 'init' || p.method)
      return null
    const key =
      p.key.type === 'Identifier'
        ? p.key.name
        : typeof p.key.value === 'string'
        ? p.key.value
        : null
    if (key === null) return null
    out.push([key, example.slice(p.value.start - 1, p.value.end - 1)])
  }
  return out
}

/** The members of a top-level `a | b | …` example, as source, or null when it is not one. */
function unionMemberSources(example: string): string[] | null {
  if (!example.includes('|')) return null
  let ast: any
  try {
    ast = parseJS(`(${example})`, { ecmaVersion: 'latest' })
  } catch {
    return null
  }
  const top = ast.body[0]?.expression
  if (top?.type !== 'BinaryExpression' || top.operator !== '|') return null
  const out: string[] = []
  const walk = (n: any) => {
    if (n.type === 'BinaryExpression' && n.operator === '|') {
      walk(n.left)
      walk(n.right)
    } else out.push(example.slice(n.start - 1, n.end - 1))
  }
  walk(top)
  return out
}

function typeCheckForDefault(
  argExpr: string,
  defaultValue: string,
  declaredTypes?: ReadonlySet<string>
): string {
  const dv = defaultValue.trim()

  // A union admits a value any member admits (#4639). Read by its first character, it was
  // its FIRST member: `'C' | 'F' | undefined` dispatched only strings, so the optional
  // argument could never be undefined, and `null | 'C'` dispatched anything. The quick check
  // need only find the variant; the variant's own check then holds the closed set.
  const members = unionMemberSources(dv)
  if (members) {
    const checks = members.map((m) =>
      typeCheckForDefault(argExpr, m, declaredTypes)
    )
    return checks.includes('true') ? 'true' : `(${checks.join(' || ')})`
  }

  // String literal
  if (/^['"`]/.test(dv)) return `typeof ${argExpr} === 'string'`

  // Boolean
  if (dv === 'true' || dv === 'false') return `typeof ${argExpr} === 'boolean'`

  // null
  if (dv === 'null') return `${argExpr} === null`

  // undefined
  if (dv === 'undefined') return `${argExpr} === undefined`

  // Array literal
  if (dv.startsWith('[')) return `Array.isArray(${argExpr})`

  // Object literal: an object, AND each member matching its example. The shallow form
  // ("an object") let the first object variant claim every object, so `g(o: { a: 1 })` took
  // a `Circle` meant for `g(c: Circle)` and the call failed instead of dispatching (#4111).
  if (dv.startsWith('{')) {
    const isObject = `(typeof ${argExpr} === 'object' && ${argExpr} !== null && !Array.isArray(${argExpr}))`
    const members = objectExampleMembers(dv)
    if (!members) return isObject
    const checks = members
      .map(([key, example]) =>
        typeCheckForDefault(
          `${argExpr}[${JSON.stringify(key)}]`,
          example,
          declaredTypes
        )
      )
      .filter((c) => c !== 'true')
    return checks.length ? `(${isObject} && ${checks.join(' && ')})` : isObject
  }

  // Non-negative integer: +N
  if (/^\+\d+/.test(dv))
    return `(typeof ${argExpr} === 'number' && Number.isInteger(${argExpr}) && ${argExpr} >= 0)`

  // Number with decimal → float
  if (/^-?\d+\.\d+/.test(dv)) return `typeof ${argExpr} === 'number'`

  // Integer (whole number, possibly negative)
  if (/^-?\d+$/.test(dv))
    return `(typeof ${argExpr} === 'number' && Number.isInteger(${argExpr}))`

  // SOUND TS TYPE NAMES. `fromTS` now keeps TypeScript's own spelling (`number` stays
  // `number`), so these arrive here where `0.0` and `''` used to. Without them both
  // `f(x: string)` and `f(x: number)` fell through to `'any'`, scored identical signatures,
  // and a legal overload pair was rejected as ambiguous — a regression created by two
  // correct changes meeting.
  if (dv === 'string') return `typeof ${argExpr} === 'string'`
  if (dv === 'number') return `typeof ${argExpr} === 'number'`
  if (dv === 'boolean') return `typeof ${argExpr} === 'boolean'`

  // A DECLARED TYPE NAME dispatches on the type itself (#45).
  //
  // `Circle` and `Rect` both fell through to `'true'` here, so every object overload was
  // indistinguishable and the pair was rejected as ambiguous — the mechanism TJS offers
  // INSTEAD of TypeScript's hand-written `switch (s.kind)` could not express the thing
  // discriminated unions are for.
  //
  // Guarded on the binding being initialised, for the same reason the emitted `declared`
  // check is: a Type declared after the function that names it is in TDZ during module
  // evaluation, and a legal JS ordering must not become a crash (TJS ⊇ JS).
  // Registry first, capitalisation as the cross-file fallback — same rule as
  // `typeSignatureFor`, and for the same reason: nothing about a type's behaviour should
  // depend on the case of its first letter.
  if (
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(dv) &&
    (declaredTypes?.has(dv) || /^[A-Z]/.test(dv))
  ) {
    return `(typeof ${dv} !== 'undefined' && ${dv} && typeof ${dv}.check === 'function' && ${dv}.check(${argExpr}) === true)`
  }

  // Fallback: any
  return 'true'
}

/**
 * Get a type "signature" string from a default value for ambiguity checking.
 * Two params with the same signature at the same position are ambiguous.
 */
/**
 * Exported so the CONVERTER can ask the same question the parser asks.
 *
 * `from-ts` needs to know whether an overload group is runtime-distinguishable BEFORE it
 * emits one, so it can fall back to the implementation instead of emitting a group the
 * parser will reject. Two copies of this rule would diverge; there is one.
 */
export function typeSignatureForDefault(
  defaultValue: string,
  declaredTypes?: ReadonlySet<string>
): string {
  return typeSignatureFor(stripParamMarkers(defaultValue).trim(), declaredTypes)
}

/**
 * Parse a parameter string like "a = 0, b = 'hello', c = { x: 0 }"
 * into an array of { name, defaultValue, required } objects.
 * Handles nested braces/brackets/parens and template literals.
 */
function parseParamList(
  paramStr: string
): { name: string; defaultValue: string; required: boolean }[] {
  const params: { name: string; defaultValue: string; required: boolean }[] = []
  let depth = 0
  let current = ''
  let inString: string | false = false

  for (let i = 0; i < paramStr.length; i++) {
    const ch = paramStr[i]

    // Track string state
    if (!inString && (ch === "'" || ch === '"' || ch === '`')) {
      inString = ch
      current += ch
      continue
    }
    if (inString) {
      current += ch
      if (ch === '\\') {
        i++
        if (i < paramStr.length) current += paramStr[i]
        continue
      }
      if (ch === inString) inString = false
      continue
    }

    // Track nesting
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++
      current += ch
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      current += ch
      continue
    }

    // Split on comma at depth 0
    if (ch === ',' && depth === 0) {
      const param = parseOneParam(current.trim())
      if (param) params.push(param)
      current = ''
      continue
    }

    current += ch
  }

  // Last param
  const trimmed = current.trim()
  if (trimmed) {
    const param = parseOneParam(trimmed)
    if (param) params.push(param)
  }

  return params
}

/**
 * How many arguments a variant takes: all of its parameters, or as few as its last required one.
 * `opt(a: 0, b = 1)` is called with one argument or two, as it is when it is the only `opt`; the
 * dispatcher asked for exactly two, and `opt(1)` was "no matching overload" (#3992).
 */
function arityCheck(
  args: string,
  params: ReadonlyArray<{ required: boolean; defaultValue: string }>
): string {
  let least = params.length
  while (least > 0 && isDefaulted(params[least - 1])) least--
  return least === params.length
    ? `${args}.length === ${params.length}`
    : `${args}.length >= ${least} && ${args}.length <= ${params.length}`
}

/** `b = 1`: may be left out, or be `undefined`, and is then its default. */
const isDefaulted = (p: { required: boolean; defaultValue: string }) =>
  !p.required && p.defaultValue !== ''

/** The check of one argument; one that has a default may be `undefined`. */
const orDefaulted = (
  arg: string,
  p: { required: boolean; defaultValue: string },
  check: string
) => (isDefaulted(p) ? `(${arg} === undefined || ${check})` : check)

/**
 * Parse a single parameter like "name = 'Alice'" or "/* unsafe * / x = 0"
 */
function parseOneParam(
  paramStr: string
): { name: string; defaultValue: string; required: boolean } | null {
  // The parser's MARKER after the value says a colon wrote it (`b: 0`), so the parameter is
  // required. Read here and then dropped, because every consumer downstream wants the value
  // alone: left in, `typeSignatureForDefault` answered `'any'` for every parameter, so all
  // variants looked identical and legal overloads were refused as ambiguous. (Required was read
  // from a set of NAMES, one for the file, so a `b: 0` anywhere made every `b = 1` required.)
  const required = paramStr.trimEnd().endsWith(PARAM_REQUIRED_MARKER)
  // Strip leading /* unsafe */ comment
  const str = stripParamMarkers(paramStr).replace(
    /^\/\*\s*unsafe\s*\*\/\s*/,
    ''
  )

  // Rest params not supported in polymorphic functions
  if (str.startsWith('...')) return null

  // Find = sign (the param has been transformed from : to = by transformParenExpressions)
  const eqIdx = str.indexOf('=')
  if (eqIdx === -1) {
    // No default value — untyped param
    return { name: str.trim(), defaultValue: '', required: true }
  }

  const name = str.slice(0, eqIdx).trim()
  const defaultValue = str.slice(eqIdx + 1).trim()
  return { name, defaultValue, required }
}

/**
 * Find the end of a function body (matching closing brace).
 * Handles nested braces, strings, template literals, comments, and regex.
 * Returns the index AFTER the closing brace.
 */
export function findFunctionBodyEnd(
  source: string,
  openBracePos: number,
  /**
   * A hoisted masked view of `source`, for callers that loop.
   *
   * Two of the six call sites are inside loops, and this used to re-mask on every one —
   * the quadratic that `tests.ts` and `docs.ts` had each already been fixed for, with the
   * measurements in their docstrings (31% of transpile time; 37.6ms → 538ms at 4× input).
   * `maskLiterals` is memoized, which hides the cost when the same string comes back, and
   * exposes it exactly when a loop masks a fresh substring each time.
   */
  masked?: string
): number {
  // Counted over a literal-masked view. The hand-rolled walk this replaces tracked strings
  // and comments but had NO REGEX BRANCH, so a body containing `/^\}/` — or any regex
  // holding an unbalanced brace or a lone quote — closed the function early and truncated
  // everything after it. Sixth instance of the same blind spot in this one file.
  //
  // Delegates to the ONE matcher (`matchingBrace`) and converts its result. The two
  // differed in return convention — that one gives the index OF the closing brace, this
  // gives the index PAST it — which is precisely the kind of drift that makes reading one
  // and calling the other an off-by-one landing inside the next construct. Kept as a named
  // wrapper rather than changing six call sites' arithmetic.
  const view = masked ?? maskLiterals(source)
  const close = matchingBrace(view, openBracePos)
  return close === -1 ? view.length : close + 1
}

/**
 * Transform polymorphic functions: multiple function declarations with the
 * same name are merged into a single dispatcher function.
 *
 * Must be called AFTER transformParenExpressions (so params have = defaults)
 * but BEFORE wrapClassDeclarations.
 *
 * function greet(name = '') { ... }
 * function greet(first = '', last = '') { ... }
 *
 * becomes:
 *
 * function greet$1(name = '') { ... }
 * function greet$2(first = '', last = '') { ... }
 * function greet(...__args) {
 *   if (__args.length === 1 && typeof __args[0] === 'string') return greet$1(__args[0])
 *   if (__args.length === 2 && ...) return greet$2(__args[0], __args[1])
 *   return __tjs.typeError('greet', 'no matching overload', __args)
 * }
 */
/**
 * Parse a generic type-parameter list into the `Generic([...])` argument form.
 *
 * `<Name, Config = { args: X, parameters: Y }>` — the list is comma-separated and the members
 * may CONTAIN commas, so splitting on `,` cut inside the braces:
 *
 *     Generic(['Name', ['Config', { args: null], 'parameters: null', …
 *                                            ^ a brace closed by a bracket
 *
 * which is not valid JavaScript at all. effect's `Tool.ts` failed on exactly that. Uses
 * `splitTopLevelTrimmed`, the repo's one depth-aware splitter, rather than a fourth private
 * copy of the scan.
 *
 * The `=` split had the same defect and a quieter symptom: `T = () => 0` splits into three
 * parts on a plain `.split('=')`, and the old code fell through to the no-default branch, so
 * the DEFAULT WAS SILENTLY DROPPED and the parameter degraded to untyped. Splitting at the
 * first top-level `=` that is not part of `=>`, `==`, `<=`, `>=` or `!=` keeps it.
 */
function parseGenericTypeParams(typeParamsStr: string): {
  entries: string[]
  names: string[]
} {
  const entries: string[] = []
  const names: string[] = []
  for (const part of splitTopLevelTrimmed(typeParamsStr, ',')) {
    const at = topLevelDefaultEq(part)
    const name = (at === -1 ? part : part.slice(0, at)).trim()
    const def = at === -1 ? '' : part.slice(at + 1).trim()
    names.push(name)
    if (def) {
      // `any`/`undefined` are not values a default can hold. Anything else is a TYPE in a
      // value position, so it is read by `markExampleKinds` first: zod's
      // `<T = number | bigint>` became `[['T', 0.0 | 0n]]`, which is bitwise OR, and
      // `Cannot mix BigInt and other types` took down every suite that imported it.
      entries.push(
        `['${name}', ${
          def === 'any' || def === 'undefined' ? 'null' : markExampleKinds(def)
        }]`
      )
    } else {
      entries.push(`'${name}'`)
    }
  }
  return { entries, names }
}

/** Index of the first top-level `=` that introduces a DEFAULT, or -1. */
function topLevelDefaultEq(src: string): number {
  const masked = maskLiterals(src)
  let depth = 0
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '(' || c === '[' || c === '{' || c === '<') depth++
    else if (c === ')' || c === ']' || c === '}' || c === '>') depth--
    else if (c === '=' && depth === 0) {
      // Not `=>`, `==`, and not the tail of `<=`, `>=`, `!=`.
      if (masked[i + 1] === '>' || masked[i + 1] === '=') continue
      if ('<>!='.includes(masked[i - 1] ?? '')) continue
      return i
    }
  }
  return -1
}

export function transformPolymorphicFunctions(
  source: string,
  /** Types declared in THIS file — see `typeSignatureFor` for why a lookup beats a heuristic. */
  declaredTypes?: ReadonlySet<string>
): { source: string; polymorphicNames: Set<string> } {
  const polymorphicNames = new Set<string>()

  // Phase 1: Find all function declarations and group by name
  // Match: optional "export" + optional "async" + "function" + name + "("
  const funcPattern =
    /(?:^|(?<=[\n;{}]))\s*(export\s+)?(async\s+)?function\s+(\w+)\s*\(/gm
  const declarations = new Map<string, PolyVariant[]>()
  let match: RegExpExecArray | null

  // First pass: collect all function positions and names
  const allMatches: {
    name: string
    fullMatchStart: number
    funcKeywordStart: number
    exported: boolean
    isAsync: boolean
  }[] = []

  // Scan a LITERAL-MASKED copy: a `function foo(...)` inside a string or template is not
  // a declaration. `src/cli/create-app.ts` ships scaffolding templates containing example
  // functions, and two of them were being grouped as ambiguous variants of one another.
  // Offsets are preserved by the mask, so match indices still index into `source`.
  const scanSource = maskLiterals(source)
  while ((match = funcPattern.exec(scanSource)) !== null) {
    const exported = !!match[1]
    const isAsync = !!match[2]
    const name = match[3]
    const fullMatchStart = match.index
    // Find where "function" keyword starts (skip whitespace and export/async)
    let funcKeywordStart = fullMatchStart
    const prefix = match[0]
    const funcIdx = prefix.indexOf('function')
    if (funcIdx >= 0) funcKeywordStart = fullMatchStart + funcIdx

    allMatches.push({
      name,
      fullMatchStart,
      funcKeywordStart,
      exported,
      isAsync,
    })
  }

  // Which SCOPE each declaration sits in, so two same-named functions in different scopes
  // are not merged into one dispatch group.
  //
  // Grouping by name alone treated these as variants of each other:
  //
  //     function a() { function f(x) { return x } return f(1) }
  //     function b() { function f(x) { return x } return f(2) }
  //
  // — two ordinary local helpers, rejected with "variants 1 and 2 have ambiguous
  // signatures". That is plain JavaScript TJS refused to accept, so it was a SUBSET
  // VIOLATION (PRINCIPLES.md), not a dispatch limitation. It accounted for five of the
  // thirteen known compat-corpus failures, all of them filed under the wrong cause because
  // the error message described the merge's internal state rather than the merge being
  // wrong to have formed a group at all.
  //
  // Depth alone is not enough: effect's `httpClient.ts` has two IDENTICAL `function
  // onError(cause)` declarations nested one level inside DIFFERENT parents, so they share a
  // depth and must still not merge. The key is the offset of the innermost enclosing brace.
  //
  // One pass, consuming matches in order as it goes, rather than a per-match rescan — this
  // transform already runs over every file in a quadratic-sensitive pass.
  const scopeOfMatch = new Map<number, number>()
  {
    const stack: number[] = []
    let mi = 0
    for (let i = 0; i < scanSource.length && mi < allMatches.length; i++) {
      while (mi < allMatches.length && allMatches[mi].fullMatchStart === i) {
        scopeOfMatch.set(
          allMatches[mi].fullMatchStart,
          stack.length ? stack[stack.length - 1] : -1
        )
        mi++
      }
      const c = scanSource[i]
      if (c === '{') stack.push(i)
      else if (c === '}') stack.pop()
    }
    // Any match at or past the final scan position is top level by construction.
    for (; mi < allMatches.length; mi++) {
      scopeOfMatch.set(allMatches[mi].fullMatchStart, -1)
    }
  }
  /** Group key: a name is only polymorphic WITHIN one scope. */
  const keyOf = (m: { name: string; fullMatchStart: number }) =>
    `${m.name}@${scopeOfMatch.get(m.fullMatchStart) ?? -1}`

  /**
   * The real function name for each scoped key.
   *
   * The key (`name@scopeOffset`) is INTERNAL. It is a Map key and nothing else — it must
   * never reach emitted code or a diagnostic. It did, briefly, both ways: the dispatcher was
   * named from it and a user saw `Polymorphic function 'f@-1'`.
   */
  const nameOfKey = new Map<string, string>()

  // Group by name-within-scope
  for (const m of allMatches) {
    if (!declarations.has(keyOf(m))) {
      declarations.set(keyOf(m), [])
      nameOfKey.set(keyOf(m), m.name)
    }
  }

  // Count occurrences — only process names that appear more than once
  const nameCounts = new Map<string, number>()
  for (const m of allMatches) {
    nameCounts.set(keyOf(m), (nameCounts.get(keyOf(m)) || 0) + 1)
  }

  // Keyed by name-WITHIN-SCOPE, so a name repeated across sibling scopes is not a group.
  const polyNames = new Set<string>()
  for (const [key, count] of nameCounts) {
    if (count > 1) polyNames.add(key)
  }

  if (polyNames.size === 0) {
    return { source, polymorphicNames }
  }

  // Phase 2: For each polymorphic function, extract full details
  for (const m of allMatches) {
    if (!polyNames.has(keyOf(m))) continue

    // Find the opening paren
    const afterFunc = source.indexOf('(', m.funcKeywordStart)
    if (afterFunc === -1) continue

    // Find matching closing paren
    let parenDepth = 1
    let j = afterFunc + 1
    while (j < source.length && parenDepth > 0) {
      if (source[j] === '(') parenDepth++
      if (source[j] === ')') parenDepth--
      j++
    }
    const closeParen = j - 1
    const paramStr = source.slice(afterFunc + 1, closeParen)

    // Find the opening brace of the function body
    let bodyStart = j
    while (bodyStart < source.length && source[bodyStart] !== '{') bodyStart++
    if (bodyStart >= source.length) continue

    // Find matching closing brace
    const bodyEnd = findFunctionBodyEnd(source, bodyStart)

    // Determine the real start (including leading whitespace, export, async)
    let realStart = m.fullMatchStart
    // Include leading whitespace on the same line
    while (realStart > 0 && source[realStart - 1] === ' ') realStart--

    const variants = declarations.get(keyOf(m))!
    const params = parseParamList(paramStr)

    // Check for rest params
    const hasRestParam = paramStr.includes('...')
    if (hasRestParam) {
      const loc = locAt(source, m.funcKeywordStart)
      throw new SyntaxError(
        `Rest parameters are not supported in polymorphic function '${m.name}'. ` +
          `Use separate function names instead.`,
        loc
      )
    }

    variants.push({
      index: variants.length + 1,
      start: realStart,
      end: bodyEnd,
      text: source.slice(realStart, bodyEnd),
      exported: m.exported,
      isAsync: m.isAsync,
      params,
    })
  }

  // Phase 3: Validate — check for ambiguous variants
  for (const [key, variants] of declarations) {
    const name = nameOfKey.get(key)!
    if (variants.length < 2) continue

    // Check async consistency
    const asyncCount = variants.filter((v) => v.isAsync).length
    if (asyncCount > 0 && asyncCount < variants.length) {
      const loc = locAt(source, variants[0].start)
      throw new SyntaxError(
        `Polymorphic function '${name}': all variants must be either sync or async, not mixed.`,
        loc
      )
    }

    // Check for ambiguous signatures (same types at same positions, differing only in required/optional)
    for (let i = 0; i < variants.length; i++) {
      for (let j = i + 1; j < variants.length; j++) {
        const a = variants[i]
        const b = variants[j]

        // Different max arity is fine
        if (a.params.length !== b.params.length) continue

        // Same arity — check if types are identical at every position
        let allSame = true
        for (let k = 0; k < a.params.length; k++) {
          const sigA = a.params[k].defaultValue
            ? typeSignatureForDefault(a.params[k].defaultValue, declaredTypes)
            : 'any'
          const sigB = b.params[k].defaultValue
            ? typeSignatureForDefault(b.params[k].defaultValue, declaredTypes)
            : 'any'
          if (sigA !== sigB) {
            allSame = false
            break
          }
        }

        if (allSame) {
          const loc = locAt(source, b.start)
          throw new SyntaxError(
            `Polymorphic function '${name}': variants ${i + 1} and ${
              j + 1
            } have ambiguous signatures ` +
              `(same parameter types at every position). Overloads must differ by arity or parameter types.`,
            loc
          )
        }
      }
    }
  }

  // Phase 4: Build the transformed source
  // Sort all variants by position (reverse order for safe replacement)
  const allVariants: { name: string; variant: PolyVariant }[] = []
  for (const [key, variants] of declarations) {
    const name = nameOfKey.get(key)!
    if (variants.length < 2) continue
    for (const v of variants) {
      allVariants.push({ name, variant: v })
    }
  }
  allVariants.sort((a, b) => b.variant.start - a.variant.start)

  // Replace each variant in reverse order (preserves positions)
  let result = source
  for (const { name, variant } of allVariants) {
    const asyncPrefix = variant.isAsync ? 'async ' : ''
    // Rename: function greet(...) -> function greet$1(...)
    // Strip "export" from variants — only the dispatcher is exported
    // A replacer function, so `$` in the name is literal; it keeps any line break the
    // matched head spanned (#4564).
    const renamed = variant.text.replace(
      new RegExp(
        `(?:export\\s+)?${
          asyncPrefix ? asyncPrefix.replace(/\s+$/, '\\s+') : ''
        }function\\s+${name}\\s*\\(`
      ),
      (head) =>
        keepLineCount(head, `${asyncPrefix}function ${name}$${variant.index}(`)
    )
    result =
      result.slice(0, variant.start) + renamed + result.slice(variant.end)
  }

  // Phase 5: Append dispatcher functions
  for (const [key, variants] of declarations) {
    const name = nameOfKey.get(key)!
    if (variants.length < 2) continue
    polymorphicNames.add(name)

    const isAsync = variants[0].isAsync
    const isExported = variants.some((v) => v.exported)
    const asyncPrefix = isAsync ? 'async ' : ''
    const exportPrefix = isExported ? 'export ' : ''

    // Sort variants by specificity for dispatch order:
    // 1. Fewer params first, so a call goes to the variant with exactly its arguments before
    //    one that would fill in a default. (This compared as EQUAL across arities, which is no
    //    order at all: `g(n: 0.0)`, `g(a: 0, b: 0)`, `g(n: 0)` sent `g(42)` to the float.)
    // 2. More specific types first (integer before number, object before any)
    const sorted = [...variants].sort((a, b) => {
      if (a.params.length !== b.params.length)
        return a.params.length - b.params.length

      // Same arity: count specificity
      let specA = 0
      let specB = 0
      for (const p of a.params) {
        const sig = p.defaultValue
          ? typeSignatureForDefault(p.defaultValue, declaredTypes)
          : 'any'
        if (sig === 'non-negative-integer') specA += 3
        else if (sig === 'integer') specA += 2
        else if (sig !== 'any') specA += 1
      }
      for (const p of b.params) {
        const sig = p.defaultValue
          ? typeSignatureForDefault(p.defaultValue, declaredTypes)
          : 'any'
        if (sig === 'non-negative-integer') specB += 3
        else if (sig === 'integer') specB += 2
        else if (sig !== 'any') specB += 1
      }
      return specB - specA // More specific first
    })

    // Generate dispatch branches
    const branches: string[] = []
    for (const v of sorted) {
      const checks: string[] = [arityCheck('__args', v.params)]
      const args: string[] = []

      for (let k = 0; k < v.params.length; k++) {
        const p = v.params[k]
        args.push(`__args[${k}]`)
        if (p.defaultValue) {
          // Tested as the value a tosijs proxy wraps (#3406); the overload still receives
          // the argument itself. A single-signature function already did this, so adding an
          // overload used to make `f(calculator.x)` "no matching overload".
          const check = typeCheckForDefault(
            `${rt('__tv')}(__args[${k}])`,
            p.defaultValue,
            declaredTypes
          )
          if (check !== 'true')
            checks.push(orDefaulted(`__args[${k}]`, p, check))
        }
      }

      branches.push(
        `  if (${checks.join(' && ')}) return ${name}$${v.index}(${args.join(
          ', '
        )})`
      )
    }

    const dispatcher = `
${exportPrefix}${asyncPrefix}function ${name}(...__args) {
${branches.join('\n')}
  // No overload matched: if an argument is already a MonadicError, THAT propagates — the
  // same rule every other failed check follows (decided in typeError, via its root arg).
  return __tjs.typeError('${name}', 'no matching overload', __args, undefined, __args.find((__a) => __tjs.isMonadicError(__a)))
}
`
    result += dispatcher
  }

  return { source: result, polymorphicNames }
}

/** For each place, in order, the offsets of the `{`s it is inside, outermost first. */
function enclosingBraces(masked: string, places: number[]): number[][] {
  const open: number[] = []
  const found: number[][] = []
  let i = 0
  for (const place of places) {
    for (; i < place; i++) {
      if (masked[i] === '{') open.push(i)
      else if (masked[i] === '}') open.pop()
    }
    found.push([...open])
  }
  return found
}

/**
 * Transform bare assignments to const declarations
 *
 * Foo = ... -> const Foo = ...
 *
 * Only transforms assignments at statement level (start of line or after semicolon/brace)
 * where the identifier starts with uppercase (to avoid breaking normal assignments)
 */
export function transformBareAssignments(source: string): string {
  // Detected on the MASKED view (literals and comments blanked, offsets preserved) and
  // spliced into the real source. It used to run on RAW source, so a line inside a template
  // literal that looked like `Red = 'red'` had `const ` written INTO THE STRING — found when
  // the dogfood lane converted `parser.test.ts`, whose Enum fixtures are exactly that.
  const masked = maskLiterals(source)
  // A bare `Foo = …` is auto-const'd only on FIRST assignment. If the name is
  // already declared (let/const/var/function/class) anywhere in the source, the
  // statement is a REASSIGNMENT — leave it alone, or we'd emit a duplicate/
  // shadowing `const` (e.g. `let B = null; … B = x` → wrongly `const B = x`).
  const declared = new Set<string>()
  const declRe = /\b(?:let|const|var|function|class)\s+([A-Z][a-zA-Z0-9_]*)/g
  for (let m; (m = declRe.exec(masked)); ) declared.add(m[1])

  const found: Array<{ name: string; at: number }> = []
  // Match: start of line/statement, uppercase identifier, =, not ==
  masked.replace(
    /(?<=^|[;\n{])(\s*)([A-Z][a-zA-Z0-9_]*)\s*=(?!=)/gm,
    (match, ws: string, name: string, offset: number) => {
      if (declared.has(name)) return match // reassignment of a declared binding
      // A bare-identifier RHS (`B = BABYLON`) is an ALIAS — a reassignment of a
      // binding that may live in an enclosing/host scope this source-level
      // transform can't see (it bit tosijs-3d: `let B = null` in the host, a
      // `/*# */` example does `B = BABYLON`, auto-const shadowed the host `B`).
      // The feature targets `UPPER = <definition>` (Type(...)/object/call), so
      // skip when the whole RHS is a plain identifier. Issue #22.
      const rhs = masked.slice(offset + match.length)
      if (/^\s*[a-zA-Z_$][\w$]*\s*(?=[;\n,)}\]]|$)/.test(rhs)) return match
      found.push({ name, at: offset + ws.length })
      return match
    }
  )
  // A name given a value again INSIDE the block that has its const is an assignment to that const,
  // and throws, as the docs say. It became a const of its own, so `Limit = 4` in a function left
  // the `Limit = 3` above it at 3 and said nothing (#3992). In two blocks side by side, each has
  // its own.
  const blocks = enclosingBraces(
    masked,
    found.map((f) => f.at)
  )
  const at = found
    .filter(
      (f, i) =>
        !found.some(
          (g, j) =>
            g.name === f.name &&
            blocks[j].length < blocks[i].length &&
            blocks[j].every((open, k) => blocks[i][k] === open)
        )
    )
    .map((f) => f.at)
  let out = source
  for (const p of at.reverse()) out = `${out.slice(0, p)}const ${out.slice(p)}`
  return out
}

/**
 * Parse source code into an Acorn AST
 */

export function extractAndRunTests(
  source: string,
  skipTests = false
): {
  source: string
  tests: TestBlock[]
  errors: string[]
} {
  const tests: TestBlock[] = []
  const errors: string[] = []

  /**
   * The blocks are found by `findTestBlocks`, the recognizer `tjs()`'s `extractTests` uses, so
   * the two paths cannot disagree about what a test block is. They did: this function carried
   * its own scan, which knew no `mock { }`, no `test('…') { }` and no `test{ }`, so `tjs check`
   * (which lints through `parse()`) refused all three as parse errors while `tjs test` ran
   * them, and the module loader silently gave up on an imported file containing one (#4719).
   * It also read comments, so a `test { … }` in prose inside a block comment was RUN.
   *
   * Its earlier history is the same defect class: it scanned RAW source, so a `test '…' { … }`
   * quoted inside a string was executed at transpile time via `new Function` and deleted from
   * the output; 52 of the 99 failures in the dogfood behaviour gate were that.
   *
   * The deliberate TS-compat spelling, a test inside a comment (`/*test 'x' { … }*\/`), is read
   * by `findEmbeddedTests` and run here too; the comment stays in the source.
   */
  const blocks = findTestBlocks(source)
  // Each test runs after every mock, as `tjs()`'s runner runs them.
  const setup = blocks
    .filter((b) => b.kind === 'mock')
    .map((b) => source.slice(b.bodyStart, b.bodyEnd))
    .join('\n')

  let result = ''
  let copied = 0
  for (const b of blocks) {
    // Blanked in place, newlines kept, so every later position (line AND column) still names
    // the user's source.
    result +=
      source.slice(copied, b.start) +
      source.slice(b.start, b.end).replace(/[^\n]/g, ' ')
    copied = b.end
    if (b.kind === 'test')
      tests.push({
        description: b.description,
        body: source.slice(b.bodyStart, b.bodyEnd).trim(),
        start: b.start,
        end: b.end,
        line: b.line,
      })
  }
  result += source.slice(copied)
  for (const t of findEmbeddedTests(source)) tests.push(t)

  if (!skipTests)
    for (const t of tests) {
      try {
        // Isolated: the test sees the mocks, not the module.
        const code = setup ? `${setup}\n${t.body}` : t.body
        const testFn = new Function(code)
        testFn()
      } catch (err: any) {
        const desc = t.description || `test at line ${t.line}`
        errors.push(
          `Test failed: ${desc} (line ${t.line})\n  ${err.message || err}`
        )
      }
    }

  return { source: result, tests, errors }
}

/**
 * Wrap class declarations to make them callable without `new`
 *
 * Transforms:
 *   class Foo { ... }
 * To:
 *   let Foo = class Foo { ... };
 *   Foo = new Proxy(Foo, { apply(t, _, a) { return Reflect.construct(t, a) } });
 *
 * This emits standalone JS with no runtime dependencies.
 */

/**
 * The private static method a polymorphic class's constructor `index` (2..N) becomes, and the
 * name its parameter checks report. One place for both, because the emitter reads the method
 * back by name to name it in a type error.
 */
export const POLY_CTOR_METHOD = /^__tjs_ctor\$(\d+)$/
export const polyCtorMethodName = (index: number) => `__tjs_ctor$${index}`
export const polyCtorDisplayName = (className: string, index: number) =>
  `${className}$ctor$${index}`

/**
 * Transform polymorphic constructors: the first stays the class's constructor, the rest
 * become factories, and the wrapClass Proxy routes through a dispatcher.
 *
 * class Point {
 *   constructor(x: 0.0, y: 0.0) { this.x = x; this.y = y }
 *   constructor(coords: { x: 0.0, y: 0.0 }) { this.x = coords.x; this.y = coords.y }
 * }
 *
 * becomes, line for line:
 *
 * class Point {
 *   constructor(x = 0.0, y = 0.0) { this.x = x; this.y = y }
 *   static { Point$dispatch.c2 = this.#__tjs_ctor$2 } static #__tjs_ctor$2(coords = { x: 0.0, y: 0.0 }) { return Reflect.construct(function () { this.x = coords.x; this.y = coords.y }, arguments, Point) }
 * } function Point$dispatch(t, a) { … }
 */
export function transformPolymorphicConstructors(
  source: string,
  declaredTypes?: ReadonlySet<string>
): {
  source: string
  polyCtorClasses: Set<string>
} {
  const polyCtorClasses = new Set<string>()

  // Find classes with multiple constructors.
  //
  // The SEARCH runs over a literal-masked view; every slice below still comes from the real
  // source (masking preserves offsets). Without this, an illustrative `class Point { … }`
  // written inside a `/*# … *\/` doc comment — which is exactly what a language's own
  // documentation contains — was picked up as a real declaration to transform.
  const maskedSource = maskLiterals(source)
  const classRegex = /\bclass\s+(\w+)(\s+extends\s+\w+)?\s*\{/g
  let classMatch

  // Collect all class info first
  const classInfos: {
    className: string
    bodyStart: number
    bodyEnd: number
    body: string
  }[] = []

  while ((classMatch = classRegex.exec(maskedSource)) !== null) {
    const className = classMatch[1]
    const bodyStart = classMatch.index + classMatch[0].length - 1

    const bodyEnd = findFunctionBodyEnd(source, bodyStart)
    const body = source.slice(bodyStart, bodyEnd)

    classInfos.push({ className, bodyStart, bodyEnd, body })
  }

  // Process in reverse order to preserve positions
  let result = source
  for (let ci = classInfos.length - 1; ci >= 0; ci--) {
    const { className, bodyStart, bodyEnd, body } = classInfos[ci]

    // Find all constructor declarations in the class body: a `constructor(` that is a MEMBER
    // of this class, found over the literal-masked view. The raw scan took every
    // `constructor(` in the body, so a string (`'built by constructor(n)'`), a call
    // (`this.constructor(x)`) or a nested class's constructor made a one-constructor class
    // "polymorphic", and the rewrite cut the class apart at that point.
    const maskedBody = maskedSource.slice(bodyStart, bodyEnd)
    const ctorPattern = /\bconstructor\s*\(/g
    let ctorMatch
    const ctorPositions: number[] = []
    let depth = 0
    let scanned = 0
    while ((ctorMatch = ctorPattern.exec(maskedBody)) !== null) {
      for (; scanned < ctorMatch.index; scanned++) {
        const c = maskedBody[scanned]
        if (c === '{' || c === '(' || c === '[') depth++
        else if (c === '}' || c === ')' || c === ']') depth--
      }
      if (depth !== 1) continue // inside a method, a parameter list or a nested class
      // A member starts after `{`, `}`, `;` or a line break; `x.constructor(`, `= constructor(`
      // and `static constructor(` (a static METHOD of that name) do not.
      let k = ctorMatch.index - 1
      let newline = false
      while (k >= 0 && /\s/.test(maskedBody[k])) {
        if (maskedBody[k] === '\n') newline = true
        k--
      }
      const before = maskedBody[k]
      if (
        '{};'.includes(before) ||
        (newline && before !== '.' && before !== '=')
      )
        ctorPositions.push(ctorMatch.index)
    }

    if (ctorPositions.length < 2) continue // Not polymorphic

    polyCtorClasses.add(className)

    // Parse each constructor
    interface CtorInfo {
      index: number
      paramStr: string
      bodyText: string
      fullStart: number // relative to class body
      braceStart: number // the body's `{`, relative to class body
      fullEnd: number // relative to class body
    }
    const ctors: CtorInfo[] = []

    for (let i = 0; i < ctorPositions.length; i++) {
      const pos = ctorPositions[i]

      // Find opening paren (brackets counted over the masked view, so a `)` or `{` in a
      // string default is not structure)
      const parenStart = maskedBody.indexOf('(', pos)
      let parenDepth = 1
      let j = parenStart + 1
      while (j < maskedBody.length && parenDepth > 0) {
        if (maskedBody[j] === '(') parenDepth++
        if (maskedBody[j] === ')') parenDepth--
        j++
      }
      const paramStr = body.slice(parenStart + 1, j - 1)

      // Find opening brace
      let braceStart = j
      while (braceStart < maskedBody.length && maskedBody[braceStart] !== '{')
        braceStart++

      // Find matching closing brace
      const ctorBodyEnd = findFunctionBodyEnd(body, braceStart, maskedBody)
      const bodyText = body.slice(braceStart + 1, ctorBodyEnd - 1)

      ctors.push({
        index: i + 1,
        paramStr,
        bodyText,
        fullStart: pos,
        braceStart,
        fullEnd: ctorBodyEnd,
      })
    }

    for (let i = 1; i < ctors.length; i++) {
      // Parse params for type checking in dispatcher
      if (ctors[i].paramStr.includes('...')) {
        const loc = locAt(source, bodyStart + ctors[i].fullStart)
        throw new SyntaxError(
          `Rest parameters are not supported in polymorphic constructors for '${className}'.`,
          loc
        )
      }
      // A factory's object is not built by the class, so it has no private fields or private
      // methods, and `this.#x` in the body would throw a TypeError when the constructor runs.
      // Refused here, at the site, over the literal-masked view. Reading `other.#x` from an
      // instance passed in is fine, as is a brand check (`#x in other`).
      const bodyAt = bodyStart + ctors[i].braceStart + 1
      const privateUse = /\bthis\s*\??\.\s*#([A-Za-z_$][\w$]*)/.exec(
        maskedSource.slice(bodyAt, bodyStart + ctors[i].fullEnd - 1)
      )
      if (privateUse) {
        throw new SyntaxError(
          `Constructor ${ctors[i].index} of '${className}' cannot use \`this.#${privateUse[1]}\`: only the first constructor builds the object as the class does, so an object from any other has no private fields or methods. Move the private state into the first constructor, or give the class one constructor.`,
          locAt(source, bodyAt + privateUse.index)
        )
      }
    }

    // A constructor that no call reaches: an earlier one takes as many parameters, asks the same of
    // each, and lets as many be left out. It compiled, and the first always ran (#3825). Narrower than
    // the rule for functions, which takes any two records for the same: `{ x: 1 }` and `{ r: 1 }` are told
    // apart when a class is called.
    const parsed = ctors.map((ctor) => parseParamList(ctor.paramStr))
    const asks = parsed.map((params) =>
      params.map((p) =>
        p.defaultValue
          ? typeCheckForDefault('v', p.defaultValue, declaredTypes)
          : 'true'
      )
    )
    for (let later = 1; later < ctors.length; later++) {
      const first = asks.findIndex(
        (checks, i) =>
          i < later &&
          checks.length === asks[later].length &&
          checks.every(
            (check, k) =>
              check === asks[later][k] &&
              (isDefaulted(parsed[i][k]) || !isDefaulted(parsed[later][k]))
          )
      )
      if (first >= 0)
        throw new SyntaxError(
          `Constructors ${first + 1} and ${
            later + 1
          } of '${className}' take the same parameter types, so no call can reach the later one. ` +
            `Give them a different number of parameters, or different types.`,
          locAt(source, bodyStart + ctors[later].fullStart)
        )
    }

    // Constructors 2..N become factories, rewritten IN PLACE (#4564) as private static METHODS
    // of the class, each stored on the dispatcher by a `static {}` block on the same line (the
    // dispatcher is a hoisted function declaration, so it exists when the block runs).
    //
    // A METHOD, because the emitter validates a method's parameters in full, as it does a
    // function's: the object shape, every member, literal unions, dictionary defaults. The
    // dispatcher only picks a variant by a quick check (`typeof`, member types), so without
    // this `{ value: 300, unit: 'K' }` reached `unit: 'C' | 'F'` unchecked. (The first in-place
    // rewrite used a function expression inside the static block, which the emitter does not
    // validate, and lost every variant's contract silently.) PRIVATE, so the class gains no
    // visible or inherited member and nothing outside it can call the factory directly.
    //
    // The body runs as `Reflect.construct(function () { body }, arguments, Class)`: a fresh
    // object with the class's prototype as `this`, `new.target` the class, `arguments` the
    // call's, and an object the body returns is the result, as for the first constructor. A
    // plain `function`, so `super` stays a compile error (a factory runs no parent
    // constructor), and the method's validation preamble runs before it.
    //
    // They used to be cut out of the class and re-emitted as functions after it, with the
    // dispatcher, which added lines below the class and took them from inside it, so every
    // diagnostic below a class with two constructors named a line up to a dozen too late, and
    // one inside a factory pointed below the class. In place, the body keeps its lines; the
    // generated head and tail sit on the constructor's first and last lines.
    let cleanBody = body
    for (let i = ctors.length - 1; i >= 1; i--) {
      const ctor = ctors[i]
      const method = `#${polyCtorMethodName(ctor.index)}`
      const head = `static { ${className}$dispatch.c${ctor.index} = this.${method} } static ${method}(${ctor.paramStr}) { return Reflect.construct(function () {`
      cleanBody =
        cleanBody.slice(0, ctor.fullStart) +
        keepLineCount(body.slice(ctor.fullStart, ctor.braceStart + 1), head) +
        ctor.bodyText +
        `}, arguments, ${className}) }` +
        cleanBody.slice(ctor.fullEnd)
    }

    // Generate the polymorphic dispatcher for the Proxy's apply trap
    // First constructor variant uses Reflect.construct, rest use factories
    // Fewer parameters first, so a call goes to the constructor with exactly its arguments before
    // one that would fill in a default; as declared, among those with as many.
    const dispatchBranches: Array<{ arity: number; code: string }> = []

    for (let i = 0; i < ctors.length; i++) {
      const ctor = ctors[i]
      const params = parsed[i]
      const checks: string[] = [arityCheck('a', params)]

      for (let k = 0; k < params.length; k++) {
        const p = params[k]
        if (p.defaultValue) {
          // as a function's variants are chosen: by the value a tosijs proxy wraps (#4693)
          const check = typeCheckForDefault(
            `${rt('__tv')}(a[${k}])`,
            p.defaultValue,
            declaredTypes
          )
          if (check !== 'true') checks.push(orDefaulted(`a[${k}]`, p, check))
        }
      }

      if (i === 0) {
        // First constructor — use Reflect.construct
        dispatchBranches.push({
          arity: params.length,
          code: `if (${checks.join(' && ')}) return Reflect.construct(t, a);`,
        })
      } else {
        // Factory function
        const args = params.map((_, k) => `a[${k}]`).join(', ')
        dispatchBranches.push({
          arity: params.length,
          code: `if (${checks.join(' && ')}) return ${className}$dispatch.c${
            ctor.index
          }(${args});`,
        })
      }
    }

    // The dispatcher, on ONE line after the class's closing brace, so it adds no line (#4564).
    // The trailing `;` ends the metadata statement the emitter appends after the function, in
    // case more code follows the class on its line.
    const branches = dispatchBranches
      .sort((a, b) => a.arity - b.arity)
      .map((b) => b.code)
    const dispatcher = ` function ${className}$dispatch(t, a) { ${branches.join(
      ' '
    )} return __tjs.typeError('${className}', 'no matching constructor', a) };`

    // Replace the class body and put the dispatcher after it
    result =
      result.slice(0, bodyStart) +
      cleanBody +
      dispatcher +
      result.slice(bodyEnd)
  }

  return { source: result, polyCtorClasses }
}

export function wrapClassDeclarations(
  source: string,
  polyCtorClasses: Set<string> = new Set()
): string {
  // Searched, and its braces counted, over the literal-masked view: a `class … {` shown in a doc
  // comment or a string is not one, and a `}` in a string, template or regex inside a method does not
  // end the class (#3608). All slices use the real source.
  const masked = maskLiterals(source)
  const header = /\bclass(?:\s+(?!extends\b)(\w+))?(\s+extends\s+\w+)?\s*\{/g

  /** The text from `from` to `to`, its class declarations wrapped, at any depth. */
  const wrapped = (from: number, to: number): string => {
    let result = ''
    let done = from
    for (;;) {
      header.lastIndex = done
      const match = header.exec(masked)
      if (!match || match.index >= to) break
      const open = match.index + match[0].length - 1
      const end = closingBrace(masked, open)
      if (end < 0) break
      const text = `${source.slice(match.index, open + 1)}${wrapped(
        open + 1,
        end - 1
      )}}`
      const exported = /\bexport\s+default\s+$/.exec(
        masked.slice(Math.max(done, match.index - 200), match.index)
      )
      const name = match[1] ?? (exported ? ANONYMOUS_DEFAULT_CLASS : undefined)
      // Only a declaration is wrapped. One used as a value (`const X = class Y {}`, `return class
      // extends Base {}`) binds nothing here, and `let Y = …` in its place did not parse.
      if (!name || !(exported || declares(masked, match.index))) {
        result += source.slice(done, match.index) + text
        done = end
        continue
      }
      // `export default let …` is no statement: the name is exported after it is bound (#5552)
      result += source.slice(
        done,
        exported ? match.index - exported[0].length : match.index
      )
      const call = polyCtorClasses.has(name)
        ? // Polymorphic constructor: the dispatcher picks one
          `apply(t, _, a) { return ${name}$dispatch(t, a) }, construct(t, a) { return ${name}$dispatch(t, a) }`
        : `apply(t, _, a) { return Reflect.construct(t, a) }`
      result +=
        `let ${name} = ${text}; ` +
        `${name} = new Proxy(${name}, { ${call} }); Object.defineProperty(${name}, '__tjs_callable', { value: ${name} });`
      if (exported) {
        // what JavaScript calls an anonymous default export
        if (!match[1])
          result += ` Object.defineProperty(${name}, 'name', { value: 'default' });`
        result += ` export { ${name} as default };`
      }
      done = end
    }
    return result + source.slice(done, to)
  }
  return wrapped(0, source.length)
}

/** The local binding an anonymous `export default class { … }` is given. */
const ANONYMOUS_DEFAULT_CLASS = '__tjs_default_class'

/** Just past the `}` that closes the `{` at `open`, or -1. */
function closingBrace(masked: string, open: number): number {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '{') depth++
    else if (masked[i] === '}' && --depth === 0) return i + 1
  }
  return -1
}

/**
 * Is the `class` at this place a statement, and not a value? By what stands before it: the start of the
 * text or of a block, the end of a statement, `export`, or a line that needs nothing more.
 */
function declares(masked: string, at: number): boolean {
  let i = at - 1
  while (i >= 0 && /\s/.test(masked[i])) i--
  if (i < 0 || ';{}'.includes(masked[i])) return true
  const word = /[\w$]+$/.exec(masked.slice(Math.max(0, i - 20), i + 1))?.[0]
  if (word === 'export') return true
  if (!masked.slice(i + 1, at).includes('\n')) return false
  // on a line of its own: it goes on from an operator, or a word that wants a value
  if (word) return !WANTS_A_VALUE.has(word)
  // the end of a call, a list, a string or a regex, or of `i++`
  return (
    /[)\]'"`/]/.test(masked[i]) ||
    /(\+\+|--)$/.test(masked.slice(0, i + 1).slice(-2))
  )
}
const WANTS_A_VALUE = new Set(
  'new typeof void delete await in of instanceof case throw extends default else do'.split(
    ' '
  )
)

/**
 * Validate that Date is not used (TjsDate mode)
 * Throws an error if Date constructor or static methods are found
 */
/**
 * Report EVERY occurrence of a banned construct, with a location, in one pass.
 *
 * The three unconditional rejections (`var`, `new Date`, `eval`) each threw on the first
 * hit with no file, line or column — so fixing a file with three violations took three
 * separate `tjs check` runs, each printing an identical positionless message, and the
 * order they appeared in was the order the VALIDATORS ran rather than the order they
 * appear in the source.
 *
 * `locAt` was sitting in this same file, and ~7 sibling diagnostics already threw
 * `SyntaxError` with a location the CLI renders with source context.
 *
 * Reports at the FIRST occurrence (so the caret lands somewhere useful) and lists the
 * remaining ones beneath it — a caret can only point at one place, but a fix list should
 * be complete.
 */
/**
 * Report a rejection at offsets the caller has ALREADY decided on.
 *
 * `rejectAll` re-matches with a second pattern, and when that pattern disagrees with the
 * caller's own filter the rejection silently no-ops. That is not hypothetical: the
 * `new X` checker filtered on `source[after] === '.'` and re-matched with `(?!\s*\.)`,
 * so one `new Shape\n  .Circle()` in a file made `rejectAll` match nothing and the rule
 * went quiet for every genuine violation after it.
 *
 * Deciding once and reporting the same offsets removes the disagreement by construction.
 */
/** How many extra locations to name before falling back to a count. */
const MAX_REPORTED_LOCATIONS = 20

function rejectAt(
  source: string,
  offsets: number[],
  message: string,
  code?: string
): void {
  if (!offsets.length) return

  // ONE forward pass over the source, not `locAt` per hit.
  //
  // `locAt` scans from offset 0, so reporting N violations was O(N × filesize): 3200 hits
  // in a 343KB file took 540ms to build a 44,498-character message it was about to throw.
  // The offsets arrive ascending, so a running cursor gets every line/column in one pass.
  const sorted = [...offsets].sort((a, b) => a - b)
  const locs: Array<{ line: number; column: number }> = []
  let line = 1
  let lineStart = 0
  let cursor = 0
  for (const at of sorted) {
    while (cursor < at && cursor < source.length) {
      if (source[cursor] === '\n') {
        line++
        lineStart = cursor + 1
      }
      cursor++
    }
    locs.push({ line, column: at - lineStart })
  }

  // CAPPED. Naming 3199 further locations is not a diagnostic, it is a denial of service
  // against the reader; the count is the part that carries information past the first few.
  const rest = locs.slice(1)
  const shown = rest.slice(0, MAX_REPORTED_LOCATIONS)
  const extra = rest.length
    ? `\n\nAlso at: ${shown
        .map((l) => `line ${l.line}:${l.column}`)
        .join(', ')}` +
      (rest.length > shown.length
        ? `, and ${rest.length - shown.length} more`
        : '') +
      ` (${locs.length} occurrences in total)`
    : ''
  const error = new SyntaxError(message + extra, locs[0])
  if (code) error.code = code
  throw error
}

/**
 * Reject every match of `pattern` on the MASKED view, reporting all of their locations.
 *
 * The masked view is what makes it safe: a construct mentioned inside a string or comment
 * is data, not code, and rejecting on the raw text is this repo's dominant defect class.
 *
 * Reporting is delegated to `rejectAt`, which is also what callers that have already
 * decided their own offsets should use — deciding once and reporting the same offsets is
 * what stops a filter and a reporter from disagreeing (see `validateNoNew`).
 */
function rejectAll(
  source: string,
  masked: string,
  pattern: RegExp,
  message: string,
  code?: string
): void {
  const re = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'
  )
  const hits: number[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) {
    hits.push(m.index)
    if (m.index === re.lastIndex) re.lastIndex++ // zero-width guard
  }
  if (!hits.length) return
  // ONE reporter. This block was a verbatim copy of `rejectAt`'s.
  rejectAt(source, hits, message, code)
}

/**
 * Warn on every remaining use of the `unsafe` marker.
 *
 * `unsafe` is being retired. It is the only escape in this language that does not say WHICH
 * rule it suspends — every other one is a named, greppable callable (`LegacyDate`,
 * `DangerousLegacyEquals`, `LegacyDefault`) — and it is what drags `/* @tjs-unsafe *\/` along
 * as a comment channel for smuggling the marker through files `tsc` must accept.
 *
 * Of the three things it gated, `new Date()` now has `LegacyDate(x)`; `var` and `eval` are
 * refused outright, which is the precedent strict mode and ESM set. They removed legacy
 * behaviour without a trapdoor — there is no `unstrict` block and no way back to `with` — and
 * a language that takes something away and then hands you a way back has not taken it away.
 *
 * A WARNING rather than an error, for now: this ships before the removal so existing uses
 * surface in the release that still accepts them, rather than breaking on the one that does
 * not. Publish, then deprecate, then remove.
 */
export function warnOnUnsafeMarker(
  source: string,
  warnings?: Diagnostic[]
): string {
  if (!warnings) return source
  // One per use, each at its own line: a suppression or an editor names a line, and a count
  // with no location gave neither anything to point at.
  for (const span of findUnsafeSpans(source)) {
    warnings.push({
      code: 'unsafe-deprecated',
      severity: 'warning',
      ...lineColumnAt(source, span[0]),
      message:
        '`unsafe` is deprecated and will be removed. ' +
        'For `new Date(x)` use `LegacyDate(x)`; for `new X(…)` on a class declared in this ' +
        'file, drop `new` (calling the class constructs it). `var` and `eval` are refused, ' +
        '`unsafe` or not: ' +
        'use `let`/`const`, and `Eval()` for sandboxed evaluation.',
    })
  }
  return source
}

/**
 * The boxed-primitive CONSTRUCTORS are refused in native TJS (#4012). `new String(x)` is almost
 * always a mistake for `String(x)`, and builds an object that is truthy even when it holds
 * `false`. The deliberate uses keep a spelling that says what it means, `Object(x)`, so there is
 * no `unsafe`-style escape: callers pass the RAW source. `==` and truthiness still unwrap boxed
 * values, which arrive from JavaScript libraries, converted code and `Object(x)`.
 */
export function validateNoBoxedConstructors(source: string): string {
  const scan = maskLiterals(source)
  for (const ctor of ['String', 'Number', 'Boolean'])
    rejectAll(
      source,
      scan,
      new RegExp(`\\bnew\\s+${ctor}\\b`),
      `\`new ${ctor}(x)\` is not allowed in TJS: it builds an object wrapper, which is ` +
        `truthy even when it holds false or 0. Use \`${ctor}(x)\` for the value, or ` +
        `\`Object(x)\` when you deliberately want the object.`,
      'boxed-constructor'
    )
  return source
}

export function validateNoDate(
  source: string,
  warnings?: Diagnostic[]
): string {
  // The footgun is the Date OBJECT — mutable, timezone-dependent, and the source of most
  // date bugs. The numeric statics are not: `Date.now()`, `Date.parse()` and `Date.UTC()`
  // return a plain number, so they compile WITHOUT A DIAGNOSTIC (#4237).
  //
  // They were briefly hard errors recommending `Timestamp.now()` back when that returned an
  // ISO STRING (advice that silently broke `Date.now() - start`), then warnings. The warnings
  // went too: each said the code was safe while counting against `--max-warnings`, so a
  // zero-warning gate failed on code the compiler had just approved, and none of the remedies
  // was worth taking. `Timestamp.now()` is `Date.now()` behind a 583KB import; "performance.now()
  // is better for elapsed time" is false for anything spanning a sleep, which a monotonic
  // clock may not count; `Timestamp.parse()` calls `Date.parse()`, so it parses non-ISO text
  // exactly as implementation-defined as the warning complained. Transpile warnings have no
  // non-counting severity, and inventing one in a patch was the wrong trade.
  //
  // Names the IMPORT, because `Timestamp` is not a global. Without it the remedy produced a
  // second error — `Timestamp is not defined` — which is the errors-as-curriculum principle
  // failing in the one place it matters most: the diagnostic IS the teaching moment, and
  // following it verbatim did not work. (It said `Timestamp.from(iso)` to parse, which is
  // NaN: `from` takes numbers.)
  const remedy =
    "  import { Timestamp } from 'tjs-lang'\n" +
    '  const t = Timestamp.now()          // wall-clock, epoch ms\n' +
    '  const t = Timestamp.parse(iso)     // parse\n\n' +
    'Or `performance.now()` for a monotonic counter, which may not advance while the ' +
    'device sleeps — no import needed.'
  // `globalThis.Date` (or `window.`/`self.`) is the same constructor by its full name.
  const global = '(?:(?:globalThis|window|self)\\s*\\.\\s*)?'
  const errors = [
    {
      pattern: new RegExp(`\\bnew\\s+${global}Date\\b`),
      message:
        '`new Date()` is not allowed in TJS — the Date object is mutable and ' +
        'timezone-dependent.\n\n' +
        remedy +
        ' To keep Date deliberately: `LegacyDate(x)` — named and greppable, ' +
        'like every other escape in this language.',
    },
  ]

  const scan = maskLiterals(source)
  for (const { pattern, message } of errors) {
    rejectAll(source, scan, pattern, message, 'date-object')
  }

  // `Date(…)` CALLED (#4584). It was the one raw spelling that got through, and the worst one:
  // without `new`, Date ignores its arguments and returns the current time as a string, so
  // `Date(0)` is not the epoch. Not a member call (`o.Date(…)`), not `LegacyDate(…)`, not
  // `new Date(…)` (the rule above) and not a declaration (`function Date(`). An ALIAS
  // (`const D = Date; D(0)`) is not caught: that needs value flow, and DOCS-TJS says so.
  //
  // A WARNING, not a refusal, because of PRINCIPLES.md's second hard invariant: every legal
  // AJS source is legal TJS. In AJS `Date(x)` is the date factory, so refusing it here would
  // make AJS-legal source TJS-illegal. A counted warning still fails `--max-warnings 0`.
  //
  // The `new`/`function` exclusion is checked here rather than in a lookbehind: `\s+` inside a
  // lookbehind rescans a whitespace run from every position in it.
  if (warnings) {
    // One per call, each at its own line and column (it was one message naming every line,
    // which a suppression or an editor could not point at).
    for (const at of dateCallStarts(scan)) {
      warnings.push({
        code: 'date-call',
        severity: 'warning',
        ...lineColumnAt(source, at),
        message:
          '`Date(…)` called without `new` ignores its ' +
          'arguments and returns the current time as a string, so `Date(0)` is not the ' +
          'epoch. (In AJS, `Date(x)` is the date factory; in a .tjs file it is ' +
          'JavaScript’s Date.)',
        remedy:
          remedy +
          ' For a real Date object: `LegacyDate(x)`. For the string `Date()` returns: ' +
          '`LegacyDate().toString()`.',
      })
    }
  }

  return source
}

/**
 * Put the scan-based warnings' columns back on the user's text (#4585).
 *
 * `validateNoDate`, `validateNoEval` and `warnOnUnsafeMarker` scan source that earlier passes
 * have rewritten. Those passes keep LINES (#4564) but not columns: `f(a: 0, b: '')` is longer
 * once its parameters are rewritten, so a `Date(…)` after it was reported several columns
 * late. Each warning is matched, in order, to the same construct on the same line of the
 * user's source, found by the same pattern on the literal-masked text.
 */
export function relocateScanColumns(
  diagnostics: Diagnostic[],
  userSource: string
): void {
  if (!diagnostics.length) return
  const masked = maskLiterals(userSource)
  const starts: Record<string, number[]> = {
    'date-call': dateCallStarts(masked),
    'new-function': [...masked.matchAll(/\bnew\s+Function\s*\(/g)].map(
      (m) => m.index!
    ),
    'unsafe-deprecated': findUnsafeSpans(userSource).map(([a]) => a),
  }
  const located = new Map<string, Array<{ line: number; column: number }>>()
  for (const [code, list] of Object.entries(starts))
    located.set(
      code,
      list.map((at) => lineColumnAt(userSource, at))
    )
  const used = new Set<string>()
  for (const d of diagnostics) {
    const candidates = located.get(d.code)
    if (!candidates || d.line === undefined) continue
    const i = candidates.findIndex(
      (c, k) => c.line === d.line && !used.has(`${d.code}:${k}`)
    )
    if (i < 0) continue
    used.add(`${d.code}:${i}`)
    d.column = candidates[i].column
  }
}

/** Offsets of `Date(…)` CALLS (not `new Date`, not `function Date`) in literal-masked source. */
function dateCallStarts(scan: string): number[] {
  // `globalThis.Date` (or `window.`/`self.`) is the same constructor by its full name.
  const global = '(?:(?:globalThis|window|self)\\s*\\.\\s*)?'
  const out: number[] = []
  for (const m of scan.matchAll(
    new RegExp(`(?<![\\w$.])${global}Date\\s*\\(`, 'g')
  )) {
    let k = m.index! - 1
    while (k >= 0 && /\s/.test(scan[k])) k--
    if (
      /(?:^|[^\w$])(?:new|function)$/.test(
        scan.slice(Math.max(0, k - 8), k + 1)
      )
    )
      continue
    out.push(m.index!)
  }
  return out
}

/**
 * Validate that eval and Function constructor are not used (TjsNoeval mode)
 * Note: Eval and SafeFunction from TJS runtime are allowed
 */
/**
 * Transform const! declarations to const and validate immutability
 *
 * const! declares compile-time immutable bindings. The object itself
 * is not frozen at runtime (performance trap), but the transpiler
 * rejects any code that attempts to mutate the binding's properties.
 *
 *   const! config = { debug: false, port: 8080 }
 *   config.debug = true  // ERROR: Cannot mutate immutable binding 'config'
 *   console.log(config.port)  // OK: reads are fine
 *
 * Emits as plain `const` — semantics are enforced at transpile time.
 * When runtimes support records/tuples, const! can emit those instead.
 */
export function transformConstBang(source: string): string {
  // Find all const! declarations and collect binding names
  const immutableNames = new Set<string>()

  // Match: const! name = ... or const! { a, b } = ... or const! [a, b] = ...
  const masked = maskLiterals(source)
  const constBangRe = /\bconst!\s+(\w+)\b/g
  const collections = new Set<string>()
  let m
  while ((m = constBangRe.exec(masked)) !== null) {
    immutableNames.add(m[1])
    if (
      /^\s*=\s*(?:new\s+)?(?:Weak)?(?:Map|Set)\s*\(/.test(
        masked.slice(m.index + m[0].length)
      )
    )
      collections.add(m[1])

    // `const! x = 1` is REDUNDANT, and worse than redundant: `!` says this binding needs
    // protection the plain form does not give, which implies the value is mutable. A
    // primitive is not. `const x = 1` already provides everything `const!` could.
    //
    // What `const!` actually buys is members that stay as they are: `const c = { a: 1 }` happily
    // allows `c.a = 2`, and `const!` rejects it at compile time. On a primitive there is
    // nothing to deepen, so the marker states a distinction the language does not make.
    //
    // Rejected rather than warned, on the same ground as `new` on a local class: a form
    // whose two spellings are provably identical is decoration with the look of
    // significance, and this project keeps choosing to delete those. (One line to soften
    // to a warning if that proves too strict in practice.)
    //
    // Scanned on the MASKED view and sliced from the original, so `'const! x = 1'` inside
    // a string is not a declaration.
    const after = source.slice(m.index + m[0].length)
    const init = after.match(
      /^\s*=\s*(-?\+?\d[\d_]*(?:\.\d+)?|'[^']*'|"[^"]*"|true|false|null|undefined)\s*(?:[;\n]|$)/
    )
    if (init) {
      throw new SyntaxError(
        `\`const! ${m[1]} = ${init[1]}\` is redundant — \`${init[1]}\` is a primitive, ` +
          `and a primitive cannot be mutated.\n\n` +
          `  const ${m[1]} = ${init[1]}\n\n` +
          `\`const!\` also refuses changes to the members of an object or an array: ` +
          `\`const c = { a: 1 }\` allows \`c.a = 2\`, and \`const! c = { a: 1 }\` rejects it. ` +
          `(What is nested deeper, such as \`c.a.b\`, it doesn't watch.)`,
        locAt(source, m.index)
      )
    }
  }

  if (immutableNames.size === 0) return source

  // Rewrite `const!` POSITIONALLY, at offsets found on the masked view.
  //
  // This was `source.replace(/\bconst!\s+/g, 'const ')` — a raw regex over unmasked
  // source, so it edited the CONTENTS of string literals. A file with any real `const!`
  // in it turned `const doc = 'write const! x = {} to declare one'` into
  // `'write const x = {} to declare one'`, silently rewriting the user's data. It only
  // hid because of the early return above: with no real declaration the function bails
  // before reaching the replace, so the single-string test case looks clean.
  //
  // Scanned separately from the name loop, because that one requires `(\w+)` and so does
  // not see `const! { a, b } = …`, which still has to be rewritten to be legal JS.
  //
  // Only the `!` is dropped; the whitespace after it is left exactly as written. The old
  // form matched `const!\s+` and emitted `const `, which COLLAPSED that whitespace — so
  // `const!\n  x` lost a newline and every line number after it shifted. Splicing back to
  // front keeps the earlier offsets valid as we go.
  const bangRe = /\bconst!(?=\s)/g
  const at: number[] = []
  let b
  while ((b = bangRe.exec(masked)) !== null) at.push(b.index)
  for (let i = at.length - 1; i >= 0; i--) {
    source = source.slice(0, at[i]) + 'const' + source.slice(at[i] + 6)
  }

  // Strip comments before checking mutations (avoid false positives
  // from code examples in TDoc comments)
  // Shared scanner, not a raw regex: a `//` inside a template literal is not a comment,
  // and a mutation-shaped string is not a mutation. Both are handled by masking.
  const stripped = maskLiterals(source)

  // Check for mutations to immutable bindings
  for (const name of immutableNames) {
    // Property assignment: name.prop = ..., name[key] = ...
    const assignRe = new RegExp(
      `\\b${name}\\s*(?:\\.[\\w]+|\\[[^\\]]+\\])\\s*(?:=(?!=)|\\+\\+|--|\\+=|-=|\\*{1,2}=|\\/=|%=|&&=|\\|\\|=|\\?\\?=|<<=|>>=|>>>=|\\^=|&=|\\|=)`,
      'g'
    )
    if (assignRe.test(stripped)) {
      throw new Error(
        `Cannot mutate immutable binding '${name}'. ` +
          `const! bindings are read-only at compile time.`
      )
    }

    // Prefix increment/decrement: ++name.prop, --name.prop
    const prefixRe = new RegExp(
      `(?:\\+\\+|--)\\s*${name}\\s*(?:\\.[\\w]+|\\[[^\\]]+\\])`,
      'g'
    )
    if (prefixRe.test(stripped)) {
      throw new Error(
        `Cannot mutate immutable binding '${name}'. ` +
          `const! bindings are read-only at compile time.`
      )
    }

    // delete name.prop
    const deleteRe = new RegExp(
      `\\bdelete\\s+${name}\\s*(?:\\.[\\w]+|\\[[^\\]]+\\])`,
      'g'
    )
    if (deleteRe.test(stripped)) {
      throw new Error(
        `Cannot mutate immutable binding '${name}'. ` +
          `const! bindings are read-only at compile time.`
      )
    }

    // Object.assign(name, ...) and the others that write to what they are given first
    const writerRe = new RegExp(
      `\\b(?:Object\\s*\\.\\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\\s*\\.\\s*(?:set|defineProperty|deleteProperty|setPrototypeOf))\\s*\\(\\s*${name}\\s*[,)]`
    )
    if (writerRe.test(stripped)) {
      throw new Error(
        `Cannot mutate immutable binding '${name}'. ` +
          `const! bindings are read-only at compile time.`
      )
    }

    // push/pop/splice/shift/unshift/sort/reverse/fill on the binding; a Map's and a Set's own only
    // on one, because any object may have a method called `delete` that changes nothing
    const mutatingMethods =
      'push|pop|splice|shift|unshift|sort|reverse|fill|copyWithin|set'
    const methodRe = new RegExp(
      `\\b${name}\\s*\\.\\s*(?:${mutatingMethods}${
        collections.has(name) ? '|add|delete|clear' : ''
      })\\s*\\(`,
      'g'
    )
    if (methodRe.test(stripped)) {
      throw new Error(
        `Cannot call mutating method on immutable binding '${name}'. ` +
          `const! bindings are read-only at compile time.`
      )
    }
  }

  return source
}

export function validateNoVar(source: string): string {
  // Match var declarations at statement level. The "not inside strings/comments" part
  // used to be a claim in this comment rather than a property of the code: `var` inside a
  // template — as in `src/css/*`, which GENERATES TJS source — was rejected as a real
  // declaration. The mask makes the claim true.
  // Catches: var x, var x = ..., var {x} = ..., var [x] = ...
  const varPattern = /(?<![a-zA-Z_$])\bvar\s+/
  rejectAll(
    source,
    maskLiterals(source),
    varPattern,
    '`var` is not allowed in TJS — use `const` or `let`.\n\n' +
      'There is no escape for this one, deliberately. `let` and `const` cover every\n' +
      'legitimate use; what they do not cover is function-scoped HOISTING, which is the\n' +
      'footgun `var` is banned for. Strict mode and ESM set the precedent: where they\n' +
      'removed a legacy behaviour they removed it outright — there is no `unstrict` block\n' +
      'and no way back to `with`. A language that takes something away and then hands you\n' +
      'a trapdoor has not taken it away.',
    'var'
  )
  return source
}

/**
 * `new X()` on a class declared in this file is an error in TJS: call it instead. (The
 * deprecated `unsafe new X()` still passes, with the deprecation warning.)
 *
 * It used to be a LINT for user classes while `new Date()` was a hard error — a rule for
 * built-ins and a suggestion for your own code, which is not a rule. And on a user class
 * it was a no-op with the look of significance: `P(1)` and `new P(2)` produce identical
 * objects, same constructor, because a TJS class is CALLED. So `new` was ceremony that
 * carried no information, compiled fine, and would eventually land in a codebase and
 * harden into something we could not remove.
 *
 * Abolishing it costs nothing (the call form already works everywhere), retires the
 * `no-explicit-new` lint in favour of the compiler.
 *
 * SCOPED TO CLASSES DECLARED IN THIS FILE, and that limit was found by building the
 * general rule and watching the corpus reject it. `new` is decoration only where TJS
 * made the class callable; for a built-in it is MANDATORY — `new Float32Array(1024)`
 * throws without it, as do Map, Set, Promise, RegExp and every typed array. Banning
 * `new` outright broke eight shipped examples within a minute of landing.
 *
 * So the rule matches the case it was argued for and no other: a name declared `class X`
 * in this source, where `X(1)` and `new X(1)` provably return the same object.
 *
 * `new Date()` keeps its own message: the remedy there is Timestamp, not "drop the
 * keyword", and a generic diagnostic would send people to the wrong fix.
 */
export function validateNoNew(source: string): string {
  const masked = maskLiterals(source)
  // ONE definition of "declared class", shared with the converter's rewriter. They were
  // two regexes that disagreed about the paren-less form, so `tjs convert` emitted
  // `const p = new Point;` and `tjs check` then rejected it — see `declared-classes.ts`.
  const declared = declaredClassNames(source, masked)
  if (declared.length === 0) return source

  // ONE pattern, and the SAME member-access exemption the rewriter applies.
  //
  // This built its own `new RegExp` per class and checked each separately, which is where
  // it diverged from `dropRedundantNew` in two ways that compounded:
  //
  //   - **It disagreed with the converter.** `\b` after the name is satisfied by a `.`, so
  //     `new Shape.Circle(2)` matched as `new Shape`. `tjs convert` emits that line
  //     verbatim — correctly, since the rewriter exempts member access — and `tjs check`
  //     then rejected it, naming the WRONG class and offering a remedy that is
  //     runtime-fatal if followed (`Shape.Circle(…)` is fine; `Shape(…)` is not what the
  //     author wrote). Converter-and-checker disagreement is exactly what
  //     `declared-classes.ts` was created to end; this shared its name list but not its
  //     match.
  //   - **It was quadratic.** One regex per class over the whole source: 747ms against 6ms
  //     for 160 classes, ~125×, on a path the browser playground runs.
  const re = newExpressionPattern(declared)
  const hits: Array<{ at: number; name: string }> = []
  for (const m of masked.matchAll(re)) {
    const after = m.index! + m[0].length
    // ONE predicate, shared with the rewriter — see `constructsDeclaredClass`. Deciding
    // here and reporting these same offsets is what stops the two from disagreeing.
    if (!constructsDeclaredClass(masked, after, !!m[2])) continue
    hits.push({ at: m.index!, name: m[1] })
  }
  if (!hits.length) return source

  // EVERY hit, not just the first. Reporting `hits[0]` alone meant a file's second and
  // later violations were invisible until the first was fixed — and combined with the
  // re-match disagreement above, a single exempt `new X\n  .Y()` silenced the rule
  // outright for the whole file.
  const name = hits[0].name
  rejectAt(
    source,
    hits.map((h) => h.at),
    // Quote the CALL form as the fix, not as the source: the diagnostic used to say
    // "`new Point()` is not allowed" for source that reads `new Point`, which sends the
    // reader looking for a call site that is not there.
    `\`new ${name}\` is not allowed in TJS — a class is CALLED, so \`${name}(…)\` does exactly what \`new ${name}(…)\` does and returns the same object. Drop the keyword.`,
    'new-local-class'
  )
  return source
}

export function validateNoEval(
  source: string,
  warnings?: Diagnostic[]
): string {
  // Match eval() calls - but not Eval() (capital E)
  // Use negative lookbehind to avoid matching inside words
  const evalPattern = /(?<![A-Za-z_$])\beval\s*\(/
  const scan = maskLiterals(source)
  rejectAll(
    source,
    scan,
    evalPattern,
    '`eval()` is not allowed in TJS. Use `Eval()` from the TJS runtime for sandboxed\n' +
      'evaluation — fuel-metered, capability-injected, and unable to reach this scope.\n\n' +
      'There is no escape for this one, deliberately, and it could not be given one:\n' +
      "direct `eval` is a syntactic form that sees the CALLER's scope, so any named\n" +
      "wrapper would silently be a different operation. Reaching the caller's scope is\n" +
      'precisely the part that is dangerous.',
    'eval'
  )
  // Match new Function() - but not SafeFunction or other *Function names
  // `new Function` is NOT abolished — it is simply unsafe, and there is no meaning-
  // preserving rewrite (SafeFunction is sandboxed; swapping it changes what the code can
  // do). So it is flagged, not replaced: comment the risk and let the author decide.
  // `eval()` above stays an error — see the TODO note on whether the two should agree.
  const functionPattern = /\bnew\s+Function\s*\(/g
  if (warnings)
    for (const m of scan.matchAll(functionPattern))
      warnings.push({
        code: 'new-function',
        severity: 'warning',
        ...lineColumnAt(source, m.index!),
        message:
          'new Function() is unsafe: it evaluates arbitrary source with full ambient authority. ' +
          'SafeFunction() from the TJS runtime is sandboxed, but it is NOT a drop-in — it ' +
          'cannot reach globals — so this is flagged rather than rewritten.',
      })

  return source
}

/**
 * Transform bang access (!.) to __tjs.bang() calls.
 *
 * x!.foo       → __tjs.bang(x,'foo')
 * x.y!.foo     → __tjs.bang(x.y,'foo')
 * fn()!.foo    → __tjs.bang(fn(),'foo')
 * arr[0]!.foo  → __tjs.bang(arr[0],'foo')
 * x!.foo!.bar  → __tjs.bang(__tjs.bang(x,'foo'),'bar')
 *
 * If the source is null/undefined, returns MonadicError.
 * If the source is a MonadicError, propagates it.
 * Otherwise, performs a bare property access (throws as usual).
 */
/**
 * What follows the name in `x!.get()` and `x!.get?.()`. Sticky: matched where the name ends. On
 * the same line, because in TJS a line that begins with `(` is a statement of its own.
 */
const BANG_CALL = /[ \t]*(?:\?\.[ \t]*)?\(/y

export function transformBangAccess(source: string): string {
  // Quick bail — no !. in source at all
  if (!source.includes('!.')) return source

  let result = ''
  let i = 0

  // State tracking for strings/comments
  type State =
    | 'normal'
    | 'string-single'
    | 'string-double'
    | 'string-template'
    | 'line-comment'
    | 'block-comment'
  let state: State = 'normal'
  /**
   * One frame per template literal we are currently inside, innermost last, each holding
   * the brace depth reached within its ACTIVE `${ … }` substitution.
   *
   * A bare depth counter is not enough, and the bug it produced is worth recording. Entering
   * `${` switched the scanner to 'normal' and **nothing ever switched it back**, so from the
   * first substitution onward the rest of that template was scanned as code — and its
   * CLOSING backtick was then read as an OPENING one. Every literal after that point in the
   * file carried inverted parity. In `eval-no-transpile-execution.test.ts` that turned
   * `'function f(o) { return o!.a }'` — a bang quoted as test DATA — into
   * `'function f(o) { return __tjs.bang(o,'a') }'`, injecting bare quotes into a
   * single-quoted string and failing the parse ~75 lines from the desync that caused it.
   */
  const templates: Array<{ braces: number }> = []

  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]

    // State transitions
    if (state === 'normal') {
      if (ch === '/' && next === '/') {
        state = 'line-comment'
        result += ch
        i++
        continue
      }
      if (ch === '/' && next === '*') {
        state = 'block-comment'
        result += ch
        i++
        continue
      }
      if (ch === "'") {
        state = 'string-single'
        result += ch
        i++
        continue
      }
      if (ch === '"') {
        state = 'string-double'
        result += ch
        i++
        continue
      }
      if (ch === '`') {
        state = 'string-template'
        templates.push({ braces: 0 })
        result += ch
        i++
        continue
      }

      // A regex literal is not code either, and `/['"`]/` would otherwise open a phantom
      // string that swallows the rest of the file. Checked AFTER `//` and `/*` above,
      // because those are always comments in JavaScript.
      if (ch === '/' && isRegexStart(result)) {
        const close = findRegexEnd(source, i)
        if (close !== -1) {
          result += source.slice(i, close + 1)
          i = close + 1
          continue
        }
      }

      // Inside a `${ … }` substitution the matching `}` ends it and returns us to the
      // template body. Depth is tracked per template, so a nested template's substitutions
      // resolve against their own frame rather than a shared counter.
      if (templates.length > 0) {
        const top = templates[templates.length - 1]!
        if (ch === '{') top.braces++
        else if (ch === '}') {
          if (top.braces === 0) {
            state = 'string-template'
            result += ch
            i++
            continue
          }
          top.braces--
        }
      }

      // Detect bang access: ! followed by . followed by a word char (not digit)
      if (
        ch === '!' &&
        next === '.' &&
        i + 2 < source.length &&
        /[a-zA-Z_$]/.test(source[i + 2])
      ) {
        // Scan backward in `result` to find the expression start
        const exprEnd = result.length
        const exprStart = findExprStartBackward(result)

        if (exprStart < exprEnd) {
          const expr = result.slice(exprStart)
          result = result.slice(0, exprStart)

          // Scan forward to capture the property name after !.
          let j = i + 2
          while (j < source.length && /[\w$]/.test(source[j])) j++
          const prop = source.slice(i + 2, j)

          // `x!.get()` is a CALL, and a method called on its own has no `this`: the third
          // argument asks for one that has (#3992).
          BANG_CALL.lastIndex = j
          const call = BANG_CALL.test(source) ? ',1' : ''
          result += `__tjs.bang(${expr},'${prop}'${call})`
          i = j
          continue
        }
      }

      result += ch
      i++
    } else if (state === 'line-comment') {
      result += ch
      if (ch === '\n') state = 'normal'
      i++
    } else if (state === 'block-comment') {
      result += ch
      if (ch === '*' && next === '/') {
        result += next
        state = 'normal'
        i += 2
      } else {
        i++
      }
    } else if (state === 'string-single') {
      result += ch
      if (ch === '\\') {
        result += next || ''
        i += 2
      } else if (ch === "'") {
        state = 'normal'
        i++
      } else {
        i++
      }
    } else if (state === 'string-double') {
      result += ch
      if (ch === '\\') {
        result += next || ''
        i += 2
      } else if (ch === '"') {
        state = 'normal'
        i++
      } else {
        i++
      }
    } else if (state === 'string-template') {
      result += ch
      if (ch === '\\') {
        result += next || ''
        i += 2
      } else if (ch === '`') {
        templates.pop()
        // Closing a template always lands in code — either at the top level, or back inside
        // the `${ … }` of an enclosing template, which is code too.
        state = 'normal'
        i++
      } else if (ch === '$' && next === '{') {
        result += next
        i += 2
        if (templates.length > 0) templates[templates.length - 1]!.braces = 0
        state = 'normal'
      } else {
        i++
      }
    } else {
      result += ch
      i++
    }
  }

  return result
}

/**
 * Scan backward through `text` to find the start of the expression
 * that ends at the last character of `text`.
 *
 * Handles: identifiers, member chains (. and ?.), function calls (),
 * computed access [], and nested combinations.
 */
function findExprStartBackward(text: string): number {
  let pos = text.length - 1

  // Skip trailing whitespace
  while (pos >= 0 && /\s/.test(text[pos])) pos--
  if (pos < 0) return text.length

  // Walk backward consuming expression parts
  while (pos >= 0) {
    const ch = text[pos]

    if (/[\w$]/.test(ch)) {
      // Identifier — consume word chars
      while (pos >= 0 && /[\w$]/.test(text[pos])) pos--
      // Check if preceded by . or ?. (member chain continues)
      if (pos >= 0 && text[pos] === '.') {
        if (pos >= 1 && text[pos - 1] === '?') {
          pos -= 2
        } else {
          pos--
        }
        continue
      }
      return pos + 1
    } else if (ch === ')') {
      pos = findMatchingOpen(text, pos, '(', ')')
      if (pos < 0) return 0
      pos--
      // what is called or indexed: a name, or another pair (`f()()`, `grid[0][1]`, `f()[0]`)
      if (pos >= 0 && /[\w$)\]]/.test(text[pos])) continue
      if (pos >= 0 && text[pos] === '.') {
        if (pos >= 1 && text[pos - 1] === '?') pos -= 2
        else pos--
        continue
      }
      return pos + 1
    } else if (ch === ']') {
      pos = findMatchingOpen(text, pos, '[', ']')
      if (pos < 0) return 0
      pos--
      // what is called or indexed: a name, or another pair (`f()()`, `grid[0][1]`, `f()[0]`)
      if (pos >= 0 && /[\w$)\]]/.test(text[pos])) continue
      if (pos >= 0 && text[pos] === '.') {
        if (pos >= 1 && text[pos - 1] === '?') pos -= 2
        else pos--
        continue
      }
      return pos + 1
    } else {
      return pos + 1
    }
  }

  return 0
}

/** Find the matching opening bracket/paren scanning backward from `pos`. */
function findMatchingOpen(
  text: string,
  pos: number,
  open: string,
  close: string
): number {
  let depth = 1
  pos--
  while (pos >= 0 && depth > 0) {
    if (text[pos] === close) depth++
    else if (text[pos] === open) depth--
    if (depth > 0) pos--
  }
  return pos
}

/**
 * Transform `let x: <example>` and `let x: <example> = value` declarations.
 *
 * Strips the `: <example>` annotation so Acorn can parse, and records the
 * variable name + example text so the linter and (later) type inference can
 * use the annotation. Acorn rejects the colon since it is not valid JS.
 *
 *   let x: ''           → let x         (annotation: x → '')
 *   let x: 0 = 5        → let x = 5     (annotation: x → 0)
 *   let result: { ok: false } = ...     (annotation: result → { ok: false })
 *
 * Only `let` is processed. `const` always has an initializer, so the type
 * is always inferable. `var` is rejected by TjsNoVar mode.
 */
export function transformLetTypeAnnotations(source: string): {
  source: string
  annotations: Map<string, string>
} {
  const annotations = new Map<string, string>()
  if (!source.includes('let ')) return { source, annotations }

  type Replacement = { start: number; end: number; replacement: string }
  const replacements: Replacement[] = []

  let i = 0
  let state: TokenizerState = 'normal'
  const templateStack: number[] = []

  while (i < source.length) {
    const char = source[i]
    const nextChar = source[i + 1]

    switch (state) {
      case 'single-string':
        if (char === '\\' && i + 1 < source.length) {
          i += 2
          continue
        }
        if (char === "'") state = 'normal'
        i++
        continue
      case 'double-string':
        if (char === '\\' && i + 1 < source.length) {
          i += 2
          continue
        }
        if (char === '"') state = 'normal'
        i++
        continue
      case 'template-string':
        if (char === '\\' && i + 1 < source.length) {
          i += 2
          continue
        }
        if (char === '$' && nextChar === '{') {
          i += 2
          templateStack.push(1)
          state = 'normal'
          continue
        }
        if (char === '`') state = 'normal'
        i++
        continue
      case 'line-comment':
        if (char === '\n') state = 'normal'
        i++
        continue
      case 'block-comment':
        if (char === '*' && nextChar === '/') {
          i += 2
          state = 'normal'
          continue
        }
        i++
        continue
      case 'regex':
        if (char === '\\' && i + 1 < source.length) {
          i += 2
          continue
        }
        if (char === '[') {
          i++
          while (i < source.length && source[i] !== ']') {
            if (source[i] === '\\' && i + 1 < source.length) i += 2
            else i++
          }
          if (i < source.length) i++
          continue
        }
        if (char === '/') {
          i++
          while (i < source.length && /[gimsuy]/.test(source[i])) i++
          state = 'normal'
          continue
        }
        i++
        continue
      case 'normal':
        if (templateStack.length > 0) {
          if (char === '{') {
            templateStack[templateStack.length - 1]++
          } else if (char === '}') {
            templateStack[templateStack.length - 1]--
            if (templateStack[templateStack.length - 1] === 0) {
              templateStack.pop()
              i++
              state = 'template-string'
              continue
            }
          }
        }
        if (char === "'") {
          i++
          state = 'single-string'
          continue
        }
        if (char === '"') {
          i++
          state = 'double-string'
          continue
        }
        if (char === '`') {
          i++
          state = 'template-string'
          continue
        }
        if (char === '/' && nextChar === '/') {
          i += 2
          state = 'line-comment'
          continue
        }
        if (char === '/' && nextChar === '*') {
          i += 2
          state = 'block-comment'
          continue
        }
        if (char === '/' && isRegexStart(source.slice(0, i))) {
          i++
          state = 'regex'
          continue
        }

        // Detect `let <ident> :` at top-level normal state
        if (
          char === 'l' &&
          source.slice(i, i + 4) === 'let ' &&
          (i === 0 || !/[\w$]/.test(source[i - 1]))
        ) {
          // Skip past `let` and whitespace
          let j = i + 4
          while (j < source.length && /\s/.test(source[j])) j++
          // Match identifier
          if (j < source.length && /[a-zA-Z_$]/.test(source[j])) {
            const nameStart = j
            while (j < source.length && /[\w$]/.test(source[j])) j++
            const nameEnd = j
            const varName = source.slice(nameStart, nameEnd)
            // Skip whitespace; require a `:` (not `::` or part of `?:`)
            let k = j
            while (k < source.length && /\s/.test(source[k])) k++
            if (
              k < source.length &&
              source[k] === ':' &&
              source[k + 1] !== ':'
            ) {
              const colonPos = k
              // Skip whitespace after colon
              let exStart = colonPos + 1
              while (exStart < source.length && /[ \t]/.test(source[exStart])) {
                exStart++
              }
              // Scan example expression until `=`, `,`, `;`, or newline at depth 0
              const exEnd = scanExampleEnd(source, exStart)
              if (exEnd > exStart) {
                const example = source.slice(exStart, exEnd).trim()
                annotations.set(varName, example)
                // Blanked, not deleted: an example over several lines
                // (`let x: {\n  a: 0\n} = …`) took its lines with it, and every line
                // below moved up (#4564). `let x\n = …` is still one declaration.
                replacements.push({
                  start: nameEnd,
                  end: exEnd,
                  replacement: blankKeepingNewlines(
                    source.slice(nameEnd, exEnd)
                  ),
                })
                i = exEnd
                continue
              }
            }
          }
        }
        break
    }
    i++
  }

  if (replacements.length === 0) return { source, annotations }

  // Apply right-to-left to preserve positions
  let result = source
  for (let k = replacements.length - 1; k >= 0; k--) {
    const r = replacements[k]
    result = result.slice(0, r.start) + r.replacement + result.slice(r.end)
  }
  return { source: result, annotations }
}

/**
 * The colon example written after a `let` name in the USER's source, or `undefined` when
 * the name is not followed by one. `at` is the offset just past the name.
 *
 * `transformLetTypeAnnotations` returns its annotations keyed by NAME, which is all the
 * transform needs but cannot tell two lets with one name apart: a `let t: 0` in one function
 * made an unannotated `let t = null` in another count as typed (#4233). The linter asks per
 * declaration with this, reading exactly the text the transform would have read.
 */
export function letExampleAt(source: string, at: number): string | undefined {
  let k = at
  while (k < source.length && /\s/.test(source[k])) k++
  if (source[k] !== ':' || source[k + 1] === ':') return undefined
  let exStart = k + 1
  while (exStart < source.length && /[ \t]/.test(source[exStart])) exStart++
  const exEnd = scanExampleEnd(source, exStart)
  return exEnd > exStart ? source.slice(exStart, exEnd).trim() : undefined
}

/**
 * Scan forward from `start` and return the position where the example
 * expression ends. Stops at `=`, `,`, `;`, or a newline when paren/brace/
 * bracket depth is 0. Skips through nested brackets, strings, and templates.
 *
 * Scans the MASKED view (offsets are preserved, so the caller slices the original). The scan
 * below knows quotes and templates but not regex literals or comments, so on raw text
 * `let r: /'/ = /a/` opened a string at the regex's quote, and the "example" ran to the end
 * of the file — which the transform then blanked, silently deleting every line below it.
 * `/,/` ended the example at the comma inside the regex instead.
 */
function scanExampleEnd(raw: string, start: number): number {
  const source = maskLiterals(raw)
  let i = start
  let parens = 0
  let braces = 0
  let brackets = 0
  let state: 'normal' | 'sq' | 'dq' | 'tpl' = 'normal'
  const templateStack: number[] = []
  while (i < source.length) {
    const c = source[i]
    if (state === 'sq') {
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === "'") state = 'normal'
      i++
      continue
    }
    if (state === 'dq') {
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '"') state = 'normal'
      i++
      continue
    }
    if (state === 'tpl') {
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '$' && source[i + 1] === '{') {
        templateStack.push(1)
        state = 'normal'
        i += 2
        continue
      }
      if (c === '`') state = 'normal'
      i++
      continue
    }
    // normal
    if (templateStack.length > 0) {
      if (c === '{') templateStack[templateStack.length - 1]++
      else if (c === '}') {
        templateStack[templateStack.length - 1]--
        if (templateStack[templateStack.length - 1] === 0) {
          templateStack.pop()
          state = 'tpl'
          i++
          continue
        }
      }
    }
    if (c === "'") {
      state = 'sq'
      i++
      continue
    }
    if (c === '"') {
      state = 'dq'
      i++
      continue
    }
    if (c === '`') {
      state = 'tpl'
      i++
      continue
    }
    if (c === '(') parens++
    else if (c === ')') parens--
    else if (c === '{') braces++
    else if (c === '}') braces--
    else if (c === '[') brackets++
    else if (c === ']') brackets--
    if (parens === 0 && braces === 0 && brackets === 0) {
      if (c === '=' || c === ',' || c === ';' || c === '\n') return i
    }
    i++
  }
  return i
}
