/**
 * TJS Core - Essential transpiler functions without TypeScript dependency
 *
 * This module provides the core AJS transpilation functions.
 * Import from here (not ./index) to avoid pulling in the TS compiler.
 */

import { sourceBytesOver } from '../vm/admission'
import type { SeqNode } from '../builder'
import type {
  TranspileOptions,
  TranspileResult,
  FunctionSignature,
} from './types'
import { extractFunctions } from './parser'
import { parseAgentSource } from './parser-agent'
import { transformFunction } from './emitters/ast'
import { admitsUndefined, typeDescriptorToJSONSchema } from './json-schema'
import {
  transpileToJS,
  type TJSTranspileResult,
  type TJSTranspileOptions,
} from './emitters/js'

export * from './types'
export {
  parse,
  preprocess,
  extractTDoc,
  validateSingleFunction,
  extractFunctions,
} from './parser'
export { parseAgentSource, preprocessAgentSource } from './parser-agent'
export { transformFunction } from './emitters/ast'

/**
 * Transpile JavaScript source code to Agent99 AST
 */
export function transpile(
  source: string,
  options: TranspileOptions = {}
): TranspileResult {
  // Opt-in admission for in-process transpiles of UNTRUSTED source — the path vm.run(source)'s
  // deprecation recommends had no cap at all (0.14.0 final re-review 10).
  const maxSourceBytes = options.maxSourceBytes
  if (maxSourceBytes !== undefined) {
    const over = sourceBytesOver(source, maxSourceBytes)
    if (over !== null)
      throw new Error(
        `Source is ${over} bytes, over the ${maxSourceBytes}-byte limit (maxSourceBytes). ` +
          `Parsing runs before any budget, so oversized untrusted source is refused.`
      )
  }
  const {
    ast: program,
    returnTypes,
    originalSource,
    requiredValueOffsets,
    requiredParams,
  } = (options.parsed as ReturnType<typeof parseAgentSource> | undefined) ??
  parseAgentSource(source, { filename: options.filename })

  const { entry, helpers } = extractFunctions(program, options.filename)
  // The ENTRY's annotation is the agent's declared result. The parser's `returnType` is the
  // FIRST function's, which in an agent with helpers is a helper's (#3834).
  const entryName = entry.id?.name
  const returnType =
    entryName && returnTypes ? returnTypes[entryName] : undefined

  const { ast, signature, warnings } = transformFunction(
    entry,
    originalSource,
    returnType,
    options,
    requiredParams,
    helpers.size > 0 ? helpers : undefined,
    requiredValueOffsets,
    returnTypes ?? undefined
  )

  // The entry is the LAST function. One that another function calls is almost certainly a
  // helper written after the agent (#4107): the run then fails with a generic input message,
  // because the agent's arguments reach the wrong function.
  if (entryName && helpers.size > 0) {
    const caller = [...helpers.values()].find((h) =>
      callsName(h.body, entryName)
    )
    if (caller)
      warnings.push({
        message:
          `'${entryName}' is the entry (the last function), but '${caller.id?.name}' calls it ` +
          `as a helper. If '${caller.id?.name}' is the agent, move it to the end of the file.`,
        line: caller.loc?.start.line ?? 1,
        column: caller.loc?.start.column ?? 0,
      })
  }

  return {
    ast: ast as SeqNode,
    signature,
    warnings,
  }
}

/**
 * Transpile AJS source and return just the AST.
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
  const source = sourceOrStrings.reduce(
    (acc, str, i) =>
      acc + str + (values[i] !== undefined ? String(values[i]) : ''),
    ''
  )
  return transpile(source).ast
}

/**
 * Create a function with attached signature for introspection.
 *
 * TRUSTED source only (your own): no size cap applies. For untrusted source, use
 * `transpile(source, { maxSourceBytes })` OUTSIDE the VM host, and run the AST with
 * `tjs-lang/vm-ast` — see the Security Model in CLAUDE.md and the 0.14.0 CHANGELOG.
 */
export function createAgent(
  source: string,
  vm: {
    run: (ast: any, args: any, options?: any) => Promise<any>
    atoms?: Record<string, { op: string; inputSchema?: unknown }>
  },
  runOptions?: { fuel?: number; capabilities?: any },
  /** Compile-time builders the source may use (`{ pattern }`): see `TranspileOptions.builders`. */
  options?: { builders?: Record<string, unknown> }
): ((args: Record<string, any>) => Promise<any>) & {
  signature: FunctionSignature
  ast: SeqNode
} {
  // checked against the atoms of the VM it will run on (twenty-third re-review)
  const { ast, signature } = transpile(source, {
    atoms: vm.atoms,
    builders: options?.builders,
  })

  const agent = async (args: Record<string, any>) => {
    const result = await vm.run(ast, args, runOptions)
    return result.result
  }

  ;(agent as any).signature = signature
  ;(agent as any).ast = ast

  return agent as any
}

/**
 * An agent's parameters as a tool definition's `parameters` schema. The one renderer every JSON
 * Schema of a type uses (`typeDescriptorToJSONSchema`), read as the agent's contract reads it:
 * `{ x = null }` is anything, and a member that admits `undefined` is optional. This module had
 * its own partial copy, which rendered an integer or a literal set as `{}` and listed an optional
 * parameter as required (docs-swarm A3.6; the 0.14.2 review's renderer drift). `jsonOnly`: an
 * LLM's tool call is JSON, so `| undefined` is said by `required` alone.
 */
export function toolParameters(sig: FunctionSignature): {
  type: 'object'
  properties: Record<string, any>
  required: string[]
} {
  const properties: Record<string, any> = {}
  const required: string[] = []
  for (const [paramName, param] of Object.entries(sig.parameters)) {
    properties[paramName] = typeDescriptorToJSONSchema(param.type, {
      nullMeansAny: true,
      jsonOnly: true,
    })
    if (param.description) properties[paramName].description = param.description
    if (param.required && !admitsUndefined(param.type)) required.push(paramName)
  }
  return { type: 'object', properties, required }
}

/**
 * Get tool definitions from a set of agent functions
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
    return {
      type: 'function' as const,
      function: {
        name,
        description: sig.description,
        parameters: toolParameters(sig),
      },
    }
  })
}

/**
 * Transpile TJS source to JavaScript with type metadata.
 * Works as both a function and a tagged template literal.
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

/** Does this subtree call `name(…)` directly? A plain walk: core.ts takes no walker dependency. */
function callsName(node: any, name: string): boolean {
  if (!node || typeof node !== 'object') return false
  if (
    node.type === 'CallExpression' &&
    node.callee?.type === 'Identifier' &&
    node.callee.name === name
  )
    return true
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue
    const v = node[key]
    if (
      Array.isArray(v) ? v.some((c) => callsName(c, name)) : callsName(v, name)
    )
      return true
  }
  return false
}
