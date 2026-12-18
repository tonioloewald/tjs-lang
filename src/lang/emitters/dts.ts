/**
 * TJS to .d.ts Emitter
 *
 * Generates TypeScript declaration files from TJS transpilation results.
 * Allows TypeScript consumers to use TJS-authored libraries with full
 * type information for functions, and helpful `any`-based stubs for
 * classes, generics, and predicate types.
 *
 * Design principle: emit enough structure for autocomplete/tooltips
 * (parameter names, object shapes) but lean on `any` where TJS types
 * can't be faithfully expressed in TS (predicate types, generics,
 * class instances). This gives developers IDE hints without false
 * lint errors from types that don't fully match.
 *
 * Handles:
 *   - Exported functions → full param/return types from TJSTypeInfo
 *   - Exported classes → callable function stub with constructor params, returns any
 *   - Exported Type declarations → type guard function stubs
 *   - Exported Generic declarations → factory function stubs
 *   - Re-exports via `export { Name }` syntax
 */

import type { TypeDescriptor } from '../types'
import { parseExpressionAt, parse as parseModule } from 'acorn'
import { emittedSpecifier } from '../emitted-specifiers'
import { topLevelDefaultEquals } from '../parser-params'
import { inferTypeFromValue } from '../inference'
import { isDictDefaultParam } from '../types'
import type { TJSTranspileResult, TJSTypeInfo } from './js'
import {
  blankDocComments,
  maskLiterals,
  splitTopLevelTrimmed,
  matchingBrace,
  scanLiterals,
} from '../../strip-comments'

/**
 * The Type names the module being declared knows: declared in it, or imported into it. Set
 * for the duration of one `generateDTS` call, so `typeDescriptorToTS` (which has no module
 * context of its own) can name them instead of erasing them to `any`.
 */
let KNOWN_TYPE_NAMES: Set<string> = new Set()

/**
 * Applied generics of the module being declared, `Box_int` -> `Box<any>` (#4568). Set for one
 * `generateDTS` call, like `KNOWN_TYPE_NAMES`.
 */
let APPLIED_GENERICS: Map<string, string> = new Map()

/**
 * Local Types whose example admits `undefined` (`Type Opt = '' | undefined`): a member typed by
 * one may be MISSING at run time, so it is declared optional (#4591). Set per call.
 */
let OPTIONAL_TYPE_NAMES: Set<string> = new Set()

/**
 * Local Types that already ARE a Promise (`Type Pending { // TS: Promise<string> }`), so an
 * async function returning one is not declared `Promise<Promise<…>>` (#4590). Set per call.
 */
let PROMISE_TYPE_NAMES: Set<string> = new Set()

/**
 * Does a value of this type admit `undefined`? Then an object member of it may be absent:
 * the runtime accepts `{}` for `{ b: 0 | undefined }` (example-kinds.test.ts, "T | undefined
 * optional"). `null` does NOT: a missing `{ a: 0 | null }` member is refused.
 */
function admitsUndefined(td: TypeDescriptor | undefined): boolean {
  if (!td) return false
  if (td.kind === 'undefined') return true
  if (td.kind === 'union') return (td.members ?? []).some(admitsUndefined)
  const named =
    (td as any).unresolved ??
    (td.kind === 'declared' ? td.typeName?.split('(')[0].trim() : undefined)
  return named !== undefined && OPTIONAL_TYPE_NAMES.has(String(named))
}

/**
 * The declared return type of a function a caller CALLS: an async function's is a Promise of
 * what it returns (#4590), unless that already is a Promise; a generator's is left alone.
 */
function callerReturn(
  rendered: string,
  isAsync: boolean | undefined,
  isGenerator: boolean | undefined
): string {
  if (!isAsync || isGenerator) return rendered
  return isPromiseType(rendered) ? rendered : `Promise<${rendered}>`
}

/** `Promise<…>` at the top level, or the name of a local Type that is one. */
function isPromiseType(rendered: string): boolean {
  const t = rendered.trim()
  if (PROMISE_TYPE_NAMES.has(t)) return true
  if (!t.startsWith('Promise<') || !t.endsWith('>')) return false
  // The `<` after `Promise` must close at the very end: `Promise<A> | Promise<B>` is a union.
  // (The `>` of an arrow's `=>` is not a bracket.)
  let depth = 0
  for (let i = 'Promise'.length; i < t.length; i++) {
    if (t[i] === '<') depth++
    else if (t[i] === '>' && t[i - 1] !== '=' && --depth === 0)
      return i === t.length - 1
  }
  return false
}

/**
 * `text` as a `/** … *\/` doc comment, on one line or several (#4592). Markdown is kept as
 * written. A `*\/` in the text (a description can say `src/*\/x`) is escaped as `*\\/`, so
 * it cannot end the comment early and leave the rest of the text as declarations.
 */
function docComment(text: string | undefined): string[] {
  const t = text?.trim()
  if (!t) return []
  const lines = t.replace(/\*\//g, '*\\/').split('\n')
  if (lines.length === 1) return [`/** ${lines[0]} */`]
  return [
    '/**',
    ...lines.map((l) => (l.trim() ? ` * ${l.trimEnd()}` : ' *')),
    ' */',
  ]
}

/** `text` without the indentation its non-blank lines share. */
function dedentText(text: string): string {
  const lines = text.split('\n')
  const indent = Math.min(
    ...lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length)
  )
  return Number.isFinite(indent) && indent > 0
    ? lines.map((l) => l.slice(indent)).join('\n')
    : text
}

/**
 * The doc block written directly above the line at `at`, with only whitespace between: a
 * TJS `/*# … *\/` block (markdown, verbatim) or a JSDoc `/** … *\/` block (each line's
 * leading ` * ` removed; tags such as `@param` kept, since TypeScript reads them). The same
 * two forms `docs.ts` documents a function with.
 */
function docBlockBefore(source: string, at: number): string | undefined {
  const before = source.slice(0, at).trimEnd()
  if (!before.endsWith('*/')) return undefined
  const region = scanLiterals(source).find(
    (r) => r.kind === 'block-comment' && r.end === before.length
  )
  if (!region) return undefined
  const inner = source.slice(region.innerStart, region.innerEnd)
  if (inner.startsWith('#')) return dedentText(inner.slice(1)).trim()
  if (!inner.startsWith('*') || inner.startsWith('**')) return undefined
  const body = inner
    .slice(1)
    .split('\n')
    .map((l, i) => (i === 0 ? l : l.replace(/^[ \t]*\*[ \t]?/, '')))
    .join('\n')
  return dedentText(body).trim()
}

/**
 * The text of the block between `{` at `open` and `}` at `close`, at its OWN top level:
 * everything nested (a predicate's body, an example's object) blanked, offsets kept.
 */
function blockTopLevel(masked: string, open: number, close: number): string {
  let depth = 0
  let top = ''
  for (let i = open + 1; i < close; i++) {
    const c = masked[i]
    if (c === '{' || c === '[' || c === '(') depth++
    top += depth === 0 ? c : ' '
    if (c === '}' || c === ']' || c === ')') depth--
  }
  return top
}

/** An identifier for a RegExp: `$` is the one identifier character that is special there. */
const escapeRe = (s: string) => s.replace(/[$]/g, '\\$')

/**
 * The doc block above the top-level function (or exported `const`/`let`/`var`, for an arrow)
 * named `name`; `default` is an anonymous default export. Found on the masked view, so a
 * declaration written inside a string or comment is not it.
 */
function functionDoc(
  source: string,
  masked: string,
  name: string
): string | undefined {
  const id = escapeRe(name)
  const re =
    name === 'default'
      ? /^[ \t]*export\s+default\s+(?:async\s+)?function\s*\*?\s*\(/m
      : new RegExp(
          String.raw`^[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s*\*?\s*${id}\s*\(|(?:const|let|var)\s+${id}\s*=)`,
          'm'
        )
  const m = re.exec(masked)
  return m ? docBlockBefore(source, m.index) : undefined
}

/**
 * The value of the string literal that starts at `at`, or undefined if there is none. The
 * literal alone is parsed, by the scanner's extent: parsing from `at` read `'desc' = 0` as an
 * assignment and `'desc', example: …` as a sequence.
 */
function stringAt(source: string, at: number): string | undefined {
  const r = scanLiterals(source).find(
    (r) => r.start === at && (r.kind === 'string' || r.kind === 'template')
  )
  if (!r) return undefined
  try {
    const node: any = parseExpressionAt(source.slice(r.start, r.end), 0, {
      ecmaVersion: 'latest',
    })
    if (node.type === 'Literal' && typeof node.value === 'string')
      return node.value
    if (node.type === 'TemplateLiteral' && node.expressions.length === 0)
      return node.quasis[0].value.cooked ?? undefined
  } catch {
    // Not a literal: no description.
  }
  return undefined
}

/**
 * The description of a `Type`/`Enum`/`Union`/`Generic`/`FunctionPredicate` (#4592): the
 * string after its name (`Enum Status 'request status' {`), or the `description:` member at
 * its block's own top level. A string after a Type's name is a description only when the
 * block or `=` follows it; `Type Name 'Alice'` (the older form) makes it the example.
 */
function declDescription(
  source: string,
  masked: string,
  keyword: string,
  name: string
): string | undefined {
  const re = new RegExp(
    String.raw`^[ \t]*(?:export\s+)?${keyword}\s+${escapeRe(
      name
    )}(?![\w$])(?:\s*<[^>\n]*>)?\s*`,
    'm'
  )
  const m = re.exec(masked)
  if (!m) return undefined
  let at = m.index + m[0].length
  if (`'"\``.includes(masked[at] ?? '')) {
    const close = scanLiterals(source).find((r) => r.start === at)?.end
    if (close === undefined) return undefined
    const next = /^\s*(.)/.exec(masked.slice(close))?.[1]
    if (keyword === 'Union' || next === '{' || next === '=')
      return stringAt(source, at)
    return undefined
  }
  if (masked[at] !== '{') return undefined
  const end = matchingBrace(masked, at)
  if (end === -1) return undefined
  const d = /(?:^|[\s,;])description\s*:\s*/.exec(
    blockTopLevel(masked, at, end)
  )
  if (!d) return undefined
  at = at + 1 + d.index + d[0].length
  return stringAt(source, at)
}

/** Imports and re-exports of a module, read from its EMITTED JavaScript. */
function moduleLinks(code: string): {
  imports: Map<string, { source: string; imported: string }>
  reexports: string[]
} {
  const imports = new Map<string, { source: string; imported: string }>()
  const reexports: string[] = []
  let ast: any
  try {
    ast = parseModule(code, { ecmaVersion: 'latest', sourceType: 'module' })
  } catch {
    return { imports, reexports }
  }
  const name = (n: any) =>
    n.type === 'Literal' ? JSON.stringify(n.value) : n.name
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      for (const sp of node.specifiers) {
        imports.set(sp.local.name, {
          source: node.source.value,
          imported:
            sp.type === 'ImportSpecifier'
              ? name(sp.imported)
              : sp.type === 'ImportDefaultSpecifier'
              ? 'default'
              : '*',
        })
      }
    } else if (node.type === 'ExportNamedDeclaration' && node.source) {
      const specs = node.specifiers
        .map((sp: any) => {
          const local = name(sp.local)
          const exported = name(sp.exported)
          return local === exported ? local : `${local} as ${exported}`
        })
        .join(', ')
      reexports.push(
        `export { ${specs} } from '${emittedSpecifier(node.source.value)}';`
      )
    } else if (node.type === 'ExportAllDeclaration') {
      const as = node.exported ? ` as ${name(node.exported)}` : ''
      reexports.push(
        `export *${as} from '${emittedSpecifier(node.source.value)}';`
      )
    }
  }
  return { imports, reexports }
}

/**
 * Convert a TypeDescriptor to a TypeScript type string.
 *
 * Maps TJS's example-inferred types to the closest TS equivalents:
 *   integer / non-negative-integer → number (TS has no integer type)
 *   string / number / boolean / null / undefined / any → themselves
 *   array + items → T[]
 *   object + shape → { key: Type; ... }
 *   union + members → T1 | T2
 *   nullable → T | null
 */
export function typeDescriptorToTS(td: TypeDescriptor): string {
  let base: string

  // A name left UNRESOLVED by inference (`[Product]` inside another Type's example, #3589)
  // is a Type when this module declares or imports one by that name.
  if (
    (td as any).unresolved &&
    KNOWN_TYPE_NAMES.has(String((td as any).unresolved))
  ) {
    const name = String((td as any).unresolved)
    return td.nullable ? `${name} | null` : name
  }

  switch (td.kind) {
    case 'declared-binding':
      // A `const` holding a runtime type (#45) is a VALUE, not a TypeScript type: naming it
      // here would be TS2749. Its runtime check is real; the declaration cannot say more.
      base = 'any'
      break
    case 'declared-import':
      // A Type IMPORTED from another module (#3588): its name, made available by the
      // `import type` that `generateDTS` adds for every imported name a declaration uses.
      base = (td.typeName ?? 'unknown').split('(')[0].trim()
      break
    case 'declared':
      // A `Type`/`Type<T>` declared in this module. Emit the NAME, so `.d.ts` consumers
      // see `n: Even` rather than `n: any` — the type exists, it is checked at runtime,
      // and erasing it here throws away the one thing TypeScript tooling could still use.
      //
      // A parameterized use arrives as its factory call (`Box(0)`), which is the runtime
      // spelling, not the type spelling; take the base name. Recovering the ARGUMENTS as
      // TS type arguments needs the declaration block (see `declarations` below) and is
      // not attempted from the call text.
      base = (td.typeName ?? 'unknown').split('(')[0].trim()
      // `b: Box<int>` is lowered to a hoisted `const Box_int = Box(…)` (parser-params'
      // `rewriteTypeArguments`), so it arrives as `Box_int`, a name the `.d.ts` never
      // declares (TS2304, #4568). It is an APPLICATION of `Box`: `Box<any, …>`.
      base = APPLIED_GENERICS.get(base) ?? base
      break
    case 'string':
      base = 'string'
      break
    case 'number':
    case 'integer':
    case 'non-negative-integer':
      // TS has one numeric type, so the three collapse. `bigint` does NOT — it is a
      // distinct TS type and a distinct runtime `typeof`, and the two do not interoperate.
      base = 'number'
      break
    case 'bigint':
      base = 'bigint'
      break
    case 'boolean':
      base = 'boolean'
      break
    case 'null':
      return 'null'
    case 'undefined':
      return 'undefined'
    case 'any':
      // A promise is not checked at run time, so its kind is `any`; what it resolves to is
      // known when the example said (`Promise.resolve(x)`, an `async` arrow; #4586).
      base = td.promise ? `Promise<${typeDescriptorToTS(td.promise)}>` : 'any'
      break
    case 'array':
      if (td.items) {
        const inner = typeDescriptorToTS(td.items)
        // Wrap union types in parens for array: (A | B)[]
        base =
          inner.includes('|') || inner.includes('=>')
            ? `(${inner})[]`
            : `${inner}[]`
      } else {
        base = 'any[]'
      }
      break
    case 'object':
      if (td.shape && Object.keys(td.shape).length > 0) {
        // A member that admits `undefined` may be absent at run time, so it is optional
        // (#4591). It KEEPS `| undefined`: the runtime also accepts an explicit undefined,
        // which `b?: number` alone refuses under `exactOptionalPropertyTypes`.
        const fields = Object.entries(td.shape)
          .map(
            ([k, v]) =>
              `${k}${admitsUndefined(v) ? '?' : ''}: ${typeDescriptorToTS(v)}`
          )
          .join('; ')
        base = `{ ${fields} }`
      } else {
        base = 'Record<string, any>'
      }
      break
    case 'union':
      if (td.members && td.members.length > 0) {
        // Same early-return hazard as `literal-union` below — kept in step deliberately.
        base = td.members.map(typeDescriptorToTS).join(' | ')
        break
      }
      base = 'any'
      break
    // A literal union is the ONE TJS construct with a lossless TypeScript mapping — it is
    // literally a TS literal union — and it was emitting `any`. A consumer could call
    // `pick(42)`, compile clean, and get a MonadicError at runtime: the declaration was
    // strictly worse than useless, because it actively asserted that anything was fine.
    case 'literal-union':
      if (td.values && td.values.length > 0) {
        // `base` + `break`, NOT an early `return` — the trailing `if (td.nullable)` below
        // appends `| null`, and returning here skipped it. `'yes' | 'no' | null` emitted
        // `"yes" | "no"`, so a TS consumer calling `pick(null)` — legal TJS, accepted at
        // runtime — got a compile error. The mirror of the bug this case was added to fix:
        // there the declaration accepted too much, here it accepts too little.
        base = td.values.map((v) => JSON.stringify(v)).join(' | ')
        break
      }
      base = 'any'
      break
    case 'function': {
      const params = td.params ?? []
      const returns = td.returns ? typeDescriptorToTS(td.returns) : 'any'
      const args = params
        .map((p) => `${p.name}: ${typeDescriptorToTS(p.type)}`)
        .join(', ')
      base = `(${args}) => ${returns}`
      break
    }
    default:
      base = 'any'
  }

  if (td.nullable) {
    return `${base} | null`
  }
  return base
}

/**
 * Deep-partial rendering for TjsDictDefaults params (docs/dictionary-defaults.md,
 * Stage 3). Under the mode, `(args = {pos: {x: 0, y: 0}})` accepts any partial
 * at any depth — `place({pos: {x: 5}})` is valid tjs — so the caller-facing
 * .d.ts must say `{ pos?: { x?: number } }`, not demand complete objects. The
 * body-facing truth (everything present after the merge) is a runtime
 * guarantee the dts cannot express per-side; the caller side wins here.
 * Arrays are values (replaced wholesale), so their element types are NOT
 * partialized.
 */
function typeDescriptorToDeepPartialTS(td: TypeDescriptor): string {
  // A `null` member of a dictionary default admits ANY value at runtime
  // (docs/dictionary-defaults.md §5.2: it is how "absent means use the global" is spelled), so
  // the declaration says `any`. `storage?: null` refused a TypeScript caller's real storage
  // object (tosijs-native finding 4). A plain `x: null` parameter still means only null.
  if (td.kind === 'null' || td.kind === 'undefined') return 'any'
  if (td.kind === 'object' && td.shape && Object.keys(td.shape).length > 0) {
    const fields = Object.entries(td.shape)
      .map(([k, v]) => `${k}?: ${typeDescriptorToDeepPartialTS(v)}`)
      .join('; ')
    return `{ ${fields} }`
  }
  return typeDescriptorToTS(td)
}

/**
 * A destructured parameter as TypeScript declares one: a binding pattern and the type of the
 * object it destructures, `{ w, h }: { w: number; h?: number }`, or the declared type of the
 * TS spelling, `{ x }: R`. A member with a default is optional; a default for the whole
 * argument makes the parameter optional.
 */
function destructuredParamToTS(info: any): string {
  const members = Object.entries(info.params ?? {}) as Array<[string, any]>
  const pattern = `{ ${members.map(([k]) => k).join(', ')} }`
  const type = info.destructuredArg
    ? typeDescriptorToTS(info.destructuredArg)
    : membersToTS(members)
  return `${pattern}${info.destructuredOptional ? '?' : ''}: ${type}`
}

/** Is `text` a parameter TypeScript (and JavaScript) will accept, e.g. `{ w, h }`? */
function isValidParam(text: string): boolean {
  try {
    parseExpressionAt(`(${text}) => 0`, 0, { ecmaVersion: 'latest' })
    return true
  } catch {
    return false
  }
}

/**
 * `{ w: number; h?: number }` from member descriptors. A defaulted member is optional, and so
 * is one whose type admits `undefined` (#4591): the runtime accepts it missing.
 */
function membersToTS(members: Array<[string, any]>): string {
  return `{ ${members
    .map(
      ([k, p]) =>
        `${k}${
          (!p.required && p.default !== undefined) || admitsUndefined(p.type)
            ? '?'
            : ''
        }: ${typeDescriptorToTS(p.type)}`
    )
    .join('; ')} }`
}

/**
 * Generate a function declaration line for .d.ts
 */
function functionDeclToTS(
  name: string,
  info: TJSTypeInfo,
  exported: boolean,
  isDefault: boolean,
  dictDefaults = false
): string {
  // DTS optionality is NOT the runtime `required` flag. Runtime `required` is a
  // *contract* check: a bare (untyped) JS param is wild-west — `required:false`
  // so the runtime doesn't reject omitting it — but it's still a required
  // *position* in the signature, not an optional *contract*. A param is emitted
  // optional only if (a) it's a DELIBERATE optional — a default value or `?`
  // marker, both of which set `default` (a bare param has no `default` at all) —
  // and (b) no required param follows it (TS forbids an optional param before a
  // required one; ts1016). Deriving optionality from `!required` leaked wild-west
  // omittability into the dts and produced INVALID TS (#11).
  // A destructured parameter is ONE parameter (#3444). Its members are listed as params in
  // the metadata, but a caller passes one object, so it must not be declared as
  // `(w: number, h: number)`: that told TypeScript consumers to call `area(2, 3)`, which the
  // runtime refuses, and refused the correct `area({ w: 2, h: 3 })`.
  if ((info as any).isDestructuredParam) {
    const returnType = callerReturn(
      info.returns ? typeDescriptorToTS(info.returns) : 'any',
      info.async,
      info.generator
    )
    const prefix = exported
      ? isDefault
        ? 'export default function'
        : 'export declare function'
      : 'declare function'
    const declared = name === 'default' && isDefault ? '' : ` ${name}`
    return `${prefix}${declared}(${destructuredParamToTS(
      info
    )}): ${returnType};`
  }
  const entries = Object.entries(info.params)
  const optionalFlags: boolean[] = new Array(entries.length)
  let requiredFollows = false
  for (let i = entries.length - 1; i >= 0; i--) {
    const p = entries[i][1] as (typeof entries)[number][1] & {
      default?: unknown
    }
    // `hasDefault`: a default that is not a literal (`t = Book`, `x = now()`) has no
    // `default` value to record, but it is still optional.
    const deliberateOptional =
      !p.required && (p.default !== undefined || !!(p as any).hasDefault)
    optionalFlags[i] = deliberateOptional && !requiredFollows
    if (!optionalFlags[i]) requiredFollows = true
  }
  const params = entries
    .map(([pName, p], i) => {
      const pd = p as (typeof entries)[number][1] & { default?: unknown }
      // TjsDictDefaults: an `= {object literal}` param merges partials at any
      // depth, so the caller-facing type is deep-partial.
      const isDict =
        dictDefaults &&
        optionalFlags[i] &&
        !(pd as any).typedDefault && // `opts: T = d` (#3596) takes T whole, not partial
        isDictDefaultParam(p.type, pd.default)
      // A destructured parameter beside others is ONE parameter, named by its binding
      // pattern (`{ w, h }`, valid in a declaration) (#3443/#3444).
      const at = (info as any).destructuredAt?.[pName]
      const tsType = at
        ? at.declared || p.type?.kind === 'array'
          ? typeDescriptorToTS(p.type)
          : membersToTS(Object.entries(at.members))
        : isDict
        ? typeDescriptorToDeepPartialTS(p.type)
        : typeDescriptorToTS(p.type)
      // A destructured parameter's metadata key is a readable label (`{ w, h }`); it is
      // declared under that name only when it is a valid binding pattern. `[ _, _ ]` (two
      // nested elements) and `{ "a-b" }` (a quoted key) are not, and made the whole `.d.ts`
      // fail to compile, so those get a positional name.
      const declaredName = at && !isValidParam(pName) ? `__${at.index}` : pName
      return optionalFlags[i]
        ? `${declaredName}?: ${tsType}`
        : `${declaredName}: ${tsType}`
    })
    .join(', ')

  // An async function's caller gets a Promise (#4590).
  const returnType = callerReturn(
    info.returns ? typeDescriptorToTS(info.returns) : 'any',
    info.async,
    info.generator
  )
  const prefix = exported
    ? isDefault
      ? 'export default function'
      : 'export declare function'
    : 'declare function'

  // `default` is the key of an anonymous default export, not an identifier.
  const declared = name === 'default' && isDefault ? '' : ` ${name}`
  return `${prefix}${declared}(${params}): ${returnType};`
}

export interface GenerateDTSOptions {
  /** Module name for ambient declarations (omit for module-mode .d.ts) */
  moduleName?: string
}

/** Info about a name detected as exported */
interface ExportInfo {
  exported: boolean
  isDefault: boolean
}

/**
 * Detect which top-level names are exported in the source.
 *
 * Returns a map of name → { exported, isDefault }.
 * Scans the original TJS source for export keywords.
 */
function detectExports(source: string): Map<string, ExportInfo> {
  const result = new Map<string, ExportInfo>()
  let m

  // export function name / export default function name — async and generator forms too
  // (`export async function f` was missed, so it came out unexported).
  const funcRe =
    /^[ \t]*export\s+(default\s+)?(?:async\s+)?function\s*\*?\s*(\w+)/gm
  while ((m = funcRe.exec(source)) !== null) {
    result.set(m[2], { exported: true, isDefault: !!m[1] })
  }
  // An ANONYMOUS default export: its metadata is keyed `default` (js.ts), and it is declared
  // as `export default function (…)` — it has no name to declare.
  if (
    /^[ \t]*export\s+default\s+(?:async\s+)?function\s*\*?\s*\(/m.test(source)
  )
    result.set('default', { exported: true, isDefault: true })

  // export class name / export default class name
  const classRe = /^[ \t]*export\s+(default\s+)?class\s+(\w+)/gm
  while ((m = classRe.exec(source)) !== null) {
    result.set(m[2], { exported: true, isDefault: !!m[1] })
  }

  // export const/let/var name
  const varRe = /^[ \t]*export\s+(default\s+)?(?:const|let|var)\s+(\w+)/gm
  while ((m = varRe.exec(source)) !== null) {
    result.set(m[2], { exported: true, isDefault: !!m[1] })
  }

  // export Type / Enum / Union Name
  //
  // `Enum` and `Union` were missing, so `export Enum Color` was treated as unexported —
  // and since nothing emitted them at all, the omission was invisible until the generated
  // `.d.ts` was first handed to `tsc` and came back TS2304.
  const typeRe = /^[ \t]*export\s+(?:Type|Enum|Union)\s+(\w+)/gm
  while ((m = typeRe.exec(source)) !== null) {
    result.set(m[1], { exported: true, isDefault: false })
  }

  // export Generic Name<...>
  const genericRe = /^[ \t]*export\s+Generic\s+(\w+)/gm
  while ((m = genericRe.exec(source)) !== null) {
    result.set(m[1], { exported: true, isDefault: false })
  }

  // export FunctionPredicate Name
  const fpRe = /^[ \t]*export\s+FunctionPredicate\s+(\w+)/gm
  while ((m = fpRe.exec(source)) !== null) {
    result.set(m[1], { exported: true, isDefault: false })
  }

  // export { Name, Name2, ... } — re-export form
  const reExportRe = /^[ \t]*export\s*\{([^}]+)\}/gm
  while ((m = reExportRe.exec(source)) !== null) {
    const names = m[1].split(',').map((s) => s.trim().split(/\s+as\s+/))
    for (const parts of names) {
      const exportedName = parts.length > 1 ? parts[1] : parts[0]
      if (exportedName && /^\w+$/.test(exportedName)) {
        result.set(exportedName, { exported: true, isDefault: false })
      }
    }
  }

  return result
}

/** Info about a FunctionPredicate declaration */
interface FunctionPredicateInfo {
  params: { name: string; example: string }[]
  returns?: string
  typeParams?: string[]
}

/** Detect FunctionPredicate declarations and extract their param/return specs */
function detectFunctionPredicates(
  source: string
): Map<string, FunctionPredicateInfo> {
  const result = new Map<string, FunctionPredicateInfo>()
  // Brace matching over a literal-masked view — a `}` inside a string, template or regex
  // is not structure. See the note in `detectGenerics`.
  const masked = maskLiterals(source)

  // Block form: FunctionPredicate Name { ... } or FunctionPredicate Name<T> { ... }
  const blockRe =
    /^[ \t]*(?:export\s+)?FunctionPredicate\s+(\w+)\s*(?:<([^>]+)>)?\s*\{/gm
  let m
  // DETECTED on the masked view too, not only brace-matched there. Scanning raw source
  // while brace-matching the masked one is the half-fix: a documentation template
  // containing an example declaration at column 0 emitted a PHANTOM
  // `export type Ghost = (x: number) => any` into the consumer's .d.ts — a type that does
  // not exist, and degraded (`any` where the real declaration gives `number`). The header
  // captures only the name and type params, which are code and therefore identical in
  // both views, and `body` is already sliced from `source`, so nothing is lost.
  while ((m = blockRe.exec(masked)) !== null) {
    const name = m[1]
    const typeParamsRaw = m[2] // undefined if no <...>
    const blockStart = m.index + m[0].length - 1

    // Find matching closing brace
    let depth = 1
    let i = blockStart + 1
    while (i < masked.length && depth > 0) {
      if (masked[i] === '{') depth++
      else if (masked[i] === '}') depth--
      i++
    }
    const body = source.slice(blockStart + 1, i - 1)

    // Parse type params if present
    let typeParams: string[] | undefined
    if (typeParamsRaw) {
      typeParams = typeParamsRaw.split(',').map((tp) => tp.trim())
    }

    // Extract params object: params: { key: value, ... }
    const params: FunctionPredicateInfo['params'] = []
    const paramsMatch = body.match(/params\s*:\s*\{([^}]*)\}/)
    if (paramsMatch) {
      const paramsStr = paramsMatch[1]
      const paramEntries = splitTopLevelTrimmed(paramsStr)
      for (const entry of paramEntries) {
        const kv = entry.match(/^(\w+)\s*:\s*(.+)$/)
        if (kv) {
          params.push({ name: kv[1], example: kv[2].trim() })
        }
      }
    }

    // Extract returns value
    let returns: string | undefined
    const returnsMatch = body.match(/returns\s*:\s*(.+?)(?:\n|$)/)
    if (returnsMatch) {
      returns = returnsMatch[1].trim()
    }

    result.set(name, { params, returns, typeParams })
  }

  return result
}

/** Info about a class extracted from source */
interface ClassInfo {
  name: string
  constructorParams: string // raw param string, e.g. "x: 0.0, y: 0.0"
  methods: {
    name: string
    params: string
    returnType: string | null
    /** `get`/`set` emit as accessors; anything else is an ordinary method. */
    kind: 'get' | 'set' | 'method'
    /** Declared `static`: on the class, not its instances. */
    isStatic: boolean
    /** `async`: a caller gets a Promise (#4590). */
    isAsync?: boolean
    /** A generator (`*name()`): a caller gets an iterator, not the return type. */
    isGenerator?: boolean
  }[]
}

/**
 * Detect class declarations and extract constructor param names/types.
 * Scans original TJS source (before preprocessing).
 */
function detectClasses(source: string): Map<string, ClassInfo> {
  const result = new Map<string, ClassInfo>()
  // The last detector in this file still reading raw text — its five siblings were
  // migrated, this one was not. A `}` inside a method body ended the class early and every
  // later member vanished from the declaration:
  //
  //     class Fmt {
  //       brace(s: '') { return s + '}' }   <- the class "ends" here
  //       after(n: 0)  { return n }         <- silently absent from the .d.ts
  //     }
  //
  // Silent, and it degrades a consumer's types rather than breaking their build, so
  // nothing reports it. Detection is masked too, so a `class` written inside a template
  // no longer emits a phantom declaration.
  const masked = maskLiterals(source)

  // Find class declarations
  const classRe =
    /^[ \t]*(?:export\s+(?:default\s+)?)?class\s+(\w+)(?:\s+extends\s+\w+)?\s*\{/gm
  let m
  while ((m = classRe.exec(masked)) !== null) {
    const className = m[1]
    const classBodyStart = m.index + m[0].length - 1

    // Find matching closing brace, over the masked view.
    const close = matchingBrace(masked, classBodyStart)
    const i = close === -1 ? masked.length : close + 1
    const classBody = source.slice(classBodyStart + 1, i - 1)
    // The member scan below tracks brace depth to find members at depth 0, so it needs the
    // masked view for the same reason the class scan does — a `}` inside a method body
    // drove the depth negative and every later member was skipped. Offsets are shared,
    // since masking is length-preserving.
    const maskedBody = masked.slice(classBodyStart + 1, i - 1)

    // Extract constructor params (handle nested parens/braces in param types)
    const ctorStart = classBody.indexOf('constructor')
    let ctorParams = ''
    if (ctorStart !== -1) {
      const parenStart = classBody.indexOf('(', ctorStart)
      if (parenStart !== -1) {
        let depth = 1
        let j = parenStart + 1
        while (j < classBody.length && depth > 0) {
          if (classBody[j] === '(') depth++
          else if (classBody[j] === ')') depth--
          j++
        }
        ctorParams = classBody.slice(parenStart + 1, j - 1).trim()
      }
    }

    // Extract methods at class body level (brace depth 0 within classBody)
    // Must skip method implementations to avoid matching if(), for(), etc.
    const methods: ClassInfo['methods'] = []
    {
      let pos = 0
      let bodyDepth = 0

      while (pos < classBody.length) {
        const ch = maskedBody[pos]

        // Track brace depth — only look for methods at depth 0
        if (ch === '{') {
          bodyDepth++
          pos++
          continue
        }
        if (ch === '}') {
          bodyDepth--
          pos++
          continue
        }

        // Only match method declarations at class body level (depth 0)
        if (bodyDepth === 0) {
          // ACCESSORS FIRST. `get value()` does not match the bare-method pattern
          // (`^(\w+)\s*\(` needs the paren straight after the name), so the scanner used
          // to skip the `get` keyword and then match `value(` as an ordinary method —
          // emitting `value(): any` for a PROPERTY. A consumer following that .d.ts
          // writes `f.value()` and gets a runtime error, so the declaration was worse
          // than none.
          //
          // Emitting them properly also gets read/write asymmetry for free, which is the
          // whole point: TypeScript has supported `get x(): A` / `set x(v: B)` since 4.3,
          // but ONLY where properties are written out by hand. Mapped types still cannot
          // carry it (microsoft/TypeScript#43826, open five years), so anything DERIVED
          // loses it. Generated declarations are hand-written as far as TS is concerned,
          // so codegen walks straight around the hole.
          // Modifiers before a member's name (#3620): the scan matched `name(`, so
          // `static of(…)` skipped `static` and declared `of` an INSTANCE method, and a
          // consumer's `Box.of(2)` failed with TS2339. `async` makes the return a Promise
          // (#4590: it was skipped as changing nothing, so `async load(): 0` was declared
          // `load(): number`), and a generator's `*` keeps it from being one. (`static {` is a
          // static initialization block, not a modifier: the brace scan handles it.)
          // A loop over single modifiers, not one repeated group: a nested quantifier is the
          // shape src/self-redos.test.ts keeps out of our own regexes.
          let isStatic = false
          let isAsync = false
          let isGenerator = false
          for (;;) {
            const mod = classBody
              .slice(pos)
              .match(/^(static|async)\s+(?=[A-Za-z_$*])|^\*\s*/)
            if (!mod) break
            if (mod[1] === 'static') isStatic = true
            else if (mod[1] === 'async') isAsync = true
            else isGenerator = true
            pos += mod[0].length
          }
          const accessorMatch = classBody
            .slice(pos)
            .match(/^(get|set)\s+(\w+)\s*\(/)
          const methodMatch = accessorMatch
            ? null
            : classBody.slice(pos).match(/^(\w+)\s*\(/)

          if (accessorMatch || methodMatch) {
            const kind = (accessorMatch?.[1] ?? 'method') as
              | 'get'
              | 'set'
              | 'method'
            const name = accessorMatch ? accessorMatch[2] : methodMatch![1]
            const matched = (accessorMatch ?? methodMatch!)[0]

            if (name === 'constructor') {
              pos += name.length
              continue
            } else {
              // Find matching close paren
              const parenStart = pos + matched.length - 1
              let depth = 1
              let j = parenStart + 1
              while (j < classBody.length && depth > 0) {
                if (classBody[j] === '(') depth++
                else if (classBody[j] === ')') depth--
                j++
              }
              const params = classBody.slice(parenStart + 1, j - 1).trim()

              // Return type annotation is `: TYPE`, not `-> TYPE`. The arrow form was
              // described by parser-types.ts comments for months and implemented nowhere,
              // so this matched nothing and EVERY class member returned `any` — including
              // ordinary methods, not just accessors.
              const afterParen = classBody.slice(j).match(/^\s*:\s*(.+?)\s*\{/)
              const returnType = afterParen ? afterParen[1].trim() : null

              methods.push({
                name,
                params,
                returnType,
                kind,
                isStatic,
                isAsync,
                isGenerator,
              })
              pos = j
              continue
            }
          }
        }

        pos++
      }
    }

    result.set(className, {
      name: className,
      constructorParams: ctorParams,
      methods,
    })
  }

  return result
}

/**
 * Parse a TJS constructor/method param string into TS param declarations.
 * Input:  "x: 0.0, y: 0.0"  or  "name: '', age: 0"
 * Output: "x: number, y: number"  or  "name: string, age: number"
 *
 * Uses `any` for anything we can't confidently parse.
 */
function tjsParamsToTS(paramStr: string): string {
  if (!paramStr.trim()) return ''

  return splitTopLevelTrimmed(paramStr)
    .map((trimmed) => {
      // name: value (required) or name = value (optional)
      const colonMatch = trimmed.match(/^(\w+)\s*:\s*(.+)$/)
      if (colonMatch) {
        const name = colonMatch[1]
        // `name: Type = default` (#3596): optional, typed by the TYPE, not by `Type = default`
        // read as one example (which declared it required, of whatever that inferred to).
        const annotation = colonMatch[2].trim()
        const eq = topLevelDefaultEquals(annotation)
        if (eq !== -1)
          return `${name}?: ${inferTSTypeFromExample(
            annotation.slice(0, eq).trim()
          )}`
        const tsType = inferTSTypeFromExample(annotation)
        return `${name}: ${tsType}`
      }
      const eqMatch = trimmed.match(/^(\w+)\s*=\s*(.+)$/)
      if (eqMatch) {
        const name = eqMatch[1]
        const tsType = inferTSTypeFromExample(eqMatch[2].trim())
        return `${name}?: ${tsType}`
      }
      // Destructured or complex — fall back to any
      if (trimmed.startsWith('{')) return `options: any`
      return `${trimmed}: any`
    })
    .join(', ')
}

/** Detect Type declarations and their example values */
function detectTypeDeclarations(source: string): Map<string, string> {
  const result = new Map<string, string>()
  let m
  // The example is an EXPRESSION, so acorn says where it ends (#3482). The patterns below
  // only FIND it: their captures stopped at the first `,` or `}`, so `{ x: 0, y: 0 }` came
  // back as `{ x: 0` and every object-example Type was aliased `Record<string, any>`.
  const exampleAt = (m: RegExpExecArray, group: number): string => {
    const start = (m as any).indices?.[group]?.[0]
    if (start === undefined) return m[group].trim()
    try {
      const node = parseExpressionAt(source, start, { ecmaVersion: 'latest' })
      return source.slice(start, node.end).trim()
    } catch {
      return m[group].trim()
    }
  }

  // The optional DESCRIPTION (`Type Even 'an even number' { … }`) is the canonical block
  // form, and none of the patterns here allowed for it — so the block pattern failed to
  // match and the simple-form pattern captured `'an even number' {` as the example. The
  // generated `.d.ts` then said `type Even = string` for a type whose example is `0`.
  const DESC = String.raw`(?:\s*(?:'[^']*'|"[^"]*"))?`

  // Type Name = <value>  (assignment form), with or without a description
  // (`Type Count 'a count' = 0` was read by the simple form below as `'a count' = 0`: a
  // string, for a type whose example is a number).
  const assignRe = new RegExp(
    String.raw`^[ \t]*(?:export\s+)?Type\s+(\w+)${DESC}\s*=\s*(.+)$`,
    'dgm'
  )
  while ((m = assignRe.exec(source)) !== null) {
    result.set(m[1], exampleAt(m, 2))
  }

  // Type Name <value>  (simple form, not block). A description followed by `{` or `=` is
  // the block or assignment form, never an example (#4568: a described Type with only a
  // predicate was declared `type Handle = string`, from its description).
  const simpleRe =
    /^[ \t]*(?:export\s+)?Type\s+(\w+)\s+(?!(?:'[^']*'|"[^"]*")\s*[{=])([^{=].*)$/gm
  while ((m = simpleRe.exec(source)) !== null) {
    if (!result.has(m[1])) {
      result.set(m[1], m[2].trim())
    }
  }

  // Block: Type Name { ... example: <value> ... }
  const blockRe = new RegExp(
    String.raw`^[ \t]*(?:export\s+)?Type\s+(\w+)${DESC}\s*\{[^}]*example\s*:\s*(.+?)(?:\n|\s*[,}])`,
    'dgm'
  )
  while ((m = blockRe.exec(source)) !== null) {
    result.set(m[1], exampleAt(m, 2))
  }

  // Block with TS type body: Type Name { // TS: original type }
  //
  // The capture runs to END OF LINE, not to the next `}`. `// TS:` is a LINE comment, so
  // the line is the boundary — and terminating on `}` truncated any type containing one:
  // `` `/${string}/${number}` `` came back as `` `/${string `` because the brace inside
  // `${string}` looked like the end of the block. A template-literal type is exactly the
  // kind TJS preserves rather than executes, so it was the case most likely to be here.
  const tsBodyRe = new RegExp(
    String.raw`^[ \t]*(?:export\s+)?Type\s+(\w+)${DESC}\s*\{[^}]*//\s*TS:\s*(.+)$`,
    'gm'
  )
  while ((m = tsBodyRe.exec(source)) !== null) {
    if (!result.has(m[1])) {
      result.set(m[1], `__ts__:${m[2].trim()}`) // prefix marks TS passthrough
    }
  }

  // Empty block: Type Name {} (no example — degraded type, emit as any)
  const emptyBlockRe = new RegExp(
    String.raw`^[ \t]*(?:export\s+)?Type\s+(\w+)${DESC}\s*\{\s*\}`,
    'gm'
  )
  while ((m = emptyBlockRe.exec(source)) !== null) {
    if (!result.has(m[1])) {
      result.set(m[1], '') // empty string signals "any"
    }
  }

  // Every other block (#4568). A Type defined by its PREDICATE alone matched none of the
  // patterns above, so it was not declared at all, while another file's `.d.ts` imported it
  // (`import type { Handle } from './shapes.js'`) and failed to compile. And `blockRe` cannot
  // see past a `}`, so an `example:` written after the predicate was missed the same way.
  // So: brace-match the block on the masked view and look for `example:` at ITS top level;
  // with none, the Type has no shape TypeScript can describe (`PREDICATE_ONLY`).
  const masked = maskLiterals(source)
  const headerRe = new RegExp(
    String.raw`^[ \t]*(?:export\s+)?Type\s+(\w+)${DESC}\s*\{`,
    'gm'
  )
  while ((m = headerRe.exec(masked)) !== null) {
    if (result.has(m[1])) continue
    const open = m.index + m[0].length - 1
    const close = matchingBrace(masked, open)
    if (close === -1) continue
    const ex = /(?:^|[\s,;])example\s*:\s*/.exec(
      blockTopLevel(masked, open, close)
    )
    let example = PREDICATE_ONLY
    if (ex) {
      const start = open + 1 + ex.index + ex[0].length
      try {
        const node = parseExpressionAt(source, start, { ecmaVersion: 'latest' })
        example = source.slice(start, node.end).trim()
      } catch {
        // An example acorn cannot read is still not a shape we can describe.
      }
    }
    result.set(m[1], example)
  }

  return result
}

/**
 * The example a `Type` declared by its predicate alone has. Not a string any source can
 * produce, so it cannot collide with a real example.
 */
const PREDICATE_ONLY = '\u0000predicate-only'

/** Info about a Generic declaration */
interface GenericInfo {
  typeParams: string[]
  /** Raw TypeScript content from `declaration { ... }` block, if present */
  declaration?: string
}

/** Detect Generic declarations, their type params, and optional declaration blocks */
function detectGenerics(source: string): Map<string, GenericInfo> {
  const result = new Map<string, GenericInfo>()
  // `Type X<T>` and `Generic X<T>` are the same declaration since the 0.13.0 unification;
  // this detector knew only the `Generic` spelling, so a parameterized `Type` emitted no
  // .d.ts at all. Sibling left behind by that change.
  const re = /^[ \t]*(?:export\s+)?(?:Generic|Type)\s+(\w+)\s*<([^>]+)>\s*\{/gm
  // Brace matching runs over a literal-masked view: a `}` inside a string, template or
  // regex is not structure. `export type Route = \`/\${string}/\${number}\`` truncated to
  // `\`/\${string` because the `}` of `\${string}` closed the block early — the type came
  // back from the round trip as a syntax error.
  const masked = maskLiterals(source)
  let m
  // Both the DETECTION and the OUTER brace match run on `masked`. Only the inner
  // `declaration { … }` match did, so the reasoning in the comment above was written,
  // the masked view was computed for it, and then the outer loop three lines below went
  // on reading raw source. Detecting on raw text also emitted a phantom `Ghost` into the
  // .d.ts for a declaration written inside a documentation template.
  while ((m = re.exec(masked)) !== null) {
    const name = m[1]
    const typeParams = m[2].split(',').map((tp) => {
      return tp.trim().split(/\s*=/)[0].trim()
    })

    // Find the full Generic block body via brace matching
    const blockStart = m.index + m[0].length - 1
    let depth = 1
    let i = blockStart + 1
    while (i < masked.length && depth > 0) {
      if (masked[i] === '{') depth++
      else if (masked[i] === '}') depth--
      i++
    }
    const blockBody = source.slice(blockStart + 1, i - 1)
    const maskedBody = masked.slice(blockStart + 1, i - 1)

    // Look for declaration { ... } within the block body
    let declaration: string | undefined
    const declMatch = blockBody.match(/\bdeclaration\s*\{/)
    if (declMatch && declMatch.index !== undefined) {
      const declStart = declMatch.index + declMatch[0].length - 1
      let dDepth = 1
      let j = declStart + 1
      while (j < maskedBody.length && dDepth > 0) {
        if (maskedBody[j] === '{') dDepth++
        else if (maskedBody[j] === '}') dDepth--
        j++
      }
      declaration = blockBody.slice(declStart + 1, j - 1).trim()
    }

    result.set(name, { typeParams, declaration })
  }
  return result
}

/** Info about a const/let/var declaration */
interface VarDeclInfo {
  name: string
  value: string
  kind: 'const' | 'let' | 'var'
}

/** Detect exported const/let/var declarations and their initializer values */
function detectVarDeclarations(source: string): VarDeclInfo[] {
  const result: VarDeclInfo[] = []
  const re =
    /^[ \t]*export\s+(?:default\s+)?(const|let|var)\s+(\w+)\s*(?::\s*\w+\s*)?=\s*(.+)/gm
  let m
  while ((m = re.exec(source)) !== null) {
    // Get the value — may span multiple lines for objects/arrays
    let value = m[3].trim()
    // Strip trailing semicolons
    if (value.endsWith(';')) value = value.slice(0, -1).trim()
    result.push({ name: m[2], value, kind: m[1] as 'const' | 'let' | 'var' })
  }
  return result
}

/** Infer a TS type from a const initializer value */
function inferConstType(value: string): string {
  // String literal
  if (/^['"]/.test(value)) return 'string'
  // Template literal
  if (value.startsWith('`')) return 'string'
  // Boolean
  if (value === 'true' || value === 'false') return 'boolean'
  // Number
  if (/^[+-]?\d+(\.\d+)?$/.test(value)) return 'number'
  // Symbol
  if (value.startsWith('Symbol(') || value.startsWith('Symbol.'))
    return 'symbol'
  // Array
  if (value.startsWith('[')) return 'any[]'
  // new Map/Set/WeakMap etc.
  if (value.startsWith('new WeakMap')) return 'WeakMap<any, any>'
  if (value.startsWith('new Map')) return 'Map<any, any>'
  if (value.startsWith('new Set')) return 'Set<any>'
  if (value.startsWith('new ')) return 'any'
  // Object/Record
  if (value.startsWith('{')) return 'Record<string, any>'
  // null/undefined
  if (value === 'null') return 'null'
  if (value === 'undefined') return 'undefined'
  return 'any'
}

/**
 * Generate a .d.ts string from TJS transpilation output.
 *
 * @param result - The TJSTranspileResult from tjs()
 * @param source - The original TJS source (needed to detect exports)
 * @param options - Generation options
 * @returns The .d.ts file content as a string
 */

/**
 * `Enum Name 'desc' { Member = value … }` -> the member VALUES.
 *
 * Values only: the .d.ts models what a value of the type can BE, and TypeScript's own
 * enums are a different (nominal) thing we are deliberately not emitting.
 */
function detectEnums(source: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const view = maskLiterals(source)
  const re =
    /^[ \t]*(?:export\s+)?Enum\s+(\w+)(?:\s*(?:'[^']*'|"[^"]*"))?\s*\{/gm
  let m
  while ((m = re.exec(view)) !== null) {
    const open = m.index + m[0].length - 1
    let depth = 1
    let i = open + 1
    while (i < view.length && depth > 0) {
      if (view[i] === '{') depth++
      else if (view[i] === '}') depth--
      i++
    }
    // Read members from the ORIGINAL source — masking blanks the literal values.
    const body = source.slice(open + 1, i - 1)
    const values: string[] = []
    for (const line of body.split('\n')) {
      const mm = line.match(/^\s*(\w+)\s*=\s*(.+?)\s*,?\s*$/)
      if (!mm) continue
      const raw = mm[2].trim()
      const str = raw.match(/^'([^']*)'$/) ?? raw.match(/^"([^"]*)"$/)
      values.push(str ? str[1] : raw)
    }
    out.set(m[1], values)
  }
  return out
}

/** `Union Name 'desc' { A | B }` -> the TS union text. */
function detectUnions(source: string): Map<string, string> {
  const out = new Map<string, string>()
  const view = maskLiterals(source)
  const re =
    /^[ \t]*(?:export\s+)?Union\s+(\w+)(?:\s*(?:'[^']*'|"[^"]*"))?\s*\{/gm
  let m
  while ((m = re.exec(view)) !== null) {
    const open = m.index + m[0].length - 1
    let depth = 1
    let i = open + 1
    while (i < view.length && depth > 0) {
      if (view[i] === '{') depth++
      else if (view[i] === '}') depth--
      i++
    }
    const body = source.slice(open + 1, i - 1).trim()
    if (!body) continue
    // A union of Types this module knows (#45) is that TypeScript union: `{ Circle, Rect }`
    // declares `Circle | Rect`. Anything else keeps the example reading it always had.
    const members = splitTopLevelTrimmed(body, '|')
      .flatMap((p) => splitTopLevelTrimmed(p, ','))
      .flatMap((p) => splitTopLevelTrimmed(p, '\n'))
    out.set(
      m[1],
      members.length &&
        members.every(
          (n) => /^[A-Za-z_$][\w$]*$/.test(n) && KNOWN_TYPE_NAMES.has(n)
        )
        ? members.join(' | ')
        : inferTSTypeFromExample(body)
    )
  }
  // The INLINE form, `Union Direction 'a direction' 'north' | 'south'` (#4568): only the
  // block form was detected, so an inline union was not declared while signatures here and
  // other files' imports named it. The description is required, as in the transform; the
  // members are ONE expression (a `|` chain), so acorn says where they end, newlines and all.
  const inlineRe =
    /^[ \t]*(?:export\s+)?Union\s+(\w+)\s+(?:'[^']*'|"[^"]*"|`[^`]*`)\s*(?=[^\s{])/gm
  while ((m = inlineRe.exec(view)) !== null) {
    if (out.has(m[1])) continue
    let start = m.index + m[0].length
    // A leading `|` (the multi-line style) belongs to no member.
    const lead = /^\|(?!\|)\s*/.exec(view.slice(start))
    if (lead) start += lead[0].length
    try {
      const node = parseExpressionAt(source, start, { ecmaVersion: 'latest' })
      const members = source.slice(start, node.end).trim()
      if (members) out.set(m[1], inferTSTypeFromExample(members))
    } catch {
      // Members the transform could not read either; there is no type to declare.
    }
  }
  return out
}

export function generateDTS(
  result: TJSTranspileResult,
  source: string,
  options: GenerateDTSOptions = {}
): string {
  const lines: string[] = []
  // A `/# … #/` doc comment is whitespace to everything below, as it was to the compiler that
  // produced `result` (offsets kept). To the JavaScript lexer its text is code: one apostrophe
  // in it opened a string that ran to the next apostrophe in the file, and every JSDoc and
  // `Type` description in between was missing from the declarations (0.14.7 review, M4). And
  // the regexes below read the raw text, so an `export function` it quotes was declared.
  // Held for every reader of a file's text by src/doc-comment-readers.test.ts.
  source = blankDocComments(source)
  const exports = detectExports(source)
  const typeDecls = detectTypeDeclarations(source)
  // Imports and re-exports (#3587, #3588), and the Type names this module knows (#3589).
  const links = moduleLinks(result.code ?? '')
  const savedKnown = KNOWN_TYPE_NAMES
  const savedApplied = APPLIED_GENERICS
  const savedOptional = OPTIONAL_TYPE_NAMES
  const savedPromise = PROMISE_TYPE_NAMES
  KNOWN_TYPE_NAMES = new Set([...typeDecls.keys(), ...links.imports.keys()])
  // Local Types that admit `undefined` (#4591) or already are a Promise (#4590).
  OPTIONAL_TYPE_NAMES = new Set()
  PROMISE_TYPE_NAMES = new Set()
  for (const [name, ex] of typeDecls) {
    if (ex.startsWith('__ts__:')) {
      if (isPromiseType(ex.slice(7))) PROMISE_TYPE_NAMES.add(name)
    } else if (
      ex.trim() === 'undefined' ||
      (hasTopLevelPipe(ex) &&
        splitOnPipe(ex).some((m) => m.trim() === 'undefined'))
    )
      OPTIONAL_TYPE_NAMES.add(name)
  }
  try {
    const classes = detectClasses(source)
    const generics = detectGenerics(source)
    // For finding declarations and their documentation (#4592) without being fooled by text
    // inside strings and comments.
    const masked = maskLiterals(source)
    /** The doc comment for a declaration form's description, or nothing. */
    const declDoc = (keyword: string, name: string) =>
      docComment(declDescription(source, masked, keyword, name))
    // `const Box_int = Box(…)` in the EMITTED code: the hoisted application of a generic
    // declared here (or one an author wrote by hand), named in a signature as `Box_int`.
    // The hoist is appended to the END of the generic's declaration, after a `; ` on the
    // same line (#4564 keeps every line where the user wrote it), so it may start mid-line.
    APPLIED_GENERICS = new Map()
    for (const a of (result.code ?? '').matchAll(
      /(?:^|;[ \t]*)(?:export\s+)?const\s+(\w+)\s*=\s*(\w+)\(/gm
    )) {
      const g = generics.get(a[2])
      if (g)
        APPLIED_GENERICS.set(
          a[1],
          `${a[2]}<${g.typeParams.map(() => 'any').join(', ')}>`
        )
    }

    // If no exports detected, treat all top-level declarations as exported
    // (CommonJS / script-mode files)
    const hasAnyExport = exports.size > 0

    // Track names we've already emitted
    const emitted = new Set<string>()

    // Emit function declarations (from transpiler metadata — best type info)
    for (const [name, info] of Object.entries(result.types)) {
      // Skip polymorphic variants (name$0, name$1, etc.)
      if (name.includes('$')) continue

      const exportInfo = exports.get(name)
      const isExported = hasAnyExport ? !!exportInfo?.exported : true
      const isDefault = exportInfo?.isDefault ?? false

      if (!isExported) continue

      // The doc block above it, read from the source (#4592): the transpiler's TDoc
      // description is attached only where nothing but whitespace precedes `function`, so
      // every EXPORTED function lost its documentation. That description is the fallback.
      lines.push(
        ...docComment(functionDoc(source, masked, name) ?? info.description)
      )

      // A polymorphic function's own metadata describes its dispatcher, `(...__args)`, which
      // no caller writes: declare one overload per variant instead (`name$1`, `name$2`, …), so
      // `area(1)` and `area(3, 4)` both type-check (#4123).
      const variants = Object.keys(result.types)
        .filter(
          (k) =>
            k.startsWith(`${name}$`) && /^\d+$/.test(k.slice(name.length + 1))
        )
        .sort(
          (a, b) =>
            Number(a.slice(name.length + 1)) - Number(b.slice(name.length + 1))
        )
      for (const sig of variants.length
        ? variants.map((k) => result.types[k])
        : [info])
        lines.push(
          functionDeclToTS(
            name,
            sig,
            true,
            isDefault,
            !!result.tjsModes?.tjsDictDefaults
          )
        )
      emitted.add(name)
    }

    // Emit class declarations as callable functions returning any.
    // TJS wraps classes to be callable without `new`, so this matches
    // the actual runtime API. Returning `any` means TS won't fight
    // the developer on instance property access.
    for (const [name, classInfo] of classes) {
      if (emitted.has(name)) continue

      const exportInfo = exports.get(name)
      const isExported = hasAnyExport ? !!exportInfo?.exported : true
      if (!isExported) continue

      const tsParams = classInfo.constructorParams
        ? tjsParamsToTS(classInfo.constructorParams)
        : ''

      // Emit as callable function (matches TJS wrapClass behavior)
      lines.push(`export declare function ${name}(${tsParams}): any;`)

      // Also emit as a class with `new` for the rare case someone uses it
      if (tsParams || classInfo.methods.length > 0) {
        lines.push(`export declare class ${name} {`)
        if (classInfo.constructorParams) {
          lines.push(`  constructor(${tsParams});`)
        }
        for (const method of classInfo.methods) {
          const mParams = method.params ? tjsParamsToTS(method.params) : ''
          const mReturn = method.returnType
            ? inferTSTypeFromExample(method.returnType)
            : 'any'

          const st = method.isStatic ? 'static ' : ''
          if (method.kind === 'get') {
            // `get value(): ''` → `get value(): string`
            lines.push(`  ${st}get ${method.name}(): ${mReturn};`)
          } else if (method.kind === 'set') {
            // The setter's parameter type is whatever the author declared, INDEPENDENT of
            // the getter's — which is the whole point. TypeScript has allowed this since
            // 4.3 for hand-written properties, and a generated declaration is hand-written
            // as far as TS is concerned. An untyped setter param stays `any`, which is
            // exactly right for the `input.value = 42` shape: reads narrow, writes wide.
            lines.push(`  ${st}set ${method.name}(${mParams || 'value: any'});`)
          } else {
            const ret = callerReturn(
              mReturn,
              method.isAsync,
              method.isGenerator
            )
            lines.push(`  ${st}${method.name}(${mParams}): ${ret};`)
          }
        }
        lines.push(`}`)
      }

      emitted.add(name)
    }

    // Emit Type declarations as type guard functions.
    // Type('Name', example) returns an object with .check(), .default, etc.
    // For TS consumers, the useful thing is knowing it's a callable type guard.
    for (const [name, exampleStr] of typeDecls) {
      if (emitted.has(name)) continue

      const exportInfo = exports.get(name)
      const isExported = hasAnyExport ? !!exportInfo?.exported : true
      // Its description, on the type and on the runtime guard (#4592).
      const doc = declDoc('Type', name)

      if (exampleStr.startsWith('__ts__:')) {
        // Preserved TS type body — emit verbatim as type alias
        const tsBody = exampleStr.slice(7)
        if (!isExported) continue
        lines.push(...doc, `export type ${name} = ${tsBody};`)
      } else if (exampleStr === '') {
        // Empty Type {} — degraded from TS type alias, emit as type = any
        if (!isExported) continue
        lines.push(...doc, `export type ${name} = any;`)
      } else if (exampleStr === PREDICATE_ONLY) {
        // Only a predicate (#4568): no shape TypeScript can check, so `unknown`, which
        // accepts every argument (the runtime check decides) and makes a caller narrow what
        // it gets back. The runtime guard beside it, as for every Type, and an unexported
        // alias when unexported, for the same reason as below.
        lines.push(
          ...doc,
          `${isExported ? 'export ' : ''}type ${name} = unknown;`
        )
        if (isExported) {
          lines.push(
            ...doc,
            `export declare const ${name}: {` +
              ` check(value: any): boolean;` +
              ` (value: any): boolean;` +
              ` };`
          )
        }
      } else {
        // The Type's example as the transpiler read it (#4586): an arrow in it keeps its
        // parameters and return, which the source text alone does not give this reader.
        const read = result.typeExamples?.[name]
        const tsType = read
          ? typeDescriptorToTS(read)
          : inferTSTypeFromExample(exampleStr)
        // BOTH a type and a value, because function signatures reference the name in TYPE
        // position (`half(n: Even)`) while the runtime guard is a VALUE.
        //
        // Only the value was emitted, so the generated `.d.ts` did not compile — verified
        // against `ts.createProgram` with `skipLibCheck: false`:
        //   exported   -> TS2749 'Even' refers to a value, but is being used as a type
        //   unexported -> TS2552 Cannot find name 'Odd'
        // Before this release the same input produced `n: any` — lossy, but VALID, which is
        // strictly better than a declaration file that fails to compile.
        //
        // The alias is the underlying primitive, not a brand: TypeScript cannot express
        // "even number", so branding would reject every plain `number` a caller has. The
        // predicate is enforced at runtime; the alias carries what TS can actually check.
        //
        // A NON-EXPORTED type still gets its alias, unexported, because an exported
        // signature in the same file names it. Skipping it was what produced TS2552.
        lines.push(
          ...doc,
          `${isExported ? 'export ' : ''}type ${name} = ${tsType};`
        )
        if (isExported) {
          lines.push(
            ...doc,
            `export declare const ${name}: {` +
              ` check(value: any): boolean;` +
              ` default: ${tsType};` +
              ` (value: any): boolean;` +
              ` };`
          )
        }
      }
      emitted.add(name)
    }

    // Emit Enum and Union declarations.
    //
    // Neither produced ANY declaration, so `export function paint(c: Color)` referenced a
    // name that did not exist in the file — TS2304, the generated `.d.ts` simply not
    // compiling. They are the two declaration forms most likely to appear in a signature,
    // because naming a closed set is exactly what people reach for them to do.
    //
    // An Enum becomes the union of its member VALUES, which is what TypeScript can check and
    // is more precise than the underlying primitive. The runtime guard is emitted as a value
    // beside it (same name, different namespace) so `Color.check(x)` still type-checks.
    for (const [name, members] of detectEnums(source)) {
      if (emitted.has(name)) continue
      const exportInfo = exports.get(name)
      const isExported = hasAnyExport ? !!exportInfo?.exported : true
      const valueUnion = members.length
        ? members.map((v) => JSON.stringify(v)).join(' | ')
        : 'never'
      const doc = declDoc('Enum', name)
      lines.push(
        ...doc,
        `${isExported ? 'export ' : ''}type ${name} = ${valueUnion};`
      )
      if (isExported) {
        lines.push(
          ...doc,
          `export declare const ${name}: {` +
            ` check(value: any): boolean;` +
            ` values: ${name}[];` +
            ` members: Record<string, ${name}>;` +
            ` names: Record<string, string>;` +
            ` keys: string[];` +
            ` };`
        )
      }
      emitted.add(name)
    }

    for (const [name, tsType] of detectUnions(source)) {
      if (emitted.has(name)) continue
      const exportInfo = exports.get(name)
      const isExported = hasAnyExport ? !!exportInfo?.exported : true
      const doc = declDoc('Union', name)
      lines.push(
        ...doc,
        `${isExported ? 'export ' : ''}type ${name} = ${tsType};`
      )
      if (isExported) {
        lines.push(
          ...doc,
          `export declare const ${name}: { check(value: any): boolean; };`
        )
      }
      emitted.add(name)
    }

    // Emit Generic declarations.
    // If a declaration block is present, emit a proper TS interface.
    // Otherwise, emit an any-based factory stub.
    for (const [name, info] of generics) {
      if (emitted.has(name)) continue

      const exportInfo = exports.get(name)
      const isExported = hasAnyExport ? !!exportInfo?.exported : true
      // A NON-exported generic still gets its type, unexported: an exported signature here
      // can apply it (`b: Box<int>`, #4568), as for a non-exported Type below.
      const ex = isExported ? 'export ' : ''

      const typeParamStr =
        info.typeParams.length > 0 ? `<${info.typeParams.join(', ')}>` : ''
      // `Type Box<T> { … }` is a generic too; its description is the same either way.
      const doc = declDoc('(?:Generic|Type)', name)

      if (info.declaration) {
        const declContent = info.declaration.trim()

        // Check if this is a verbatim TS type (conditional, mapped, etc.)
        // These start with "// TS:" and should be emitted as `export type`
        const tsMatch = declContent.match(/^\/\/\s*TS:\s*(.+)$/s)
        if (tsMatch) {
          lines.push(
            ...doc,
            `${ex}type ${name}${typeParamStr} = ${tsMatch[1].trim()};`
          )
        } else {
          // Structured declaration — emit as interface
          const declLines = declContent
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 0)
            .map((l) => `  ${l}`)
            .join('\n')
          lines.push(
            ...doc,
            `${ex}interface ${name}${typeParamStr} {\n${declLines}\n}`
          )
        }
      } else {
        // No declaration block — an `any` alias for type position (#4568: an applied use,
        // `b: Box<int>`, is declared `b: Box<any>`, and was TS2749 against the factory
        // alone), plus the any-based factory stub for the runtime value.
        lines.push(...doc, `${ex}type ${name}${typeParamStr} = any;`)
        if (isExported)
          lines.push(
            ...doc,
            `export declare function ${name}(` +
              `...args: any[]` +
              `): { check(value: any): boolean; (value: any): boolean; };`
          )
      }
      emitted.add(name)
    }

    // Emit FunctionPredicate declarations as TS function types.
    // FunctionPredicate Callback { params: { x: 0 } returns: '' }
    // → export type Callback = (x: number) => string;
    const funcPreds = detectFunctionPredicates(source)
    for (const [name, fpInfo] of funcPreds) {
      if (emitted.has(name)) continue

      const exportInfo = exports.get(name)
      const isExported = hasAnyExport ? !!exportInfo?.exported : true
      if (!isExported) continue

      // Collect type param names for passthrough (don't convert T to any)
      const tpNames = new Set(
        fpInfo.typeParams?.map((tp) => tp.split('=')[0].trim()) ?? []
      )
      const typeParamStr = fpInfo.typeParams
        ? `<${fpInfo.typeParams.join(', ')}>`
        : ''

      const tsParams = fpInfo.params
        .map((p, idx) => {
          // Array example [X] on the LAST param → rest param ...name: X[]
          // Non-last array params are regular array params
          const isLast = idx === fpInfo.params.length - 1
          if (p.example.startsWith('[') && p.example.endsWith(']') && isLast) {
            const inner = p.example.slice(1, -1).trim()
            const innerType =
              !inner || inner === 'null'
                ? 'any'
                : tpNames.has(inner)
                ? inner
                : inferTSTypeFromExample(inner)
            return `...${p.name}: ${innerType}[]`
          }
          // Non-last array param → regular array type
          if (p.example.startsWith('[') && p.example.endsWith(']')) {
            const inner = p.example.slice(1, -1).trim()
            const innerType =
              !inner || inner === 'null'
                ? 'any'
                : tpNames.has(inner)
                ? inner
                : inferTSTypeFromExample(inner)
            return `${p.name}: ${innerType}[]`
          }
          // In FunctionPredicate params, null means "any" (not literal null)
          const tsType =
            p.example === 'null'
              ? 'any'
              : tpNames.has(p.example)
              ? p.example
              : inferTSTypeFromExample(p.example)
          return `${p.name}: ${tsType}`
        })
        .join(', ')
      const tsReturn =
        fpInfo.returns !== undefined
          ? fpInfo.returns === 'null'
            ? 'any'
            : tpNames.has(fpInfo.returns)
            ? fpInfo.returns
            : inferTSTypeFromExample(fpInfo.returns)
          : 'void'
      lines.push(
        ...declDoc('FunctionPredicate', name),
        `export type ${name}${typeParamStr} = (${tsParams}) => ${tsReturn};`
      )
      emitted.add(name)
    }

    // Emit exported const/let/var declarations
    const varDecls = detectVarDeclarations(source)
    for (const decl of varDecls) {
      if (emitted.has(decl.name)) continue

      const exportInfo = exports.get(decl.name)
      const isExported = hasAnyExport ? !!exportInfo?.exported : true
      if (!isExported) continue

      const tsType = inferConstType(decl.value)
      lines.push(`export declare const ${decl.name}: ${tsType};`)
      emitted.add(decl.name)
    }

    // Re-exports pass through (#3587): a barrel `index.tjs` of `export { … } from './x.tjs'`
    // emitted an EMPTY index.d.ts, so a package's entry point had no types at all.
    lines.push(...links.reexports)
    // Imported names a declaration USES come in as types (#3588); `import type` because a
    // declaration file needs only the type side.
    const body = lines.join('\n')
    const bySource = new Map<string, string[]>()
    for (const [local, { source, imported }] of links.imports) {
      if (imported === '*' || imported === 'default') continue
      if (!new RegExp(`\\b${local.replace(/\$/g, '\\$')}\\b`).test(body))
        continue
      const spec = emittedSpecifier(source)
      const list = bySource.get(spec) ?? []
      list.push(imported === local ? local : `${imported} as ${local}`)
      bySource.set(spec, list)
    }
    const importLines = [...bySource].map(
      ([spec, names]) => `import type { ${names.join(', ')} } from '${spec}';`
    )
    lines.unshift(...importLines)

    if (options.moduleName) {
      const indented = lines.map((l) => `  ${l}`).join('\n')
      return `declare module '${options.moduleName}' {\n${indented}\n}\n`
    }

    return lines.join('\n') + '\n'
  } finally {
    KNOWN_TYPE_NAMES = savedKnown
    APPLIED_GENERICS = savedApplied
    OPTIONAL_TYPE_NAMES = savedOptional
    PROMISE_TYPE_NAMES = savedPromise
  }
}

/**
 * Best-effort TS type inference from an example value string.
 * Used for Type declarations and constructor params where we only
 * have the raw source text, not a parsed TypeDescriptor.
 */
function inferTSTypeFromExample(example: string): string {
  const s = example.trim()

  // Unions first: "'' | 0 | null" → "string | number | null"
  // Only split on | that's outside quotes/braces/brackets
  if (hasTopLevelPipe(s)) {
    // A closed SET (`'C' | 'F'`, also with `| undefined` or `| null`) is read the way the
    // compiler reads it, so it is declared as the set. Read member by member, each literal
    // widened to its type, so a class method's `unit: 'C' | 'F' | undefined` was declared
    // `string | undefined` while the runtime refused 'K' (#4639). Other unions keep the
    // member-by-member reading below.
    const isSet = (t: TypeDescriptor) =>
      t.kind === 'literal-union' &&
      (t.values ?? []).every((v) =>
        ['string', 'number', 'boolean'].includes(typeof v)
      )
    try {
      const td = inferTypeFromValue(
        parseExpressionAt(`(${s})`, 0, { ecmaVersion: 'latest' }) as any
      )
      if (isSet(td) || (td.kind === 'union' && (td.members ?? []).some(isSet)))
        return typeDescriptorToTS(td)
    } catch {
      // Not one expression; read it member by member.
    }
    const members = splitOnPipe(s).map((m) => inferTSTypeFromExample(m.trim()))
    return [...new Set(members)].join(' | ')
  }

  // String literals
  if (/^['"]/.test(s)) return 'string'

  // Boolean
  if (s === 'true' || s === 'false') return 'boolean'

  // Null / undefined
  if (s === 'null') return 'null'
  if (s === 'undefined') return 'undefined'

  // Numbers
  if (/^[+-]?\d+\.\d+$/.test(s)) return 'number'
  if (/^[+-]?\d+$/.test(s)) return 'number'

  // Arrays and objects: read the example as the compiler does (#3482). Guessing from its
  // first character gave every object-example Type the alias `Record<string, any>` and every
  // list `any[]`, so a TypeScript consumer got no member types for any parameter of that
  // Type. Parsed and inferred like a parameter's example, then rendered by the same
  // `typeDescriptorToTS` the signatures use, so the alias and the signatures agree.
  if (s.startsWith('[') || s.startsWith('{')) {
    try {
      const expr = parseExpressionAt(`(${s})`, 0, { ecmaVersion: 'latest' })
      return typeDescriptorToTS(inferTypeFromValue(expr as any))
    } catch {
      return s.startsWith('[') ? 'any[]' : 'Record<string, any>'
    }
  }

  return 'any'
}

/** Check if a string has a top-level | (not inside quotes/braces) */
function hasTopLevelPipe(s: string): boolean {
  let depth = 0
  let inStr: string | null = null
  for (const ch of s) {
    if (inStr) {
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' || ch === ']' || ch === ')') depth--
    else if (ch === '|' && depth === 0) return true
  }
  return false
}

/** Split on top-level | characters */
function splitOnPipe(s: string): string[] {
  const result: string[] = []
  let depth = 0
  let inStr: string | null = null
  let current = ''
  for (const ch of s) {
    if (inStr) {
      current += ch
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inStr = ch
      current += ch
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' || ch === ']' || ch === ')') depth--

    if (ch === '|' && depth === 0) {
      result.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current) result.push(current)
  return result
}
