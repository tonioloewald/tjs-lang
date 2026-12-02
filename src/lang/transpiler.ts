/**
 * TJS Transpiler - Core transpilation without TS compiler
 *
 * This is the lightweight entry point for TJS/AJS transpilation.
 * Does NOT include fromTS (which requires the full TypeScript compiler).
 *
 * For TS -> TJS conversion, use the full bundle or import fromTS separately.
 *
 * NOTE: We import directly from source files, NOT from ./index, because
 * ./index imports from-ts.ts which pulls in the TypeScript compiler (~4MB).
 */

// Core transpiler functions - imported directly to avoid TS compiler
export { transpile, ajs, tjs, createAgent, getToolDefinitions } from './core'

// Parser — TJS's.
export { parse, preprocess, extractTDoc } from './parser'

// Make an ES module's code runnable as a script body, by PARSING (literal-safe). tosijs-ui
// runs live examples as an async function body and ships no parser of its own (#3109).
export { stripExports } from './strip-exports'

// Parser — AJS's. Exported beside TJS's because the pair IS the split, and because the
// 0.13.10 CHANGELOG tells `vmTarget` callers to migrate to `parseAgentSource()` "from
// `tjs-lang/lang`" — which was false in all three export conditions until this line existed.
// A migration instruction naming an export that is not there sends the caller to the main
// entry instead (~91 KB raw more), landing the cost on exactly the people the release broke.
export { parseAgentSource, preprocessAgentSource } from './parser-agent'

// Dialect resolution for file-based tooling (extension → dialect)
export {
  dialectForFilename,
  dialectForSource,
  hasConversionMarker,
  sourceKindForFilename,
  type Dialect,
  type SourceKind,
} from './dialect'

// Predicate-safety: verify a cluster of pure, synchronous, composable predicates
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

// Predicate-aware JSON-Schema: the `$predicate` keyword (computational types)
export {
  compilePredicateSchema,
  validatePredicateSchema,
  type PredicateSchema,
  type SchemaError,
  type SchemaValidationResult,
  type PredicateSchemaOptions,
} from './predicate-schema'

// AST emitter
export { transformFunction } from './emitters/ast'

// .d.ts emitter — the express-controlled migration bridge for a TS importer
// graph (see ../tosijs/TJS-PORT-DX.md). Needs to be reachable from `tjs-lang/lang`.
export {
  generateDTS,
  typeDescriptorToTS,
  type GenerateDTSOptions,
} from './emitters/dts'

// JS emitter (TJS -> JS)
export { transpileToJS } from './emitters/js'
export type {
  TJSTranspileOptions,
  TJSTranspileResult,
  TJSTypeInfo,
} from './emitters/js'

// Type inference
export * from './inference'

// Schema
export { Schema } from './schema'

// JSON Schema
//
// `src/lang/index.ts` has always exported these, but THIS file is what the
// `tjs-lang/lang` subpath actually resolves to — so the documented
// `import { functionMetaToJSONSchema } from 'tjs-lang/lang'` (CLAUDE.md, and
// examples/json-schema.tjs) failed with "Export not found". The two lang
// surfaces had drifted. `json-schema.ts` imports nothing but a type, so it costs
// the lean TS-free bundle nothing.
export {
  typeDescriptorToJSONSchema,
  exampleToJSONSchema,
  functionMetaToJSONSchema,
  type JSONSchemaObject,
} from './json-schema'

// Linter
export { lint } from './linter'
export type { LintResult, LintDiagnostic, LintOptions } from './linter'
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

// Tests
export {
  extractTests,
  assertFunction,
  expectFunction,
  testUtils,
} from './tests'
export type {
  ExtractedTest,
  ExtractedMock,
  TestExtractionResult,
} from './tests'

// Runtime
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
} from './runtime'
export type { TJSError } from './runtime'

// WASM readiness, the enable switch and per-module status (#11). Here as well as in
// `tjs-lang/runtime` because this is also the self-contained browser bundle, where a host page
// that transpiles live examples drives WASM from.
export {
  wasmReady,
  isWasmEnabled,
  setWasmEnabled,
  wasmStatus,
  type WasmStatus,
  type WasmModuleStatus,
  type WasmModuleState,
} from './wasm-runtime'

// Types
export type {
  TypeDescriptor,
  ParameterDescriptor,
  FunctionSignature,
  TranspileOptions,
  TranspileResult,
  TranspileWarning,
  PredicateVerification,
} from './types'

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
