/**
 * Parser types and interfaces
 *
 * Shared type definitions used across parser modules.
 */

/** Parser options */
export interface ParseOptions {
  /** Filename for error messages */
  filename?: string
  /** Enable colon shorthand syntax preprocessing */
  colonShorthand?: boolean
  /**
   * Source dialect — tells the transpiler what kind of source this string is:
   * - `'tjs'`: native TJS, all footgun-removal modes ON (structural `==`,
   *   `TjsStandard`, etc.). This is the default for a bare string.
   * - `'js'`: plain JavaScript — modes OFF and `safety: 'none'`, so the source's
   *   own semantics are preserved (no `==`→`Eq`, no truthiness rewrite, etc.).
   *
   * Authoritative when set; otherwise the dialect is inferred from the fromTS
   * annotation. See PRINCIPLES.md (TJS ⊇ JS).
   *
   * There is no AJS setting here on purpose. AJS is not a dialect of the TJS parser;
   * it has its own — `parseAgentSource()` in `parser-agent.ts`. It used to be a
   * `vmTarget` flag on this interface, which meant ~28 TJS transforms ran for AJS
   * because only two of them remembered to check it.
   */
  dialect?: 'js' | 'tjs'
  /**
   * Optional ModuleLoader for cross-file `wasm function` composition (Phase 3).
   * When provided, imports are resolved at transpile time and matching wasm
   * functions are composed into the consumer's WebAssembly.Module. When
   * omitted, imports are preserved verbatim (the default — runtime resolves
   * them as before).
   *
   * Type is left as `any` here to avoid a circular import with module-loader.ts;
   * callers should pass a `ModuleLoader` instance.
   */
  moduleLoader?: any
  /**
   * Extract `test` blocks without running them (see `PreprocessOptions`). For callers that
   * parse a module only to read it: `ModuleLoader.load()` parses each imported module for
   * `wasm function` composition, and ran the imported module's test blocks every time (#40).
   */
  dangerouslySkipTests?: boolean
}

/**
 * A WASM block extracted from source
 *
 * Simple form (body is both WASM source and JS fallback):
 *   wasm {
 *     for (let i = 0; i < arr.length; i++) { arr[i] *= 2 }
 *   }
 *
 * With explicit fallback (when WASM and JS need different code):
 *   wasm {
 *     // WASM-optimized path
 *   } fallback {
 *     // JS fallback using different approach
 *   }
 *
 * Variables are captured from scope automatically.
 */
export interface WasmBlock {
  /** Unique ID for this block */
  id: string
  /**
   * Declared function name (only set for top-level `wasm function NAME(...)`
   * declarations — Phase 1+). Used by Phase 3 cross-file composition to
   * match an imported symbol against a wasm function declaration. Inline
   * `wasm {}` blocks have no name and don't participate in composition.
   */
  name?: string
  /**
   * Declared return-type annotation, e.g. `'f64'`. Only set for top-level
   * `wasm function NAME(...): RetType` declarations; presence/absence is
   * used to determine `hasReturn` BEFORE the body is compiled, so the
   * function index map can be built up-front for wasm-to-wasm calls.
   * Inline blocks have no declared return type.
   */
  returnType?: string
  /** The body (JS subset that compiles to WASM, also used as fallback) */
  body: string
  /** Explicit fallback body (only if different from body) */
  fallback?: string
  /** Variables captured from enclosing scope (auto-detected) */
  captures: string[]
  /** Start position in original source */
  start: number
  /** End position in original source */
  end: number
}

/**
 * A test block extracted from source
 *
 * Syntax:
 *   test { body }
 *   test 'description' { body }
 *
 * Tests run at transpile time and are stripped from output.
 */
export interface TestBlock {
  /** Optional description */
  description?: string
  /** The test body code */
  body: string
  /** Start position in original source */
  start: number
  /** End position in original source */
  end: number
  /** Source line number (1-indexed) */
  line?: number
}

/**
 * Preprocess options
 */
export interface PreprocessOptions {
  /** Skip test execution (tests still stripped from output) */
  dangerouslySkipTests?: boolean
  /**
   * Source dialect: `'js'` ⇒ modes OFF / `safety: 'none'` (preserve plain-JS
   * semantics); `'tjs'` ⇒ native modes ON. Authoritative when set; otherwise
   * inferred from the fromTS annotation. See ParseOptions.dialect.
   */
  dialect?: 'js' | 'tjs'
  /**
   * Optional ModuleLoader for cross-file `wasm function` composition (Phase 3).
   * See ParseOptions.moduleLoader for details.
   */
  moduleLoader?: any
  /** Path of the file being preprocessed (used as importer context). */
  filename?: string
}

/**
 * Tokenizer state for tracking context during source transformation
 */
export type TokenizerState =
  | 'normal'
  | 'single-string'
  | 'double-string'
  | 'template-string'
  | 'line-comment'
  | 'block-comment'
  | 'regex'

/**
 * Structural context for tracking where we are in the code
 * This enables proper handling of class methods vs function calls
 */
export type StructuralContext =
  | 'top-level'
  | 'class-body'
  | 'function-body'
  | 'block'

export interface ContextFrame {
  type: StructuralContext
  braceDepth: number // The brace depth when we entered this context
}

/**
 * Unified paren expression transformer using state machine tokenizer
 *
 * Model: opening paren can be ( or (? or (!, closing can be ) or ): type / ):? type / ):! type
 *
 * This unifies handling of:
 * - Function declaration params: function foo(x: type): returnType { }
 * - Arrow function params: (x: type) => expr, including (x: type): returnType => expr
 * - Safe/unsafe markers: function foo(?) or function foo(!)
 * - Return type annotations: `): type` (worked example — runs a signature test),
 *   `):! type` (type only — no signature test; what `fromTS` emits), and
 *   `):? type` (signature test AND runtime return validation)
 *
 * TJS uses TypeScript's `:` spelling for return types and has no second syntax for
 * them. This comment used to describe an arrow form (`) -> type`, `)-?type`, `)-!type`)
 * which is not implemented anywhere — not on declarations, arrow functions or methods,
 * and no test exercised it. Reading it as real costs you an afternoon deciding which of
 * two syntaxes to teach, when there is only one.
 *
 * @param source The source code to transform
 * @param ctx Context for tracking required params, safe/unsafe functions, etc.
 * @returns Transformed source and extracted metadata
 */

/** TJS mode flags for opt-in language improvements */
export interface TjsModes {
  /** TjsEquals: == and != use structural equality */
  tjsEquals: boolean
  /** TjsClass: classes callable without new, explicit new is banned */
  tjsClass: boolean
  /** TjsDate: Date is banned, use Timestamp/LegalDate */
  tjsDate: boolean
  /** TjsNoeval: eval() and new Function() are banned */
  tjsNoeval: boolean
  /** TjsStandard: newlines as statement terminators (prevents ASI footguns) */
  tjsStandard: boolean
  /** TjsNoVar: var declarations are syntax errors */
  tjsNoVar: boolean
  /** TjsSafeAssign: let declarations need an initializer or `: example` annotation; literal undefined/null/void 0 assigned to typed lets is flagged */
  tjsSafeAssign: boolean
  /**
   * TjsDictDefaults: `(args = {x: 0, y: 0})` gets WebIDL-dictionary semantics —
   * per-member defaults with merge-on-partial, member validation, excess-key
   * strip + recorder notice (docs/dictionary-defaults.md). Native-only; OFF for
   * dialect 'js'/fromTS/VM so JS-legal source keeps atomic JS defaults.
   */
  tjsDictDefaults: boolean
  /**
   * TjsStrict: the author explicitly opted into strict semantics (via the
   * `TjsStrict` directive). Distinct from "all modes on" (native TJS's default) —
   * only `true` when the directive is present. Escalates soft diagnostics (e.g. an
   * unverifiable `Type`/`Generic` predicate) from a warning to a transpile error.
   */
  tjsStrict: boolean
}

/**
 * Extension info for a single extend block
 */
export interface ExtensionInfo {
  /** The type name being extended (e.g., 'String', 'Array', 'MyClass') */
  typeName: string
  /** Method names defined in this extend block */
  methods: string[]
}

/**
 * Transform `extend TypeName { ... }` blocks into `const __ext_TypeName = { ... }` objects
 * and runtime registration calls.
 *
 * extend String {
 *   capitalize() { return this[0].toUpperCase() + this.slice(1) }
 * }
 *
 * becomes:
 *
 * const __ext_String = {
 *   capitalize: function() { return this[0].toUpperCase() + this.slice(1) }
 * }
 * if (__tjs?.registerExtension) {
 *   __tjs.registerExtension('String', 'capitalize', __ext_String.capitalize)
 * }
 */

export interface PolyVariant {
  /** Index (1-based) for renaming */
  index: number
  /** Start position in source */
  start: number
  /** End position in source (after closing brace) */
  end: number
  /** The full function source text */
  text: string
  /** Whether it was exported */
  exported: boolean
  /** Whether it was async */
  isAsync: boolean
  /** Parsed parameter info: [name, defaultValue][] */
  params: { name: string; defaultValue: string; required: boolean }[]
}

/**
 * Infer a type-check expression from a parameter's default value string.
 * Returns a condition that checks if an argument matches this param's type.
 */
