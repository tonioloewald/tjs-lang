/**
 * ESTree to Agent99 AST Transformer
 *
 * Converts parsed JavaScript into Agent99's JSON AST format.
 */

import { contractOf, type AtomContract } from '../atom-contract'
import { CORE_ATOM_INPUTS } from '../../vm/core-atom-inputs'
import {
  chainRoot,
  buildChain,
  builtData,
  literalAst,
  NONE,
  MAX_BUILDER_CALLS,
} from '../builders'
import type {
  Statement,
  Expression,
  FunctionDeclaration,
  BlockStatement,
  VariableDeclaration,
  ExpressionStatement,
  IfStatement,
  WhileStatement,
  ForOfStatement,
  TryStatement,
  ReturnStatement,
  CallExpression,
  AssignmentExpression,
  BinaryExpression,
  LogicalExpression,
  MemberExpression,
  Identifier,
  Literal,
  TemplateLiteral,
  ArrayExpression,
  ObjectExpression,
} from 'acorn'
import { parse as parseJS } from 'acorn'
import { AST_VERSION, AST_VERSION_KEY } from '../../vm/ast-version'
import { GUEST_METHODS } from '../../vm/guest-methods'
import type { BaseNode } from '../../builder'
import type { ExprNode } from '../../runtime'
import type {
  TransformContext,
  TranspileOptions,
  FunctionSignature,
  ParameterDescriptor,
  TypeDescriptor,
  TranspileWarning,
} from '../types'
import {
  TranspileError,
  getLocation,
  createChildContext,
  lookupVariable,
} from '../types'
import { orInType, orInTypeMessage, typeText } from '../type-or'
import {
  parseParameter,
  inferTypeFromValue,
  parseReturnType,
  typeForName,
} from '../inference'
import { extractTDoc } from '../parser'
import { AWAIT_REMEDY } from '../parser-agent'
import { admitsUndefined, typeDescriptorToJSONSchema } from '../json-schema'

/**
 * Why an agent's contract refuses a type, with the remedy. The rendering itself is the one
 * every JSON Schema of a type uses (`typeDescriptorToJSONSchema`, json-schema.ts): this emitter
 * and `functionMetaToJSONSchema` had separate copies, and they drifted (0.14.2 review). What is
 * AJS's own is only this: what a guest contract cannot carry, and that `null` reads as "any".
 */
function agentRefusal(type: TypeDescriptor): string {
  switch (type.kind) {
    case 'string':
      return (
        `a regex example (${type.pattern}) cannot be part of an agent's contract: ` +
        `guest schemas may not carry host regex patterns. Take a string ('') and check ` +
        `it in the body (a string method, or a pattern atom).`
      )
    case 'bigint':
    case 'literal-union':
      return (
        `an agent's inputs and result are JSON, which has no bigint. Take a string ('') or a ` +
        `number (0) and convert it in the body.`
      )
    case 'function':
      return (
        `an agent's inputs and result are JSON, which cannot carry a function. Pass data, and ` +
        `give the agent the behaviour as an atom (a capability) instead.`
      )
    default:
      return (
        `the named type ${
          type.typeName ?? ''
        } cannot be checked in an agent's ` +
        `contract. Use an example value instead.`
      )
  }
}

/** A declared AJS input or result type as the JSON Schema the VM validates against. */
function typeToJsonSchema(
  type: TypeDescriptor,
  refuse: (why: string) => never
): any {
  return typeDescriptorToJSONSchema(type, {
    // null as a default value means "any type, defaulting to null" (`{ x = null }`)
    nullMeansAny: true,
    refuse: (t) => refuse(agentRefusal(t)),
  })
}

/**
 * The agent's declared RESULT as JSON Schema (#3834): what `vm.run` holds its result to.
 * An agent returns an object, so a declared result that is not one can never be met, and is
 * refused here rather than failing every run.
 */
function returnTypeToJsonSchema(
  type: TypeDescriptor,
  refuse: (why: string) => never
): any {
  const objectLike = (t: TypeDescriptor): boolean =>
    t.kind === 'object' ||
    t.kind === 'any' ||
    (t.kind === 'union' && (t.members ?? []).every(objectLike))
  if (!objectLike(type))
    refuse(
      `an agent returns an object, so a declared ${type.kind} result can never be met. ` +
        `Declare the object it returns, e.g. ): { value: 0 }`
    )
  return typeToJsonSchema(type, refuse)
}

/**
 * Convert function parameters to JSON Schema for input validation
 */
function parametersToJsonSchema(
  parameters: Record<string, ParameterDescriptor>,
  refuse: (name: string, why: string) => never
): any {
  const properties: Record<string, any> = {}
  const required: string[] = []

  for (const [name, param] of Object.entries(parameters)) {
    properties[name] = typeToJsonSchema(param.type, (why) => refuse(name, why))
    // `| undefined` makes a parameter optional, as it makes a declared result's member optional
    // (#4106): a parameter `note: '' | undefined` used to stay required.
    if (param.required && !admitsUndefined(param.type)) {
      required.push(name)
    }
  }

  return {
    type: 'object',
    properties,
    required: required.length > 0 ? required : undefined,
    // NO DECLARED PARAMETERS MEANS UNCONSTRAINED, NOT FORBIDDEN.
    //
    // Closing an EMPTY property set says "this agent accepts no arguments at all",
    // which is a much stronger claim than "none were declared" — and it is wrong for
    // the case that hit it: `Eval` builds an agent whose caller supplies an arbitrary
    // context bag (`{a: 1, b: 2}`), so its schema said "nothing permitted" while its
    // whole job was accepting whatever it was given.
    //
    // That mismatch shipped because tosijs-schema 1.4.0 did not enforce
    // `additionalProperties: false`. So neither the declared check NOR any check was
    // running, and `Eval` validated its context args not at all. 1.5.0 enforces it and
    // the bug surfaced immediately — the upgrade did not break us, it found us.
    //
    // Declared parameters still close the object; that is a real contract the author
    // wrote. This only stops an EMPTY one from asserting something nobody meant.
    additionalProperties:
      Object.keys(properties).length === 0 ? undefined : false,
  }
}

/**
 * Transform a function declaration into Agent99 AST
 */
export function transformFunction(
  func: FunctionDeclaration,
  source: string,
  returnTypeAnnotation: string | undefined,
  options: TranspileOptions = {},
  requiredParamsFromPreprocess?: Set<string>,
  helpers?: Map<string, FunctionDeclaration>,
  requiredValueOffsets?: Set<number>,
  helperReturnTypes?: Record<string, string>
): {
  ast: BaseNode
  signature: FunctionSignature
  warnings: TranspileWarning[]
} {
  // Extract TDoc (/*# ... */) comments
  const tdoc = extractTDoc(source, func)

  // Read from the marker the parser wrote between each `=` and its value. Module-wide
  // sets collided across functions — by name, and then still by name plus value text,
  // since `factor: 1` and `factor = 1` in one module are the same key.
  const requiredHere = new Set<string>()
  if (requiredValueOffsets?.size) {
    // Walk DESTRUCTURED members too, not only top-level `name = value` params.
    //
    // `function agent({ apiKey: 'sk-example' })` is *the* documented AJS entry shape
    // (DOCS-AJS.md § Input/Output: "functions take a single destructured object
    // parameter"), and it is an ObjectPattern — which this loop skipped entirely. So
    // `requiredHere` came out empty, the name-based fallback below was skipped because the
    // offsets branch had already been taken, and the entry lost its `required` list.
    //
    // The consequence was not a missing warning. `vm.run(ast, {})` returned
    // `{"apiKey":"sk-example"}` — the EXAMPLE VALUE, which for a parameter named `apiKey` is
    // credential-shaped, silently substituted for an input the caller never supplied. And it
    // differed by entry point: `tjs-lang/lang` (via core.ts, which forwards the offsets) was
    // broken while `tjs-lang` (which does not) was correct, so two consumers of the same
    // source got opposite contracts.
    const collect = (p: any): void => {
      if (!p) return
      if (p.type === 'AssignmentPattern' && p.right && p.left?.name) {
        if (requiredValueOffsets.has(p.right.end)) {
          // `x: '' || null` is not a union (#3148): TJS refuses it, so AJS must too, or
          // AJS-legal source is TJS-illegal. Accepted, it typed `x` as a string and the VM
          // rejected the null the author meant to allow.
          if (orInType(p.right))
            throw new TranspileError(
              orInTypeMessage(typeText(p.right)),
              getLocation(p.right),
              source
            )
          requiredHere.add(p.left.name)
        }
        return
      }
      // `{ a: 1, b = 2 }` — properties whose value is the annotation carrying the marker.
      if (p.type === 'ObjectPattern') {
        for (const prop of p.properties ?? []) {
          if (prop?.type === 'RestElement') continue
          collect(prop.value)
          // A shorthand-with-default (`{ a = 1 }`) parses as a Property whose value IS the
          // AssignmentPattern, handled above. A non-shorthand (`{ a: b = 1 }`) binds `b`,
          // which `collect` also reaches through `prop.value`.
        }
        return
      }
      if (p.type === 'ArrayPattern') {
        for (const el of p.elements ?? []) collect(el)
      }
    }
    for (const param of func.params ?? []) collect(param)
  }
  // Fall back whenever the offsets produced NOTHING — an empty result means "could not index
  // this shape", not "nothing is required". Previously this was an `else if`, so taking the
  // offsets branch at all suppressed the fallback even when it yielded no names; that is what
  // turned an emitter gap into a dropped contract. A lost `required` converts a checked
  // parameter into an unchecked one, which is strictly worse than an over-broad one.
  if (requiredHere.size === 0 && requiredParamsFromPreprocess) {
    // No source to index into — fall back to the module-wide names rather than dropping
    // every marker, since a lost `required` turns a checked parameter into an unchecked
    // one, which is worse than an over-broad one.
    for (const n of requiredParamsFromPreprocess) requiredHere.add(n)
  }

  // Parse parameters
  const parameters = new Map<string, ParameterDescriptor>()

  for (const param of func.params) {
    // A regex EXAMPLE (`zip: /^\d{5}$/`, a default after preprocessing) inferred to `any`
    // here, so the input checked nothing (#3835). Guest schemas may not carry host patterns;
    // say so, with the way to get the check.
    const ex =
      (param as any).type === 'AssignmentPattern' ? (param as any).right : null
    if (ex?.type === 'Literal' && (ex as any).regex)
      throw new TranspileError(
        `Parameter '${
          (param as any).left?.name ?? '?'
        }': a regex example cannot be part of an ` +
          `agent's input contract (guest schemas may not carry host regex patterns). Take a ` +
          `string ('') and check it in the body (a string method, or a pattern atom).`,
        getLocation(param as any),
        source,
        options.filename || '<source>'
      )
    const parsed = parseParameter(param, requiredHere)
    // `{ city: string }` in an AGENT's signature is a typed member, as `city: string` is at the
    // top level: the most common way a model writes a typed input. Read as JavaScript it renames
    // `city` to a variable called `string`; the shared parser skips renames, so the member was
    // never imported and `city` read undefined, silently (#4002 found it). AJS only: the TJS
    // emitter keeps the JavaScript rename in its output, so the same reading there would check
    // an unbound name.
    if (param.type === 'ObjectPattern' && parsed.type.destructuredParams)
      for (const prop of (param as any).properties)
        if (
          prop.type === 'Property' &&
          !prop.shorthand &&
          !prop.computed &&
          prop.key.type === 'Identifier' &&
          prop.value.type === 'Identifier' &&
          typeForName(prop.value.name)
        ) {
          const type = typeForName(prop.value.name)!
          parsed.type.destructuredParams[prop.key.name] = {
            name: prop.key.name,
            type,
            required: true,
          }
          if (parsed.type.shape) parsed.type.shape[prop.key.name] = type
        } else if (
          prop.type === 'Property' &&
          !prop.shorthand &&
          !prop.computed &&
          prop.key.type === 'Identifier' &&
          prop.value.type === 'Identifier'
        ) {
          // Any other name there is, to JavaScript, a RENAME: `{ a: integer }` binds `a` to a
          // variable called `integer`, so `a` was never imported and the contract silently
          // dropped it (#4101). An agent's signature has no use for a rename; refuse it with the
          // remedy instead.
          throw new TranspileError(
            `Parameter '${prop.key.name}': '${prop.value.name}' is not a type AJS knows. ` +
              `Write an example (${prop.key.name}: 0 for an integer, ${prop.key.name}: 0.0 for any ` +
              `number, ${prop.key.name}: '' for a string) or a known type name (string, number, ` +
              `int, unsigned, float, boolean, object, any).`,
            getLocation(prop),
            source,
            options.filename || '<source>'
          )
        }

    // Handle destructured parameters - expand into individual params
    if (
      parsed.name === '__destructured__' &&
      parsed.type.kind === 'object' &&
      parsed.type.destructuredParams
    ) {
      for (const [key, paramDesc] of Object.entries(
        parsed.type.destructuredParams
      )) {
        parameters.set(key, {
          ...(paramDesc as any),
          description: tdoc.params[key],
        })
      }
    } else {
      parsed.description = tdoc.params[parsed.name]
      parameters.set(parsed.name, parsed)
    }
  }

  // Parse return type
  let returnType: TypeDescriptor | undefined
  if (returnTypeAnnotation) {
    try {
      returnType = parseReturnType(returnTypeAnnotation)
    } catch (e) {
      throw new TranspileError(
        `Declared result: ${(e as Error).message}`,
        getLocation(func),
        source,
        options.filename || '<source>'
      )
    }
  }

  // Create transform context
  const ctx: TransformContext = {
    depth: 0,
    locals: new Map(),
    parameters,
    atoms: new Set(Object.keys(options.atoms || {})),
    warnings: [],
    source,
    filename: options.filename || '<source>',
    options,
    helpers,
    helperSteps: helpers ? new Map() : undefined,
    helperReturnTypes,
    helperTransforming: helpers ? new Set() : undefined,
    builderCalls: { n: 0 },
  }

  // Transform function body
  // `var`s first: their names are in scope for the whole body (see `hoistedVars`).
  const hoisted = hoistedVars(func.body, new Set(parameters.keys()), ctx)
  const bodySteps = transformBlock(func.body, ctx)

  // Handle parameters: varsImport for required, varSet with defaults for optional
  const steps: BaseNode[] = []
  const requiredParams: string[] = []
  const optionalParams: Array<{ name: string; defaultValue: any }> = []

  for (const [name, param] of parameters.entries()) {
    if (param.required) {
      requiredParams.push(name)
    } else if (param.default !== undefined) {
      optionalParams.push({ name, defaultValue: param.default })
    } else {
      // Optional without explicit default - still import from args
      requiredParams.push(name)
    }
  }

  // Import required params directly from args
  if (requiredParams.length > 0) {
    steps.push({
      op: 'varsImport',
      keys: requiredParams,
    })
  }

  // For optional params with defaults: import from args, then check and set default if null
  for (const { name, defaultValue } of optionalParams) {
    // Import from args (will be undefined if not provided)
    steps.push({
      op: 'varsImport',
      keys: [name],
    })
    // If null/undefined, set the default
    steps.push({
      op: 'if',
      condition: {
        $expr: 'binary',
        op: '==',
        left: { $expr: 'ident', name },
        right: { $expr: 'literal', value: null },
      },
      // ASSIGNMENT to the parameter, not a declaration: an `if` body is a block scope in v2,
      // so a `varSet` here declared a block-local and the parameter stayed null.
      then: [
        {
          op: 'varAssign',
          key: name,
          value: defaultValue,
        },
      ],
    })
  }

  steps.push(...hoisted)
  steps.push(...bodySteps)
  // An entry that falls off the end returns `{}`, as a bare `return` does (#4102, decided
  // 2026-11-14). It used to give `result: undefined` with no error, against the rule that an
  // agent returns an object. Unreachable when an earlier `return` runs; a declared result
  // still applies (`{}` fails one with required members).
  if ((steps[steps.length - 1] as any)?.op !== 'return')
    steps.push({ op: 'return', value: {} } as BaseNode)

  // Build signature
  const signatureParams = Object.fromEntries(parameters)
  const signature: FunctionSignature = {
    name: func.id?.name || 'anonymous',
    description: tdoc.description,
    parameters: signatureParams,
    returns: returnType,
  }

  // Generate input schema for runtime validation
  const inputSchema = parametersToJsonSchema(signatureParams, (name, why) => {
    throw new TranspileError(
      `Parameter '${name}': ${why}`,
      getLocation(func),
      ctx.source,
      ctx.filename
    )
  })

  // The declared result, enforced by vm.run (#3834): a typed agent emits what it declares
  // or the run is an error.
  const outputSchema = returnType
    ? returnTypeToJsonSchema(returnType, (why) => {
        throw new TranspileError(
          `Declared result: ${why}`,
          getLocation(func),
          ctx.source,
          ctx.filename
        )
      })
    : undefined

  // Collect transitively-used helper bodies (transformed once) onto the root
  // node. The VM installs these into ctx.helpers so callLocal can dispatch by
  // name — call sites stay tiny and recursion is a runtime loop.
  const helperBodies =
    ctx.helperSteps && ctx.helperSteps.size > 0
      ? Object.fromEntries(ctx.helperSteps)
      : undefined

  return {
    ast: {
      // Format version FIRST, so it is visible in a truncated dump and in a diff.
      // See src/vm/ast-version.ts: an AST is a persisted artifact (a host's procedure
      // store holds them), so data written today is read by code written later.
      [AST_VERSION_KEY]: AST_VERSION,
      op: 'seq',
      steps,
      inputSchema,
      ...(outputSchema && { outputSchema }),
      ...(helperBodies && { helpers: helperBodies }),
    },
    signature,
    warnings: ctx.warnings,
  }
}

/**
 * Transform a block statement into a list of steps
 */
export function transformBlock(
  block: BlockStatement,
  ctx: TransformContext
): BaseNode[] {
  const steps: BaseNode[] = []

  for (const stmt of block.body) {
    const transformed = transformStatement(stmt, ctx)
    if (transformed) {
      if (Array.isArray(transformed)) {
        steps.push(...transformed)
      } else {
        steps.push(transformed)
      }
    }
  }

  return steps
}

/**
 * Transform a statement
 */
export function transformStatement(
  stmt: Statement,
  ctx: TransformContext
): BaseNode | BaseNode[] | null {
  switch (stmt.type) {
    case 'VariableDeclaration':
      return transformVariableDeclaration(stmt as VariableDeclaration, ctx)

    case 'ExpressionStatement':
      return transformExpressionStatement(stmt as ExpressionStatement, ctx)

    case 'IfStatement':
      return transformIfStatement(stmt as IfStatement, ctx)

    case 'WhileStatement':
      return transformWhileStatement(stmt as WhileStatement, ctx)

    case 'ForOfStatement':
      return transformForOfStatement(stmt as ForOfStatement, ctx)

    case 'TryStatement':
      return transformTryStatement(stmt as TryStatement, ctx)

    case 'ReturnStatement':
      return transformReturnStatement(stmt as ReturnStatement, ctx)

    case 'ThrowStatement':
      throw new TranspileError(
        `'throw' is not supported in AsyncJS. Use Error('message') to trigger error flow`,
        getLocation(stmt),
        ctx.source,
        ctx.filename
      )

    case 'BlockStatement':
      // Nested block creates a scope
      return {
        op: 'scope',
        steps: transformBlock(stmt as BlockStatement, createChildContext(ctx)),
      }

    case 'EmptyStatement':
      return null

    default:
      throw new TranspileError(
        `Unsupported statement type: ${stmt.type}${remedyFor(stmt.type)}`,
        getLocation(stmt),
        ctx.source,
        ctx.filename
      )
  }
}

/**
 * Worked corrections for the constructs AJS deliberately lacks.
 *
 * Measured, not guessed: an A/B over diagnostic text
 * (`experiments/agent-legibility/error-message-ab.ts`) found our accurate-but-bare
 * messages produced a **0%** repair rate — statistically identical to telling the model
 * nothing at all. Prose advice ("rewrite it as a while loop") reached 50%; the same
 * remedy **shown as code** reached 80%. On the `for`-loop case specifically, prose scored
 * 0/5 and the worked example 5/5.
 *
 * So these are examples, not sentences, and that is the whole point. A diagnostic that
 * names the defect correctly and leaves the reader to invent the fix is accurate and
 * useless — to a model, and to a human meeting the language for the first time.
 *
 * Guarded by `src/lang/diagnostic-remedy.test.ts`: every construct listed here must keep
 * a remedy containing actual code.
 */
export const CONSTRUCT_REMEDIES: Record<string, string> = {
  ForStatement: `AJS has no \`for\` loops. Use \`while\` with a counter:
  let i = 0
  while (i < items.length) {
    // ...
    i = i + 1
  }`,
  ForInStatement: `AJS has no \`for...in\`. Walk the keys with \`for...of\`:
  for (const k of Object.keys(data)) {
    // ...
  }`,
  SwitchStatement: `AJS has no \`switch\`. Use \`if\`/\`else if\`:
  if (kind == 'a') {
    // ...
  } else if (kind == 'b') {
    // ...
  }`,
  DoWhileStatement: `AJS has no \`do...while\`. Use \`while\`; to run the body at least once, test a flag:
  let i = 0
  let again = true
  while (again) {
    // ...
    i = i + 1
    again = i < n
  }`,
  BreakStatement: `AJS has no \`break\`. End the loop through its own test:
  let i = 0
  let done = false
  while (!done && i < items.length) {
    if (items[i] == kind) { done = true } else { i = i + 1 }
  }`,
  ContinueStatement: `AJS has no \`continue\`. Put the rest of the body under \`if\`:
  let i = 0
  while (i < items.length) {
    let skip = items[i] == kind
    i = i + 1
    if (!skip) {
      // ...
    }
  }`,
}

/** Append a worked correction when we have one for this construct. */
function remedyFor(type: string): string {
  const remedy = CONSTRUCT_REMEDIES[type]
  return remedy ? `. ${remedy}` : ''
}

/**
 * Transform variable declaration: let x = value or const x = value
 */
/**
 * A regex literal becomes a `regex` node: the VM builds the RegExp itself, after its ReDoS screen.
 * It was a `literal` holding a host RegExp the TRANSPILER built from guest source — unscreened,
 * so `s.replace(/(a+)+$/, '')` ran unchecked; and not data, so a serialized AST got `{}`.
 */
/**
 * A regex literal, as a node the VM compiles with its own engine. Compiled HERE too, unmetered
 * (the engine caps its own compile work), so a pattern the VM would refuse — a backreference, a
 * lookahead, a count over the cap — is a TranspileError at its source location rather than a
 * failure deep inside a run.
 */
/**
 * What an agent writes where it would have written a regular expression. Regex left AJS in
 * 0.15: its cost is hard to bound and its mistakes are quiet. Said wherever a regex turns up.
 */
export const REGEX_GONE =
  'Regular expressions are not part of AJS (since 0.15). For a fixed piece of text, use the ' +
  "string methods: text.includes('abc'), text.indexOf('abc'), text.startsWith('a'), " +
  "text.endsWith('c'), text.split(','), text.replaceAll('a', 'b'). " +
  'To search with a pattern, build one and call a pattern atom: ' +
  'const digits = pattern.digits(); let found = patternFindAll({ pattern: digits, text }). ' +
  "The host registers the pattern atoms from 'tjs-lang/pattern'."

/** A regex literal is refused, with what to write instead; any other literal is not one. */
function regexNode(lit: Literal, ctx: TransformContext): any {
  if (!(lit as any).regex) return undefined
  throw new TranspileError(
    REGEX_GONE,
    getLocation(lit),
    ctx.source,
    ctx.filename
  )
}

/**
 * `var` is FUNCTION-scoped: every `var` in a body is declared once, at entry (as `undefined`,
 * here `null`, as an uninitialised `let` already is), and each `var x = v` is an ASSIGNMENT to
 * it. v2 blocks are scopes, and lowering `var` like `let` declared it in the innermost block, so
 * `if (c) { var q = 5 } return { q }` silently lost `q` — legal JavaScript, wrong answer (rc.2
 * fourth re-review M2). Parameters are already bound and are not re-declared. Nested functions
 * have their own scope and are not entered.
 */
function hoistedVars(
  body: any,
  exclude: Set<string>,
  // The function's own context: its `var` names are declared there BEFORE the body is
  // transformed, so a read of one anywhere in the function is a read of a declared name
  // (#4002 refuses undeclared reads). Call this before transforming the body.
  ctx?: TransformContext
): BaseNode[] {
  const names = new Set<string>()
  const walk = (node: any): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    )
      return
    if (node.type === 'VariableDeclaration' && node.kind === 'var')
      for (const d of node.declarations)
        if (d.id?.type === 'Identifier' && !exclude.has(d.id.name))
          names.add(d.id.name)
    for (const key of Object.keys(node))
      if (key !== 'loc' && key !== 'range') walk(node[key])
  }
  walk(body)
  if (ctx) for (const name of names) ctx.locals.set(name, { kind: 'any' })
  return [...names].map((key) => ({ op: 'varSet', key, value: null }))
}

/** The live value of a `const` a builder built, in scope as `name`; `NONE` if there is none. */
function lookupBuilt(name: string, ctx: TransformContext): unknown {
  for (let c: TransformContext | undefined = ctx; c; c = c.parent) {
    if (c.built?.has(name)) return c.built.get(name)
    // a later declaration of the name, which was not built, is the one in scope
    if (c.locals.has(name)) return NONE
  }
  return NONE
}

/** Is `name` a compile-time builder here: the host gave one, and nothing in scope shadows it? */
function isBuilderName(name: string, ctx: TransformContext): boolean {
  const builders = ctx.options.builders
  return (
    !!builders &&
    Object.hasOwn(builders, name) &&
    lookupVariable(name, ctx) === undefined
  )
}

/**
 * Compile-time builders (`options.builders`, `src/lang/builders.ts`). If `expr` is a chain of
 * method calls on a builder, or on a `const` one built, it is RUN here: the result is the
 * literal it built (which the ordinary rules for literals then compile) and the live value
 * (which a `const` keeps, so that a later chain can build on it). Otherwise `undefined`.
 */
function foldBuilt(
  expr: Expression,
  ctx: TransformContext
): { literal: Expression; live: unknown } | undefined {
  const builders = ctx.options.builders
  if (!builders) return undefined
  const root = chainRoot(expr)
  if (!root) return undefined
  const fromBuilder = isBuilderName(root.name, ctx)
  if (!fromBuilder && lookupBuilt(root.name, ctx) === NONE) return undefined
  const calls = (ctx.builderCalls ??= { n: 0 })
  const fail = (node: any, message: string): never => {
    throw new TranspileError(
      // A chain on a built CONST that needs a run-time value is someone using it at run time,
      // where it is data: say where it goes.
      !fromBuilder && message.includes('run-time value')
        ? `${message}. '${root.name}' is data once the agent runs: to use it there, pass it ` +
          `to an atom (a pattern: patternFindAll({ pattern: ${root.name}, text: … })).`
        : message,
      getLocation(node),
      ctx.source,
      ctx.filename
    )
  }
  const host = {
    builder: (name: string) =>
      isBuilderName(name, ctx) ? builders[name] : NONE,
    built: (name: string) => lookupBuilt(name, ctx),
    fail,
    count: (node: any) => {
      if (++calls.n > MAX_BUILDER_CALLS)
        fail(
          node,
          `This source makes more than ${MAX_BUILDER_CALLS} builder calls. Build large values in the host and pass them as arguments.`
        )
    },
  }
  const live = buildChain(expr, host)
  return {
    literal: literalAst(builtData(live, host, expr), expr) as Expression,
    live,
  }
}

function transformVariableDeclaration(
  decl: VariableDeclaration,
  ctx: TransformContext
): BaseNode[] {
  if (decl.kind === 'var') return transformVarAsAssignment(decl, ctx)
  const steps: BaseNode[] = []
  const isConst = decl.kind === 'const'
  const opName = isConst ? 'constSet' : 'varSet'

  for (const declarator of decl.declarations) {
    if (declarator.id.type !== 'Identifier') {
      throw new TranspileError(
        destructureMessage(declarator.id, declarator.init, `${decl.kind} `),
        getLocation(declarator),
        ctx.source,
        ctx.filename
      )
    }

    const name = (declarator.id as Identifier).name

    if (declarator.init) {
      // A chain on a compile-time builder is run here, and its literal is what is compiled.
      const folded = foldBuilt(declarator.init as Expression, ctx)
      // Transform the initializer
      const { step, resultVar } = transformExpressionToStep(
        folded ? folded.literal : declarator.init,
        ctx,
        name,
        isConst
      )

      if (step) {
        steps.push(step)
      } else if (resultVar !== name) {
        // Simple value assignment
        steps.push({
          op: opName,
          key: name,
          value: resultVar,
        })
      }

      // Track variable type
      const type = inferTypeFromValue(
        (folded ? folded.literal : declarator.init) as Expression
      )
      ctx.locals.set(name, type)
      if (isConst) (ctx.consts ??= new Set()).add(name)
      // A const keeps what it was built as, for later chains; a `let` may be assigned again,
      // so it is only the data it holds. Either way a new declaration shadows an outer built.
      if (folded && isConst) (ctx.built ??= new Map()).set(name, folded.live)
      else ctx.built?.delete(name)
    } else {
      // Uninitialized variable (only valid for let, not const)
      if (isConst) {
        throw new TranspileError(
          'const declarations must be initialized',
          getLocation(declarator),
          ctx.source,
          ctx.filename
        )
      }
      steps.push({
        op: 'varSet',
        key: name,
        value: null,
      })
      ctx.locals.set(name, { kind: 'any', nullable: true })
    }
  }

  return steps
}

/** `var x = v` — an assignment to the binding `hoistedVars` declared at function entry. */
function transformVarAsAssignment(
  decl: VariableDeclaration,
  ctx: TransformContext
): BaseNode[] {
  const steps: BaseNode[] = []
  for (const declarator of decl.declarations) {
    if (declarator.id.type !== 'Identifier')
      throw new TranspileError(
        destructureMessage(declarator.id, declarator.init, 'var '),
        getLocation(declarator),
        ctx.source,
        ctx.filename
      )
    // `var x` with no initialiser keeps the value it has: nothing to emit.
    if (!declarator.init) continue
    const name = (declarator.id as Identifier).name
    steps.push(
      ...[
        transformAssignment(
          {
            type: 'AssignmentExpression',
            operator: '=',
            left: declarator.id,
            right: declarator.init,
            start: (declarator as any).start,
            end: (declarator as any).end,
            loc: (declarator as any).loc,
          } as any,
          ctx
        ),
      ].flat()
    )
    ctx.locals.set(name, inferTypeFromValue(declarator.init as Expression))
  }
  return steps
}

/**
 * Transform expression statement (e.g., function call)
 */
function transformExpressionStatement(
  stmt: ExpressionStatement,
  ctx: TransformContext
): BaseNode | BaseNode[] | null {
  const expr = stmt.expression

  // Assignment expression: x = value (and every compound form)
  if (expr.type === 'AssignmentExpression') {
    return transformAssignment(expr as AssignmentExpression, ctx)
  }

  // `i++` / `--i` as a STATEMENT is `i = i ± 1`. It used to fall through to "expression
  // statement has no effect" below — dropped, with only a warning (tjs-lang#59). As a value
  // (`j = i++`) it is refused where it appears; prefix and postfix differ there, and a
  // silent guess would be the same class of bug.
  if (expr.type === 'UpdateExpression') {
    const up = expr as any
    if (up.argument.type !== 'Identifier')
      throw new TranspileError(
        memberWriteMessage(
          `'${up.operator}' is supported only on a simple variable`,
          up.argument,
          `${renderForFix(up.argument)} ${up.operator[0]} 1`
        ),
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
    return transformAssignment(
      {
        ...up,
        type: 'AssignmentExpression',
        operator: up.operator === '++' ? '+=' : '-=',
        left: up.argument,
        right: { ...up.argument, type: 'Literal', value: 1, raw: '1' },
      } as AssignmentExpression,
      ctx
    )
  }

  // Function call (side effect)
  if (expr.type === 'CallExpression') {
    // `Object.assign(o, x)` as a statement does nothing in AJS: it returns a NEW object and
    // never changes `o`, so its result is the whole effect, and here it is discarded (#4107).
    const callee = (expr as any).callee
    if (
      callee?.type === 'MemberExpression' &&
      callee.object?.type === 'Identifier' &&
      callee.object.name === 'Object' &&
      callee.property?.name === 'assign'
    ) {
      const target = (expr as any).arguments[0]
      const name = target?.type === 'Identifier' ? target.name : 'o'
      ctx.warnings.push({
        message:
          `Object.assign does not change its first argument in AJS; it returns a new object, ` +
          `and this statement discards it. Keep the result: ${name} = Object.assign(${name}, …)`,
        line: getLocation(stmt).line,
        column: getLocation(stmt).column,
      })
    }
    const { step, resultVar } = transformExpressionToStep(expr, ctx)
    if (step) {
      return step
    }
    // If no step but we got an expression (e.g., method call on builtin),
    // we still need to evaluate it for side effects (like s.add(x))
    if (resultVar) {
      // evaluated for its effects, bound to nothing (it was `varSet _`, which clobbered — or,
      // with `const _`, refused — a guest's own `_`)
      return { op: 'evaluate', value: resultVar }
    }
    return null
  }

  // `new X(…)` as a statement is refused, as it is as a value: `new Error('x')` was only
  // warned about, so JavaScript-style code that meant to fail ran on silently (#4105).
  if (expr.type === 'NewExpression') {
    const callee = (expr as any).callee
    const name = callee?.type === 'Identifier' ? callee.name : 'constructor'
    throw new TranspileError(
      `The 'new' keyword is not supported in AsyncJS.${getNewExpressionSuggestion(
        name
      )}`,
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  }

  // Other expressions (e.g., just a value) - no-op
  ctx.warnings.push({
    message: 'Expression statement has no effect',
    line: getLocation(stmt).line,
    column: getLocation(stmt).column,
  })

  return null
}

/**
 * Bounds on a suggested rewrite. A suggestion is built from the source, before any budget, on
 * the path a host may expose to anyone who can submit AJS (Eval, SafeFunction, transpileCode),
 * so it must cost a small constant, whatever the source: unbounded, an 8 KB member chain made a
 * 16 MB message (0.14.4 review, B2). Past a bound the message is the generic one.
 */
const FIX_RENDER_CHARS = 60 // one rendered expression
const FIX_MAX_DEPTH = 6 // members in a chain a rewrite spells out
const FIX_MAX_LINES = 8 // lines in a destructuring rewrite
const FIX_MAX_CHARS = 400 // the whole suggestion

/**
 * A small expression, rendered for a suggested rewrite in an error message. Built from the AST
 * because `ctx.source` is the user's text while acorn's offsets are the preprocessed text's, so
 * slicing would quote the wrong characters. Anything not rendered here, or longer than
 * `FIX_RENDER_CHARS`, is `…`, and so the work done is bounded by that too.
 */
function renderForFix(node: any, depth = 0): string {
  if (!node || depth > FIX_MAX_DEPTH) return '…'
  const out = renderNode(node, depth)
  return out.length <= FIX_RENDER_CHARS ? out : '…'
}
function renderNode(node: any, depth: number): string {
  if (node.type === 'Identifier') return node.name
  if (node.type === 'Literal')
    return typeof node.raw === 'string' && node.raw.length <= 40
      ? node.raw
      : '…'
  if (node.type === 'MemberExpression') {
    const obj = renderForFix(node.object, depth + 1)
    if (obj === '…') return '…'
    if (!node.computed && node.property.type === 'Identifier')
      return `${obj}.${node.property.name}`
    return `${obj}[${renderForFix(node.property, depth + 1)}]`
  }
  if (node.type === 'ArrayExpression' && node.elements.length <= 4) {
    const items = node.elements.map((e: any) => renderForFix(e, depth + 1))
    return items.includes('…') ? '…' : `[${items.join(', ')}]`
  }
  if (node.type === 'CallExpression') {
    const callee = renderForFix(node.callee, depth + 1)
    return callee === '…' ? '…' : `${callee}(…)`
  }
  return '…'
}

/**
 * The new value to build for a member write (`r.b = v`, `r.a.b = v`, `r[k] = v`, `xs[0] = v`):
 * AJS has no in-place member write, and an author learns the subset from the error, so the error
 * names the rewrite (#4918). `alt` is the array form, offered when a computed key could be an
 * index. Undefined unless the target is a chain of plain members rooted at a variable, the last
 * of which may be computed.
 */
function memberWriteFix(
  left: any,
  value: string
): { fix: string; alt?: string } | undefined {
  const chain: any[] = []
  let node = left
  while (node.type === 'MemberExpression') {
    // Past the bound there is no rewrite to show, so stop walking (B2).
    if (chain.length >= FIX_MAX_DEPTH) return undefined
    chain.push(node)
    node = node.object
  }
  chain.reverse()
  if (node.type !== 'Identifier') return undefined
  const plain = (m: any) => !m.computed && m.property.type === 'Identifier'
  if (!chain.slice(0, -1).every(plain)) return undefined
  const last = chain[chain.length - 1]
  const key = last.property
  // The last segment, as the value built in place of `base`.
  const objectKey = (k: string) => (base: string) =>
    `{ ...${base}, ${k}: ${value} }`
  // \`with\` rather than slice-and-spread: an index past the end is an error the author sees,
  // where \`xs[i] = v\` in JavaScript would grow the array.
  const arrayAt = (i: string) => (base: string) =>
    `${base}.with(${i}, ${value})`
  let leaf: (base: string) => string
  let altLeaf: ((base: string) => string) | undefined
  if (plain(last)) leaf = objectKey(key.name)
  else if (key.type === 'Literal' && typeof key.value === 'string')
    leaf = objectKey(
      /^[A-Za-z_$][\w$]*$/.test(key.value)
        ? key.value
        : JSON.stringify(key.value)
    )
  else if (
    key.type === 'Literal' &&
    Number.isInteger(key.value) &&
    key.value >= 0
  )
    leaf = arrayAt(String(key.value))
  else {
    const k = renderForFix(key)
    leaf = (base) => `{ ...${base}, ...Object.fromEntries([[${k}, ${value}]]) }`
    altLeaf = arrayAt(k)
  }
  const build = (
    i: number,
    base: string,
    end: (b: string) => string
  ): string => {
    if (i === chain.length - 1) return end(base)
    const name = chain[i].property.name
    return `{ ...${base}, ${name}: ${build(i + 1, `${base}.${name}`, end)} }`
  }
  return {
    fix: `${node.name} = ${build(0, node.name, leaf)}`,
    alt: altLeaf && `${node.name} = ${build(0, node.name, altLeaf)}`,
  }
}

/** The message for a write to a member: what AJS lacks, then the rewrite when there is one. */
function memberWriteMessage(lead: string, left: any, value: string): string {
  const found = memberWriteFix(left, value)
  if (!found || found.fix.length + (found.alt?.length ?? 0) > FIX_MAX_CHARS)
    return `${lead}: AJS does not change a member in place. Build a new object or array and assign it to the variable.`
  return (
    `${lead}: AJS does not change a member in place. Build a new value and assign it:\n  ${found.fix}` +
    (found.alt ? `\nor, for an array:\n  ${found.alt}` : '')
  )
}

/**
 * The lines that replace a destructuring pattern: AJS has no destructuring, so each name reads
 * its member on its own line. `kw` is the declaration keyword (`const `, or '' for an
 * assignment). Undefined for a pattern with defaults, rest, computed or nested parts.
 */
function destructureFix(
  pattern: any,
  init: any,
  kw: string
): string[] | undefined {
  // Read through a temporary unless the source is a plain name or member being DECLARED from:
  // in an assignment (`[a, b] = [b, a]`) the first line would change what the second reads.
  const rendered = renderForFix(init)
  const direct =
    kw !== '' &&
    rendered !== '…' &&
    (init?.type === 'Identifier' || init?.type === 'MemberExpression')
  let from = rendered
  const lines: string[] = []
  if (!direct) {
    lines.push(`const value = ${rendered}`)
    from = 'value'
  }
  if (pattern.type === 'ObjectPattern') {
    if (pattern.properties.length > FIX_MAX_LINES) return undefined
    for (const p of pattern.properties) {
      if (
        p.type !== 'Property' ||
        p.computed ||
        p.key.type !== 'Identifier' ||
        p.value.type !== 'Identifier'
      )
        return undefined
      lines.push(`${kw}${p.value.name} = ${from}.${p.key.name}`)
    }
  } else if (pattern.type === 'ArrayPattern') {
    if (pattern.elements.length > FIX_MAX_LINES) return undefined
    if (pattern.elements.some((e: any) => e && e.type !== 'Identifier'))
      return undefined
    pattern.elements.forEach((e: any, i: number) => {
      if (e) lines.push(`${kw}${e.name} = ${from}[${i}]`)
    })
  } else return undefined
  // A name can be long; the suggestion may not be (B2).
  return lines.join('\n').length <= FIX_MAX_CHARS ? lines : undefined
}

/** The message for a destructuring pattern, with its line-by-line rewrite when there is one. */
function destructureMessage(pattern: any, init: any, kw: string): string {
  const lines = destructureFix(pattern, init, kw)
  return lines
    ? `AJS has no destructuring. Read each value on its own line:\n  ${lines.join(
        '\n  '
      )}`
    : `AJS has no destructuring. Read each value on its own line: ${kw}a = obj.a`
}

/**
 * Transform assignment: `x = value`, and every compound form.
 *
 * Compiles to `varAssign`, which writes to the scope that OWNS `x`. Compiling it to `varSet`
 * (declaration: current scope) lost every assignment to an outer variable made inside a
 * `for…of` body, and the operator was never read at all, so `x -= 2` stored `2`
 * (tjs-lang#59). `x op= y` is lowered to `x = x op y`; for `||=`, `&&=` and `??=` the
 * result is the same value as JavaScript's short-circuit form for a plain variable.
 */
function transformAssignment(
  expr: AssignmentExpression,
  ctx: TransformContext
): BaseNode | BaseNode[] {
  if (expr.left.type !== 'Identifier') {
    const left = expr.left as any
    const isPattern =
      left.type === 'ObjectPattern' || left.type === 'ArrayPattern'
    const op = expr.operator
    const value =
      op === '='
        ? renderForFix(expr.right)
        : `${renderForFix(left)} ${op.slice(0, -1)} ${renderForFix(expr.right)}`
    throw new TranspileError(
      isPattern
        ? destructureMessage(left, expr.right, '')
        : memberWriteMessage(
            'Only simple variable assignment is supported',
            left,
            value
          ),
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  }

  const name = (expr.left as Identifier).name
  // Assigning a `const` is refused here, where the line is known; it was caught only when the
  // run reached it (#4107). The scope that DECLARES the name decides, so an inner `let` of the
  // same name may still be assigned.
  for (let c: TransformContext | undefined = ctx; c; c = c.parent) {
    if (!c.locals.has(name)) continue
    if (c.consts?.has(name))
      throw new TranspileError(
        `'${name}' is a const, so it cannot be assigned. Declare it with let if it changes:\n` +
          `  let ${name} = …`,
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
    break
  }
  let right = expr.right as Expression
  if (expr.operator !== '=') {
    const op = expr.operator.slice(0, -1)
    const logical = op === '||' || op === '&&' || op === '??'
    right = {
      ...(expr as any),
      type: logical ? 'LogicalExpression' : 'BinaryExpression',
      operator: op,
      left: expr.left,
      right: expr.right,
    } as Expression
  }

  // `transformExpressionToStep` binds the value to `name` itself. Turn its declaration into
  // an assignment, never via a temporary: a temporary held a SECOND copy of every value
  // assigned, so `s = s + …` in a loop counted twice against the heap ceiling.
  const { step, resultVar } = transformExpressionToStep(right, ctx, name)
  // Assigning a name nothing declared is refused, as reading one is (#4002): it used to declare
  // the name silently, so a misspelt target (`totl = 5`) left the real variable unchanged
  // (#4103). After the right side, so `x += 1` on an undeclared `x` gets the read's refusal.
  if (
    lookupVariable(name, ctx) === undefined &&
    !AJS_GLOBAL_NAMES.has(name) &&
    // Names the HOST puts in scope without a declaration in the source (`Eval`'s context keys).
    !ctx.options.globals?.includes(name)
  )
    throw new TranspileError(
      `'${name}' is not declared, so assigning to it would create a new variable silently. ` +
        `Declare it with let (let ${name} = …), or check the spelling.`,
      getLocation(expr),
      ctx.source,
      ctx.filename
    )

  if (step) {
    const st = step as any
    // A pure expression: `varSet name <expr>` → `varAssign name <expr>`.
    if (st.op === 'varSet' && st.key === name)
      return { op: 'varAssign', key: name, value: st.value }
    // An atom call binding its result to `name`: the binding itself assigns.
    if (st.result === name) return { ...st, resultAssign: true }
    throw new TranspileError(
      `Internal: cannot compile this assignment to '${name}' (step '${st.op}')`,
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  }

  return {
    op: 'varAssign',
    key: name,
    value: resultVar,
  }
}

/**
 * Transform if statement
 */
function transformIfStatement(
  stmt: IfStatement,
  ctx: TransformContext
): BaseNode {
  // Convert condition to ExprNode
  const condition = expressionToExprNode(stmt.test, ctx)

  // Transform then branch
  const thenSteps =
    stmt.consequent.type === 'BlockStatement'
      ? transformBlock(
          stmt.consequent as BlockStatement,
          createChildContext(ctx)
        )
      : ([transformStatement(stmt.consequent, ctx)].filter(
          Boolean
        ) as BaseNode[])

  // Transform else branch if present
  let elseSteps: BaseNode[] | undefined
  if (stmt.alternate) {
    elseSteps =
      stmt.alternate.type === 'BlockStatement'
        ? transformBlock(
            stmt.alternate as BlockStatement,
            createChildContext(ctx)
          )
        : ([transformStatement(stmt.alternate, ctx)].filter(
            Boolean
          ) as BaseNode[])
  }

  return {
    op: 'if',
    condition,
    then: thenSteps,
    ...(elseSteps && { else: elseSteps }),
  }
}

/**
 * Transform while statement
 */
function transformWhileStatement(
  stmt: WhileStatement,
  ctx: TransformContext
): BaseNode {
  const condition = expressionToExprNode(stmt.test, ctx)

  const body =
    stmt.body.type === 'BlockStatement'
      ? transformBlock(stmt.body as BlockStatement, createChildContext(ctx))
      : ([transformStatement(stmt.body, ctx)].filter(Boolean) as BaseNode[])

  return {
    op: 'while',
    condition,
    body,
  }
}

/**
 * Transform for...of statement into map atom
 */
function transformForOfStatement(
  stmt: ForOfStatement,
  ctx: TransformContext
): BaseNode {
  // Get the loop variable name
  // The loop variable is bound in the LOOP's scope, so only a declaration scoped to the loop can
  // mean what JavaScript means: `for (var x of xs)` and `for (x of xs)` assign an OUTER `x`,
  // which then holds the last item — here it was left untouched (or null), silently (rc.2
  // fifth re-review M1). Refused rather than mistranslated.
  if (
    stmt.left.type !== 'VariableDeclaration' ||
    (stmt.left as VariableDeclaration).kind === 'var'
  )
    throw new TranspileError(
      'for...of in AsyncJS needs `const` or `let`: `for (const x of items)`',
      getLocation(stmt.left),
      ctx.source,
      ctx.filename
    )
  const decl = (stmt.left as VariableDeclaration).declarations[0]
  if (decl.id.type !== 'Identifier') {
    const lines = destructureFix(
      decl.id,
      { type: 'Identifier', name: 'item' },
      'const '
    )
    throw new TranspileError(
      lines
        ? `Only simple variable names are supported in for...of: AJS has no destructuring. ` +
          `Take the item, then read each value:\n  for (const item of ${renderForFix(
            stmt.right
          )}) {\n    ${lines.join('\n    ')}`
        : 'Only simple variable names are supported in for...of: AJS has no destructuring. ' +
          'Take the item, then read each value: for (const item of items) { const a = item.a',
      getLocation(stmt.left),
      ctx.source,
      ctx.filename
    )
  }
  const varName = (decl.id as Identifier).name

  // Get the iterable
  const items = expressionToValue(stmt.right, ctx)

  // Create child context with loop variable
  const childCtx = createChildContext(ctx)
  childCtx.locals.set(varName, { kind: 'any' })

  // Transform body
  const steps =
    stmt.body.type === 'BlockStatement'
      ? transformBlock(stmt.body as BlockStatement, childCtx)
      : ([transformStatement(stmt.body, childCtx)].filter(
          Boolean
        ) as BaseNode[])

  // `loop: true`: a for...of BODY is not a callback. `map` runs both, and gave a loop body
  // callback semantics, so a `return` inside the loop returned from an imagined callback and
  // the agent carried on (0.14.0 final re-review 2, M-1). With the flag, a `return` ends the
  // loop AND the agent, as in JavaScript.
  return {
    op: 'map',
    items,
    as: varName,
    steps,
    loop: true,
  }
}

/**
 * Transform try/catch statement
 */
function transformTryStatement(
  stmt: TryStatement,
  ctx: TransformContext
): BaseNode {
  const trySteps = transformBlock(stmt.block, createChildContext(ctx))

  let catchSteps: BaseNode[] | undefined
  let catchParam: string | undefined
  if (stmt.handler) {
    const catchCtx = createChildContext(ctx)
    // Add error variable to scope if named
    if (stmt.handler.param?.type === 'Identifier') {
      catchParam = (stmt.handler.param as Identifier).name
      catchCtx.locals.set(catchParam, {
        kind: 'any',
      })
    }
    // The VM binds `errorOp` in every catch block, beside the parameter (the `try` atom).
    catchCtx.locals.set('errorOp', { kind: 'any' })
    catchSteps = transformBlock(stmt.handler.body, catchCtx)
  }

  // `finally` (#3983) used to be dropped without a word, so cleanup a program relied on
  // never ran.
  const finallySteps = stmt.finalizer
    ? transformBlock(stmt.finalizer, createChildContext(ctx))
    : undefined

  return {
    op: 'try',
    try: trySteps,
    ...(catchSteps && { catch: catchSteps }),
    ...(catchParam && { catchParam }),
    ...(finallySteps && { finally: finallySteps }),
  }
}

/**
 * An object literal's key — refusing `__proto__`, which in an object literal sets the
 * PROTOTYPE rather than a property: it would hide its value from the VM's heap accounting
 * (rc.2 review B4), and assigned here it would set the prototype of the very object the
 * emitter is building. The VM refuses it at run time too (`setGuestKey`).
 */
function propertyKeyName(prop: any, ctx: TransformContext): string {
  // A COMPUTED key (`{ [k]: 1 }`) was read by its expression's name, so the object got the key
  // 'k', silently (#3989). The VM's object node has fixed string keys: a literal computed key is
  // known here; any other is refused with the remedy.
  if (prop.computed && prop.key.type !== 'Literal')
    throw new TranspileError(
      `A computed key ([…]) is not supported in an AsyncJS object literal. ` +
        `Build the object with Object.fromEntries([[key, value]]) instead.`,
      getLocation(prop),
      ctx.source,
      ctx.filename
    )
  const key =
    prop.key.type === 'Identifier'
      ? (prop.key as Identifier).name
      : String((prop.key as Literal).value)
  if (key === '__proto__')
    throw new TranspileError(
      "'__proto__' is not allowed as an object key in AsyncJS",
      getLocation(prop),
      ctx.source,
      ctx.filename
    )
  return key
}

/**
 * Transform return statement
 */
function transformReturnStatement(
  stmt: ReturnStatement,
  ctx: TransformContext
): BaseNode | BaseNode[] {
  if (ctx.returnCheck) return checkedHelperReturn(stmt, ctx, ctx.returnCheck)
  if (!stmt.argument) {
    return { op: 'return', value: {} }
  }

  // Check if the return expression requires a preceding step (e.g., atom call)
  const { step, resultVar } = transformExpressionToStep(
    stmt.argument,
    ctx,
    '__returnVal__'
  )

  // If there's a step (atom call), emit it first, then return the result variable
  if (step) {
    // The step bound its result to `__returnVal__`; return it by explicit reference (AST v2 —
    // a bare name string is a literal).
    return [
      step,
      {
        op: 'return',
        value:
          typeof resultVar === 'string'
            ? { $expr: 'ident', name: resultVar }
            : resultVar,
      },
    ]
  }

  // Otherwise, convert expression directly to a value for return
  const value = expressionToValue(stmt.argument, ctx)
  return { op: 'return', value }
}

/**
 * A helper's declared result is ENFORCED, as the entry's is (decided 2026-11-14: "if you define
 * your function to emit X we should verify we do or emit an error"). It was accepted and
 * ignored. No AST format change: the transpiler binds the value, checks it with the guest's own
 * `Schema.isValid`, raises an `Error` naming the helper if it does not match, and returns it.
 */
function helperReturnCheck(
  name: string,
  fn: FunctionDeclaration,
  ctx: TransformContext
): { name: string; schema: unknown } | undefined {
  const annotation = ctx.helperReturnTypes?.[name]
  if (!annotation) return undefined
  let type: TypeDescriptor
  try {
    type = parseReturnType(annotation)
  } catch (e) {
    throw new TranspileError(
      `Helper ${name}'s declared result: ${(e as Error).message}`,
      getLocation(fn),
      ctx.source,
      ctx.filename
    )
  }
  if (!type || type.kind === 'any') return undefined
  const schema = typeToJsonSchema(type, (why) => {
    throw new TranspileError(
      `Helper ${name}'s declared result: ${why}`,
      getLocation(fn),
      ctx.source,
      ctx.filename
    )
  })
  return { name, schema }
}

/** The hidden constant a helper's declared-result schema is bound to, once per helper. */
const HELPER_SCHEMA = '__helperSchema__'

/** `const __helperSchema__ = <schema>`, compiled from generated source (the schema is JSON). */
function helperSchemaBinding(
  schema: unknown,
  ctx: TransformContext
): BaseNode[] {
  const decl = parseJS(`const ${HELPER_SCHEMA} = ${JSON.stringify(schema)}`, {
    ecmaVersion: 'latest',
  }) as any
  const steps = transformStatement(decl.body[0], ctx)
  ctx.locals.set(HELPER_SCHEMA, { kind: 'any' })
  return steps ? (Array.isArray(steps) ? steps : [steps]) : []
}

function checkedHelperReturn(
  stmt: ReturnStatement,
  ctx: TransformContext,
  check: { name: string; schema: unknown }
): BaseNode[] {
  const RESULT = '__helperResult__'
  const steps: BaseNode[] = []
  if (stmt.argument) {
    const { step, resultVar } = transformExpressionToStep(
      stmt.argument,
      ctx,
      RESULT
    )
    if (step) steps.push(step)
    else
      steps.push({
        op: 'varSet',
        key: RESULT,
        value: resultVar ?? expressionToValue(stmt.argument, ctx),
      } as BaseNode)
  } else steps.push({ op: 'varSet', key: RESULT, value: {} } as BaseNode)
  ctx.locals.set(RESULT, { kind: 'any' })
  // The check is compiled from generated source: only the helper's name (an identifier) is
  // spliced in, never user text; the schema is the constant bound at the helper's entry.
  const guard = parseJS(
    `if (!Schema.isValid(${RESULT}, ${HELPER_SCHEMA})) { Error(${JSON.stringify(
      `helper ${check.name} returned a value that does not match its declared result`
    )}) }`,
    { ecmaVersion: 'latest' }
  ) as any
  const inner = { ...ctx, returnCheck: undefined }
  const guardSteps = transformStatement(guard.body[0], inner)
  if (guardSteps)
    steps.push(...(Array.isArray(guardSteps) ? guardSteps : [guardSteps]))
  steps.push({
    op: 'return',
    value: { $expr: 'ident', name: RESULT },
  } as BaseNode)
  return steps
}

// Known builtins that should be evaluated as expressions, not atom calls
export const BUILTIN_OBJECTS = new Set([
  'Math',
  'JSON',
  'Array',
  'Object',
  'String',
  'Number',
  'console',
  'Date', // Date factory with static methods like Date.now()
  'Schema', // tosijs-schema fluent API for building JSON Schemas
])

export const BUILTIN_GLOBALS = new Set([
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'encodeURI',
  'decodeURI',
  'encodeURIComponent',
  'decodeURIComponent',
  'Set', // Factory function for set-like objects
  'Date', // Factory function for date-like objects
  'filter', // Schema-based object filtering
])

const UNSUPPORTED_BUILTINS = new Set([
  'RegExp',
  'Promise',
  'Map',
  'WeakSet',
  'WeakMap',
  'Symbol',
  'Proxy',
  'Reflect',
  'Function',
  'eval',
  'setTimeout',
  'setInterval',
  'fetch',
  'require',
  'import',
  'process',
  'window',
  'document',
  'global',
  'globalThis',
])

// Instance methods that should be evaluated as expressions, not atom calls
// These are methods on values (strings, arrays, etc.) that have native implementations
// Method calls the VM evaluates as EXPRESSIONS: exactly its method table (src/vm/guest-methods.ts).
// This list used to be the emitter's own, missing `push`/`join`/`split`, which therefore became
// atoms with their own (ungated) implementations.
const INSTANCE_METHODS = GUEST_METHODS

/**
 * Check if a CallExpression is a builtin call (Math.floor, JSON.parse, etc.)
 * or an instance method call (str.toUpperCase(), arr.includes(), etc.)
 */
function isBuiltinCall(expr: CallExpression): boolean {
  // Check for global functions like parseInt()
  if (expr.callee.type === 'Identifier') {
    const name = (expr.callee as Identifier).name
    return BUILTIN_GLOBALS.has(name) || UNSUPPORTED_BUILTINS.has(name)
  }

  // Check for method calls
  if (expr.callee.type === 'MemberExpression') {
    const member = expr.callee as MemberExpression

    // Check for method calls on builtin objects like Math.floor()
    if (member.object.type === 'Identifier') {
      const objName = (member.object as Identifier).name
      if (BUILTIN_OBJECTS.has(objName) || UNSUPPORTED_BUILTINS.has(objName)) {
        return true
      }
    }

    // Check for instance method calls like str.toUpperCase()
    if (member.property.type === 'Identifier') {
      const methodName = (member.property as Identifier).name
      if (INSTANCE_METHODS.has(methodName)) {
        return true
      }
    }
  }

  return false
}

/**
 * Check if a MemberExpression is accessing a builtin object (Math.PI, Number.MAX_VALUE, etc.)
 */
function isBuiltinMemberAccess(expr: MemberExpression): boolean {
  if (expr.object.type === 'Identifier') {
    const objName = (expr.object as Identifier).name
    return BUILTIN_OBJECTS.has(objName) || UNSUPPORTED_BUILTINS.has(objName)
  }
  return false
}

// Error messages for unsupported builtins
const UNSUPPORTED_BUILTIN_MESSAGES: Record<string, string> = {
  RegExp:
    'RegExp is not available. Use string methods, or a pattern atom (patternFindAll, …).',
  Promise: 'Promise is not needed. All operations are implicitly async.',
  Map: 'Map is not available. Use plain objects instead.',
  WeakSet: 'WeakSet is not available.',
  WeakMap: 'WeakMap is not available.',
  Symbol: 'Symbol is not available.',
  Proxy: 'Proxy is not available.',
  Reflect: 'Reflect is not available.',
  Function: 'Function constructor is not available. Define functions normally.',
  eval: 'eval is not available. Code is compiled, not evaluated.',
  setTimeout: 'setTimeout is not available. Use the delay atom.',
  setInterval: 'setInterval is not available. Use while loops with delay.',
  fetch: 'fetch is not available. Use the httpFetch atom.',
  require: 'require is not available. Atoms must be registered with the VM.',
  import: 'import is not available. Atoms must be registered with the VM.',
  process: 'process is not available. AsyncJS runs in a sandboxed environment.',
  window: 'window is not available. AsyncJS runs in a sandboxed environment.',
  document:
    'document is not available. AsyncJS runs in a sandboxed environment.',
  global: 'global is not available. AsyncJS runs in a sandboxed environment.',
  globalThis: 'globalThis is not available. Use builtins directly.',
}

/**
 * Check if expression uses an unsupported builtin and return error message if so
 */
function getUnsupportedBuiltinError(expr: CallExpression): string | null {
  if (expr.callee.type === 'Identifier') {
    const name = (expr.callee as Identifier).name
    if (UNSUPPORTED_BUILTINS.has(name)) {
      return (
        UNSUPPORTED_BUILTIN_MESSAGES[name] ||
        `${name} is not available in AsyncJS.`
      )
    }
  }

  if (expr.callee.type === 'MemberExpression') {
    const member = expr.callee as MemberExpression
    if (member.object.type === 'Identifier') {
      const objName = (member.object as Identifier).name
      if (UNSUPPORTED_BUILTINS.has(objName)) {
        return (
          UNSUPPORTED_BUILTIN_MESSAGES[objName] ||
          `${objName} is not available in AsyncJS.`
        )
      }
    }
  }

  return null
}

/**
 * Get helpful suggestion for 'new' expression alternatives
 */
function getNewExpressionSuggestion(constructorName: string): string {
  const suggestions: Record<string, string> = {
    Date: " Use Date() or Date('2024-01-15') instead - no 'new' needed.",
    Set: " Use Set([items]) instead - no 'new' needed.",
    Map: ' Use plain objects instead of Map.',
    Array: ' Use array literals like [1, 2, 3] instead.',
    Object: ' Use object literals like { key: value } instead.',
    Error:
      " Use Error('message') instead - no 'new' needed; it raises an error a try can catch.",
    RegExp: ' Use string methods, or a pattern atom (patternFindAll, …).',
    Promise: ' Not needed - all operations are implicitly async.',
    WeakSet: ' WeakSet is not available.',
    WeakMap: ' WeakMap is not available.',
  }
  return (
    suggestions[constructorName] ||
    ' Use factory functions or object literals instead.'
  )
}

/**
 * Transform an expression, potentially into a step with a result variable
 */
function transformExpressionToStep(
  expr: Expression,
  ctx: TransformContext,
  resultVar?: string,
  isConst?: boolean
): { step: BaseNode | null; resultVar: any } {
  const varOp = isConst ? 'constSet' : 'varSet'

  // A chain on a compile-time builder is run here; what it built is compiled as a literal.
  const built = foldBuilt(expr, ctx)
  if (built)
    return transformExpressionToStep(built.literal, ctx, resultVar, isConst)

  // Unwrap ChainExpression (optional chaining wrapper)
  if (expr.type === 'ChainExpression') {
    const chain = expr as any
    // The inner expression has optional: true on the relevant nodes
    // Just recurse with the unwrapped expression
    return transformExpressionToStep(
      chain.expression as Expression,
      ctx,
      resultVar,
      isConst
    )
  }

  // Check for 'new' keyword - not supported in AsyncJS
  if (expr.type === 'NewExpression') {
    const newExpr = expr as any
    let constructorName = 'constructor'
    if (newExpr.callee.type === 'Identifier') {
      constructorName = newExpr.callee.name
    }
    const suggestion = getNewExpressionSuggestion(constructorName)
    throw new TranspileError(
      `The 'new' keyword is not supported in AsyncJS.${suggestion}`,
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  }

  // Check for unsupported builtins first and give helpful error
  if (expr.type === 'CallExpression') {
    const unsupportedError = getUnsupportedBuiltinError(expr as CallExpression)
    if (unsupportedError) {
      throw new TranspileError(
        unsupportedError,
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
    }
  }

  // Check if this is a builtin call (Math.floor, JSON.parse, parseInt, etc.)
  // Builtins are evaluated as expressions, not atom calls
  if (expr.type === 'CallExpression' && isBuiltinCall(expr as CallExpression)) {
    const exprNode = expressionToExprNode(expr, ctx)

    if (resultVar) {
      return {
        step: {
          op: varOp,
          key: resultVar,
          value: exprNode,
        },
        resultVar,
      }
    }

    return { step: null, resultVar: exprNode as any }
  }

  // Check if this is a builtin member access (Math.PI, Number.MAX_SAFE_INTEGER, etc.)
  if (
    expr.type === 'MemberExpression' &&
    isBuiltinMemberAccess(expr as MemberExpression)
  ) {
    const exprNode = expressionToExprNode(expr, ctx)

    if (resultVar) {
      return {
        step: {
          op: varOp,
          key: resultVar,
          value: exprNode,
        },
        resultVar,
      }
    }

    return { step: null, resultVar: exprNode as any }
  }

  // Function call -> atom invocation
  if (expr.type === 'CallExpression') {
    return transformCallExpression(
      expr as CallExpression,
      ctx,
      resultVar,
      isConst
    )
  }

  // Binary/logical/unary expression - convert to ExprNode
  if (
    expr.type === 'BinaryExpression' ||
    expr.type === 'LogicalExpression' ||
    expr.type === 'UnaryExpression'
  ) {
    const exprNode = expressionToExprNode(expr, ctx)

    // If we need to store the result, emit a varSet/constSet with the expression node as value
    if (resultVar) {
      return {
        step: {
          op: varOp,
          key: resultVar,
          value: exprNode,
        },
        resultVar,
      }
    }

    // No storage needed, just return the expression node as the result
    return { step: null, resultVar: exprNode as any }
  }

  // Simple value - no step needed
  const value = expressionToValue(expr, ctx)
  return { step: null, resultVar: value }
}

/**
 * Transform a function call expression
 */
function transformCallExpression(
  expr: CallExpression,
  ctx: TransformContext,
  resultVar?: string,
  isConst?: boolean
): { step: BaseNode; resultVar: string | undefined } {
  // Get the function name
  let funcName: string
  let isMethodCall = false
  let receiver: any

  if (expr.callee.type === 'Identifier') {
    funcName = (expr.callee as Identifier).name
  } else if (expr.callee.type === 'MemberExpression') {
    const member = expr.callee as MemberExpression
    if (member.property.type === 'Identifier') {
      funcName = (member.property as Identifier).name
      isMethodCall = true
      receiver = expressionToValue(member.object as Expression, ctx)
    } else {
      throw new TranspileError(
        'Computed method names are not supported',
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
    }
  } else {
    throw new TranspileError(
      'Only named function calls are supported',
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  }

  // Handle built-in method calls
  if (isMethodCall) {
    return transformMethodCall(
      funcName,
      receiver,
      expr.arguments as Expression[],
      ctx,
      resultVar,
      isConst,
      getLocation(expr)
    )
  }

  // Handle console.log specially
  if (funcName === 'console' && expr.callee.type === 'MemberExpression') {
    // This would be caught above, but just in case
  }

  // Helper call? Emit callLocal referencing the helper by name. The body is
  // transformed once and stored in ctx.helperSteps (collected onto the seq
  // node), so call sites stay tiny and recursion is just a runtime loop.
  if (ctx.helpers?.has(funcName)) {
    const paramNames = ensureHelperTransformed(funcName, ctx, expr)
    const argExprs = expr.arguments.map((arg) =>
      expressionToValue(arg as Expression, ctx)
    )
    if (argExprs.length !== paramNames.length) {
      throw new TranspileError(
        `Helper '${funcName}' expects ${paramNames.length} argument(s), got ${argExprs.length}`,
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
    }
    return {
      step: {
        op: 'callLocal',
        name: funcName,
        args: argExprs,
        ...(resultVar && { result: resultVar }),
        ...(resultVar && isConst && { resultConst: true }),
      },
      resultVar,
    }
  }

  // Check if it's a known atom
  // For now, we assume any function call is an atom call
  // The VM will validate at runtime

  // Extract arguments
  const args = extractCallArguments(expr, ctx)

  // An ATOM takes named arguments, always: `storeSet({ key, value })` (Tonio, 2026-10-03).
  // Positional-ness exists only in the SOURCE: the AST encodes `foo(a, b)` as an input named
  // `args`, which is indistinguishable from `foo({ args: [a, b] })`. So this is decided here, on
  // the syntax, and nowhere else. Four review rounds (rc.2 eighteenth to twenty-first) tried to
  // decide it in the VM from each atom's schema, and each broke a call that worked. Helpers
  // (above) and the builtins listed here are functions, and keep positional arguments.
  const named =
    expr.arguments.length === 0 ||
    (expr.arguments.length === 1 &&
      expr.arguments[0].type === 'ObjectExpression')
  // `foo()` has no inputs: no `args` key, which would otherwise land in an atom's named input
  // that happens to be called `args` (rc.2 twenty-second re-review B1). Positional builtins keep
  // their empty list.
  if (expr.arguments.length === 0 && !POSITIONAL_BUILTINS.has(funcName))
    delete args.args
  if (
    !named &&
    !POSITIONAL_BUILTINS.has(funcName) &&
    expr.arguments.length === 1 &&
    (expr.arguments[0].type === 'Identifier' ||
      expr.arguments[0].type === 'MemberExpression')
  ) {
    // ONE argument that is not an object literal (`storeSet(opts)`) is not a positional call:
    // the inputs are in a variable, where they cannot be checked against the atom's (#4107).
    const arg = expr.arguments[0]
    const pathOf = (n: any): string =>
      n.type === 'Identifier'
        ? n.name
        : n.type === 'MemberExpression' && !n.computed
        ? `${pathOf(n.object)}.${n.property.name}`
        : 'opts'
    const from = pathOf(arg)
    const keys = atomInputs(funcName, ctx)?.contract.keys ?? ['name']
    throw new TranspileError(
      `'${funcName}' takes its inputs as an object literal, so they can be checked against ` +
        `what it declares. Name them:\n  ${funcName}({ ${keys
          .map((k) => `${k}: ${from}.${k}`)
          .join(', ')} })`,
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  }
  if (!named && !POSITIONAL_BUILTINS.has(funcName)) {
    throw new TranspileError(
      `'${funcName}' takes named arguments: write ${funcName}({ name: value, … }), not ${funcName}(a, b). ` +
        `Positional arguments are for local functions.`,
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  }

  checkAtomInputs(funcName, args, expr, ctx)

  return {
    step: {
      op: funcName,
      ...args,
      ...(resultVar && { result: resultVar }),
      ...(resultVar && isConst && { resultConst: true }),
    },
    resultVar,
  }
}

/**
 * Ensure a helper's body has been transformed once into `ctx.helperSteps`,
 * returning its parameter names (for arity checking at the call site).
 *
 * Bodies are stored by name and called by reference at runtime, so recursion
 * is fine: when a helper references itself (or a mutually-recursive sibling)
 * the call site only needs the param names — the steps are filled in when the
 * in-progress transform completes. The `helperTransforming` set just prevents
 * re-entering a transform that's already underway.
 */
function ensureHelperTransformed(
  name: string,
  ctx: TransformContext,
  callSite: CallExpression
): string[] {
  const fn = ctx.helpers!.get(name)!
  // Accept plain identifiers (`x`) and example/default params (`x: 0` → `x = 0`
  // after colon-shorthand desugaring). Destructuring isn't supported in v1.
  // Helpers are arity-checked and called with explicit args, so the example/
  // default is never applied — we only need the parameter name and position.
  const paramNames: string[] = []
  for (const param of fn.params) {
    let id: Identifier | undefined
    if (param.type === 'Identifier') {
      id = param as Identifier
    } else if (
      param.type === 'AssignmentPattern' &&
      (param as any).left?.type === 'Identifier'
    ) {
      id = (param as any).left as Identifier
    }
    if (!id) {
      throw new TranspileError(
        `Helper '${name}' parameters must be plain identifiers (optionally with an example value); destructuring is not supported`,
        param.loc?.start ?? getLocation(callSite),
        ctx.source,
        ctx.filename
      )
    }
    paramNames.push(id.name)
  }

  // Already transformed, or transform already underway (recursive reference):
  // the call site only needs paramNames; the body is/will be in helperSteps.
  if (ctx.helperSteps!.has(name) || ctx.helperTransforming!.has(name)) {
    return paramNames
  }

  ctx.helperTransforming!.add(name)
  try {
    // Transform the helper body in a fresh inner context — isolated locals,
    // params as the only known identifiers; helpers map is shared so it can
    // call (and recurse into) other helpers.
    const helperCtx: TransformContext = {
      depth: 0,
      locals: new Map(),
      parameters: new Map(
        paramNames.map((p) => [
          p,
          {
            name: p,
            type: { kind: 'any' as const },
            required: true,
          } as ParameterDescriptor,
        ])
      ),
      atoms: ctx.atoms,
      warnings: ctx.warnings,
      builderCalls: ctx.builderCalls,
      source: ctx.source,
      filename: ctx.filename,
      options: ctx.options,
      helpers: ctx.helpers,
      helperSteps: ctx.helperSteps,
      helperTransforming: ctx.helperTransforming,
      helperReturnTypes: ctx.helperReturnTypes,
      returnCheck: helperReturnCheck(name, fn, ctx),
    }
    // The declared result's schema is bound ONCE, at the helper's entry, and every return's
    // check names it: emitted at each return, the AST grew as returns × schema, so 8 KB of
    // source made a 146 MB AST before any budget (0.14.4 security review).
    const schemaSteps = helperCtx.returnCheck
      ? helperSchemaBinding(helperCtx.returnCheck.schema, helperCtx)
      : []
    const bodySteps = [
      ...schemaSteps,
      ...hoistedVars(fn.body, new Set(paramNames), helperCtx),
      ...transformBlock(fn.body, helperCtx),
    ]
    ctx.helperSteps!.set(name, { steps: bodySteps, paramNames })
  } finally {
    ctx.helperTransforming!.delete(name)
  }
  return paramNames
}

/** Array methods whose callback AJS compiles into the step (#4107). */
const CALLBACK_METHODS = new Set(['map', 'filter', 'find', 'reduce'])

/**
 * Where an arrow may appear, for every refusal of one elsewhere: passed to `sort`, held in a
 * variable or an object. Both expression paths refused these with a bare node type
 * ("Unsupported expression type in condition: ArrowFunctionExpression" on one of them).
 */
const CALLBACK_PLACEMENT =
  `A callback (=>) is allowed only as the argument of ${[
    ...CALLBACK_METHODS,
  ].join(', ')}, as the whole right-hand side of a const or let:\n` +
  `  const out = xs.map((x) => x * 2)\n` +
  `sort takes no comparator. A function is not a value: to name logic, declare a helper function.`

/**
 * Handle method calls like arr.map(), str.slice(), etc.
 */
function transformMethodCall(
  method: string,
  receiver: any,
  args: Expression[],
  ctx: TransformContext,
  resultVar?: string,
  isConst?: boolean,
  location: { line: number; column: number } = { line: 0, column: 0 }
): { step: BaseNode; resultVar: string | undefined } {
  // A callback passed BY NAME (`xs.map(parseInt)`) fell out of the cases below into the
  // generic method call, which failed at run time with "Method 'map' is not available"
  // (#4107). AJS compiles the callback's body into the step, so it must be written in place.
  refuseCallbackByName(method, args, ctx)
  switch (method) {
    case 'map':
      // arr.map(x => ...) -> map atom
      if (
        args.length > 0 &&
        (args[0].type === 'ArrowFunctionExpression' ||
          args[0].type === 'FunctionExpression')
      ) {
        const callback = args[0] as any
        const param = callback.params[0]
        const paramName = param?.type === 'Identifier' ? param.name : 'item'

        const childCtx = createChildContext(ctx)
        childCtx.returnCheck = undefined // a callback's return is its own
        childCtx.locals.set(paramName, { kind: 'any' })

        let steps: BaseNode[]
        if (callback.body.type === 'BlockStatement') {
          // A callback is a FUNCTION boundary: its `var`s are its own (rc.2 fifth re-review
          // M1 — they were assigned to the caller's bindings of the same name).
          steps = [
            ...hoistedVars(
              callback.body,
              new Set(
                callback.params
                  .filter((p: any) => p.type === 'Identifier')
                  .map((p: any) => p.name)
              ),
              childCtx
            ),
            ...transformBlock(callback.body, childCtx),
          ]
        } else {
          // Expression body: x => x * 2
          const { step, resultVar: exprResult } = transformExpressionToStep(
            callback.body,
            childCtx,
            'result'
          )
          steps = step
            ? [step]
            : [{ op: 'varSet', key: 'result', value: exprResult }]
        }

        return {
          step: {
            op: 'map',
            items: receiver,
            as: paramName,
            steps,
            ...(resultVar && { result: resultVar }),
            ...(resultVar && isConst && { resultConst: true }),
          },
          resultVar,
        }
      }
      break

    case 'filter':
      // arr.filter(x => condition) -> filter atom
      if (
        args.length > 0 &&
        (args[0].type === 'ArrowFunctionExpression' ||
          args[0].type === 'FunctionExpression')
      ) {
        const callback = args[0] as any
        const param = callback.params[0]
        const paramName = param?.type === 'Identifier' ? param.name : 'item'

        const childCtx = createChildContext(ctx)
        childCtx.returnCheck = undefined // a callback's return is its own
        childCtx.locals.set(paramName, { kind: 'any' })

        // For filter, the callback should return a boolean expression
        // Convert the body to an ExprNode
        let condition: any
        if (callback.body.type === 'BlockStatement') {
          // Block body - look for return statement
          throw new TranspileError(
            'filter callback must be an expression, not a block',
            getLocation(args[0]),
            ctx.source,
            ctx.filename
          )
        } else {
          // Expression body: x => x > 5
          condition = expressionToExprNode(callback.body, childCtx)
        }

        return {
          step: {
            op: 'filter',
            items: receiver,
            as: paramName,
            condition,
            ...(resultVar && { result: resultVar }),
            ...(resultVar && isConst && { resultConst: true }),
          },
          resultVar,
        }
      }
      break

    case 'find':
      // arr.find(x => condition) -> find atom
      if (
        args.length > 0 &&
        (args[0].type === 'ArrowFunctionExpression' ||
          args[0].type === 'FunctionExpression')
      ) {
        const callback = args[0] as any
        const param = callback.params[0]
        const paramName = param?.type === 'Identifier' ? param.name : 'item'

        const childCtx = createChildContext(ctx)
        childCtx.returnCheck = undefined // a callback's return is its own
        childCtx.locals.set(paramName, { kind: 'any' })

        let condition: any
        if (callback.body.type === 'BlockStatement') {
          throw new TranspileError(
            'find callback must be an expression, not a block',
            getLocation(args[0]),
            ctx.source,
            ctx.filename
          )
        } else {
          condition = expressionToExprNode(callback.body, childCtx)
        }

        return {
          step: {
            op: 'find',
            items: receiver,
            as: paramName,
            condition,
            ...(resultVar && { result: resultVar }),
            ...(resultVar && isConst && { resultConst: true }),
          },
          resultVar,
        }
      }
      break

    case 'reduce':
      // arr.reduce((acc, x) => expr, initial) -> reduce atom
      if (
        args.length >= 2 &&
        (args[0].type === 'ArrowFunctionExpression' ||
          args[0].type === 'FunctionExpression')
      ) {
        const callback = args[0] as any
        const accParam = callback.params[0]
        const itemParam = callback.params[1]
        const accName = accParam?.type === 'Identifier' ? accParam.name : 'acc'
        const itemName =
          itemParam?.type === 'Identifier' ? itemParam.name : 'item'

        const childCtx = createChildContext(ctx)
        childCtx.returnCheck = undefined // a callback's return is its own
        childCtx.locals.set(accName, { kind: 'any' })
        childCtx.locals.set(itemName, { kind: 'any' })

        let steps: BaseNode[]
        if (callback.body.type === 'BlockStatement') {
          // A callback is a FUNCTION boundary: its `var`s are its own (rc.2 fifth re-review
          // M1 — they were assigned to the caller's bindings of the same name).
          steps = [
            ...hoistedVars(
              callback.body,
              new Set(
                callback.params
                  .filter((p: any) => p.type === 'Identifier')
                  .map((p: any) => p.name)
              ),
              childCtx
            ),
            ...transformBlock(callback.body, childCtx),
          ]
        } else {
          // Expression body: (acc, x) => acc + x
          const { step, resultVar: exprResult } = transformExpressionToStep(
            callback.body,
            childCtx,
            'result'
          )
          steps = step
            ? [step]
            : [{ op: 'varSet', key: 'result', value: exprResult }]
        }

        const initial = expressionToValue(args[1], ctx)

        return {
          step: {
            op: 'reduce',
            items: receiver,
            as: itemName,
            accumulator: accName,
            initial,
            steps,
            ...(resultVar && { result: resultVar }),
            ...(resultVar && isConst && { resultConst: true }),
          },
          resultVar,
        }
      }
      break

    case 'slice':
      // TODO: Could map to a slice atom
      break
  }

  // Not a method the VM can call. It used to become an ATOM call named after the method
  // (`a.unshift(x)` → "Unknown Atom: unshift" at run time); refused here, where it can be fixed.
  throw methodNotAvailable(method, location, ctx)
}

/** A `Schema.…` expression, or a variable initialised from one (#4107). */
function isSchemaExpression(node: any, ctx: TransformContext): boolean {
  let root = node
  while (root?.type === 'CallExpression' || root?.type === 'MemberExpression')
    root = root.type === 'CallExpression' ? root.callee : root.object
  if (root?.type === 'Identifier' && root !== node && root.name === 'Schema')
    return lookupVariable('Schema', ctx) === undefined
  if (node?.type === 'Identifier')
    return !!lookupVariable(node.name, ctx)?.unexamined?.startsWith('Schema.')
  return false
}

/** "Method X is not available", from either path that compiles a method call (#4107). */
function methodNotAvailable(
  method: string,
  location: { line: number; column: number },
  ctx: TransformContext
): TranspileError {
  // JavaScript compiles the argument of these three as a regular expression, even a string
  // (`'a.c'.search('.')` is 0), so they left with regex (0.15)
  if (method === 'match' || method === 'matchAll' || method === 'search')
    return new TranspileError(
      `Method '${method}' is not available in AsyncJS: it reads its argument as a regular ` +
        `expression. ${REGEX_GONE}`,
      location,
      ctx.source,
      ctx.filename
    )
  // ...and these two are a regular expression's own (`re.test(s)`): the most common way a
  // regex is written, whether the receiver is a literal or a variable holding one
  if (method === 'test' || method === 'exec')
    return new TranspileError(
      `Method '${method}' is not available in AsyncJS: it is a regular expression's. ` +
        REGEX_GONE,
      location,
      ctx.source,
      ctx.filename
    )
  return new TranspileError(
    `Method '${method}' is not available in AsyncJS` +
      ([
        'forEach',
        'some',
        'every',
        'flatMap',
        'findIndex',
        'reduceRight',
      ].includes(method)
        ? ' — use for...of, or map/filter/find/reduce with an arrow function'
        : ''),
    location,
    ctx.source,
    ctx.filename
  )
}

/** A callback method's callback must be written in place, not passed by name (#4107). */
function refuseCallbackByName(
  method: string,
  args: readonly any[],
  ctx: TransformContext
): void {
  if (
    !CALLBACK_METHODS.has(method) ||
    args.length === 0 ||
    args[0].type === 'ArrowFunctionExpression' ||
    args[0].type === 'FunctionExpression'
  )
    return
  const named = args[0].type === 'Identifier' ? args[0].name : 'f'
  const params = method === 'reduce' ? '(acc, x)' : '(x)'
  const call = method === 'reduce' ? `${named}(acc, x)` : `${named}(x)`
  throw new TranspileError(
    `'${method}' takes its callback written in place, not passed by name. Write:\n` +
      `  xs.${method}(${params} => ${call}${
        method === 'reduce' ? ', initial' : ''
      })`,
    getLocation(args[0]),
    ctx.source,
    ctx.filename
  )
}

/**
 * Convert an Acorn expression to an ExprNode for direct VM evaluation.
 * This replaces the string-based condition system.
 */
/**
 * Refuse a construct the emitter cannot compile, instead of skipping it.
 *
 * Spread was matched by no branch in the object and array literal handlers, so it was
 * silently dropped and the literal was built from whatever else was recognised (#52):
 *
 *     return { ...doc, rev: 1 }   ->   { rev: 1 }        every original field gone
 *     return [...a]               ->   [null]            length 1, the hole reads as a value
 *
 * Nothing downstream could tell — both results have the right SHAPE, so structural checks,
 * `typeof` and length checks all pass. An embedder persisting the first one has lost the
 * document and has a plausible payload to show for it.
 *
 * Supporting spread properly needs a runtime op and is a feature. Refusing it is not: an
 * emitter that cannot compile a construct must say so, because the alternative is not "less
 * functionality", it is wrong answers. This is the same rule the predicate verifier states —
 * over-refusing costs a feature; miscompiling costs your data.
 */

/**
 * Rewrite spread into the call it means, then let the ordinary emitter handle it.
 *
 *     { ...d, c: 3 }   ->   Object.assign({}, d, { c: 3 })
 *     [ ...a, 3 ]      ->   [].concat(a, [3])
 *
 * Spread matched no branch in the literal handlers and was silently DROPPED (#52) — the
 * object was built from whatever else was recognised, so `{ ...doc, rev: 1 }` returned
 * `{ rev: 1 }` and lost the document, with no error. `DOCS-AJS.md` documents spread under
 * "What's Allowed", so refusing it would have made the doc wrong; the honest fix is to make
 * the documented thing work.
 *
 * Desugaring rather than adding a runtime op, because the targets already exist and already
 * pass: `Object.assign({}, d, { c: 3 })` and `a.concat(b)` both evaluate correctly in the VM
 * today. Building the equivalent acorn node and recursing means the whole path — member
 * access, method dispatch, fuel — is the one that is already tested, and there is no second
 * implementation to drift.
 *
 * SOURCE ORDER IS PRESERVED, which is the whole semantics: `{ a: 1, ...d }` must let `d`
 * override, and `{ ...d, a: 1 }` must not. Consecutive non-spread properties are grouped into
 * one literal so the argument list stays short.
 */
/**
 * An array hole (`[1, , 3]`): a literal with no value, which reads `undefined` as JavaScript's
 * hole does, and survives a JSON round trip of the AST (`{"$expr":"literal"}`). `null`, which
 * 0.14.4's first fix wrote, read as null (0.14.4 review).
 */
const HOLE = (): any => ({ $expr: 'literal', value: undefined })

function desugarSpread(expr: ObjectExpression | ArrayExpression): Expression {
  const loc = { start: (expr as any).start, end: (expr as any).end }
  const id = (name: string): any => ({ type: 'Identifier', name, ...loc })
  const args: any[] = []
  let group: any[] = []

  const isObject = expr.type === 'ObjectExpression'
  const flush = () => {
    if (!group.length) return
    args.push(
      isObject
        ? { type: 'ObjectExpression', properties: group, ...loc }
        : { type: 'ArrayExpression', elements: group, ...loc }
    )
    group = []
  }

  const items: any[] = isObject
    ? (expr as ObjectExpression).properties
    : (expr as ArrayExpression).elements
  for (const item of items) {
    if (item && item.type === 'SpreadElement') {
      flush()
      // An ARRAY spread source is read as `source.flat(0)`: a copy of an array, refused for
      // anything else. `concat` took any value as one item, so `[...'abc']` was `['abc']` and
      // `[...1]`, `[...null]` and `[...{a:1}]` made arrays where JavaScript throws (0.14.4
      // review, M2). Refusing a non-array is the subset's side of JavaScript: a string, which
      // JavaScript would split into characters, is refused rather than kept whole. An object
      // spread is `Object.assign`, which matches JavaScript for every source.
      args.push(
        isObject
          ? item.argument
          : {
              type: 'CallExpression',
              callee: {
                type: 'MemberExpression',
                object: item.argument,
                property: id('flat'),
                computed: false,
                optional: false,
                ...loc,
              },
              arguments: [{ type: 'Literal', value: 0, raw: '0', ...loc }],
              optional: false,
              ...loc,
            }
      )
    } else {
      group.push(item)
    }
  }
  flush()

  // `Object.assign({}, …)` / `[].concat(…)` — the empty first receiver keeps both
  // non-mutating, so a spread source is never written through.
  const receiver: any = isObject
    ? { type: 'ObjectExpression', properties: [], ...loc }
    : { type: 'ArrayExpression', elements: [], ...loc }
  const callee: any = isObject
    ? {
        type: 'MemberExpression',
        object: id('Object'),
        property: id('assign'),
        computed: false,
        optional: false,
        ...loc,
      }
    : {
        type: 'MemberExpression',
        object: receiver,
        property: id('concat'),
        computed: false,
        optional: false,
        ...loc,
      }

  return {
    type: 'CallExpression',
    callee,
    arguments: isObject ? [receiver, ...args] : args,
    optional: false,
    ...loc,
  } as unknown as Expression
}

/** Does this literal contain a spread that has to be desugared? */
function hasSpread(expr: ObjectExpression | ArrayExpression): boolean {
  const items: any[] =
    expr.type === 'ObjectExpression'
      ? (expr as ObjectExpression).properties
      : (expr as ArrayExpression).elements
  return items.some((i) => i && i.type === 'SpreadElement')
}

function rejectSpread(node: { type: string }): never {
  throw new Error(
    node.type === 'SpreadElement'
      ? 'Spread (`...`) is not supported in AJS yet, and was silently DROPPED before ' +
        '0.13.13 (#52) — `{ ...doc, rev: 1 }` became `{ rev: 1 }`, losing every original ' +
        'field with no error. Use `Object.assign({}, a, b)` for objects, or `a.concat(b)` ' +
        'for arrays.'
      : `\`${node.type}\` is not supported in an AJS object or array literal. It was ` +
        `previously ignored, which produced a literal missing the part you wrote.`
  )
}

function expressionToExprNode(
  expr: Expression,
  ctx: TransformContext
): ExprNode {
  const built = foldBuilt(expr, ctx)
  if (built) return expressionToExprNode(built.literal, ctx)
  switch (expr.type) {
    case 'Literal': {
      const lit = expr as Literal
      const rx = regexNode(lit, ctx)
      if (rx) return rx
      return { $expr: 'literal', value: lit.value }
    }

    case 'Identifier': {
      const id = expr as Identifier
      checkNameRead(id, ctx)
      return { $expr: 'ident', name: id.name }
    }

    case 'MemberExpression': {
      const mem = expr as MemberExpression
      const obj = expressionToExprNode(mem.object as Expression, ctx)
      const isOptional = (mem as any).optional === true

      if (mem.computed) {
        // arr[0] or obj[key] - computed access
        // For now, only support literal indices
        const prop = mem.property as Expression
        if (prop.type === 'Literal') {
          return {
            $expr: 'member',
            object: obj,
            property: String((prop as Literal).value),
            computed: true,
            ...(isOptional && { optional: true }),
          }
        }
        // Computed with expression (e.g. arr[i]) — emit as member with expr property
        return {
          $expr: 'member',
          object: obj,
          property: expressionToExprNode(prop, ctx),
          computed: true,
          ...(isOptional && { optional: true }),
        }
      }

      const propName = (mem.property as Identifier).name
      return {
        $expr: 'member',
        object: obj,
        property: propName,
        ...(isOptional && { optional: true }),
      }
    }

    case 'ChainExpression': {
      // ChainExpression wraps optional chaining (?.)
      // Just unwrap to the inner expression which will have optional: true
      const chain = expr as any
      return expressionToExprNode(chain.expression as Expression, ctx)
    }

    case 'BinaryExpression': {
      const bin = expr as BinaryExpression
      return {
        $expr: 'binary',
        op: bin.operator,
        left: expressionToExprNode(bin.left as Expression, ctx),
        right: expressionToExprNode(bin.right as Expression, ctx),
      }
    }

    case 'LogicalExpression': {
      const log = expr as LogicalExpression
      return {
        $expr: 'logical',
        op: log.operator as '&&' | '||' | '??',
        left: expressionToExprNode(log.left as Expression, ctx),
        right: expressionToExprNode(log.right as Expression, ctx),
      }
    }

    case 'UnaryExpression': {
      const un = expr as any
      return {
        $expr: 'unary',
        op: un.operator,
        argument: expressionToExprNode(un.argument as Expression, ctx),
      }
    }

    case 'ConditionalExpression': {
      const cond = expr as any
      return {
        $expr: 'conditional',
        test: expressionToExprNode(cond.test as Expression, ctx),
        consequent: expressionToExprNode(cond.consequent as Expression, ctx),
        alternate: expressionToExprNode(cond.alternate as Expression, ctx),
      }
    }

    case 'ArrayExpression': {
      // The same literal as the value path makes. This path refused a spread
      // (`{ ...r, xs: [...a, 9] }`, `cond ? [...a] : []`, `f([...a])`) and DROPPED a hole, so
      // `[1, , 3]` had length 2. A hole reads `undefined`, as in JavaScript (HOLE).
      const arr = expr as ArrayExpression
      if (hasSpread(arr)) return expressionToExprNode(desugarSpread(arr), ctx)
      return {
        $expr: 'array',
        elements: arr.elements.map((el) =>
          el === null ? HOLE() : expressionToExprNode(el as Expression, ctx)
        ),
      }
    }

    case 'ObjectExpression': {
      const obj = expr as ObjectExpression
      if (hasSpread(obj)) return expressionToExprNode(desugarSpread(obj), ctx)
      const properties: { key: string; value: ExprNode }[] = []

      for (const prop of obj.properties) {
        // REFUSE what we cannot compile. This used to be `if (Property)` with no else, so a
        // `SpreadElement` matched nothing and fell off — the object was built from the
        // properties that happened to be recognised, with no error (#52).
        if (prop.type !== 'Property') rejectSpread(prop)
        if (prop.type === 'Property') {
          const key = propertyKeyName(prop, ctx)
          properties.push({
            key,
            value: expressionToExprNode(prop.value as Expression, ctx),
          })
        }
      }

      return { $expr: 'object', properties }
    }

    case 'CallExpression': {
      const call = expr as CallExpression

      // Handle method calls (e.g., Math.floor(x), str.toUpperCase(), arr.push(x))
      if (call.callee.type === 'MemberExpression') {
        const member = call.callee as MemberExpression
        const method =
          member.property.type === 'Identifier'
            ? (member.property as Identifier).name
            : String((member.property as Literal).value)

        // The same checks the statement path makes (#4107): this path built a `methodCall`
        // for ANY name, so `return { m: s.matchAll(re) }` failed at run time where
        // `let m = s.matchAll(re)` was refused here.
        // A builtin NAMESPACE (`Schema.number()`, `Math.max()`) is dispatched by the VM itself,
        // not through the instance method table, so only an instance receiver is checked here.
        const namespace =
          member.object.type === 'Identifier' &&
          AJS_GLOBAL_NAMES.has((member.object as Identifier).name) &&
          lookupVariable((member.object as Identifier).name, ctx) === undefined
        if (!namespace) refuseCallbackByName(method, call.arguments, ctx)
        if (!namespace && CALLBACK_METHODS.has(method))
          throw new TranspileError(
            `'${method}' with a callback is a statement in AJS, not part of an expression. ` +
              `Assign it first:\n  const out = xs.${method}((x) => x * 2)\n  return { out }`,
            getLocation(call),
            ctx.source,
            ctx.filename
          )
        if (!namespace && !GUEST_METHODS.has(method))
          throw methodNotAvailable(method, getLocation(call), ctx)
        // `push`/`includes` are ARRAY methods: on a Set they passed here and failed at run time
        // with "'push' is not a function" (#4107). Known when the receiver was built by `Set(…)`.
        const SET_FOR: Record<string, string> = { push: 'add', includes: 'has' }
        if (
          !namespace &&
          SET_FOR[method] &&
          member.object.type === 'Identifier' &&
          lookupVariable(
            (member.object as Identifier).name,
            ctx
          )?.unexamined?.startsWith('Set(')
        ) {
          const v = (member.object as Identifier).name
          throw new TranspileError(
            `'${v}' is a Set, which has '${SET_FOR[method]}', not '${method}':\n` +
              `  ${v}.${SET_FOR[method]}(x)`,
            getLocation(call),
            ctx.source,
            ctx.filename
          )
        }
        // `Schema.isValid(schema, value)` — the arguments swapped — returned `false` for every
        // value, silently (#4107). Refused when the FIRST argument is recognisably a schema.
        if (
          namespace &&
          (member.object as Identifier).name === 'Schema' &&
          method === 'isValid' &&
          isSchemaExpression(call.arguments[0], ctx) &&
          !isSchemaExpression(call.arguments[1], ctx)
        )
          throw new TranspileError(
            `Schema.isValid takes the value first and the schema second:\n` +
              `  Schema.isValid(value, schema)`,
            getLocation(call),
            ctx.source,
            ctx.filename
          )

        // Check for optional chaining: obj?.method() or obj.method?.()
        const isOptional =
          (member as any).optional === true || (call as any).optional === true

        return {
          $expr: 'methodCall',
          object: expressionToExprNode(member.object as Expression, ctx),
          method,
          arguments: call.arguments.map((arg) =>
            expressionToExprNode(arg as Expression, ctx)
          ),
          ...(isOptional && { optional: true }),
        }
      }

      // Handle global function calls (e.g., parseInt(x), parseFloat(x))
      if (call.callee.type === 'Identifier') {
        const funcName = (call.callee as Identifier).name

        // Helper calls cannot be nested inside expressions — like template
        // literals and complex calls, they must live at statement level so the
        // expression sandbox stays call-free. Lift to a temp first.
        if (ctx.helpers?.has(funcName)) {
          throw new TranspileError(
            `Helper '${funcName}' cannot be called inside an expression. ` +
              `Assign its result to a variable first: ` +
              `const result = ${funcName}(...); then use result.`,
            getLocation(expr),
            ctx.source,
            ctx.filename
          )
        }

        // Neither can an atom (#3984): the expression sandbox stays call-free, and the VM
        // refused it only at run time, after the program had started. `Error` and `filter` share
        // an atom's name and are legitimate here.
        if (
          !EXPRESSION_CALLABLE_ATOMS.has(funcName) &&
          atomInputs(funcName, ctx) !== undefined
        ) {
          throw new TranspileError(
            `Atom '${funcName}' cannot be called inside an expression. ` +
              `Assign its result to a variable first: ` +
              `const result = ${funcName}({ … }); then use result.`,
            getLocation(expr),
            ctx.source,
            ctx.filename
          )
        }

        // the regex atom left with regex (0.15); a host's own atom of that name was refused
        // just above, as any atom is here
        if (funcName === 'regexMatch')
          throw new TranspileError(
            REGEX_GONE,
            getLocation(expr),
            ctx.source,
            ctx.filename
          )

        return {
          $expr: 'call',
          callee: funcName,
          arguments: call.arguments.map((arg) =>
            expressionToExprNode(arg as Expression, ctx)
          ),
        }
      }

      // Other call types not supported in expressions
      throw new TranspileError(
        'Complex function calls in expressions should be lifted to statements',
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
    }

    case 'NewExpression': {
      const newExpr = expr as any
      let constructorName = 'constructor'
      if (newExpr.callee.type === 'Identifier') {
        constructorName = newExpr.callee.name
      }
      const suggestion = getNewExpressionSuggestion(constructorName)
      throw new TranspileError(
        `The 'new' keyword is not supported in AsyncJS.${suggestion}`,
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
    }

    case 'TemplateLiteral': {
      // `a${x}b` is `'a' + x + 'b'`: one string concatenation, through the VM's gated `+`
      // (it was a `template` atom, a second implementation with its own budget — and it printed
      // `null` as '' where JavaScript prints 'null').
      const t = expr as TemplateLiteral
      let node: any = {
        $expr: 'literal',
        value: t.quasis[0].value.cooked ?? '',
      }
      for (let i = 0; i < t.expressions.length; i++) {
        node = {
          $expr: 'binary',
          op: '+',
          left: node,
          right: expressionToExprNode(t.expressions[i] as Expression, ctx),
        }
        const tail = t.quasis[i + 1].value.cooked ?? ''
        if (tail)
          node = {
            $expr: 'binary',
            op: '+',
            left: node,
            right: { $expr: 'literal', value: tail },
          }
      }
      return node
    }

    // This message said "in condition" for every expression it refused, which the docs swarm
    // reported five times (2026-11): an arrow passed to `sort`, a spread in `Math.max(...xs)`.
    default:
      throw new TranspileError(
        expr.type === 'ArrowFunctionExpression'
          ? CALLBACK_PLACEMENT
          : (expr.type as string) === 'SpreadElement'
          ? `Spread (...) in a call's arguments is not supported in AJS. Pass each value, ` +
            `or reduce over the array:\n  const top = xs.reduce((m, x) => Math.max(m, x), xs[0])`
          : `Unsupported expression in AsyncJS: ${expr.type}`,
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
  }
}

// Note: extractCondition, expressionToConditionString, and extractVariablesFromExpression
// have been removed. Use expressionToExprNode instead - it converts Acorn AST directly
// to ExprNode format, eliminating the need for JSEP string parsing at runtime.

/**
 * Convert an expression to a runtime value (for varSet, etc.)
 */
function expressionToValue(expr: Expression, ctx: TransformContext): any {
  const built = foldBuilt(expr, ctx)
  if (built) return expressionToValue(built.literal, ctx)
  switch (expr.type) {
    case 'Literal':
      return regexNode(expr as Literal, ctx) ?? (expr as Literal).value

    case 'Identifier': {
      // An EXPLICIT reference (AST v2). A bare name string was a reference only if a variable
      // by that name happened to be in scope, and a literal otherwise — so the same string
      // meant two things (board #1860). In v2 a bare string is always a literal.
      checkNameRead(expr as Identifier, ctx)
      return { $expr: 'ident', name: (expr as Identifier).name }
    }

    case 'MemberExpression': {
      const mem = expr as MemberExpression
      const isOptional = (mem as any).optional === true

      // If optional chaining, we need an ExprNode for proper runtime handling
      if (isOptional) {
        return expressionToExprNode(expr, ctx)
      }

      // Computed access (`arr[i]`, `obj[k]`, `arr[0]`) is ALWAYS a node, decided before the
      // object is looked at: the index must be evaluated, never stringified. Checked after
      // the object used to be enough, because a plain identifier object came back as a
      // string; in AST v2 it comes back as an ident NODE and took the branch below, which
      // assumes a LITERAL index — so `m[i]` compiled to `m["undefined"]`.
      if (mem.computed) return expressionToExprNode(expr, ctx)

      const objValue = expressionToValue(mem.object as Expression, ctx)

      // If the object resolved to an ExprNode (e.g., from nested optional chaining),
      // we need to build an ExprNode for this access too
      if (objValue && typeof objValue === 'object' && objValue.$expr) {
        return {
          $expr: 'member',
          object: objValue,
          property: (mem.property as Identifier).name,
        }
      }

      const prop = (mem.property as Identifier).name

      // An arg ref extends as a path — the BUILDER surface, untouched.
      //
      // `{ $kind: 'arg', path: 'a.b' }` is a first-class hand-authored form (35 uses), and
      // `resolveValue` keeps understanding it. Only what the EMITTER produces changes below.
      if (objValue && objValue.$kind === 'arg') {
        return { $kind: 'arg', path: `${objValue.path}.${prop}` }
      }

      // A string path is kept ONLY when the root is provably in VM state.
      //
      // The dot-path form is a deliberate optimisation with a test to its name ("should use
      // string path optimization for regular member access"), and it is CORRECT whenever the
      // root is a local or a parameter: those land in `ctx.state`, where `resolveValue`'s
      // traversal looks. It is silently WRONG when the root came from `context`/args, because
      // the traversal never checks there and the string falls through to "return the literal"
      // (#52). The emitter can tell the two apart — `TransformContext` carries `locals` and
      // `parameters` up a scope chain — so it now asks instead of assuming.

      // Everything else emits a member NODE, not a dot-path string.
      //
      // This used to `return \`${objValue}.${prop}\``, and the computed branch a few lines
      // above already says why that is wrong — "always emit as $expr node so the runtime
      // evaluates the index rather than treating it as a string path". The same reasoning
      // applies here and simply had not been applied, so `return data.a` compiled to the
      // STRING "data.a" while `return data["a"]` compiled correctly (#52).
      //
      // What the string then did: `resolveValue` tried it as a path against `ctx.state`,
      // found no root (the value came from `context`, i.e. args), and fell through to
      // "key doesn't exist in state — return the literal string". So the caller got back the
      // source text they had written, as data, with no error. Every asymmetry in the report
      // follows from this one line: `typeof data.a`, `data.a * 2` and `data.a.valueOf()` were
      // all correct because they build real nodes, and only the bare return substituted.
      //
      // Deliberately NOT changing `resolveValue`'s tolerance of dot-path strings: hand-built
      // ASTs and the builder API depend on it. Emitting and accepting are separate surfaces.
      return expressionToExprNode(expr, ctx)
    }

    case 'ChainExpression': {
      // Unwrap ChainExpression and process the inner expression
      const chain = expr as any
      return expressionToValue(chain.expression as Expression, ctx)
    }

    case 'ArrayExpression':
      if (hasSpread(expr as ArrayExpression))
        return expressionToExprNode(desugarSpread(expr as ArrayExpression), ctx)
      return (expr as ArrayExpression).elements.map((el) => {
        // A SpreadElement is truthy, so it used to reach `expressionToValue` and come back
        // `null` — `[...a]` was `[null]`, length 1, the hole presenting as a value (#52).
        if (el && el.type === 'SpreadElement') rejectSpread(el)
        return el ? expressionToValue(el as Expression, ctx) : HOLE()
      })

    case 'ObjectExpression': {
      // A literal whose keys include the VM's own markers would be read as code, not data:
      // `{ $expr: 'ident', name: 'x' }` written as DATA must not read x. Build it as an object
      // node, whose keys are never interpreted.
      if (
        (expr as ObjectExpression).properties.some(
          (p: any) =>
            p.type === 'Property' &&
            ['$expr', '$kind'].includes(
              p.key.type === 'Identifier' ? p.key.name : String(p.key.value)
            )
        )
      )
        return expressionToExprNode(expr, ctx)
      if (hasSpread(expr as ObjectExpression))
        return expressionToExprNode(
          desugarSpread(expr as ObjectExpression),
          ctx
        )
      const result: Record<string, any> = {}
      for (const prop of (expr as ObjectExpression).properties) {
        if (prop.type !== 'Property') rejectSpread(prop)
        if (prop.type === 'Property') {
          const key = propertyKeyName(prop, ctx)
          result[key] = expressionToValue(prop.value as Expression, ctx)
        }
      }
      return result
    }

    case 'TemplateLiteral':
      // Template literals need runtime evaluation - convert to ExprNode
      // This will throw a helpful error explaining the limitation
      return expressionToExprNode(expr, ctx)

    case 'CallExpression':
      // Method calls like s.toArray() used as values need to be ExprNodes
      return expressionToExprNode(expr, ctx)

    case 'BinaryExpression':
    case 'LogicalExpression':
    case 'UnaryExpression':
    case 'ConditionalExpression':
      // Complex expressions need to be ExprNodes for runtime evaluation
      return expressionToExprNode(expr, ctx)

    default: {
      // Never `null`: an expression this function did not recognise used to become `null`
      // silently, so `let j = i++` set j to null and the run reported success (tjs-lang#59
      // follow-up). Unsupported syntax in AJS fails loudly everywhere else; so does this.
      if (expr.type === 'AwaitExpression')
        throw new TranspileError(
          AWAIT_REMEDY,
          getLocation(expr),
          ctx.source,
          ctx.filename
        )
      const hint =
        expr.type === 'UpdateExpression'
          ? ` — use \`${
              (expr as any).operator
            }\` as its own statement, or \`x = x + 1\``
          : expr.type === 'AssignmentExpression'
          ? ' — assign in its own statement, then use the variable'
          : ''
      throw new TranspileError(
        expr.type === 'ArrowFunctionExpression'
          ? CALLBACK_PLACEMENT
          : `Unsupported expression in AsyncJS: ${expr.type}${hint}`,
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
    }
  }
}

/**
 * Extract call arguments from a call expression
 */
/** An atom's declared inputs: the host's own schema when it passed `atoms`, else the core table. */
function atomInputs(
  name: string,
  ctx: TransformContext
): { contract: AtomContract; fromCore: boolean } | undefined {
  const host = (ctx.options as any)?.atoms?.[name]
  if (host) {
    const contract = contractOf(host.inputSchema)
    return contract && { contract, fromCore: false }
  }
  return Object.hasOwn(CORE_ATOM_INPUTS, name)
    ? { contract: CORE_ATOM_INPUTS[name], fromCore: true }
    : undefined
}

/**
 * An atom call is checked against the atom's DECLARED inputs, here, where the mistake can be
 * explained (Tonio, 2026-10-03: "it's AJS's job to prevent you from writing code with bad
 * parameters"; the VM runs an AST as written). Before, a misspelled or missing input ran the
 * atom with it undefined and reported success: `httpFetch({ url, cache })` in four playground
 * examples asked for caching that never existed.
 */
function checkAtomInputs(
  name: string,
  args: Record<string, unknown>,
  expr: CallExpression,
  ctx: TransformContext
): void {
  // A step's CONTROL fields share its namespace with the atom's inputs: `foo({ op: 'x' })` ran a
  // different atom, and `foo({ result: 'v' })` bound the return to a variable the source never
  // assigned (rc.2 pre-tag review). Refused for every atom, contract or not.
  for (const k of Object.keys(args))
    if (RESERVED_STEP_KEYS.has(k))
      throw new TranspileError(
        `'${k}' cannot be an atom input: it is reserved for the step itself. Rename the input.`,
        getLocation(expr),
        ctx.source,
        ctx.filename
      )
  if (POSITIONAL_BUILTINS.has(name)) return
  // the regex atom left with regex (0.15), unless a host has put an atom of its own there
  if (name === 'regexMatch' && !(ctx.options as any)?.atoms?.regexMatch)
    throw new TranspileError(
      REGEX_GONE,
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  // Atoms that include `seq` are a VM's WHOLE set (every VM has it, and a host's own atoms
  // never do): a core atom they lack is one that VM was built without, and the run would end
  // at `Unknown Atom`. Said here, with the line and the remedy. Since 0.15 a VM has the pure
  // core unless its host names more (#5018), so this is the first thing an upgrade meets
  // (#4947: until then a 'pure' VM's atoms let `httpFetch` through).
  const given = (ctx.options as any)?.atoms
  if (
    given &&
    Object.hasOwn(given, 'seq') &&
    !Object.hasOwn(given, name) &&
    Object.hasOwn(CORE_ATOM_INPUTS, name)
  )
    throw new TranspileError(
      (ctx.options as any)?.missingAtom?.(name) ??
        `'${name}' is a core atom this VM does not have. A VM has the pure core unless its host ` +
          `names more: add it where the VM is built, new AgentVM(atoms, { coreAtoms: ['pure', '${name}'] }).`,
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  const found = atomInputs(name, ctx)
  if (!found) return
  const { contract, fromCore } = found
  const shape = contract.keys
    ? ` It takes ${name}({ ${contract.keys.join(', ')} }).`
    : ''
  // Checked against the CORE contract because no atoms were passed: say how to check against
  // the host's own, in case it defines an atom of this name with other inputs.
  const passed = (ctx.options as any)?.atoms !== undefined
  const hint = !fromCore
    ? ''
    : passed
    ? ` (Your atoms do not include '${name}', so it was checked as the core atom.)`
    : ` (If your host defines its own '${name}', pass its atoms: transpile(src, { atoms: vm.atoms }), or give createAgent a VM that has .atoms.)`
  const fail = (message: string) => {
    throw new TranspileError(
      message,
      getLocation(expr),
      ctx.source,
      ctx.filename
    )
  }
  if (contract.keys)
    for (const k of Object.keys(args))
      if (!contract.keys.includes(k))
        fail(`'${name}' has no input '${k}'.${shape}${hint}`)
  for (const k of contract.required)
    if (!Object.hasOwn(args, k)) fail(`'${name}' needs '${k}'.${shape}${hint}`)
}

/** Step fields that are the VM's, not an atom's inputs. */
const RESERVED_STEP_KEYS: ReadonlySet<string> = new Set([
  'op',
  'result',
  'resultConst',
  'resultAssign',
])

/** Builtins called positionally that the generic atom path emits (`Error('message')`). */
/**
 * The names a program may read without declaring them: the VM's built-ins (`builtins` in
 * runtime.ts, which this module must not import). Kept equal by a drift test
 * (`ajs-undeclared-names.test.ts`).
 */
export const AJS_GLOBAL_NAMES: ReadonlySet<string> = new Set([
  'Array',
  'Date',
  'Infinity',
  'JSON',
  'Math',
  'NaN',
  'Number',
  'Object',
  'Schema',
  'Set',
  'String',
  'console',
  'decodeURI',
  'decodeURIComponent',
  'encodeURI',
  'encodeURIComponent',
  'filter',
  'isFinite',
  'isNaN',
  'null',
  'parseFloat',
  'parseInt',
  'undefined',
])

/**
 * A READ of a name must be of something the program declared or the VM provides (#4002): an
 * undeclared name compiled without a word and read `undefined` at run time, so a typo became a
 * silent wrong answer. A helper or an atom read as a value is refused by name: neither is a value
 * in AJS (`let g = double` gave `undefined`, docs-swarm digest A.29).
 */
function checkNameRead(id: Identifier, ctx: TransformContext): void {
  const name = id.name
  if (
    lookupVariable(name, ctx) !== undefined ||
    AJS_GLOBAL_NAMES.has(name) ||
    // Names the HOST puts in scope without a declaration in the source (`Eval`'s context keys).
    ctx.options.globals?.includes(name)
  )
    return
  const fail = (message: string) => {
    throw new TranspileError(message, getLocation(id), ctx.source, ctx.filename)
  }
  if (ctx.options.builders && Object.hasOwn(ctx.options.builders, name))
    fail(
      `'${name}' builds data when the agent is compiled, and is not a value at run time. ` +
        `Call its methods (${name}.….()) and use what they build.`
    )
  if (ctx.helpers?.has(name))
    fail(
      `'${name}' is a helper function, not a value. Call it (${name}(…)) and use its result.`
    )
  if (atomInputs(name, ctx) !== undefined)
    fail(
      `'${name}' is an atom, not a value. Call it (${name}({ … })) and use its result.`
    )
  fail(
    `'${name}' is not defined. Declare it with let or const, or take it as a parameter.`
  )
}

const POSITIONAL_BUILTINS: ReadonlySet<string> = new Set(['Error'])
/** Atom names that are also legitimate CALLS inside an expression (see #3984). */
const EXPRESSION_CALLABLE_ATOMS: ReadonlySet<string> = new Set([
  'Error',
  'filter',
])

function extractCallArguments(
  expr: CallExpression,
  ctx: TransformContext
): Record<string, any> {
  // If single object argument, spread it
  if (
    expr.arguments.length === 1 &&
    expr.arguments[0].type === 'ObjectExpression'
  ) {
    const obj = expr.arguments[0] as ObjectExpression
    const result: Record<string, any> = {}

    for (const prop of obj.properties) {
      if (prop.type !== 'Property') {
        // A spread was DROPPED here, silently: `foo({ ...opts })` ran with no inputs and reported
        // success (rc.2 twenty-second re-review B2). An atom's inputs are written out by name.
        throw new TranspileError(
          `A spread is not supported in an atom call: name each input, e.g. foo({ a: opts.a, b: opts.b })`,
          getLocation(prop as any),
          ctx.source,
          ctx.filename
        )
      }
      const key = propertyKeyName(prop, ctx)
      result[key] = expressionToValue(prop.value as Expression, ctx)
    }

    return result
  }

  // Otherwise, use positional args
  return {
    args: expr.arguments.map((arg) =>
      expressionToValue(arg as Expression, ctx)
    ),
  }
}
