/**
 * CodeMirror 6 Language Support for AsyncJS
 *
 * This extends the JavaScript language with custom highlighting for AsyncJS:
 * - Forbidden keywords (new, class, async, etc.) are marked as errors
 * - Standard JS syntax highlighting otherwise
 *
 * Usage:
 * ```typescript
 * import { EditorState } from '@codemirror/state'
 * import { EditorView, basicSetup } from 'codemirror'
 * import { ajs } from 'tjs-lang/editors/codemirror'
 *
 * new EditorView({
 *   state: EditorState.create({
 *     doc: 'function agent(topic: "string") { ... }',
 *     extensions: [basicSetup, ajs()]
 *   }),
 *   parent: document.body
 * })
 * ```
 */
import { LanguageSupport } from '@codemirror/language';
import { Extension } from '@codemirror/state';
import { CompletionContext as CMCompletionContext, CompletionResult, Completion as CMCompletion } from '@codemirror/autocomplete';
import type { IntrospectMember } from '../introspect-value';
/**
 * Forbidden keywords in AsyncJS - these will be highlighted as errors
 */
declare const FORBIDDEN_KEYWORDS: Set<"new" | "class" | "extends" | "super" | "this" | "implements" | "interface" | "abstract" | "static" | "private" | "protected" | "public" | "async" | "await" | "yield" | "import" | "export" | "require" | "module" | "var" | "throw" | "switch" | "case" | "default" | "with" | "delete" | "void" | "typeof" | "instanceof" | "debugger" | "eval" | "type" | "enum" | "namespace" | "declare" | "readonly" | "as" | "is" | "keyof" | "infer" | "never" | "unknown">;
/**
 * Hooks that feed runtime values into autocomplete. All are optional.
 *
 * For member completion (`app.`, `app.items.`) start with `getLiveBindings`: if
 * the values live in this JavaScript realm, it is all you need, nested paths
 * included. `getMembers` is only for values you cannot hand over synchronously
 * because they live somewhere else (a worker, a sandboxed iframe, a VM, a remote
 * process).
 *
 * ```ts
 * tjsEditorExtension({
 *   autocomplete: { getLiveBindings: () => ({ app, elements }) },
 * })
 * // app.        → app's members
 * // app.items.  → the array's members (push, map, …)
 * ```
 */
export interface AutocompleteConfig {
    /**
     * `__tjs` metadata for the current source (`tjs(source).metadata`). Each entry
     * becomes a function completion with its parameter list and example values.
     */
    getMetadata?: () => Record<string, any> | undefined;
    /**
     * Not read by the completion source today. Accepted so existing configs keep
     * type-checking; it has no effect.
     */
    getImports?: () => Record<string, Record<string, any>> | undefined;
    /**
     * Live values in this realm, by name: `{ app, elements }`. **Start here.**
     *
     * Member completion resolves the WHOLE dotted path before the cursor against
     * this map, so `app.items.` walks `bindings.app.items` and offers that value's
     * members: its own keys first, then its prototype chain (names starting with
     * `_` are skipped). The walk uses ordinary property reads, so getters and
     * proxies run, which is how proxy-generated members (tosijs `elements.div`, …)
     * appear. The path must be plain identifiers joined by dots (`a.b.c`, not
     * `a().b` or `a[0].b`) and must reach an object or function.
     *
     * Called on every member completion, synchronously, so return a map you
     * already have rather than building one. `console.`, `Math.`, `JSON.` and the
     * other built-in globals complete from the built-in list, even if this map
     * has an entry of the same name.
     */
    getLiveBindings?: () => Record<string, any> | undefined;
    /**
     * Members of a value that lives OUTSIDE this realm, for scopes you cannot hand
     * over synchronously: a worker, a sandboxed iframe, a VM, a remote sandbox.
     * Receives the dotted path (`app.items`) and resolves to plain member
     * descriptors, which survive `postMessage`; `introspectValue` from
     * `tjs-lang/editors` produces them on the far side. (The playground uses this:
     * user code runs in a hidden iframe.)
     *
     * Asked only when nothing else answered: after the built-in globals and
     * `getLiveBindings`. If you can reach the value in this realm, use
     * `getLiveBindings` instead. It is synchronous and already resolves nested
     * paths. The editor waits for this promise, so resolve `undefined` when the
     * scope isn't ready and time out a slow channel yourself.
     */
    getMembers?: (path: string) => Promise<IntrospectMember[] | undefined>;
}
/**
 * Every completion this module offers, flattened — for introspection and for the audit.
 *
 * Exported because a completion is a CLAIM about the language, and a claim nothing can
 * read is a claim nothing can check. `editors/vocabulary.test.ts` drives these against the
 * real compiler; before that existed, the list offered `unsafe { }` (rejected outright),
 * a deprecated `isError` with no `isMonadicError` beside it, and none of `Type`,
 * `Generic`, `Enum`, `Union`, `FunctionPredicate`, `extend` or `wasm`.
 */
export declare const ALL_COMPLETIONS: CMCompletion[];
/**
 * Create TJS/AJS completion source.
 * Exported for headless testing — it touches only DOM-free CodeMirror APIs.
 */
export declare function tjsCompletionSource(config?: AutocompleteConfig): (context: CMCompletionContext) => Promise<CompletionResult | null>;
/**
 * Create AsyncJS language support for CodeMirror 6.
 *
 * Completion comes from `tjsCompletionSource(config.autocomplete)`, registered
 * as language data: `state.languageDataAt('autocomplete', pos)` returns it.
 * Don't add `javascript()` next to this extension; it brings back the plain-JS
 * completion sources, and every keyword and local would be offered twice.
 *
 * @param config Optional configuration
 * @returns Extension array for CodeMirror
 */
export declare function ajsEditorExtension(config?: {
    jsx?: boolean;
    typescript?: boolean;
    autocomplete?: AutocompleteConfig;
}): Extension;
export { ajsEditorExtension as ajs };
/**
 * TJS editor extension - like AJS but with fewer restrictions
 * Allows: import/export, async/await, throw
 *
 * Completion is wired as in `ajsEditorExtension`: one language-data source,
 * reachable through `state.languageDataAt('autocomplete', pos)`.
 */
export declare function tjsEditorExtension(config?: {
    jsx?: boolean;
    typescript?: boolean;
    autocomplete?: AutocompleteConfig;
}): Extension;
/**
 * AsyncJS language support wrapped as LanguageSupport
 * Use this if you need access to the language object
 */
export declare function ajsLanguage(config?: {
    jsx?: boolean;
    typescript?: boolean;
}): LanguageSupport;
export { FORBIDDEN_KEYWORDS };
