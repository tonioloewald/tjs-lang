/**
 * Type inference from value patterns
 *
 * Extracts types from example values:
 *   'string' -> { kind: 'string' }
 *   10 -> { kind: 'number' }
 *   ['string'] -> { kind: 'array', items: { kind: 'string' } }
 *   { name: 'string' } -> { kind: 'object', shape: { name: { kind: 'string' } } }
 *   'string' | null -> { kind: 'string', nullable: true }
 *   'string' | 0 -> { kind: 'union', members: [{ kind: 'string' }, { kind: 'number' }] }
 */

import { parseExpressionAt } from 'acorn'
import type { Expression, Pattern } from 'acorn'
import type { TypeDescriptor, ParameterDescriptor } from './types'
import {
  getLocation,
  TranspileError,
  SyntaxError as TJSSyntaxError,
} from './types'

/**
 * Infer type from a value expression (example value)
 */
/**
 * Sound TypeScript type names, honoured as real runtime types.
 *
 * TJS's design line: **implement the parts of TypeScript that aren't Turing-complete
 * damage; best-effort the rest.** These are the sound, decidable primitives — they map
 * cleanly onto a runtime check, so writing `s: string` gets you an actual string check,
 * exactly as `s: ''` does.
 *
 * What is deliberately NOT here (falls through to `any`, best-effort by design):
 * conditional types, mapped types, recursive templates, `infer` — the type-level
 * metaprogramming that is undecidable, unreadable, and erased at runtime. TJS's answer to
 * those is a **predicate function**: a real function you can read, test and run, which
 * survives to runtime instead of evaporating. That substitution is the point of the
 * project, not a limitation of it.
 */
const TS_TYPE_NAMES: Record<string, TypeDescriptor> = {
  string: { kind: 'string' },
  number: { kind: 'number' },
  // --- TJS extensions: the numeric types TypeScript never had -------------------
  // TS has one numeric type, so "this is a count/index/id" is inexpressible and
  // ends up policed by comments or runtime asserts. These name the distinction
  // directly, and they EXTEND rather than narrow TS: `number` keeps meaning number,
  // so pasted TypeScript is unaffected.
  //
  // The example forms are shorthand for exactly these, and carry a worked value too:
  //   n: int       ==  n: 5     (integer)
  //   n: unsigned  ==  n: +5    (non-negative integer)
  //   n: number    ==  n: 5.0   (float)
  int: { kind: 'integer' },
  unsigned: { kind: 'non-negative-integer' },
  uint: { kind: 'non-negative-integer' },
  float: { kind: 'number' },
  boolean: { kind: 'boolean' },
  bigint: { kind: 'bigint' },
  object: { kind: 'object' },
  // `any`/`unknown` are honest about being unconstrained — they mean what they say.
  any: { kind: 'any' },
  unknown: { kind: 'any' },
  // `void`/`never` only appear in return position; treat as unconstrained rather than
  // inventing a runtime check that would reject every real value.
  void: { kind: 'any' },
  never: { kind: 'any' },
  null: { kind: 'null' },
  undefined: { kind: 'undefined' },
}

/**
 * Is this annotation a bare TYPE NAME rather than an example VALUE?
 *
 * Matters because the colon shorthand rewrites `x: ann` to `x = ann`, which is right when
 * `ann` is an example (`n?: 0` → `n = 0`) and produces a dangling identifier when it is a
 * type (`n?: number` → `n = number`, a ReferenceError waiting to happen).
 *
 * `undefined`/`NaN`/`Infinity` are bare identifiers that ARE values, so they are excluded.
 */
/**
 * A type ARGUMENT, as runtime source — the thing `Box<int>` needs `int` to be.
 *
 * A primitive kind has no runtime binding: `n: int` compiles to an inline
 * `typeof n === 'number' && Number.isInteger(n)`, so `int` exists only at compile time and
 * `Box(int)` would reference nothing. Mapping it to a PREDICATE is what makes a type
 * argument expressible, and it needs no new machinery: `Generic` already accepts a bare
 * predicate function as a type argument, and predicates compose — `Box<Box<int>>` works
 * because a `Generic` result is itself a RuntimeType with its own `.check`.
 *
 * This is the general answer for any type that cannot be represented as a value, which is
 * the direction `docs/type-system-north-star.md` argues for: a predicate IS the runtime
 * representation of a computed type.
 *
 * Returns `null` for a name that is not a known primitive kind — a declared type name is
 * already a runtime binding and needs no translation.
 *
 * Kept in agreement with the emitter's `generateTypeCheckExpr` by
 * `src/lang/type-argument.test.ts`, which evaluates both over a shared corpus. They are
 * separate because one produces a FAILURE expression for inline codegen and the other a
 * predicate, and because the emitter must not become a dependency of the parser.
 */
/**
 * The canonical EXAMPLE for a type name, as source — `number` -> `0.0`, `int` -> `0`.
 *
 * Lets `xs: number[]` be rewritten to `xs: [0.0]`, which is a form the array path already
 * handles correctly. Rewriting to the existing spelling rather than teaching the emitter a
 * second array representation is the same choice made for `Box<int>`: one mechanism, and
 * `T[]` inherits item checking, `.d.ts` emit and JSON-Schema for free.
 *
 * `float` and `number` are `0.0` because TS's `number` must keep meaning "any number" —
 * narrowing it would reject valid pasted TypeScript.
 */
export function typeNameExample(name: string): string | null {
  switch (name.trim()) {
    case 'number':
    case 'float':
      return '0.0'
    case 'int':
      return '0'
    case 'unsigned':
    case 'uint':
      return '+0'
    case 'string':
      return "''"
    case 'boolean':
      return 'false'
    case 'bigint':
      return '0n'
    default:
      return null
  }
}

/** The type a bare type NAME means (`string`, `number`, `int`, …), or undefined. */
export function typeForName(name: string): TypeDescriptor | undefined {
  return Object.hasOwn(TS_TYPE_NAMES, name) ? TS_TYPE_NAMES[name] : undefined
}

export function typeArgumentSource(name: string): string | null {
  const d = TS_TYPE_NAMES[name.trim()]
  if (!d) return null
  switch (d.kind) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'bigint':
      return `((v) => typeof v === '${d.kind}')`
    case 'integer':
      return `(Number.isInteger)`
    case 'non-negative-integer':
      return `((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0)`
    case 'object':
      return `((v) => v !== null && typeof v === 'object' && !Array.isArray(v))`
    case 'null':
      return `((v) => v === null)`
    case 'undefined':
      return `((v) => v === undefined)`
    case 'any':
      return `(() => true)`
    default:
      return null
  }
}

export function isTypeNameAnnotation(text: string): boolean {
  const t = text.trim()
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t)) return false
  if (t === 'undefined' || t === 'NaN' || t === 'Infinity') return false
  // A known TS/TJS type name, or any other bare identifier — an unresolved user type like
  // `MyThing` is equally not a value.
  return true
}

/**
 * The VALUES of a union expression when every member is a literal, else `null`.
 *
 * Canonicalised on the way in — `undefined` folded to `null` — so a `Set` membership test
 * agrees with the language's `==`. `Set.has` is SameValueZero, which disagrees with `Eq`
 * on boxed primitives and on `undefined`-against-`null`; normalising here and at the probe
 * keeps the fast path and the semantics identical (`equality-invariants.test.ts`).
 */
export function literalUnionValues(node: any): unknown[] | null {
  const out: unknown[] = []
  const walk = (n: any): boolean => {
    if (!n) return false
    if (n.type === 'BinaryExpression' && n.operator === '|') {
      return walk(n.left) && walk(n.right)
    }
    if (n.type === 'Literal') {
      out.push(n.value === undefined ? null : n.value)
      return true
    }
    // `+1` / `-1` are UnaryExpressions over a literal. `+1` and `1` are the same VALUE, so
    // the union does not distinguish them — `+0 | +1` is `0 | 1`.
    if (
      n.type === 'UnaryExpression' &&
      (n.operator === '+' || n.operator === '-') &&
      n.argument?.type === 'Literal' &&
      typeof n.argument.value === 'number'
    ) {
      out.push(n.operator === '-' ? -n.argument.value : n.argument.value)
      return true
    }
    if (n.type === 'Identifier' && n.name === 'undefined') {
      out.push(null)
      return true
    }
    return false
  }
  if (!walk(node)) return null
  if (!out.length) return null
  // ONLY when the example reading would be VACUOUS — that is the whole justification.
  //
  // `'a' | 'b'` widens to `string | string`, which means what `''` means, so it says
  // nothing and must have been meant as a set. But `0 | ''` widens to `integer | string`,
  // which is a genuine, useful statement — so the example rule still holds there and the
  // union stays a union of TYPES. Same test, opposite answers, and the difference is
  // exactly whether the author told us anything by writing `|`.
  //
  // Judged on `typeof` of the values rather than the inferred kind, so `1 | 2.5`
  // (integer + float) is still one set: a union with its own supertype is vacuous too.
  const kinds = new Set(out.map((v) => typeof v))
  if (kinds.size !== 1) return null
  // De-duplicate by value: `1 | 1.0` is a ONE-member union.
  return [...new Set(out)]
}

export function inferTypeFromValue(node: Expression): TypeDescriptor {
  // `LegacyDefault(x)` is a WRAPPER, not a value: it asks for the plain-JS atomic default
  // semantics instead of TJS's per-member merge. It says nothing about the type, so infer
  // through it.
  //
  // Treating it as an opaque call made the wrapped param `any` — WEAKER than the plain-JS
  // equivalent it exists to reproduce, which reports the full object shape. The generated
  // .d.ts said `any` where `dialect: 'js'` said `{ x: number }`. The caller asked for
  // atomic default semantics; they did not ask for the type to disappear.
  if (
    node.type === 'CallExpression' &&
    (node as any).callee?.type === 'Identifier' &&
    (node as any).callee.name === 'LegacyDefault' &&
    (node as any).arguments?.length === 1
  ) {
    return inferTypeFromValue((node as any).arguments[0])
  }

  // `Exactly(...)` — the value is EXACTLY one of these, not "an example of their type".
  //
  // The example rule is the right default and it has one blind spot: it cannot express a
  // literal. `x: 1` means "an integer, for instance 1", so TypeScript's `x: 1` (the literal
  // type — x must BE 1) has no faithful spelling, and `fromTS` was silently widening it.
  //
  // It matters far beyond TS interop, because a DISCRIMINANT is a literal:
  //
  //     Type Circle { example: { kind: Exactly('circle'), r: 0.0 } }
  //
  // Under plain widening `kind: 'circle'` means "a string", so `Circle` and `Rect` present
  // as the same shape and nothing can tell them apart — which is exactly why polymorphic
  // dispatch rejected them as ambiguous and why unions could not be discriminated (#45).
  // Exactness is the missing primitive under both.
  //
  // It reuses `literal-union` rather than introducing a kind: `Exactly(1)` IS a one-member
  // closed set, membership is already the language's `==` (so `new String('a')` satisfies
  // `Exactly('a')`, consistently with `'a' | 'b'`), and every consumer — the check emitter,
  // JSON Schema's `enum`, the .d.ts writer — already handles it.
  if (
    node.type === 'CallExpression' &&
    (node as any).callee?.type === 'Identifier' &&
    (node as any).callee.name === 'Exactly'
  ) {
    const args = (node as any).arguments ?? []
    const values: unknown[] = []
    for (const a of args) {
      // Same reading as a literal union's members, so the two spellings cannot diverge.
      const v = literalUnionValues(a)
      if (!v) return { kind: 'any', unresolved: 'Exactly' }
      values.push(...v)
    }
    if (values.length === 0) return { kind: 'any', unresolved: 'Exactly' }
    return { kind: 'literal-union', values }
  }

  switch (node.type) {
    case 'Literal': {
      const value = (node as any).value
      // NOTE: a bare regexp literal is NOT treated as a pattern-constrained string.
      // A regexp is a legitimate *value*, so under the example rule `s: /^\d+$/`
      // denotes a RegExp exactly as `s: 5` denotes a number. The pattern-as-string
      // meaning needs an explicit spelling — `/…/ as string` — which requires a
      // parser-level pre-transform (see TODO "regexp string types"). Until then this
      // degrades to best-effort rather than quietly meaning something else.
      if (value === null) {
        return { kind: 'null' }
      }
      if (typeof value === 'string') {
        return { kind: 'string' }
      }
      if (typeof value === 'number') {
        // Distinguish float vs integer by checking if source contains '.'
        // 2.0 -> number (float), 42 -> integer
        const raw = (node as any).raw as string | undefined
        if (raw && raw.includes('.')) {
          return { kind: 'number' }
        }
        return { kind: 'integer' }
      }
      if (typeof value === 'bigint') {
        // `0n` — the example form of `bigint`. `fromTS` emits exactly this for a TS
        // `bigint` annotation, so without it the converter produced TJS its own parser
        // rejected, and the two spellings of the same type disagreed.
        return { kind: 'bigint' }
      }
      if (typeof value === 'boolean') {
        return { kind: 'boolean' }
      }
      return { kind: 'any' }
    }

    case 'ArrayExpression': {
      const elements = (node as any).elements as Expression[]
      if (elements.length === 0) {
        return { kind: 'array', items: { kind: 'any' } }
      }
      // Infer type from all elements — if homogeneous, use that type;
      // if heterogeneous, produce a union of distinct kinds
      const itemTypes = elements
        .filter((el) => el != null)
        .map((el) => inferTypeFromValue(el))
      if (itemTypes.length === 0) {
        return { kind: 'array', items: { kind: 'any' } }
      }
      // Deduplicate by structure
      const seen = new Map<string, TypeDescriptor>()
      for (const t of itemTypes) {
        const key = JSON.stringify(t)
        if (!seen.has(key)) seen.set(key, t)
      }
      const unique = [...seen.values()]
      const items =
        unique.length === 1
          ? unique[0]
          : { kind: 'union' as const, members: unique }
      return { kind: 'array', items }
    }

    case 'ObjectExpression': {
      const properties = (node as any).properties as any[]
      const shape: Record<string, TypeDescriptor> = {}

      for (const prop of properties) {
        if (prop.type !== 'Property') continue
        // A computed key known only at run time (`{ [k]: 1 }`) was read by the expression's
        // NAME, adding a member 'k' (#3990). With a member name unknowable, the object has no
        // known shape: an ordinary object, and as a default an ordinary JavaScript default.
        if (prop.computed && prop.key.type !== 'Literal')
          return { kind: 'object' }
        // A literal key (`'a b': 1`, `['a']`) is a member like any other; only identifier keys
        // used to count, so a quoted member was silently unchecked.
        const key = literalPropertyKey(prop)
        if (key !== undefined) shape[key] = inferTypeFromValue(prop.value)
      }

      return { kind: 'object', shape }
    }

    case 'LogicalExpression': {
      const { operator, left, right } = node as any

      if (operator === '||') {
        // || is JavaScript logical OR — infer type from left operand
        return inferTypeFromValue(left)
      }

      if (operator === '&&') {
        // null && type means required type (null is just a marker)
        const rightType = inferTypeFromValue(right)
        return rightType
      }

      if (operator === '??') {
        // Nullish coalescing: left ?? right - type is the right side (fallback)
        const rightType = inferTypeFromValue(right)
        return rightType
      }

      return { kind: 'any' }
    }

    case 'BinaryExpression': {
      const { operator, left, right } = node as any
      // | means union type (e.g., 0 | null, '' | undefined)
      if (operator === '|') {
        const nullable = nullableLiteralSet(node)
        if (nullable) return nullable

        const leftType = inferTypeFromValue(left)
        const rightType = inferTypeFromValue(right)

        if (rightType.kind === 'null') {
          return { ...leftType, nullable: true }
        }
        if (leftType.kind === 'null') {
          return { ...rightType, nullable: true }
        }
        // A union whose members are ALL literals is a closed SET of values, not a union
        // of their widened types.
        //
        // Under the example rule `'a'` means "a string", so `'a' | 'b'` would widen to
        // `string | string` and collapse — meaning exactly what `''` means. A form that
        // carries no information under our reading, and an obvious one under the reader's,
        // should be read the way they meant it: nobody writes `'a' | 'b'` for "any string".
        //
        // PRAGMATIC, not formal. Membership is the language's `==`, so `new String('yes')`
        // satisfies `'yes' | 'no'`, and `+0 | +1` is identical to `0 | 1` because
        // source-level numeric narrowing does not survive into a value (see
        // `equality-invariants.test.ts`).
        const values = literalUnionValues(node)
        if (values) return { kind: 'literal-union', values }
        return groupedUnion(node)
      }
      return { kind: 'any' }
    }

    case 'Identifier': {
      // Handle undefined as a type
      if ((node as any).name === 'undefined') {
        return { kind: 'undefined' }
      }
      // A bare TS type NAME in type position is honoured as that type.
      //
      // TJS's stated goal is to implement the parts of TypeScript that aren't
      // Turing-complete damage and best-effort only the rest. `string` is the most
      // basic sound type there is, and it used to land here and degrade to `any` —
      // so `function f(s: string)` transpiled cleanly, looked typed, and validated
      // NOTHING. That is the worst possible outcome in a language whose pitch is
      // "types that survive to runtime", and it hit the annotation newcomers and
      // models reach for first (measured: ASSUMPTIONS.md A7).
      //
      // Only genuinely unsound/undecidable constructs should fall through to `any`.
      const tsType = TS_TYPE_NAMES[(node as any).name]
      if (tsType) return { ...tsType }
      // Unknown identifier: a user-defined type we can't resolve statically.
      // Best-effort by design — but MARK it, so the transpiler can tell the user what
      // it dropped and how to get the safety back, instead of silently erasing a type.
      return { kind: 'any', unresolved: (node as any).name }
    }

    case 'TSArrayType' as any: {
      // `string[]` — array of a sound element type.
      const el = (node as any).elementType
      return {
        kind: 'array',
        items: el ? inferTypeFromValue(el) : { kind: 'any' },
      }
    }

    case 'ArrowFunctionExpression':
    case 'FunctionExpression': {
      // Function example value (e.g. `fn = (x) => x` or `cb = function() {}`).
      // Capture parameter names + types and (for concise arrow bodies)
      // infer the return type from the body expression.
      const fn = node as any
      const params: Array<{ name: string; type: TypeDescriptor }> =
        fn.params.map((p: any) => paramShape(p))

      // Concise arrow body: body IS the return expression, so we can
      // infer its type. Block bodies (function expressions, multi-line
      // arrows) stay `any` — scanning return statements is a separate
      // can of worms.
      let returns: TypeDescriptor = { kind: 'any' }
      if (
        fn.type === 'ArrowFunctionExpression' &&
        fn.body &&
        fn.body.type !== 'BlockStatement'
      ) {
        returns = inferTypeFromValue(fn.body)
      }
      // An `async` function returns a promise of what its body returns (#4586).
      if (fn.async) returns = { kind: 'any', promise: returns }

      return { kind: 'function', params, returns }
    }

    case 'UnaryExpression': {
      const op = (node as any).operator
      const arg = (node as any).argument

      // +N means non-negative integer (e.g., +1, +3)
      if (op === '+' && arg.type === 'Literal') {
        const value = arg.value
        if (typeof value === 'number') {
          refuseNonNegativeDecimal(arg.raw, (node as any).loc?.start)
          return { kind: 'non-negative-integer' }
        }
      }

      // -N means integer or float depending on source
      if (op === '-' && arg.type === 'Literal') {
        const value = arg.value
        if (typeof value === 'number') {
          const raw = arg.raw as string | undefined
          if (raw && raw.includes('.')) {
            return { kind: 'number' }
          }
          return { kind: 'integer' }
        }
      }
      return { kind: 'any' }
    }

    // A call or a member path as an example is not evaluated at transpile time, so it says
    // nothing about the type. It stays `any`, MARKED, so a colon example that names one is
    // reported instead of silently checking nothing (#4114).
    case 'CallExpression':
    case 'MemberExpression': {
      const unexamined = {
        kind: 'any' as const,
        unexamined: expressionLabel(node),
      }
      // `Promise.resolve(x)` is an example of a promise of `x`: what an API method that
      // answers later returns (#4586). Not checked at run time, like any promise, so it stays
      // `any`, unexamined; the declaration file states it.
      const n = node as any
      if (
        n.type === 'CallExpression' &&
        n.callee?.type === 'MemberExpression' &&
        !n.callee.computed &&
        n.callee.object?.type === 'Identifier' &&
        n.callee.object.name === 'Promise' &&
        n.callee.property?.name === 'resolve' &&
        n.arguments.length <= 1 &&
        n.arguments[0]?.type !== 'SpreadElement'
      )
        return {
          ...unexamined,
          promise: n.arguments.length
            ? inferTypeFromValue(n.arguments[0])
            : { kind: 'undefined' },
        }
      return unexamined
    }

    default:
      return { kind: 'any' }
  }
}

/** A short label for a call or member path: `Math.round(…)`, `k.n`. */
function expressionLabel(node: any): string {
  if (node?.type === 'Identifier') return node.name
  if (node?.type === 'ThisExpression') return 'this'
  if (node?.type === 'MemberExpression')
    return node.computed
      ? `${expressionLabel(node.object)}[…]`
      : `${expressionLabel(node.object)}.${node.property?.name ?? '…'}`
  if (node?.type === 'CallExpression')
    return `${expressionLabel(node.callee)}(…)`
  return '…'
}

/**
 * Extract a function-parameter shape from a Pattern AST node. Used when
 * we encounter a function/arrow EXAMPLE value and want to record what
 * its declared parameters look like for documentation and .d.ts emit.
 *
 * Plain identifier (`x`)              → { name: 'x', type: any }
 * Default value (`x = 0`)             → { name: 'x', type: integer }
 * Rest (`...args`)                    → { name: '...args', type: array }
 * Destructuring (`{a}`, `[x]`)        → name: '?', type: any (we'd need
 *                                       to mirror parseParameter to do
 *                                       this properly; not worth the
 *                                       complexity for example values)
 */
function paramShape(p: any): { name: string; type: TypeDescriptor } {
  if (p.type === 'Identifier') {
    return { name: p.name, type: { kind: 'any' } }
  }
  if (p.type === 'AssignmentPattern' && p.left?.type === 'Identifier') {
    return { name: p.left.name, type: inferTypeFromValue(p.right) }
  }
  if (p.type === 'RestElement' && p.argument?.type === 'Identifier') {
    return {
      name: `...${p.argument.name}`,
      type: { kind: 'array', items: { kind: 'any' } },
    }
  }
  return { name: '?', type: { kind: 'any' } }
}

/**
 * Parse a parameter and extract its type and default value
 *
 * @param param - The AST node for the parameter
 * @param requiredParams - Optional set of parameter names that are required (from colon syntax)
 */
export function parseParameter(
  param: Pattern,
  requiredParams?: Set<string>
): ParameterDescriptor {
  // Simple identifier: function foo(x) - required, any type
  if (param.type === 'Identifier') {
    return {
      name: (param as any).name,
      type: { kind: 'any' },
      required: true,
    }
  }

  // Assignment pattern: function foo(x = value)
  if (param.type === 'AssignmentPattern') {
    const { left, right } = param as any

    if (left.type !== 'Identifier') {
      throw new TranspileError(
        'Only simple parameter names are supported',
        getLocation(param)
      )
    }

    const name = left.name

    // Check if this parameter was marked as required via colon syntax
    const isRequired = requiredParams?.has(name) ?? false

    // Infer type from the example value
    const type = inferTypeFromValue(right)
    const exampleValue = extractLiteralValue(right)

    return {
      name,
      type,
      required: isRequired,
      default: isRequired ? null : exampleValue,
      example: exampleValue,
      loc: { start: param.start, end: param.end },
    }
  }

  // Destructuring pattern: function foo({ a, b })
  if (param.type === 'ObjectPattern') {
    // For destructuring, we create a synthetic "args" parameter
    // The individual properties become fields with their own defaults
    const properties = (param as any).properties as any[]
    const shape: Record<string, TypeDescriptor> = {}
    // Store full parameter descriptors for destructured properties
    const destructuredParams: Record<string, ParameterDescriptor> = {}

    for (const prop of properties) {
      if (prop.type === 'Property') {
        // A RENAME (`{ size: size_ }`) is plain JavaScript destructuring, and TJS ⊇ JS
        // (PRINCIPLES.md) says it keeps plain JavaScript behaviour. It is also not expressible
        // as a dictionary member: §6.1 requires a member value to be a pure literal.
        //
        // The distinction matters because the two names go to two different places. The
        // payload key (`size`) is what a caller passes and belongs in the metadata; the bound
        // name (`size_`) is the only variable in scope and is what a runtime check must
        // reference. Keying both by the pattern key emitted `typeof size !== 'number'` into a
        // body where `size` does not exist — a ReferenceError on the happy path.
        //
        // Acorn's `shorthand` is the exact test: true for `{ a }` and `{ a = 1 }`, false for
        // `{ a: b }`. Validating renamed members is a coherent future feature; emitting a
        // check against an unbound name is not, so this skips rather than guesses.
        if (!prop.shorthand) continue
        const key =
          prop.key.type === 'Identifier'
            ? prop.key.name
            : String(prop.key.value)

        if (prop.value.type === 'Identifier') {
          // { name } - required, any type
          shape[key] = { kind: 'any' }
          destructuredParams[key] = {
            name: key,
            type: { kind: 'any' },
            required: true,
          }
        } else if (prop.value.type === 'AssignmentPattern') {
          // { name = default } - check requiredParams to see if this was originally colon syntax
          const innerParam = parseParameter(prop.value, requiredParams)
          const isRequired = requiredParams?.has(key) ?? false
          shape[key] = innerParam.type
          destructuredParams[key] = {
            name: key,
            type: innerParam.type,
            required: isRequired,
            default: isRequired ? null : innerParam.example,
            example: innerParam.example,
          }
        }
      }
    }

    return {
      name: '__destructured__',
      type: { kind: 'object', shape, destructuredParams },
      required: true,
    }
  }

  throw new TranspileError(
    `Unsupported parameter pattern: ${param.type}`,
    getLocation(param)
  )
}

/**
 * Extract a literal value from an expression for default values
 */
/**
 * A property's key when it is known at compile time: an identifier key, or a literal one
 * (`'a b': 1`, `['a']`), which used to be ignored (#3990). `undefined` for a spread or a key
 * known only at run time, and for `'__proto__'`, which as an assignment target replaces the
 * object's prototype instead of adding a member.
 */
function literalPropertyKey(prop: any): string | undefined {
  if (prop?.type !== 'Property') return undefined
  const key =
    prop.key.type === 'Identifier' && !prop.computed
      ? prop.key.name
      : prop.key.type === 'Literal'
      ? String(prop.key.value)
      : undefined
  return key === '__proto__' ? undefined : key
}

export function extractLiteralValue(node: Expression): any {
  switch (node.type) {
    case 'Literal':
      return (node as any).value

    case 'ArrayExpression':
      return (node as any).elements.map((el: Expression) =>
        el ? extractLiteralValue(el) : null
      )

    case 'ObjectExpression': {
      const result: Record<string, any> = {}
      for (const prop of (node as any).properties) {
        const key = literalPropertyKey(prop)
        if (key !== undefined) result[key] = extractLiteralValue(prop.value)
      }
      return result
    }

    case 'UnaryExpression':
      if ((node as any).operator === '-') {
        const arg = extractLiteralValue((node as any).argument)
        return typeof arg === 'number' ? -arg : undefined
      }
      if ((node as any).operator === '+') {
        const arg = extractLiteralValue((node as any).argument)
        return typeof arg === 'number' ? +arg : undefined
      }
      return undefined

    case 'BinaryExpression': {
      const { operator, left } = node as any
      // | is union type — extract the left (primary) example value
      if (operator === '|') {
        return extractLiteralValue(left)
      }
      return undefined
    }

    case 'LogicalExpression': {
      const { operator, left, right } = node as any
      if (operator === '&&') {
        // null && type evaluates to null (falsy short-circuit)
        if (left.type === 'Literal' && left.value === null) {
          return null
        }
      }
      if (operator === '||') {
        // value || fallback - return left if truthy
        const leftVal = extractLiteralValue(left)
        return leftVal ?? extractLiteralValue(right)
      }
      if (operator === '??') {
        // value ?? fallback - return left if not null/undefined
        const leftVal = extractLiteralValue(left)
        return leftVal ?? extractLiteralValue(right)
      }
      return undefined
    }

    default:
      return undefined
  }
}

/** `a || b` → `a | b`, throughout an acorn expression tree (see `parseReturnType`). */
function unionsFromLogical(node: any): any {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(unionsFromLogical)
  const out: any = {}
  for (const [k, v] of Object.entries(node))
    out[k] = v && typeof v === 'object' ? unionsFromLogical(v) : v
  if (out.type === 'LogicalExpression' && out.operator === '||') {
    out.type = 'BinaryExpression'
    out.operator = '|'
  }
  return out
}

/**
 * Parse return type from a type annotation expression
 */
/**
 * A declared result's type, from its example. THROWS when the example cannot be read: it used to
 * return `any`, so a declared result too deep to parse (3500 levels; 500 on Node, where the
 * parser's stack is shallower) silently checked nothing, a contract failing open (0.14.4 security
 * review L1). The caller names the function.
 */
export function parseReturnType(typeExpr: string): TypeDescriptor {
  // A bare type name, and `name[]` of one, resolve BEFORE parsing: `void` is a JavaScript
  // operator, so it does not parse as an expression, and `string[]` is not an expression at all.
  // 0.14.5 started refusing an unreadable declared result (0.14.4 ignored it, so it checked
  // nothing), and refused these two with "Unexpected token" (0.14.5 pre-release review, L1).
  const named = /^\s*([A-Za-z_$][\w$]*)((?:\[\])*)\s*$/.exec(typeExpr)
  if (named && Object.hasOwn(TS_TYPE_NAMES, named[1])) {
    // a copy: the table is shared by every caller, and a caller may decorate what it gets
    let t: TypeDescriptor = { ...TS_TYPE_NAMES[named[1]] }
    for (let i = 0; i < named[2].length / 2; i++)
      t = { kind: 'array', items: t }
    return t
  }
  // Simple approach: parse as expression and infer type
  let ast: any
  try {
    ast = parseExpressionAt(typeExpr, 0, {
      ecmaVersion: 2022,
    })
    // The return-type scanner normalises a union's `|` to `||` (and refuses a `||` the
    // author wrote: \`orInType\`), so every `||` here IS a union. Read as JavaScript's `||`
    // it inferred the LEFT side, so `{ m: 'a' | 'b' }` became `{ m: string }` (#3834).
    return inferTypeFromValue(unionsFromLogical(ast) as Expression)
  } catch (e) {
    throw new Error(
      `the example could not be read (${
        // the engine's RangeError, which newer versions of acorn report as a syntax error
        e instanceof RangeError || /stack space/.test(String(e))
          ? 'nested too deeply'
          : String((e as Error)?.message ?? e).slice(0, 80)
      }). A declared result is an example value: write { items: [''] } for a list of strings, ` +
        `not { items: string[] }`,
      { cause: e }
    )
  }
}

/**
 * Convert TypeDescriptor to a human-readable string
 */
export function typeToString(type: TypeDescriptor): string {
  switch (type.kind) {
    case 'string':
      return type.nullable ? 'string | null' : 'string'
    case 'number':
      return type.nullable ? 'number | null' : 'number'
    case 'integer':
      return type.nullable ? 'integer | null' : 'integer'
    case 'non-negative-integer':
      return type.nullable
        ? 'non-negative integer | null'
        : 'non-negative integer'
    case 'boolean':
      return type.nullable ? 'boolean | null' : 'boolean'
    case 'null':
      return 'null'
    case 'any':
      return 'any'
    case 'array': {
      const items = type.items ? typeToString(type.items) : 'any'
      return type.nullable ? `${items}[] | null` : `${items}[]`
    }
    case 'object': {
      if (!type.shape || Object.keys(type.shape).length === 0) {
        return type.nullable ? 'object | null' : 'object'
      }
      const props = Object.entries(type.shape)
        .map(([k, v]) => `${k}: ${typeToString(v)}`)
        .join(', ')
      return type.nullable ? `{ ${props} } | null` : `{ ${props} }`
    }
    case 'union':
      return type.members?.map(typeToString).join(' | ') || 'any'
    case 'undefined':
      return 'undefined'
    // In the source's own spelling, so a lint message that quotes the annotation does not
    // repeat it, and `'C' | 'F' | undefined` (a union around a set; #4639) does not read as
    // `any | any`.
    case 'literal-union': {
      const set = (type.values ?? [])
        .map((v) =>
          typeof v === 'string'
            ? `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
            : typeof v === 'bigint'
            ? `${v}n`
            : String(v)
        )
        .join(' | ')
      if (!set) return 'any'
      return type.nullable ? `${set} | null` : set
    }
    default:
      return 'any'
  }
}

/**
 * Check if a value matches a type descriptor
 */
export function checkType(value: any, type: TypeDescriptor): boolean {
  // Handle null
  if (value === null || value === undefined) {
    return type.nullable || type.kind === 'null' || type.kind === 'any'
  }

  switch (type.kind) {
    case 'any':
      return true
    case 'null':
      return value === null
    // Only a nullish value is undefined, and those were answered above. Falling to `default`
    // passed EVERY value, so a union with an `undefined` member admitted anything.
    case 'undefined':
      return false
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'non-negative-integer':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      if (!Array.isArray(value)) return false
      if (!type.items) return true
      return value.every((item) => checkType(item, type.items!))
    case 'object':
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
      }
      if (!type.shape) return true
      // Check that all required shape properties exist and match
      for (const [key, propType] of Object.entries(type.shape)) {
        if (!checkType(value[key], propType)) {
          return false
        }
      }
      return true
    case 'union':
      if (!type.members) return true
      return type.members.some((member) => checkType(value, member))
    // A closed set admits its members and nothing else. Without this case a set passed
    // every value, so a typed default outside a NULLABLE set (`u: 'C' | 'F' | undefined =
    // 'K'`, whose descriptor is a union around the set) transpiled (#4639).
    case 'literal-union':
      return (type.values ?? []).includes(value)
    default:
      return true
  }
}

/**
 * `+N` marks a non-negative INTEGER, and there is no non-negative float, so `+1.5` read as an
 * integer and the function refused its own example (#4113). Refused here, with the remedy,
 * rather than silently dropping either the sign or the fraction.
 */
export function refuseNonNegativeDecimal(
  raw: string | undefined,
  loc?: { line: number; column: number }
): void {
  if (raw && /[.eE]/.test(raw) && !/^0x/i.test(raw))
    throw new TJSSyntaxError(
      `+${raw}: a leading + marks a non-negative INTEGER, and ${raw} is not one. ` +
        `Write ${raw} for any number, or +${Math.round(
          Number(raw)
        )} for a non-negative integer.`,
      loc ?? { line: 1, column: 0 }
    )
}

/**
 * A closed set that is ALSO nullable, or `null` when the union is not one (#4639).
 *
 * `'C' | 'F' | undefined` is "C, F, or absent". Judged whole, it looked MIXED (a string and
 * an undefined), and a mixed union is read as a union of its members' types — so the literals
 * widened and `'K'` passed. `| null` kept the set only by the accident of a right-hand-side
 * shortcut, so `null | 'C' | 'F'` widened too. The nullish members leave the union, the rest
 * is judged by `literalUnionValues` exactly as if they had never been written, and they come
 * back as what they always meant: `null` as `nullable`, `undefined` as an `undefined` member
 * (the shape a defaulted key already takes, so every consumer reads it). A Type example reads
 * the same source the same way (`markExampleKinds`; example-kinds-oracle.test.ts).
 *
 * Two or more literals, as there: `'C' | undefined` is a string or undefined, the way
 * `0 | null` is an integer or null, because one literal says nothing its type does not.
 */
function nullableLiteralSet(node: any): TypeDescriptor | null {
  const flat: any[] = []
  const walk = (n: any) => {
    if (n.type === 'BinaryExpression' && n.operator === '|') {
      walk(n.left)
      walk(n.right)
    } else flat.push(n)
  }
  walk(node)
  const isNull = (n: any) =>
    n.type === 'Literal' && n.value === null && !n.regex
  const isUndefined = (n: any) =>
    n.type === 'Identifier' && n.name === 'undefined'
  const rest = flat.filter((n) => !isNull(n) && !isUndefined(n))
  if (rest.length < 2 || rest.length === flat.length) return null
  const values: unknown[] = []
  for (const n of rest) {
    const v = literalUnionValues(n)
    if (!v) return null
    values.push(...v)
  }
  // The same judgement `literalUnionValues` makes of a whole union: one kind, de-duplicated.
  if (new Set(values.map((v) => typeof v)).size !== 1) return null
  let result: TypeDescriptor = {
    kind: 'literal-union',
    values: [...new Set(values)],
  }
  if (flat.some(isUndefined))
    result = { kind: 'union', members: [result, { kind: 'undefined' }] }
  return flat.some(isNull) ? { ...result, nullable: true } : result
}

/**
 * A MIXED union read the same whatever its order (#4112). It was folded pair by pair from the
 * left, so `'S' | 'M' | 0` kept `'S' | 'M'` as a closed set while `0 | 'S' | 'M'` widened every
 * member, and the two accepted different values. `literalUnionValues` judges the WHOLE union: it
 * is a set only when reading it as types would say nothing (all literals of one kind). A mixed
 * union says something as types, so every member is read as its type, in any order, exactly as a
 * Type example reads it (example-kinds-oracle.test.ts). `null` makes it nullable, as before.
 */
function groupedUnion(node: any): TypeDescriptor {
  const flat: any[] = []
  const walk = (n: any) => {
    if (n.type === 'BinaryExpression' && n.operator === '|') {
      walk(n.left)
      walk(n.right)
    } else flat.push(n)
  }
  walk(node)
  let nullable = false
  const members: TypeDescriptor[] = []
  for (const n of flat) {
    if (n.type === 'Literal' && n.value === null) {
      nullable = true
      continue
    }
    members.push(inferTypeFromValue(n))
  }
  const result: TypeDescriptor =
    members.length === 1 ? members[0] : { kind: 'union', members }
  return nullable ? { ...result, nullable: true } : result
}
