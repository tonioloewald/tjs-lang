/**
 * The namespace emitted code uses to reach its own inline runtime.
 *
 * ## Why this exists
 *
 * The preamble used to declare its helpers at module scope under their plain names —
 * `function Eq(a,b){…}`, `function Type(d,p,e){…}` — and generated code called them bare.
 * Those are ordinary JavaScript identifiers in the user's own module scope, so a file that
 * did either of
 *
 *     import { Eq } from 'tjs-lang/runtime'
 *     function Type(...) { … }
 *
 * and also used `==` (or declared a `Type`) got two top-level bindings of one name. Node
 * refuses to load such a module at all:
 *
 *     SyntaxError: Identifier 'Eq' has already been declared
 *
 * — a failure BEFORE any code runs, which is why the dogfood behaviour gate scored ten
 * affected suites as only six failures: most of their tests never ran to be counted. Filed
 * as #39, which names five of these; the gate found thirteen.
 *
 * ## Why the rename has to happen at generation time
 *
 * Once the preamble and the user's code are concatenated, a compiler-generated `Eq(` and a
 * user's own `Eq(` are the same five characters. There is no pass that can separate them
 * afterwards — not by masking literals, not by parsing, because both are genuine call
 * expressions in the same scope. The only moment the distinction exists is the moment a
 * transform WRITES one, so that is where the prefix goes on.
 *
 * ## Why not just reuse `__tjs`
 *
 * `__tjs` is the installed runtime's `createRuntime()` (when its `abi` matches) or the inline
 * fallback, so it is the SHARED runtime whenever a compatible one is installed. The inline stubs are deliberately not drop-in
 * equivalents of the real ones — the real `Type` throws where the stub is permissive, the
 * real `FunctionPredicate.check()` returns a message where the stub returns `false` — and
 * emitted code has always called the stubs. Routing these through `__tjs` would therefore
 * change which implementation runs based on nothing but whether a runtime happened to be
 * loaded. See `docs/type-identity.md`: the stub is not a fallback, it IS the shipped
 * semantics. `__tjs_rt` is the inline object and only ever the inline object.
 *
 * `__tjs_rt` is a reserved name in emitted output. It carries the `__` prefix the emitter
 * already uses for its own bindings (`__ub`, `__ac`, `__proj`, `__oneOf`).
 */

import { blankDocComments, maskLiterals } from '../strip-comments'

/** The single binding emitted code reaches its inline runtime through. */
export const RT_NS = '__tjs_rt'

/** Whether this text is what `tjs()` emitted, and not the source of anything: it declares the inline object. */
export const isCompiledOutput = (source: string): boolean =>
  source.includes(RT_NS) &&
  new RegExp(`^(?:export )?(?:const|var|let) ${RT_NS}\\b`, 'm').test(
    maskLiterals(blankDocComments(source))
  )

/** Prefix for a generated call site: `rt('Eq')` -> `'__tjs_rt.Eq'`. */
export function rt(name: string): string {
  return `${RT_NS}.${name}`
}

/**
 * Every helper reachable through the namespace — the canonical list.
 *
 * This is what `rt-namespace.test.ts` walks to assert, for each name, that the emitter
 * never writes it BARE into generated code. A name that is emitted bare is a name that can
 * collide, and the collision is a module that does not load.
 *
 * `tjsEquals` is a Symbol rather than a function, and is listed for the same reason: it was
 * `const tjsEquals = Symbol.for('tjs.equals')` at module scope, so it collided exactly like
 * the rest.
 */
export const RT_NAMES = [
  'Eq',
  'NotEq',
  'Is',
  'IsNot',
  'TypeOf',
  'Type',
  'Generic',
  'FunctionPredicate',
  'Enum',
  'Union',
  'Exactly',
  'toBool',
  'tjsEquals',
  'DangerousLegacyEquals',
  'DangerousLegacyNot',
  'LegacyExactly',
  'LegacyNotExactly',
  'LegacyDefault',
  'LegacyDate',
] as const

export type RtName = (typeof RT_NAMES)[number]

/**
 * The parameter that marks a wasm block's IMPLICIT fallback (`((__tjs_wasm_js) => {…})()`,
 * emitted by `extractWasmBlocks`). Its body is the wasm body run as JavaScript, so it keeps
 * JavaScript's `==`: that is what the compiled WASM does (`f64.ne` says NaN != NaN), and
 * the two paths must agree. Truthiness is still rewritten (it cannot differ on numbers).
 */
export const WASM_JS_MARKER = '__tjs_wasm_js'
