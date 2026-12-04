/**
 * The names a `.tjs` file may use bare because TJS provides them. ONE list, read by the
 * linter (`no-undef` accepts them) and by the emitter (it provides each one the author's code
 * references). It is a leaf so both can import it: the linter already imports the emitter.
 *
 * - The runtime helpers the emitted preamble aliases into the module (`const Is = __tjs_rt.Is`,
 *   `emitters/js.ts` `rtExports`).
 * - `Eval` and `SafeFunction`, imported from `tjs-lang` where used (`addSafeEvalImports`).
 * - `wasmBuffer`: the wasm bootstrap installs it on `globalThis` when a file's wasm uses
 *   memory, and every other file that names it gets a stand-in that defers to that one.
 * - `__tjs`: the runtime every module with a runtime binds, and the global an installed one
 *   lives at (`__tjs.errors()` is the documented flight recorder).
 *
 * Accepting a name is a promise that it exists wherever a file writes it, called or not
 * (0.14.3 review, M1: the emitter provided a helper only when it saw a CALL, so
 * `xs.map(TypeOf)` passed `tjs check` and threw). `no-undef.test.ts` holds this list to the
 * emitter in both directions and runs a value use of every name.
 */
export const TJS_AMBIENT_NAMES: ReadonlySet<string> = new Set([
  'Is',
  'IsNot',
  'Eq',
  'NotEq',
  'TypeOf',
  'Type',
  'Generic',
  'FunctionPredicate',
  'Enum',
  'Union',
  'Exactly',
  'tjsEquals',
  'MonadicError',
  'isMonadicError',
  'DangerousLegacyEquals',
  'DangerousLegacyNot',
  'LegacyExactly',
  'LegacyNotExactly',
  'LegacyDefault',
  'LegacyDate',
  'LegacyTypeOf',
  'Eval',
  'SafeFunction',
  'wasmBuffer',
  '__tjs',
])
