/**
 * AsyncJS Transpiler
 *
 * Transforms AsyncJS ("Better JavaScript") into tjs-lang AST.
 *
 * @example
 * ```typescript
 * import { ajs, transpile } from 'tjs-lang'
 *
 * // Simple function
 * const ast = ajs(`
 *   function greet({ name }) {
 *     let msg = template({ tmpl: 'Hello {{name}}', vars: { name } })
 *     return { msg }
 *   }
 * `)
 *
 * // Execute
 * const vm = new AgentVM()
 * await vm.run(ast, { name: 'World' })
 * ```
 */

import type { SeqNode } from '../builder'
import type {
  TranspileOptions,
  TranspileResult,
  FunctionSignature,
} from './types'

export * from './types'
export {
  parse,
  preprocess,
  extractTDoc,
  validateSingleFunction,
  extractFunctions,
} from './parser'
// AJS's parser. Exported next to `parse` deliberately: the pair is the visible form of the
// split, and a caller compiling agent source should reach for this one. See `parser-agent.ts`.
export { parseAgentSource, preprocessAgentSource } from './parser-agent'
export {
  dialectForFilename,
  dialectForSource,
  hasConversionMarker,
  sourceKindForFilename,
  type Dialect,
  type SourceKind,
} from './dialect'
export {
  verifyPredicate,
  compilePredicate,
  emitVerifiedPredicate,
  createPredicateEvaluator,
  trustPredicate,
  isTrustedPredicate,
  suggest,
  effectfulFromAtoms,
  formatPredicateDiagnostics,
  PredicateFuelExhausted,
  type PredicateDiagnostic,
  type PredicateVerifyResult,
  type VerifyPredicateOptions,
  type CompilePredicateOptions,
  type EmitPredicateResult,
  type PredicateEvaluatorOptions,
  type Suggestion,
  type SuggestOptions,
} from './predicate'
export {
  canonicalizePredicate,
  predicateKey,
  PredicateNotVerifiedError,
  type CanonicalPredicate,
} from './predicate-canonical'
export {
  compilePredicateSchema,
  validatePredicateSchema,
  type PredicateSchema,
  type SchemaError,
  type SchemaValidationResult,
  type PredicateSchemaOptions,
} from './predicate-schema'
export { transformFunction } from './emitters/ast'
export {
  transpileToJS,
  stripModuleSyntax,
  stripTjsPreamble,
  type TJSTranspileOptions,
  type TJSTranspileResult,
  type TJSTypeInfo,
} from './emitters/js'
export {
  generateDTS,
  typeDescriptorToTS,
  type GenerateDTSOptions,
} from './emitters/dts'
// `fromTS` is intentionally NOT re-exported here: it pulls the TypeScript
// compiler (~4-10MB, only a devDependency) into the main `tjs-lang` entry, which
// crashes Node consumers that don't have `typescript` installed with
// `Cannot find package 'typescript'` (and pulls TS at import time, breaking
// constrained runtimes like Cloud Run). Import the value from the dedicated,
// documented subpath instead:
//   import { fromTS } from 'tjs-lang/lang/from-ts'
// The types are safe to re-export — `export type` is erased at build time, so it
// adds no runtime dependency.
export type { FromTSOptions, FromTSResult } from './emitters/from-ts'
export * from './inference'
export { Schema } from './schema'
export {
  typeDescriptorToJSONSchema,
  exampleToJSONSchema,
  functionMetaToJSONSchema,
  type JSONSchemaObject,
} from './json-schema'
export { MetadataCache, getGlobalCache, setGlobalCache } from './metadata-cache'
export {
  lint,
  type LintResult,
  type LintDiagnostic,
  type LintOptions,
} from './linter'
// The diagnostic codes (#4585): one table, the structured `Diagnostic` `tjs()` returns as
// `result.diagnostics`, and the codes `// tjs-ignore` accepts.
export {
  DIAGNOSTIC_CODES,
  SUPPRESSIBLE_CODES,
  diagnosticText,
  isDiagnosticCode,
} from './diagnostics'
export type {
  Diagnostic,
  DiagnosticCode,
  DiagnosticCodeInfo,
  DiagnosticKind,
  DiagnosticSeverity,
} from './diagnostics'
export {
  generateDocs,
  generateDocsMarkdown,
  type DocResult,
  type DocItem,
  type FunctionTypeInfo,
  type ParamTypeInfo,
} from './docs'
export {
  ModuleLoader,
  moduleLoaderFor,
  inMemoryFileSystem,
  type ModuleLoaderOptions,
  type FileSystem,
  type LoadedModule,
  type LoadedSource,
  type ImportEntry,
  type ExportEntry,
} from './module-loader'
// The cache `moduleLoaderFor` shares across a run's files (its fourth argument takes one).
export { TestImportCache } from './test-imports'
export {
  extractTests,
  assertFunction,
  expectFunction,
  testUtils,
  type ExtractedTest,
  type ExtractedMock,
  type TestExtractionResult,
} from './tests'
export {
  runtime,
  installRuntime,
  isError,
  error,
  typeOf,
  checkType,
  validateArgs,
  wrap,
  emitRuntimeWrapper,
  TJS_VERSION,
  type TJSError,
} from './runtime'
export {
  wasmReady,
  isWasmEnabled,
  setWasmEnabled,
  wasmStatus,
  type WasmStatus,
  type WasmModuleStatus,
  type WasmModuleState,
} from './wasm-runtime'
export {
  compileToWasm,
  instantiateWasm,
  registerWasmBlock,
  compileWasmBlocks,
  type WasmCompileResult,
} from './wasm'
export type { WasmBlock } from './parser'
export {
  Eval,
  SafeFunction,
  type EvalOptions,
  type SafeFunctionOptions,
} from './eval'
// Note: MetadataCache, getGlobalCache, setGlobalCache already exported above
export {
  hashSource,
  hashSourceSync,
  type CacheEntry,
  type CachedTranspileResult,
  type CachedTJSResult,
  type CacheStats,
} from './metadata-cache'

// Re-import for local use in this file
import { MetadataCache, getGlobalCache } from './metadata-cache'
import { typeDescriptorToJSONSchema } from './json-schema'

// ONE `transpile`: this module used to carry its own copy of core's, and the two drifted —
// this one never got `requiredValueOffsets`, `parsed`, or the `maxSourceBytes` admission that
// the vm.run(source) deprecation's recommended path needs (0.14.0 final re-review 10). The
// other twins here (`ajs`, `tjs`, `createAgent`, `getToolDefinitions`) are tracked in TODO.md.
import { transpile } from './core'
export { transpile }

/**
 * Transpile AsyncJS source and return just the AST.
 * Works as both a function and a tagged template literal.
 *
 * @example
 * ```typescript
 * // As a function
 * const ast = ajs(`
 *   function agent({ topic }) {
 *     let results = search({ query: topic })
 *     return { results }
 *   }
 * `)
 *
 * // As a tagged template literal
 * const ast2 = ajs`
 *   function greet({ name }) {
 *     let msg = template({ tmpl: 'Hello {{name}}', vars: { name } })
 *     return { msg }
 *   }
 * `
 * ```
 *
 * TRUSTED source only (your own): no size cap applies. For untrusted source, use
 * `transpile(source, { maxSourceBytes })` OUTSIDE the VM host, and run the AST with
 * `tjs-lang/vm-ast` — see the Security Model in CLAUDE.md and the 0.14.0 CHANGELOG.
 */
export function ajs(strings: TemplateStringsArray, ...values: any[]): SeqNode
export function ajs(source: string): SeqNode
export function ajs(
  sourceOrStrings: string | TemplateStringsArray,
  ...values: any[]
): SeqNode {
  if (typeof sourceOrStrings === 'string') {
    return transpile(sourceOrStrings).ast
  }
  // Tagged template literal
  const source = sourceOrStrings.reduce(
    (acc, str, i) =>
      acc + str + (values[i] !== undefined ? String(values[i]) : ''),
    ''
  )
  return transpile(source).ast
}

/**
 * Transpile TJS source to JavaScript with type metadata.
 * Works as both a function and a tagged template literal.
 *
 * @example
 * ```typescript
 * // As a function
 * const result = tjs(`
 *   function greet(name: 'world') -> '' {
 *     return \`Hello, \${name}!\`
 *   }
 * `)
 * console.log(result.code)
 * // function greet(name = 'world') { return \`Hello, \${name}!\` }
 * // greet.__tjs = { params: { name: { type: 'string', required: true } }, returns: { type: 'string' } }
 *
 * // As a tagged template literal
 * const result2 = tjs`
 *   function add(a: 0, b: 0) -> 0 {
 *     return a + b
 *   }
 * `
 * ```
 */
import {
  transpileToJS,
  type TJSTranspileResult,
  type TJSTranspileOptions,
} from './emitters/js'

/**
 * Transpile TJS source to JavaScript (see the documentation above).
 *
 * TRUSTED source only (your own): no size cap applies. For untrusted source, use
 * `transpile(source, { maxSourceBytes })` OUTSIDE the VM host, and run the AST with
 * `tjs-lang/vm-ast` — see the Security Model in CLAUDE.md and the 0.14.0 CHANGELOG.
 */
export function tjs(
  strings: TemplateStringsArray,
  ...values: any[]
): TJSTranspileResult
export function tjs(
  source: string,
  options?: TJSTranspileOptions
): TJSTranspileResult
export function tjs(
  sourceOrStrings: string | TemplateStringsArray,
  optionsOrFirstValue?: TJSTranspileOptions | any,
  ...restValues: any[]
): TJSTranspileResult {
  if (typeof sourceOrStrings === 'string') {
    return transpileToJS(
      sourceOrStrings,
      optionsOrFirstValue as TJSTranspileOptions
    )
  }
  // Tagged template literal
  const values =
    optionsOrFirstValue !== undefined
      ? [optionsOrFirstValue, ...restValues]
      : restValues
  const source = sourceOrStrings.reduce(
    (acc, str, i) =>
      acc + str + (values[i] !== undefined ? String(values[i]) : ''),
    ''
  )
  return transpileToJS(source)
}

// ============================================================================
// Cached transpilation functions
// ============================================================================

/**
 * Transpile with caching support
 *
 * Uses IndexedDB to cache transpilation results. On cache hit,
 * returns immediately without re-parsing. Particularly useful for
 * playground editors and development workflows.
 *
 * @example
 * ```typescript
 * const cache = new MetadataCache()
 * await cache.open()
 *
 * // First call: parses and caches
 * const result1 = await transpileWithCache(source, {}, cache)
 *
 * // Second call: returns from cache
 * const result2 = await transpileWithCache(source, {}, cache)
 * ```
 */
export async function transpileWithCache(
  source: string,
  options: TranspileOptions = {},
  cache?: MetadataCache
): Promise<TranspileResult> {
  const effectiveCache = cache ?? (await getGlobalCache())

  // Try cache first
  const cached = await effectiveCache.getTranspile(source)
  if (cached) {
    return {
      ast: cached.ast,
      signature: cached.signature,
      warnings: cached.warnings,
    }
  }

  // Cache miss - transpile
  const result = transpile(source, options)

  // Store in cache (don't await - fire and forget)
  effectiveCache.setTranspile(source, {
    ast: result.ast,
    signature: result.signature,
    warnings: result.warnings,
  })

  return result
}

/**
 * Transpile TJS to JavaScript with caching support
 *
 * @example
 * ```typescript
 * const cache = new MetadataCache()
 * await cache.open()
 *
 * // First call: transpiles and caches
 * const result1 = await tjsWithCache(source, {}, cache)
 *
 * // Second call: returns from cache
 * const result2 = await tjsWithCache(source, {}, cache)
 * ```
 */
export async function tjsWithCache(
  source: string,
  options: import('./emitters/js').TJSTranspileOptions = {},
  cache?: MetadataCache
): Promise<import('./emitters/js').TJSTranspileResult> {
  const effectiveCache = cache ?? (await getGlobalCache())

  // Try cache first
  const cached = await effectiveCache.getTJS(source)
  // An entry without `prelude`/`body` predates them: re-transpile rather than guess.
  if (cached && cached.prelude !== undefined && cached.body !== undefined) {
    return {
      code: cached.code,
      prelude: cached.prelude,
      body: cached.body,
      types: cached.types,
      metadata: cached.types, // alias
      testRunner: cached.testRunner,
      testCount: cached.testCount,
      warnings: cached.warnings,
      diagnostics: cached.diagnostics,
    }
  }

  // Cache miss - transpile
  const result = transpileToJS(source, options)

  // Store in cache (don't await - fire and forget)
  effectiveCache.setTJS(source, {
    code: result.code,
    prelude: result.prelude,
    body: result.body,
    types: result.types,
    testRunner: result.testRunner,
    testCount: result.testCount,
    warnings: result.warnings,
    diagnostics: result.diagnostics,
  })

  return result
}

// ONE createAgent, from ./core: two copies had to be edited in lockstep (rc.2 twenty-fourth
// re-review), and the `transpile` copies already drifted that way once.
export { createAgent } from './core'

/**
 * Get tool definitions from a set of agent functions
 *
 * This converts function signatures to OpenAI-compatible tool definitions.
 *
 * @example
 * ```typescript
 * const search = createAgent(searchSource, vm)
 * const summarize = createAgent(summarizeSource, vm)
 *
 * const tools = getToolDefinitions({ search, summarize })
 * // Ready to pass to LLM API
 * ```
 */
export function getToolDefinitions(
  agents: Record<string, { signature: FunctionSignature }>
): Array<{
  type: 'function'
  function: {
    name: string
    description?: string
    parameters: {
      type: 'object'
      properties: Record<string, any>
      required: string[]
    }
  }
}> {
  return Object.entries(agents).map(([name, agent]) => {
    const sig = agent.signature

    const properties: Record<string, any> = {}
    const required: string[] = []

    for (const [paramName, param] of Object.entries(sig.parameters)) {
      properties[paramName] = typeDescriptorToJSONSchema(param.type)
      if (param.description) {
        properties[paramName].description = param.description
      }
      if (param.required) {
        required.push(paramName)
      }
    }

    return {
      type: 'function' as const,
      function: {
        name: sig.name || name,
        description: sig.description,
        parameters: {
          type: 'object' as const,
          properties,
          required,
        },
      },
    }
  })
}

// Graduation: converted file -> native TJS. Exported because it is the documented second
// half of `tjs convert`, and a consumer upgrading a codebase needs it as much as we do.
export { graduate } from './graduate'
export type { GraduateResult } from './graduate'
export { switchToGiven } from './switch-to-given'
export type { SwitchToGivenResult } from './switch-to-given'

// TJS's own doc-comment grammar (`/# … #/`): literal-masked and nestable, so a doc system
// reads a .tjs file's documentation the way the language does, not with a second scanner
// that reads a `/#/` regex and a later "#/" string as one comment (#3604, for tosijs-ui).
export { findDocCommentSpans, extractDocComments } from '../strip-comments'
