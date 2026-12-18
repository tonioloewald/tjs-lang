/**
 * The module-level constants a `Type`/`Generic` predicate may read (#4621).
 *
 * Since 0.14.2 the predicate verifier refuses every name a predicate does not declare unless it
 * is a pure built-in: until then a free name was checked only against the effectful list, so
 * `[['x']].map(Bun.spawnSync)` verified. But a TJS predicate is verified ALONE (the transform
 * synthesizes `function __pred_Name(x) { body }`), so the module's own constants are free names
 * to it, and the most ordinary predicate there is, `predicate(x) { return NAMES.includes(x) }`
 * beside `export const NAMES = ['a', 'b']`, would lose its verified status.
 *
 * **What makes the vouch true is a copy, not this scan** (0.14.2 review, M1 and its re-check).
 * The verified guard does not read the module's `NAMES`: the transform binds `NAMES` inside the
 * guard to its OWN copy of the literal as written (`vouched` maps each name to that literal, on
 * one line), so no write anywhere in the module, seen or not, can change what the predicate
 * reads or make it call anything. Two text scans in a row tried to prove "nothing writes it"
 * and each missed a write form (`(NAMES.includes) = f`, destructuring targets, escaped names); a
 * copy needs no such proof. The vouch is for a top-level `const`, declared once, holding a FLAT
 * JSON literal (strings, numbers, booleans, `null`, or a flat array or object of them; nothing
 * nested, no call, no regex), and only for a `Type`/`Generic` declared at the TOP LEVEL
 * (`atTopLevel`): there the predicate's scope chain is its own body and the module scope, where
 * a second binding of the name is a syntax error, so the name cannot mean anything else.
 *
 * The scan that remains exists so the copy does not silently DIVERGE from what the author sees:
 * a constant the module visibly changes or hands out is not vouched for (the predicate then runs
 * as written, unverified), and `refused` says which line did it. A mention keeps the vouch if it
 * reads: `N.x`, `N[k]`, `N?.x`, `N!.x` that writes nothing, `k in N`, `typeof N`, `for (… of N)`,
 * `...N`, `export { N }`, `export default N`, or the argument of `JSON.stringify`,
 * `Array.isArray`, `Array.from`, `Object.keys`/`values`/`entries`, `new Set` or `new Map`. A
 * write the scan cannot see changes the module's value and not the predicate's, which reads the
 * literal as written, as documented. Any backslash outside a literal (an escaped identifier) or
 * any mention of `eval` vouches nothing.
 *
 * Text, not an AST: the module is still TJS at this stage, which acorn cannot parse. Every
 * decision is made on the literal-masked view (`maskLiterals`), and the initializer, which is
 * plain JavaScript by construction, is read with acorn. Linear in the module.
 */
import { parseExpressionAt } from 'acorn'
import { blankDocComments, maskLiterals, scanLiterals } from '../strip-comments'
import { FORBIDDEN_KEYS_SET as FORBIDDEN } from '../forbidden-keys'

/** A primitive literal as one line of JavaScript, or null if `node` is not one. */
function primitiveSource(node: any): string | null {
  switch (node?.type) {
    case 'Literal':
      if (node.regex || node.bigint !== undefined) return null
      return typeof node.value === 'string'
        ? JSON.stringify(node.value)
        : String(node.raw)
    case 'UnaryExpression':
      return node.operator === '-' &&
        node.argument.type === 'Literal' &&
        typeof node.argument.value === 'number'
        ? `-${node.argument.raw}`
        : null
    case 'TemplateLiteral': {
      const cooked = node.quasis[0]?.value.cooked
      return node.expressions.length === 0 && typeof cooked === 'string'
        ? JSON.stringify(cooked)
        : null
    }
    default:
      return null
  }
}

/**
 * Flat JSON data as one line of JavaScript, or null: a primitive, or an array or plain object
 * whose members are primitives. One line, so the copy bound inside a guard moves no line.
 */
function flatJsonSource(node: any): string | null {
  const primitive = primitiveSource(node)
  if (primitive !== null) return primitive
  if (node?.type === 'ArrayExpression') {
    const items: string[] = []
    for (const e of node.elements) {
      const s = e === null ? null : primitiveSource(e)
      if (s === null) return null
      items.push(s)
    }
    return `[${items.join(', ')}]`
  }
  if (node?.type === 'ObjectExpression') {
    const entries: string[] = []
    for (const p of node.properties) {
      if (
        p.type !== 'Property' ||
        p.kind !== 'init' ||
        p.computed ||
        p.method ||
        p.shorthand
      )
        return null
      const key =
        p.key.type === 'Identifier'
          ? p.key.name
          : p.key.type === 'Literal'
          ? String(p.key.value)
          : undefined
      const value = primitiveSource(p.value)
      if (key === undefined || FORBIDDEN.has(key) || value === null) return null
      entries.push(`${JSON.stringify(key)}: ${value}`)
    }
    return `{${entries.join(', ')}}`
  }
  return null
}

/** Methods that change the array or object they are called on (or redefine a property). */
const MUTATOR =
  /(?:\.|\?\.)\s*(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear|__define[GS]etter__)\s*$/
/** Calls that change their first argument. */
const MUTATING_CALL =
  /(?:Object\s*\.\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\s*\.\s*(?:set|defineProperty|deleteProperty|setPrototypeOf))\s*\(\s*$/
/** Calls that only read their (first) argument. */
const READING_CALL =
  /(?:JSON\s*\.\s*stringify|Array\s*\.\s*(?:isArray|from)|Object\s*\.\s*(?:keys|values|entries)|new\s+(?:Set|Map))\s*\(\s*$/
const ASSIGNMENT = /^\s*(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])?=(?!=)/
const IDENTIFIER = /[A-Za-z_$][\w$]*/g

const isSpace = (c: string | undefined) =>
  c === ' ' || c === '\t' || c === '\n' || c === '\r'
const isWord = (c: string | undefined) => !!c && /[\w$]/.test(c)

/**
 * The member chain at the start of `rest` (`.a`, `?.b`, `[i]`, repeated), as text. Scanned by hand:
 * the regex form nests a repetition inside a repetition, which `self-redos.test.ts` refuses.
 */
function memberChain(rest: string): string {
  let i = 0
  let end = 0
  for (;;) {
    while (isSpace(rest[i])) i++
    if (rest[i] === '[') {
      let depth = 0
      for (; i < rest.length; i++) {
        if (rest[i] === '[') depth++
        else if (rest[i] === ']' && --depth === 0) break
      }
      if (i >= rest.length) return rest.slice(0, end)
      end = ++i
      continue
    }
    const dot = rest.startsWith('?.', i) ? 2 : rest[i] === '.' ? 1 : 0
    if (!dot) return rest.slice(0, end)
    i += dot
    while (isSpace(rest[i])) i++
    if (!isWord(rest[i])) return rest.slice(0, end)
    while (isWord(rest[i])) i++
    end = i
  }
}

/** The word that ends just before `at` (skipping whitespace), or '' if a non-word char is there. */
function wordBefore(masked: string, at: number): string {
  let i = at - 1
  while (i >= 0 && isSpace(masked[i])) i--
  const end = i + 1
  while (i >= 0 && isWord(masked[i])) i--
  return masked.slice(i + 1, end)
}

/** Why a mention of a candidate at `at` withdraws the vouch, or null if it only reads. */
function disqualifies(
  masked: string,
  at: number,
  len: number,
  inExportList: (at: number) => boolean
): string | null {
  let j = at + len
  while (isSpace(masked[j])) j++
  // TJS bang access (`NAME!.x`) is a member read; `NAME != x` is not.
  if (masked[j] === '!' && masked[j + 1] !== '=') {
    let k = j + 1
    while (isSpace(masked[k])) k++
    if (masked[k] === '.' || masked[k] === '[') j = k
  }
  const member =
    masked[j] === '[' ||
    (masked[j] === '.' && masked[j + 1] !== '.') ||
    masked.startsWith('?.', j)
  const before = masked.slice(Math.max(0, at - 80), at)
  if (!member) {
    if (ASSIGNMENT.test(masked.slice(j, j + 4))) return 'assigns to it'
    const prev = wordBefore(masked, at)
    if (prev === 'in' || prev === 'of' || prev === 'typeof') return null
    if (prev === 'default' && /\bexport\s+default\s*$/.test(before)) return null
    if (/\.\.\.\s*$/.test(before)) return null
    if (READING_CALL.test(before) && /^[,)]/.test(masked[j] ?? '')) return null
    if (inExportList(at)) return null
    return 'passes it on (as a value, an argument, a binding or an alias)'
  }
  if (/(?:\+\+|--|\bdelete)[\s(]*$/.test(before) || MUTATING_CALL.test(before))
    return 'changes it'
  // Bounded, so a name used often in a large file is not a copy of the rest of it each time.
  const rest = masked.slice(j, j + 2000)
  const path = memberChain(rest)
  // `(NAME.k) = v`: look past closing parentheses for the assignment.
  const after = rest.slice(path.length).replace(/^[\s)]*/, '')
  if (ASSIGNMENT.test(after) || /^(?:\+\+|--)/.test(after)) return 'changes it'
  if (/^\(/.test(after)) {
    if (MUTATOR.test(path)) return 'changes it'
    // `valueOf` hands back the object; a computed method (`N['push'](…)`) cannot be read.
    if (/valueOf\s*$/.test(path) || /\]\s*$/.test(path))
      return 'calls a method on it the scan cannot read'
  }
  return null
}

interface Computed {
  vouched: Map<string, string>
  refused: Map<string, string>
  depth: Int32Array
}

/** 1-based line of `offset`. */
function lineAt(source: string, offset: number, lines: number[]): number {
  let lo = 0
  let hi = lines.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lines[mid]! <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

function compute(source: string): Computed {
  const masked = maskLiterals(source)
  // Brace/paren/bracket depth at each offset, so only TOP-LEVEL declarations count.
  const depth = new Int32Array(masked.length + 1)
  for (let i = 0, d = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '{' || c === '(' || c === '[') d++
    else if (c === '}' || c === ')' || c === ']') d--
    depth[i] = d
  }
  const vouched = new Map<string, string>()
  const refused = new Map<string, string>()
  if (!source.includes('const')) return { vouched, refused, depth }
  // An escaped identifier is a name the scan cannot read; `eval` sees and writes module scope.
  if (masked.includes('\\') || /(?<![\w$.])eval(?![\w$])/.test(masked))
    return { vouched, refused, depth }
  const lines = [0]
  for (let i = 0; i < source.length; i++)
    if (source[i] === '\n') lines.push(i + 1)
  // name -> its literal and the offset of the name in its declaration.
  const candidates = new Map<string, { literal: string; at: number }>()
  const refuse = (name: string, why: string) => {
    if (!refused.has(name)) refused.set(name, why)
  }
  const declared = /(?<![\w$.])const\s+([A-Za-z_$][\w$]*)\s*=(?!=)/g
  for (const m of masked.matchAll(declared)) {
    const name = m[1]!
    if (depth[m.index] !== 0 || (m.index > 0 && depth[m.index - 1] !== 0))
      continue
    // The guard's own locals (`__f`, `__fuel`) would shadow a copy bound under the same name.
    if (name.startsWith('__')) continue
    if (candidates.has(name)) {
      refuse(name, 'is declared twice')
      continue
    }
    let init: any
    try {
      // From a slice, not `parseExpressionAt(source, offset)`: acorn counts the lines before
      // the offset by splitting everything up to it, which made this quadratic.
      init = parseExpressionAt(source.slice(m.index + m[0].length), 0, {
        ecmaVersion: 'latest',
      })
    } catch {
      continue
    }
    const literal = flatJsonSource(init)
    if (literal !== null)
      candidates.set(name, { literal, at: m.index + m[0].indexOf(name, 5) })
  }
  if (!candidates.size) return { vouched, refused, depth }
  // `export { … }` lists, found once (an unbounded walk back per mention was quadratic).
  const exportLists: Array<[number, number]> = []
  for (const m of masked.matchAll(/\bexport\s*\{[^}]*\}/g))
    exportLists.push([m.index, m.index + m[0].length])
  const inExportList = (at: number) => {
    let lo = 0
    let hi = exportLists.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const [s, e] = exportLists[mid]!
      if (at < s) hi = mid - 1
      else if (at >= e) lo = mid + 1
      else return true
    }
    return false
  }
  // Every mention, in one pass. `x.NAME` is a property name, not a mention; `...NAME` is.
  for (const m of masked.matchAll(IDENTIFIER)) {
    const name = m[0]
    const c = candidates.get(name)
    if (c === undefined || m.index === c.at || refused.has(name)) continue
    let p = m.index - 1
    while (p >= 0 && isSpace(masked[p])) p--
    if (masked[p] === '.' && masked[p - 1] !== '.') continue
    const why = disqualifies(masked, m.index, name.length, inExportList)
    if (why) refuse(name, `line ${lineAt(source, m.index, lines)} ${why}`)
  }
  for (const t of scanLiterals(source))
    if (t.kind === 'template')
      for (const m of source.slice(t.start, t.end).matchAll(IDENTIFIER))
        if (candidates.has(m[0]))
          refuse(
            m[0],
            `line ${lineAt(source, t.start, lines)} mentions it in a template`
          )
  for (const [name, c] of candidates)
    if (!refused.has(name)) vouched.set(name, c.literal)
  return { vouched, refused, depth }
}

// The Type and Generic transforms each ask, over the same source.
//
// A `/# … #/` doc comment is whitespace here (offsets kept, so `depth` and the line numbers
// are the caller's). The transforms hand over text `preprocess` already blanked, where this
// costs one search for `/#`; a caller with a raw file gets the same answer. Read as code, a
// doc comment that NAMES a constant refused it ("line 2 passes it on", line 2 being prose),
// and one apostrophe in it hid every write up to the next (0.14.7 review, M4).
let last: { source: string; computed: Computed } | undefined
const computed = (source: string): Computed => {
  if (last?.source !== source)
    last = { source, computed: compute(blankDocComments(source)) }
  return last.computed
}

/** The module constants a predicate may read, and the flat ones it may not, with the reason. */
export interface ModuleConstants {
  /** Name -> its literal as written, on one line: the copy a verified guard binds. */
  vouched: ReadonlyMap<string, string>
  /** A top-level flat-JSON constant that is NOT vouched for -> why, naming the line. */
  refused: ReadonlyMap<string, string>
}

export function moduleConstants(source: string): ModuleConstants {
  const c = computed(source)
  return { vouched: c.vouched, refused: c.refused }
}

/** The names `moduleConstants` vouches for. */
export function moduleJsonConstants(source: string): Set<string> {
  return new Set(computed(source).vouched.keys())
}

/** Is `offset` at the top level of `source` (outside every brace, paren and bracket)? */
export function atTopLevel(source: string, offset: number): boolean {
  const { depth } = computed(source)
  return offset === 0 || depth[offset - 1] === 0
}
