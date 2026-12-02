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

import {
  autoCloseTags,
  javascript,
  javascriptLanguage,
  jsxLanguage,
  tsxLanguage,
  typescriptLanguage,
} from '@codemirror/lang-javascript'
import {
  HighlightStyle,
  syntaxHighlighting,
  LanguageSupport,
  defaultHighlightStyle,
} from '@codemirror/language'
import { tags } from '@lezer/highlight'
import {
  EditorView,
  Decoration,
  DecorationSet,
  ViewPlugin,
  ViewUpdate,
} from '@codemirror/view'
import { Extension, RangeSetBuilder } from '@codemirror/state'
import {
  autocompletion,
  CompletionContext as CMCompletionContext,
  CompletionResult,
  Completion as CMCompletion,
  snippetCompletion,
} from '@codemirror/autocomplete'

import {
  FORBIDDEN_KEYWORDS as FORBIDDEN_LIST,
  FORBIDDEN_PATTERN,
} from '../ajs-syntax'
import { FORBIDDEN_KEYWORDS as TJS_FORBIDDEN_LIST } from '../tjs-syntax'
import { collectScopeSymbols } from '../scope-symbols'
import type { IntrospectMember } from '../introspect-value'

/**
 * Forbidden keywords in AsyncJS - these will be highlighted as errors
 */
const FORBIDDEN_KEYWORDS = new Set(FORBIDDEN_LIST)

/**
 * Forbidden keywords in TJS - fewer restrictions than AJS
 */
const TJS_FORBIDDEN_KEYWORDS = new Set(TJS_FORBIDDEN_LIST)

/**
 * Decoration for forbidden keywords
 */
const forbiddenMark = Decoration.mark({
  class: 'cm-ajs-forbidden',
})

/**
 * Decoration for TJS special syntax (try-without-catch, etc.)
 */
const tjsSpecialMark = Decoration.mark({
  class: 'cm-tjs-special',
})

/**
 * Find all string and comment regions in the document
 * Returns array of [start, end] ranges to skip
 */
function findSkipRegions(doc: string): [number, number][] {
  const regions: [number, number][] = []
  const len = doc.length
  let i = 0

  while (i < len) {
    const ch = doc[i]
    const next = doc[i + 1]

    // Single-line comment
    if (ch === '/' && next === '/') {
      const start = i
      i += 2
      while (i < len && doc[i] !== '\n') i++
      regions.push([start, i])
      continue
    }

    // Multi-line comment
    if (ch === '/' && next === '*') {
      const start = i
      i += 2
      while (i < len - 1 && !(doc[i] === '*' && doc[i + 1] === '/')) i++
      i += 2 // skip */
      regions.push([start, i])
      continue
    }

    // Template literal - skip string parts but NOT ${...} expressions
    if (ch === '`') {
      let stringStart = i
      i++
      while (i < len) {
        if (doc[i] === '\\') {
          i += 2 // skip escaped char
          continue
        }
        if (doc[i] === '`') {
          // End of template - add final string region
          regions.push([stringStart, i + 1])
          i++
          break
        }
        if (doc[i] === '$' && doc[i + 1] === '{') {
          // Add string region before ${
          regions.push([stringStart, i])
          i += 2 // skip ${
          // Skip the expression inside ${...} (don't add to regions - it's code!)
          let braceDepth = 1
          while (i < len && braceDepth > 0) {
            if (doc[i] === '{') braceDepth++
            else if (doc[i] === '}') braceDepth--
            if (braceDepth > 0) i++
          }
          i++ // skip closing }
          stringStart = i // next string region starts here
          continue
        }
        i++
      }
      continue
    }

    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch
      const start = i
      i++
      while (i < len) {
        if (doc[i] === '\\') {
          i += 2 // skip escaped char
          continue
        }
        if (doc[i] === quote) {
          i++
          break
        }
        if (doc[i] === '\n') break // unterminated string
        i++
      }
      regions.push([start, i])
      continue
    }

    i++
  }

  return regions
}

/**
 * Check if a position is inside any skip region
 */
function isInSkipRegion(pos: number, regions: [number, number][]): boolean {
  for (const [start, end] of regions) {
    if (pos >= start && pos < end) return true
    if (start > pos) break // regions are sorted, no need to check further
  }
  return false
}

/**
 * Create a plugin that highlights forbidden keywords as errors
 * (but not inside strings or comments)
 */
function createForbiddenHighlighter(forbiddenSet: Set<string>) {
  const pattern = new RegExp(`\\b(${[...forbiddenSet].join('|')})\\b`, 'g')

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = this.buildDecorations(view)
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = this.buildDecorations(update.view)
        }
      }

      buildDecorations(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>()
        const doc = view.state.doc.toString()
        const skipRegions = findSkipRegions(doc)

        // Use fresh regex for each scan
        const regex = new RegExp(pattern.source, 'g')

        let match
        while ((match = regex.exec(doc)) !== null) {
          // Skip if inside string or comment
          if (!isInSkipRegion(match.index, skipRegions)) {
            builder.add(
              match.index,
              match.index + match[0].length,
              forbiddenMark
            )
          }
        }

        return builder.finish()
      }
    },
    {
      decorations: (v) => v.decorations,
    }
  )
}

// AJS forbidden highlighter (stricter)
const forbiddenHighlighter = createForbiddenHighlighter(FORBIDDEN_KEYWORDS)

// TJS forbidden highlighter (more permissive - allows import/export, async/await, throw)
const tjsForbiddenHighlighter = createForbiddenHighlighter(
  TJS_FORBIDDEN_KEYWORDS
)

/**
 * Plugin that highlights try-without-catch as TJS special syntax
 * (monadic error handling - returns error instead of throwing)
 */
const tryWithoutCatchHighlighter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet

    constructor(view: EditorView) {
      this.decorations = this.buildDecorations(view)
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = this.buildDecorations(update.view)
      }
    }

    buildDecorations(view: EditorView): DecorationSet {
      const builder = new RangeSetBuilder<Decoration>()
      const doc = view.state.doc.toString()
      const skipRegions = findSkipRegions(doc)

      // Find try blocks without catch or finally
      // Pattern: try { ... } NOT followed by catch or finally
      const tryPattern = /\btry\s*\{/g
      let match

      while ((match = tryPattern.exec(doc)) !== null) {
        // Skip if inside string or comment
        if (isInSkipRegion(match.index, skipRegions)) continue

        // Find the matching closing brace
        const braceStart = match.index + match[0].length - 1
        let depth = 1
        let j = braceStart + 1

        while (j < doc.length && depth > 0) {
          const char = doc[j]
          if (char === '{') depth++
          else if (char === '}') depth--
          j++
        }

        if (depth !== 0) continue // Unbalanced

        // Check what comes after the closing brace
        const afterTry = doc.slice(j).match(/^\s*(catch|finally)\b/)

        if (!afterTry) {
          // No catch or finally - this is TJS monadic try
          // Highlight just the 'try' keyword
          const tryKeywordEnd = match.index + 3 // 'try'.length
          builder.add(match.index, tryKeywordEnd, tjsSpecialMark)
        }
      }

      return builder.finish()
    }
  },
  {
    decorations: (v) => v.decorations,
  }
)

/**
 * Theme for AsyncJS - styles forbidden keywords as errors
 */
const ajsTheme = EditorView.theme({
  '.cm-ajs-forbidden': {
    color: '#dc2626',
    textDecoration: 'wavy underline #dc2626',
    backgroundColor: 'rgba(220, 38, 38, 0.1)',
  },
  '.cm-tjs-special': {
    color: '#7c3aed',
    fontWeight: 'bold',
    backgroundColor: 'rgba(124, 58, 237, 0.1)',
  },
})

/**
 * Custom highlight style that could be used for additional AsyncJS-specific highlighting
 */
const ajsHighlightStyle = HighlightStyle.define([
  // Standard highlighting is inherited from JavaScript
  // Add any AsyncJS-specific overrides here
])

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
  getMetadata?: () => Record<string, any> | undefined
  /**
   * Not read by the completion source today. Accepted so existing configs keep
   * type-checking; it has no effect.
   */
  getImports?: () => Record<string, Record<string, any>> | undefined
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
  getLiveBindings?: () => Record<string, any> | undefined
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
  getMembers?: (path: string) => Promise<IntrospectMember[] | undefined>
}

/** Map a serializable introspection member into a CodeMirror completion. */
function memberToCompletion(m: IntrospectMember): CMCompletion {
  if (m.type === 'method') {
    const hasArgs = m.detail !== '()'
    return snippetCompletion(`${m.label}(${hasArgs ? '${1}' : ''})`, {
      label: m.label,
      type: 'method',
      detail: m.detail,
    })
  }
  return { label: m.label, type: 'property', detail: m.detail }
}

// TJS keywords with snippets
const TJS_COMPLETIONS: CMCompletion[] = [
  { label: 'function', type: 'keyword', detail: 'Declare a function' },
  { label: 'const', type: 'keyword', detail: 'Declare a constant' },
  { label: 'let', type: 'keyword', detail: 'Declare a variable' },
  { label: 'if', type: 'keyword', detail: 'Conditional statement' },
  { label: 'else', type: 'keyword', detail: 'Else branch' },
  { label: 'while', type: 'keyword', detail: 'While loop' },
  { label: 'for', type: 'keyword', detail: 'For loop' },
  { label: 'return', type: 'keyword', detail: 'Return from function' },
  { label: 'try', type: 'keyword', detail: 'Try block' },
  { label: 'catch', type: 'keyword', detail: 'Catch block' },
  { label: 'import', type: 'keyword', detail: 'Import module' },
  { label: 'export', type: 'keyword', detail: 'Export declaration' },
  // `test 'description' { … }` — the canonical spelling, used throughout the docs and
  // every example in the repo. The parenthesised form also compiles, but completing it
  // taught the one nothing is written in.
  snippetCompletion("test '${description}' {\n\t${}\n}", {
    label: 'test',
    type: 'keyword',
    detail: 'Inline test block',
  }),

  // The DECLARATION forms. None of these had a completion, so the constructs that make
  // TJS a different language from JS were undiscoverable in the editor that ships with it
  // — the same silent-omission failure the grammars had.
  snippetCompletion('Type ${Name} {\n\texample: ${0}\n}', {
    label: 'Type',
    type: 'keyword',
    detail: 'A type, by example: Type Age { example: +0 }',
  }),
  snippetCompletion(
    'Type ${Name} {\n\texample: ${0}\n\tpredicate { return ${Name} > 0 }\n}',
    {
      label: 'Type (with predicate)',
      type: 'keyword',
      detail: 'The type name binds to the value under test',
    }
  ),
  snippetCompletion('Generic ${Box}<${T}> {\n\texample: { value: ${T} }\n}', {
    label: 'Generic',
    type: 'keyword',
    detail: 'Parameterized type; the example says where T goes',
  }),
  snippetCompletion(
    "Enum ${Name} '${description}' {\n\t${Member} = '${value}'\n}",
    {
      label: 'Enum',
      type: 'keyword',
      detail: 'A closed set of named values',
    }
  ),
  snippetCompletion("Union ${Name} '${description}' { ${1} | ${2} }", {
    label: 'Union',
    type: 'keyword',
    detail: 'A closed set of values',
  }),
  snippetCompletion(
    'FunctionPredicate ${Name} {\n\tparams: { ${x}: ${0} }\n\treturns: ${0}\n}',
    {
      label: 'FunctionPredicate',
      type: 'keyword',
      detail: 'A callback shape, checked at the boundary',
    }
  ),
  snippetCompletion('extend ${ClassName} {\n\t${}\n}', {
    label: 'extend',
    type: 'keyword',
    detail: 'Local class extension — no prototype pollution',
  }),
  snippetCompletion(
    "given ${value} {\n\t${'a'}, ${'b'} {\n\t\t${}\n\t}\n} else {\n\t\n}",
    {
      label: 'given',
      type: 'keyword',
      detail: 'Value dispatch — no fallthrough, no break, per-arm scope',
    }
  ),
  snippetCompletion('wasm function ${name}(${n}: 0): 0 {\n\t${}\n}', {
    label: 'wasm',
    type: 'keyword',
    detail: 'Inline WebAssembly, compiled at transpile time',
  }),
  snippetCompletion('mock {\n\t${}\n}', {
    label: 'mock',
    type: 'keyword',
    detail: 'Mock setup block',
  }),
  // The `Legacy*` bridges. None of these had a completion at all, so the entire escape
  // vocabulary this release introduced was undiscoverable in the editor that ships with
  // it. The verbose names are deliberate — see PRINCIPLES.md, "make stupid stuff stand
  // out and look ugly and clumsy" — so the detail text has to explain why you'd want one.
  snippetCompletion('DangerousLegacyEquals(${a}, ${b})', {
    label: 'DangerousLegacyEquals',
    type: 'function',
    detail: 'JS `==` with coercion — can run valueOf()/toString(). Prefer ==',
  }),
  snippetCompletion('DangerousLegacyNot(${a}, ${b})', {
    label: 'DangerousLegacyNot',
    type: 'function',
    detail: 'JS `!=` with coercion. Prefer !=',
  }),
  snippetCompletion('LegacyExactly(${a}, ${b})', {
    label: 'LegacyExactly',
    type: 'function',
    detail: 'JS `===` identity, no boxed-primitive unwrapping',
  }),
  snippetCompletion('LegacyNotExactly(${a}, ${b})', {
    label: 'LegacyNotExactly',
    type: 'function',
    detail: 'JS `!==` identity',
  }),
  snippetCompletion('LegacyDefault(${value})', {
    label: 'LegacyDefault',
    type: 'function',
    detail: 'Atomic JS default instead of per-member merge',
  }),
  // `unsafe new Date(x)` used to be offered here; `unsafe` is deprecated, and this is its
  // replacement for the one construct it was still needed for.
  snippetCompletion('LegacyDate(${value})', {
    label: 'LegacyDate',
    type: 'function',
    detail: 'A real (mutable) Date, deliberately — prefer Timestamp/LegalDate',
  }),
]

// Type examples offered after `:` — the annotation position.
//
// NOT "after : or ->": the arrow was a return-type syntax the parser never implemented.
// The named narrowing types were absent entirely, so the distinction TJS exists to make
// (`int` vs `float` vs `unsigned`) could not be discovered here.
const TJS_TYPES: CMCompletion[] = [
  { label: "''", type: 'type', detail: 'String (example value)' },
  { label: '0', type: 'type', detail: 'Integer (example value)' },
  { label: '0.0', type: 'type', detail: 'Float (example value)' },
  { label: '+0', type: 'type', detail: 'Non-negative integer (example value)' },
  { label: 'int', type: 'type', detail: 'Integer' },
  { label: 'unsigned', type: 'type', detail: 'Non-negative integer' },
  { label: 'float', type: 'type', detail: 'Any number' },
  { label: 'string', type: 'type', detail: 'Any string' },
  { label: 'true', type: 'type', detail: 'Boolean type' },
  { label: 'null', type: 'type', detail: 'Null type' },
  { label: 'undefined', type: 'type', detail: 'Undefined type' },
  { label: "['']", type: 'type', detail: 'Array of strings' },
  { label: '[0]', type: 'type', detail: 'Array of numbers' },
  { label: '{}', type: 'type', detail: 'Object type' },
  { label: 'any', type: 'type', detail: 'Any type' },
]

// Runtime functions
const RUNTIME_COMPLETIONS: CMCompletion[] = [
  // `isMonadicError` is the current one and had NO completion; `isError` is deprecated
  // and had the only one, so the editor steered every user to the superseded API.
  snippetCompletion('isMonadicError(${value})', {
    label: 'isMonadicError',
    type: 'function',
    detail: '(value: any): boolean',
    info: "Is this value a MonadicError? Import from 'tjs-lang/runtime'.",
  }),
  snippetCompletion('isError(${value})', {
    label: 'isError',
    type: 'function',
    detail: 'DEPRECATED — use isMonadicError',
    info: 'Kept for compatibility. New code should use isMonadicError().',
  }),
  snippetCompletion("error('${message}')", {
    label: 'error',
    type: 'function',
    detail: '(message: string) -> TJSError',
    info: 'Create a TJS error object',
  }),
  snippetCompletion('typeOf(${value})', {
    label: 'typeOf',
    type: 'function',
    detail: '(value: any) -> string',
    info: 'Get type name (fixed typeof)',
  }),
  snippetCompletion('expect(${actual})', {
    label: 'expect',
    type: 'function',
    detail: '(actual: any) -> Matchers',
    info: 'Test assertion',
  }),
]

/**
 * Every completion this module offers, flattened — for introspection and for the audit.
 *
 * Exported because a completion is a CLAIM about the language, and a claim nothing can
 * read is a claim nothing can check. `editors/vocabulary.test.ts` drives these against the
 * real compiler; before that existed, the list offered `unsafe { }` (rejected outright),
 * a deprecated `isError` with no `isMonadicError` beside it, and none of `Type`,
 * `Generic`, `Enum`, `Union`, `FunctionPredicate`, `extend` or `wasm`.
 */
export const ALL_COMPLETIONS: CMCompletion[] = [
  ...TJS_COMPLETIONS,
  ...TJS_TYPES,
  ...RUNTIME_COMPLETIONS,
]

// JavaScript global objects and constructors
const GLOBAL_COMPLETIONS: CMCompletion[] = [
  // Console
  {
    label: 'console',
    type: 'variable',
    detail: 'Console object',
    info: 'Logging and debugging',
  },

  // Math
  {
    label: 'Math',
    type: 'variable',
    detail: 'Math object',
    info: 'Mathematical functions and constants',
  },

  // JSON
  {
    label: 'JSON',
    type: 'variable',
    detail: 'JSON object',
    info: 'JSON parse and stringify',
  },

  // Constructors / types
  {
    label: 'Array',
    type: 'class',
    detail: 'Array constructor',
    info: 'Create arrays',
  },
  {
    label: 'Object',
    type: 'class',
    detail: 'Object constructor',
    info: 'Object utilities',
  },
  {
    label: 'String',
    type: 'class',
    detail: 'String constructor',
    info: 'String utilities',
  },
  {
    label: 'Number',
    type: 'class',
    detail: 'Number constructor',
    info: 'Number utilities',
  },
  { label: 'Boolean', type: 'class', detail: 'Boolean constructor' },
  {
    label: 'Date',
    type: 'class',
    detail: 'Date constructor',
    info: 'Date and time',
  },
  {
    label: 'RegExp',
    type: 'class',
    detail: 'RegExp constructor',
    info: 'Regular expressions',
  },
  {
    label: 'Map',
    type: 'class',
    detail: 'Map constructor',
    info: 'Key-value collection',
  },
  {
    label: 'Set',
    type: 'class',
    detail: 'Set constructor',
    info: 'Unique value collection',
  },
  { label: 'WeakMap', type: 'class', detail: 'WeakMap constructor' },
  { label: 'WeakSet', type: 'class', detail: 'WeakSet constructor' },
  { label: 'Symbol', type: 'class', detail: 'Symbol constructor' },
  { label: 'BigInt', type: 'class', detail: 'BigInt constructor' },

  // Error types
  { label: 'Error', type: 'class', detail: 'Error constructor' },
  { label: 'TypeError', type: 'class', detail: 'TypeError constructor' },
  { label: 'RangeError', type: 'class', detail: 'RangeError constructor' },
  { label: 'SyntaxError', type: 'class', detail: 'SyntaxError constructor' },
  {
    label: 'ReferenceError',
    type: 'class',
    detail: 'ReferenceError constructor',
  },

  // Typed arrays
  { label: 'ArrayBuffer', type: 'class', detail: 'ArrayBuffer constructor' },
  { label: 'Uint8Array', type: 'class', detail: 'Uint8Array constructor' },
  { label: 'Int8Array', type: 'class', detail: 'Int8Array constructor' },
  { label: 'Uint16Array', type: 'class', detail: 'Uint16Array constructor' },
  { label: 'Int16Array', type: 'class', detail: 'Int16Array constructor' },
  { label: 'Uint32Array', type: 'class', detail: 'Uint32Array constructor' },
  { label: 'Int32Array', type: 'class', detail: 'Int32Array constructor' },
  { label: 'Float32Array', type: 'class', detail: 'Float32Array constructor' },
  { label: 'Float64Array', type: 'class', detail: 'Float64Array constructor' },

  // Promises (though async/await is forbidden, Promise itself may be useful)
  { label: 'Promise', type: 'class', detail: 'Promise constructor' },

  // Global functions
  { label: 'parseInt', type: 'function', detail: '(string, radix?) -> number' },
  { label: 'parseFloat', type: 'function', detail: '(string) -> number' },
  { label: 'isNaN', type: 'function', detail: '(value) -> boolean' },
  { label: 'isFinite', type: 'function', detail: '(value) -> boolean' },
  { label: 'encodeURI', type: 'function', detail: '(uri) -> string' },
  { label: 'decodeURI', type: 'function', detail: '(encodedURI) -> string' },
  {
    label: 'encodeURIComponent',
    type: 'function',
    detail: '(component) -> string',
  },
  {
    label: 'decodeURIComponent',
    type: 'function',
    detail: '(encoded) -> string',
  },

  // Global values
  { label: 'undefined', type: 'keyword', detail: 'Undefined value' },
  { label: 'null', type: 'keyword', detail: 'Null value' },
  { label: 'NaN', type: 'keyword', detail: 'Not a Number' },
  { label: 'Infinity', type: 'keyword', detail: 'Positive infinity' },
  { label: 'globalThis', type: 'variable', detail: 'Global object' },
]

// Expect matchers (after expect().
const EXPECT_MATCHERS: CMCompletion[] = [
  snippetCompletion('toBe(${expected})', {
    label: 'toBe',
    type: 'method',
    detail: '(expected: any)',
    info: 'Strict equality (===)',
  }),
  snippetCompletion('toEqual(${expected})', {
    label: 'toEqual',
    type: 'method',
    detail: '(expected: any)',
    info: 'Deep equality',
  }),
  snippetCompletion('toContain(${item})', {
    label: 'toContain',
    type: 'method',
    detail: '(item: any)',
    info: 'Array/string contains',
  }),
  { label: 'toThrow', type: 'method', detail: '()', info: 'Throws an error' },
  { label: 'toBeTruthy', type: 'method', detail: '()', info: 'Is truthy' },
  { label: 'toBeFalsy', type: 'method', detail: '()', info: 'Is falsy' },
  { label: 'toBeNull', type: 'method', detail: '()', info: 'Is null' },
  {
    label: 'toBeUndefined',
    type: 'method',
    detail: '()',
    info: 'Is undefined',
  },
]

/**
 * Extract function declarations from source
 */
function extractFunctions(source: string): CMCompletion[] {
  const completions: CMCompletion[] = []
  const funcRegex = /function\s+(\w+)\s*\(([^)]*)\)/g
  let match
  while ((match = funcRegex.exec(source)) !== null) {
    const [, name, params] = match
    completions.push(
      snippetCompletion(`${name}(${params ? '${1}' : ''})`, {
        label: name,
        type: 'function',
        detail: `(${params})`,
      })
    )
  }
  return completions
}

/**
 * Extract variable declarations from source before cursor
 */
function extractVariables(source: string, position: number): CMCompletion[] {
  const completions: CMCompletion[] = []
  const before = source.slice(0, position)
  const varRegex = /(?:const|let)\s+(\w+)\s*=/g
  let match
  while ((match = varRegex.exec(before)) !== null) {
    completions.push({
      label: match[1],
      type: 'variable',
    })
  }
  return completions
}

/**
 * Scope-aware locals: replaces the regex `extractFunctions`/`extractVariables`
 * (which missed ALL destructuring — and the tosijs examples bind everything via
 * destructuring, so nothing was suggested). Parses with acorn (acorn-loose
 * fallback for mid-edit source) and walks binding patterns. Falls back to the
 * regex extractors only if parsing yields nothing, so the list never goes blank.
 */
function completionsFromScope(
  source: string,
  position: number
): CMCompletion[] {
  const symbols = collectScopeSymbols(source, position)
  if (symbols.length === 0) {
    return [...extractFunctions(source), ...extractVariables(source, position)]
  }
  return symbols.map((s) => {
    const detail =
      s.origin?.member && s.origin.expr
        ? `∈ ${s.origin.expr}`
        : s.kind === 'import' && s.origin?.module
        ? `import '${s.origin.module}'`
        : s.kind === 'parameter'
        ? 'parameter'
        : undefined
    if (s.kind === 'function') {
      return snippetCompletion(`${s.name}($1)`, {
        label: s.name,
        type: 'function',
        detail,
      })
    }
    return { label: s.name, type: 'variable', detail }
  })
}

/**
 * Curated property completions for common globals
 * These are hand-picked for usefulness with proper type signatures
 */
const CURATED_PROPERTIES: Record<string, CMCompletion[]> = {
  console: [
    snippetCompletion('log(${1:message})', {
      label: 'log',
      type: 'method',
      detail: '(...args: any[]) -> void',
      info: 'Log to console',
    }),
    snippetCompletion('error(${1:message})', {
      label: 'error',
      type: 'method',
      detail: '(...args: any[]) -> void',
      info: 'Log error',
    }),
    snippetCompletion('warn(${1:message})', {
      label: 'warn',
      type: 'method',
      detail: '(...args: any[]) -> void',
      info: 'Log warning',
    }),
    snippetCompletion('info(${1:message})', {
      label: 'info',
      type: 'method',
      detail: '(...args: any[]) -> void',
      info: 'Log info',
    }),
    snippetCompletion('debug(${1:message})', {
      label: 'debug',
      type: 'method',
      detail: '(...args: any[]) -> void',
      info: 'Log debug',
    }),
    snippetCompletion('table(${1:data})', {
      label: 'table',
      type: 'method',
      detail: '(data: any) -> void',
      info: 'Display as table',
    }),
    snippetCompletion("time('${1:label}')", {
      label: 'time',
      type: 'method',
      detail: '(label: string) -> void',
      info: 'Start timer',
    }),
    snippetCompletion("timeEnd('${1:label}')", {
      label: 'timeEnd',
      type: 'method',
      detail: '(label: string) -> void',
      info: 'End timer',
    }),
    snippetCompletion("group('${1:label}')", {
      label: 'group',
      type: 'method',
      detail: '(label?: string) -> void',
      info: 'Start group',
    }),
    {
      label: 'groupEnd',
      type: 'method',
      detail: '() -> void',
      info: 'End group',
    },
    {
      label: 'clear',
      type: 'method',
      detail: '() -> void',
      info: 'Clear console',
    },
  ],
  Math: [
    // Common operations
    snippetCompletion('floor(${1:x})', {
      label: 'floor',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Round down',
    }),
    snippetCompletion('ceil(${1:x})', {
      label: 'ceil',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Round up',
    }),
    snippetCompletion('round(${1:x})', {
      label: 'round',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Round to nearest',
    }),
    snippetCompletion('trunc(${1:x})', {
      label: 'trunc',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Remove decimals',
    }),
    snippetCompletion('abs(${1:x})', {
      label: 'abs',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Absolute value',
    }),
    snippetCompletion('sign(${1:x})', {
      label: 'sign',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Sign of number (-1, 0, 1)',
    }),
    // Min/max
    snippetCompletion('min(${1:a}, ${2:b})', {
      label: 'min',
      type: 'method',
      detail: '(...values: number[]) -> number',
      info: 'Minimum value',
    }),
    snippetCompletion('max(${1:a}, ${2:b})', {
      label: 'max',
      type: 'method',
      detail: '(...values: number[]) -> number',
      info: 'Maximum value',
    }),
    snippetCompletion('clamp(${1:x}, ${2:min}, ${3:max})', {
      label: 'clamp',
      type: 'method',
      detail: '(x, min, max) -> number',
      info: 'Clamp to range (ES2024)',
    }),
    // Powers and roots
    snippetCompletion('pow(${1:base}, ${2:exp})', {
      label: 'pow',
      type: 'method',
      detail: '(base, exp) -> number',
      info: 'Power',
    }),
    snippetCompletion('sqrt(${1:x})', {
      label: 'sqrt',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Square root',
    }),
    snippetCompletion('cbrt(${1:x})', {
      label: 'cbrt',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Cube root',
    }),
    snippetCompletion('hypot(${1:a}, ${2:b})', {
      label: 'hypot',
      type: 'method',
      detail: '(...values: number[]) -> number',
      info: 'Hypotenuse',
    }),
    // Logarithms
    snippetCompletion('log(${1:x})', {
      label: 'log',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Natural log',
    }),
    snippetCompletion('log10(${1:x})', {
      label: 'log10',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Base 10 log',
    }),
    snippetCompletion('log2(${1:x})', {
      label: 'log2',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'Base 2 log',
    }),
    snippetCompletion('exp(${1:x})', {
      label: 'exp',
      type: 'method',
      detail: '(x: number) -> number',
      info: 'e^x',
    }),
    // Trig
    snippetCompletion('sin(${1:x})', {
      label: 'sin',
      type: 'method',
      detail: '(radians: number) -> number',
    }),
    snippetCompletion('cos(${1:x})', {
      label: 'cos',
      type: 'method',
      detail: '(radians: number) -> number',
    }),
    snippetCompletion('tan(${1:x})', {
      label: 'tan',
      type: 'method',
      detail: '(radians: number) -> number',
    }),
    snippetCompletion('atan2(${1:y}, ${2:x})', {
      label: 'atan2',
      type: 'method',
      detail: '(y, x) -> number',
      info: 'Angle in radians',
    }),
    // Random
    {
      label: 'random',
      type: 'method',
      detail: '() -> number',
      info: 'Random 0-1',
    },
    // Constants
    { label: 'PI', type: 'property', detail: 'number', info: '3.14159...' },
    { label: 'E', type: 'property', detail: 'number', info: '2.71828...' },
  ],
  JSON: [
    snippetCompletion('parse(${1:text})', {
      label: 'parse',
      type: 'method',
      detail: '(text: string) -> any',
      info: 'Parse JSON string',
    }),
    snippetCompletion('stringify(${1:value})', {
      label: 'stringify',
      type: 'method',
      detail: '(value: any, replacer?, space?) -> string',
      info: 'Convert to JSON',
    }),
  ],
  Object: [
    snippetCompletion('keys(${1:obj})', {
      label: 'keys',
      type: 'method',
      detail: '(obj: object) -> string[]',
      info: 'Get property names',
    }),
    snippetCompletion('values(${1:obj})', {
      label: 'values',
      type: 'method',
      detail: '(obj: object) -> any[]',
      info: 'Get property values',
    }),
    snippetCompletion('entries(${1:obj})', {
      label: 'entries',
      type: 'method',
      detail: '(obj: object) -> [string, any][]',
      info: 'Get key-value pairs',
    }),
    snippetCompletion('fromEntries(${1:entries})', {
      label: 'fromEntries',
      type: 'method',
      detail: '(entries: [string, any][]) -> object',
      info: 'Create from entries',
    }),
    snippetCompletion('assign(${1:target}, ${2:source})', {
      label: 'assign',
      type: 'method',
      detail: '(target, ...sources) -> object',
      info: 'Copy properties',
    }),
    snippetCompletion('hasOwn(${1:obj}, ${2:prop})', {
      label: 'hasOwn',
      type: 'method',
      detail: '(obj, prop: string) -> boolean',
      info: 'Has own property',
    }),
    snippetCompletion('freeze(${1:obj})', {
      label: 'freeze',
      type: 'method',
      detail: '(obj: T) -> T',
      info: 'Make immutable',
    }),
  ],
  Array: [
    snippetCompletion('isArray(${1:value})', {
      label: 'isArray',
      type: 'method',
      detail: '(value: any) -> boolean',
      info: 'Check if array',
    }),
    snippetCompletion('from(${1:iterable})', {
      label: 'from',
      type: 'method',
      detail: '(iterable, mapFn?) -> any[]',
      info: 'Create from iterable',
    }),
    snippetCompletion('of(${1:items})', {
      label: 'of',
      type: 'method',
      detail: '(...items) -> any[]',
      info: 'Create from arguments',
    }),
  ],
  String: [
    snippetCompletion('fromCharCode(${1:code})', {
      label: 'fromCharCode',
      type: 'method',
      detail: '(...codes: number[]) -> string',
    }),
    snippetCompletion('fromCodePoint(${1:code})', {
      label: 'fromCodePoint',
      type: 'method',
      detail: '(...codes: number[]) -> string',
    }),
  ],
  Number: [
    snippetCompletion('isFinite(${1:value})', {
      label: 'isFinite',
      type: 'method',
      detail: '(value: any) -> boolean',
    }),
    snippetCompletion('isInteger(${1:value})', {
      label: 'isInteger',
      type: 'method',
      detail: '(value: any) -> boolean',
    }),
    snippetCompletion('isNaN(${1:value})', {
      label: 'isNaN',
      type: 'method',
      detail: '(value: any) -> boolean',
    }),
    snippetCompletion('parseFloat(${1:string})', {
      label: 'parseFloat',
      type: 'method',
      detail: '(string: string) -> number',
    }),
    snippetCompletion('parseInt(${1:string})', {
      label: 'parseInt',
      type: 'method',
      detail: '(string: string, radix?) -> number',
    }),
    {
      label: 'MAX_SAFE_INTEGER',
      type: 'property',
      detail: 'number',
      info: '2^53 - 1',
    },
    {
      label: 'MIN_SAFE_INTEGER',
      type: 'property',
      detail: 'number',
      info: '-(2^53 - 1)',
    },
    {
      label: 'EPSILON',
      type: 'property',
      detail: 'number',
      info: 'Smallest difference',
    },
  ],
  Date: [
    {
      label: 'now',
      type: 'method',
      detail: '() -> number',
      info: 'Current timestamp',
    },
    snippetCompletion('parse(${1:dateString})', {
      label: 'parse',
      type: 'method',
      detail: '(dateString: string) -> number',
    }),
    snippetCompletion('UTC(${1:year}, ${2:month})', {
      label: 'UTC',
      type: 'method',
      detail: '(year, month, ...) -> number',
    }),
  ],
  Promise: [
    snippetCompletion('resolve(${1:value})', {
      label: 'resolve',
      type: 'method',
      detail: '(value: T) -> Promise<T>',
    }),
    snippetCompletion('reject(${1:reason})', {
      label: 'reject',
      type: 'method',
      detail: '(reason: any) -> Promise<never>',
    }),
    snippetCompletion('all(${1:promises})', {
      label: 'all',
      type: 'method',
      detail: '(promises: Promise[]) -> Promise<any[]>',
      info: 'Wait for all',
    }),
    snippetCompletion('allSettled(${1:promises})', {
      label: 'allSettled',
      type: 'method',
      detail: '(promises: Promise[]) -> Promise<Result[]>',
      info: 'Wait for all to settle',
    }),
    snippetCompletion('race(${1:promises})', {
      label: 'race',
      type: 'method',
      detail: '(promises: Promise[]) -> Promise<any>',
      info: 'First to resolve/reject',
    }),
    snippetCompletion('any(${1:promises})', {
      label: 'any',
      type: 'method',
      detail: '(promises: Promise[]) -> Promise<any>',
      info: 'First to resolve',
    }),
  ],
}

/**
 * Known global objects that can be introspected for property completion
 * Falls back to runtime introspection if not in CURATED_PROPERTIES
 */
const INTROSPECTABLE_GLOBALS: Record<string, any> = {
  // Core JS globals (always available)
  console,
  Math,
  JSON,
  Object,
  Array,
  String,
  Number,
  Boolean,
  Date,
  RegExp,
  Map,
  Set,
  WeakMap,
  WeakSet,
  Promise,
  Reflect,
  Proxy,
  Symbol,
  Error,
  TypeError,
  RangeError,
  SyntaxError,
  ReferenceError,
  ArrayBuffer,
  Uint8Array,
  Int8Array,
  Uint16Array,
  Int16Array,
  Uint32Array,
  Int32Array,
  Float32Array,
  Float64Array,
  Intl,
}

// Add browser globals when available (isomorphic - works in Node too)
if (typeof globalThis !== 'undefined') {
  // Browser APIs
  if (typeof crypto !== 'undefined') INTROSPECTABLE_GLOBALS.crypto = crypto
  if (typeof navigator !== 'undefined')
    INTROSPECTABLE_GLOBALS.navigator = navigator
  if (typeof localStorage !== 'undefined')
    INTROSPECTABLE_GLOBALS.localStorage = localStorage
  if (typeof sessionStorage !== 'undefined')
    INTROSPECTABLE_GLOBALS.sessionStorage = sessionStorage
  if (typeof fetch !== 'undefined') INTROSPECTABLE_GLOBALS.fetch = fetch
  if (typeof URL !== 'undefined') INTROSPECTABLE_GLOBALS.URL = URL
  if (typeof URLSearchParams !== 'undefined')
    INTROSPECTABLE_GLOBALS.URLSearchParams = URLSearchParams
  if (typeof Headers !== 'undefined') INTROSPECTABLE_GLOBALS.Headers = Headers
  if (typeof Request !== 'undefined') INTROSPECTABLE_GLOBALS.Request = Request
  if (typeof Response !== 'undefined')
    INTROSPECTABLE_GLOBALS.Response = Response
  if (typeof FormData !== 'undefined')
    INTROSPECTABLE_GLOBALS.FormData = FormData
  if (typeof Blob !== 'undefined') INTROSPECTABLE_GLOBALS.Blob = Blob
  if (typeof File !== 'undefined') INTROSPECTABLE_GLOBALS.File = File
  if (typeof FileReader !== 'undefined')
    INTROSPECTABLE_GLOBALS.FileReader = FileReader
  if (typeof AbortController !== 'undefined')
    INTROSPECTABLE_GLOBALS.AbortController = AbortController
  if (typeof TextEncoder !== 'undefined')
    INTROSPECTABLE_GLOBALS.TextEncoder = TextEncoder
  if (typeof TextDecoder !== 'undefined')
    INTROSPECTABLE_GLOBALS.TextDecoder = TextDecoder

  // DOM classes (for instanceof checks and static methods)
  if (typeof Element !== 'undefined') INTROSPECTABLE_GLOBALS.Element = Element
  if (typeof HTMLElement !== 'undefined')
    INTROSPECTABLE_GLOBALS.HTMLElement = HTMLElement
  if (typeof Document !== 'undefined')
    INTROSPECTABLE_GLOBALS.Document = Document
  if (typeof Node !== 'undefined') INTROSPECTABLE_GLOBALS.Node = Node
  if (typeof Event !== 'undefined') INTROSPECTABLE_GLOBALS.Event = Event
  if (typeof CustomEvent !== 'undefined')
    INTROSPECTABLE_GLOBALS.CustomEvent = CustomEvent
  if (typeof MutationObserver !== 'undefined')
    INTROSPECTABLE_GLOBALS.MutationObserver = MutationObserver
  if (typeof ResizeObserver !== 'undefined')
    INTROSPECTABLE_GLOBALS.ResizeObserver = ResizeObserver
  if (typeof IntersectionObserver !== 'undefined')
    INTROSPECTABLE_GLOBALS.IntersectionObserver = IntersectionObserver

  // Canvas/WebGL
  if (typeof CanvasRenderingContext2D !== 'undefined')
    INTROSPECTABLE_GLOBALS.CanvasRenderingContext2D = CanvasRenderingContext2D
  if (typeof ImageData !== 'undefined')
    INTROSPECTABLE_GLOBALS.ImageData = ImageData

  // Audio
  if (typeof AudioContext !== 'undefined')
    INTROSPECTABLE_GLOBALS.AudioContext = AudioContext

  // Performance
  if (typeof performance !== 'undefined')
    INTROSPECTABLE_GLOBALS.performance = performance
  if (typeof PerformanceObserver !== 'undefined')
    INTROSPECTABLE_GLOBALS.PerformanceObserver = PerformanceObserver

  // Global objects (singletons)
  if (typeof document !== 'undefined')
    INTROSPECTABLE_GLOBALS.document = document
  if (typeof window !== 'undefined') INTROSPECTABLE_GLOBALS.window = window
}

/**
 * Introspect any object and generate completions for its properties/methods.
 * Walks the prototype chain to get inherited members too.
 * Also uses Object.keys() first to handle Proxies that cache their accesses.
 */
function introspectObject(obj: any): CMCompletion[] {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) {
    return []
  }

  const completions: CMCompletion[] = []
  const seen = new Set<string>()

  // First try Object.keys - this works better for Proxies that cache their accesses
  // (like tosijs's `elements` which stores previously accessed element creators)
  try {
    const objectKeys = Object.keys(obj)
    if (objectKeys.length > 0) {
      for (const key of objectKeys) {
        if (key === 'constructor' || key.startsWith('_') || seen.has(key))
          continue
        seen.add(key)
        try {
          const value = obj[key]
          const valueType = typeof value
          if (valueType === 'function') {
            completions.push(
              snippetCompletion(`${key}(\${1})`, {
                label: key,
                type: 'method',
                detail: '(...)',
              })
            )
          } else {
            completions.push({
              label: key,
              type: 'property',
              detail: valueType,
            })
          }
        } catch {
          // Property access threw - skip
        }
      }
    }
  } catch {
    // Object.keys failed - continue with getOwnPropertyNames
  }

  // Get own properties and prototype chain using getOwnPropertyNames
  let current = obj
  while (
    current &&
    current !== Object.prototype &&
    current !== Function.prototype
  ) {
    const keys = Object.getOwnPropertyNames(current)
    for (const key of keys) {
      // Skip constructor, private-ish names, symbols, and already seen
      if (key === 'constructor' || key.startsWith('_') || seen.has(key)) {
        continue
      }
      seen.add(key)

      try {
        const descriptor = Object.getOwnPropertyDescriptor(current, key)
        const value =
          descriptor?.value ?? (descriptor?.get ? '[getter]' : undefined)
        const valueType = typeof value

        if (valueType === 'function') {
          // Try to get function signature from length
          const fn = value as (...args: unknown[]) => unknown
          const paramCount = fn.length
          const params =
            paramCount > 0
              ? Array.from(
                  { length: paramCount },
                  (_, i) => `arg${i + 1}`
                ).join(', ')
              : ''

          completions.push(
            snippetCompletion(`${key}(${paramCount > 0 ? '${1}' : ''})`, {
              label: key,
              type: 'method',
              detail: `(${params})`,
              boost: key.startsWith('to') ? -1 : 0, // Demote toString, etc.
            })
          )
        } else {
          completions.push({
            label: key,
            type: 'property',
            detail: valueType,
          })
        }
      } catch {
        // Some properties may throw on access - skip them
      }
    }
    current = Object.getPrototypeOf(current)
  }

  return completions
}

/**
 * Get completions for properties of an object by name.
 * Checks curated list first, then introspectable globals.
 */
function getPropertyCompletions(objName: string): CMCompletion[] {
  // Prefer curated completions with proper type info
  if (CURATED_PROPERTIES[objName]) {
    return CURATED_PROPERTIES[objName]
  }

  // Fall back to runtime introspection for known globals
  const obj = INTROSPECTABLE_GLOBALS[objName]
  if (!obj) return []

  return introspectObject(obj)
}

/**
 * Get completions for an object from live bindings (imported modules, variables).
 * Falls back to introspecting a DOM prototype if the name looks like an HTML element type.
 */
function getCompletionsFromLiveBinding(
  name: string,
  liveBindings?: Record<string, any>
): CMCompletion[] {
  // First, check if we have a live binding for this name
  if (liveBindings && name in liveBindings) {
    return introspectObject(liveBindings[name])
  }

  // Special case: if the name looks like it could be an HTML element variable,
  // try to get completions from the DOM prototype.
  // This handles cases like `div.` where div is an HTMLDivElement.
  // We can infer this from common variable naming patterns.
  const elementTypeMap: Record<string, string> = {
    // Common variable names that are likely specific element types
    div: 'HTMLDivElement',
    span: 'HTMLSpanElement',
    input: 'HTMLInputElement',
    button: 'HTMLButtonElement',
    form: 'HTMLFormElement',
    img: 'HTMLImageElement',
    link: 'HTMLLinkElement',
    anchor: 'HTMLAnchorElement',
    table: 'HTMLTableElement',
    canvas: 'HTMLCanvasElement',
    video: 'HTMLVideoElement',
    audio: 'HTMLAudioElement',
    select: 'HTMLSelectElement',
    textarea: 'HTMLTextAreaElement',
    // iframe, etc.
  }

  // Check if the variable name matches a common element pattern
  const lowerName = name.toLowerCase()
  const elementType = elementTypeMap[lowerName]
  if (elementType && typeof globalThis !== 'undefined') {
    const ElementClass = (globalThis as any)[elementType]
    if (ElementClass?.prototype) {
      return introspectObject(ElementClass.prototype)
    }
  }

  return []
}

/**
 * Extract the full dotted member path before a dot, e.g. `todoApp.items.` ->
 * `todoApp.items`. Only plain identifier chains (no calls / index access) — good
 * enough to walk a live value for member completion.
 */
function getPathBeforeDot(source: string, dotPos: number): string | null {
  const before = source.slice(0, dotPos)
  const match = before.match(
    /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*$/
  )
  return match ? match[1].replace(/\s+/g, '') : null
}

/** Walk a dotted path against a bindings object, returning the resolved value. */
function resolvePath(path: string, bindings?: Record<string, any>): any {
  if (!bindings) return undefined
  const parts = path.split('.')
  let value: any = bindings[parts[0]]
  for (let i = 1; i < parts.length && value != null; i++) {
    try {
      value = value[parts[i]]
    } catch {
      return undefined
    }
  }
  return value
}

/**
 * Member completions for a dotted path resolved against live bindings — the
 * core of introspection-driven completion. `todoApp.items.` resolves the array
 * and introspects it (push/map/…). Single-segment names that don't resolve fall
 * back to the element-type heuristic.
 */
function getCompletionsFromPath(
  path: string,
  liveBindings?: Record<string, any>
): CMCompletion[] {
  const value = resolvePath(path, liveBindings)
  if (
    value != null &&
    (typeof value === 'object' || typeof value === 'function')
  ) {
    return introspectObject(value)
  }
  if (!path.includes('.')) {
    return getCompletionsFromLiveBinding(path, liveBindings)
  }
  return []
}

/**
 * Get a placeholder value for a parameter based on its type info
 * Returns a sensible default that can be used in snippet placeholders
 */
function getPlaceholderForParam(name: string, info: any): string {
  // First check for example value (from TJS colon syntax)
  if (info.example !== undefined && info.example !== null) {
    const ex = info.example
    if (typeof ex === 'string') return `'${ex}'`
    if (typeof ex === 'number' || typeof ex === 'boolean') return String(ex)
    if (Array.isArray(ex)) return JSON.stringify(ex)
    if (typeof ex === 'object') return JSON.stringify(ex)
    return String(ex)
  }

  // Then check for examples from schema metadata (use first as placeholder)
  const examples = info.type?.examples || info.examples
  if (Array.isArray(examples) && examples.length > 0) {
    const ex = examples[0]
    if (typeof ex === 'string') return `'${ex}'`
    if (typeof ex === 'number' || typeof ex === 'boolean') return String(ex)
    if (Array.isArray(ex)) return JSON.stringify(ex)
    if (typeof ex === 'object') return JSON.stringify(ex)
    return String(ex)
  }

  // Then check for explicit default value
  if (info.default !== undefined && info.default !== null) {
    const def = info.default
    if (typeof def === 'string') return `'${def}'`
    if (typeof def === 'number' || typeof def === 'boolean') return String(def)
    if (Array.isArray(def)) return JSON.stringify(def)
    if (typeof def === 'object') return JSON.stringify(def)
    return String(def)
  }

  // Otherwise generate based on type
  const kind = info.type?.kind || info.type?.type || 'any'
  switch (kind) {
    case 'string':
      return `'${name}'`
    case 'number':
      return '0'
    case 'boolean':
      return 'true'
    case 'null':
      return 'null'
    case 'array':
      return '[]'
    case 'object':
      return '{}'
    default:
      return name
  }
}

/**
 * Create TJS/AJS completion source.
 * Exported for headless testing — it touches only DOM-free CodeMirror APIs.
 */
export function tjsCompletionSource(config: AutocompleteConfig = {}) {
  return async (
    context: CMCompletionContext
  ): Promise<CompletionResult | null> => {
    try {
      // Get word at cursor
      const word = context.matchBefore(/[\w$]*/)
      if (!word) return null

      const source = context.state.doc.toString()
      const pos = context.pos

      // Don't complete inside strings or comments
      const skipRegions = findSkipRegions(source)
      if (isInSkipRegion(pos, skipRegions)) {
        return null
      }

      // Check context before cursor
      const lineStart = context.state.doc.lineAt(pos).from
      const lineBefore = source.slice(lineStart, word.from)
      const charBefore = source.slice(Math.max(0, word.from - 1), word.from)

      // Don't complete in the middle of a word unless explicit,
      // BUT always allow completion after a dot (for property access)
      if (word.from === word.to && !context.explicit && charBefore !== '.') {
        return null
      }

      let options: CMCompletion[] = []

      // After . - property completion
      if (charBefore === '.') {
        const before = source.slice(Math.max(0, word.from - 50), word.from)

        // Check for expect() matchers first
        if (/expect\s*\([^)]*\)\s*\.$/.test(before)) {
          options = EXPECT_MATCHERS
        } else {
          // Resolve the full dotted path so `todoApp.items.` works, not just
          // `todoApp.`. Curated/global completions are keyed by a single name.
          const path = getPathBeforeDot(source, word.from - 1)
          if (path) {
            if (!path.includes('.')) {
              options = getPropertyCompletions(path)
            }
            // Then introspect the live value the path resolves to in the sync
            // bindings (resolved imports).
            if (options.length === 0) {
              const liveBindings = config.getLiveBindings?.()
              options = getCompletionsFromPath(path, liveBindings)
            }
            // Finally, the introspection bridge: the user's REAL executed scope
            // (`todoApp.items` → the live array's members), incl. proxy members.
            if (options.length === 0 && config.getMembers) {
              const members = await config.getMembers(path)
              if (members && members.length) {
                options = members.map(memberToCompletion)
              }
            }
          }
        }
      }
      // After : - type context
      else if (/:\s*$/.test(lineBefore)) {
        options = TJS_TYPES
      }
      // After -> - return type context
      else if (/->\s*$/.test(lineBefore)) {
        options = TJS_TYPES
      }
      // General completions
      else {
        options = [
          ...TJS_COMPLETIONS,
          ...RUNTIME_COMPLETIONS,
          ...GLOBAL_COMPLETIONS,
          ...completionsFromScope(source, pos),
        ]

        // Add metadata-based completions if available
        const metadata = config.getMetadata?.()
        if (metadata) {
          for (const [name, meta] of Object.entries(metadata)) {
            // Build parameter list with types for display
            const paramEntries = meta.params ? Object.entries(meta.params) : []
            const paramList = paramEntries
              .map(([pName, pInfo]: [string, any]) => {
                const pType = pInfo.type?.kind || pInfo.type?.type || 'any'
                const optional = !pInfo.required
                return optional ? `${pName}?: ${pType}` : `${pName}: ${pType}`
              })
              .join(', ')

            // Build snippet with example values as placeholders
            const snippetParams = paramEntries
              .map(([pName, pInfo]: [string, any], i) => {
                // Use default value or generate placeholder based on type
                const placeholder = getPlaceholderForParam(pName, pInfo)
                return `\${${i + 1}:${placeholder}}`
              })
              .join(', ')

            // Handle both { type: 'string' } and { kind: 'string' } formats
            const returnType =
              meta.returns?.type || meta.returns?.kind || 'void'

            // Build info string with description and parameter examples
            let infoText = meta.description || ''
            for (const [pName, pInfo] of paramEntries as [string, any][]) {
              const pExamples = pInfo.type?.examples || pInfo.examples
              if (Array.isArray(pExamples) && pExamples.length > 0) {
                const formatted = pExamples
                  .map((ex: any) =>
                    typeof ex === 'string' ? `'${ex}'` : String(ex)
                  )
                  .join(', ')
                infoText += `${infoText ? '\n' : ''}${pName}: e.g. ${formatted}`
              }
            }

            options.push(
              snippetCompletion(`${name}(${snippetParams})`, {
                label: name,
                type: 'function',
                detail: `(${paramList}) -> ${returnType}`,
                info: infoText || undefined,
                boost: 2, // Boost user-defined functions above globals
              })
            )
          }
        }
      }

      if (options.length === 0) return null

      return {
        from: word.from,
        options,
        validFor: /^[\w$]*$/,
      }
    } catch (e) {
      // Don't let autocomplete errors break the editor
      console.warn('TJS autocomplete error:', e)
      return null
    }
  }
}

/**
 * The language support `javascript(config)` builds, WITHOUT its completion
 * sources (GitHub #13).
 *
 * `javascript()` registers a keyword/snippet list and `localCompletionSource`
 * as language data. We used to keep them and hide them behind
 * `autocompletion({ override: [ours] })`. That kept the popup clean, but
 * `state.languageDataAt('autocomplete', pos)`, which is how an integration asks
 * what completes here and how sources compose, kept answering with the JS
 * sources, so a working editor looked broken to anyone who probed it. Leaving
 * them out is what lets our source be the only language-data source without an
 * override, so nothing is shown twice.
 *
 * This mirrors `javascript()` (same language per dialect, `autoCloseTags` for
 * JSX). `language-data.test.ts` compares the two for every dialect, so a
 * `@codemirror/lang-javascript` release that adds language data or an input
 * handler to `javascript()` fails a test rather than going missing from our
 * editor unnoticed.
 */
function javascriptWithoutCompletion(config: {
  jsx?: boolean
  typescript?: boolean
}): LanguageSupport {
  const language = config.jsx
    ? config.typescript
      ? tsxLanguage
      : jsxLanguage
    : config.typescript
    ? typescriptLanguage
    : javascriptLanguage
  return new LanguageSupport(language, config.jsx ? autoCloseTags : [])
}

/**
 * Our completion source as the language's `autocomplete` data, plus the
 * autocomplete plugin to run it.
 *
 * No `override`: it replaces language-data sources inside the plugin, which
 * hid the configured source from `languageDataAt`, ignored any source an
 * integrator registered as language data, and made an integrator's own
 * `autocompletion({ override })` throw "Config merge conflict for field
 * override". All four JavaScript dialects share `javascriptLanguage.data`,
 * which is also where `javascript()` registers its sources.
 */
function tjsCompletion(config: AutocompleteConfig = {}): Extension {
  return [
    javascriptLanguage.data.of({ autocomplete: tjsCompletionSource(config) }),
    autocompletion(),
  ]
}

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
export function ajsEditorExtension(
  config: {
    jsx?: boolean
    typescript?: boolean
    autocomplete?: AutocompleteConfig
  } = {}
): Extension {
  return [
    javascriptWithoutCompletion(config),
    // Syntax highlighting comes from customSetup (defaultHighlightStyle with fallback)
    // or from the active theme (e.g. oneDark)
    forbiddenHighlighter,
    tryWithoutCatchHighlighter,
    ajsTheme,
    tjsCompletion(config.autocomplete || {}),
  ]
}

// Alias for backwards compatibility
export { ajsEditorExtension as ajs }

/**
 * TJS editor extension - like AJS but with fewer restrictions
 * Allows: import/export, async/await, throw
 *
 * Completion is wired as in `ajsEditorExtension`: one language-data source,
 * reachable through `state.languageDataAt('autocomplete', pos)`.
 */
export function tjsEditorExtension(
  config: {
    jsx?: boolean
    typescript?: boolean
    autocomplete?: AutocompleteConfig
  } = {}
): Extension {
  return [
    javascriptWithoutCompletion(config),
    // Syntax highlighting comes from customSetup (defaultHighlightStyle with fallback)
    // or from the active theme (e.g. oneDark)
    tjsForbiddenHighlighter, // Use TJS forbidden list (more permissive)
    tryWithoutCatchHighlighter,
    ajsTheme,
    tjsCompletion(config.autocomplete || {}),
  ]
}

/**
 * AsyncJS language support wrapped as LanguageSupport
 * Use this if you need access to the language object
 */
export function ajsLanguage(
  config: { jsx?: boolean; typescript?: boolean } = {}
): LanguageSupport {
  const jsLang = javascript({ jsx: config.jsx, typescript: config.typescript })
  return new LanguageSupport(jsLang.language, [
    forbiddenHighlighter,
    tryWithoutCatchHighlighter,
    ajsTheme,
  ])
}

export { FORBIDDEN_KEYWORDS }
