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
 * So the transform vouches for the names this returns (`VerifyPredicateOptions.constants`). A
 * vouch is a claim about a BINDING, and the scan sees only names, so it vouches only where the
 * two cannot come apart (review 0.14.2, M1, where a parameter or an alias made a predicate that
 * called caller-supplied code report `verified: true`):
 *
 * - a top-level `const NAME = <literal>`, declared once, whose initializer is FLAT JSON data: a
 *   string, number, boolean or `null`, or an array or plain object of those. Nothing nested,
 *   because a member read of a nested value hands out a reference to it
 *   (`const inner = T.names; inner.includes = f`);
 * - every other mention of `NAME` in the module is a member read (`NAME.x`, `NAME[k]`,
 *   `NAME?.x`, `NAME!.x`) that is not a write, or `k in NAME`, `typeof NAME`, or an entry in
 *   `export { … }`. Any other mention (a parameter, a `let`, a catch binding, an import, an
 *   alias, an argument, a return value, a shorthand property) may be another binding of the
 *   name, or hands the object to code this scan does not follow, so the name is not vouched for;
 * - the name appears in no template (the scan cannot read inside one), and the module makes no
 *   direct `eval` call (which sees module scope).
 *
 * What it cannot see: a module that IMPORTS the constant and writes it (`NAMES.includes = f` in
 * another file). That is the author's own code changing the author's own data from elsewhere; a
 * single-module scan cannot rule it out, and the docs say so (`docs/predicate-source-format.md`).
 *
 * Text, not an AST: the module is still TJS at this stage, which acorn cannot parse. Every
 * decision is made on the literal-masked view (`maskLiterals`), and the initializer, which is
 * plain JavaScript by construction, is read with acorn. One pass over the identifiers, so the
 * cost is linear in the module (it was constants × module, and runs twice per transpile).
 */
import { parseExpressionAt } from 'acorn'
import { maskLiterals, scanLiterals } from '../strip-comments'
import { FORBIDDEN_KEYS_SET as FORBIDDEN } from '../forbidden-keys'

/** A primitive as a literal: a string, number, boolean or `null`, or a plain template. */
function isPrimitiveLiteral(node: any): boolean {
  switch (node?.type) {
    case 'Literal':
      return !node.regex && node.bigint === undefined
    case 'UnaryExpression':
      return (
        node.operator === '-' &&
        node.argument.type === 'Literal' &&
        typeof node.argument.value === 'number'
      )
    case 'TemplateLiteral':
      return node.expressions.length === 0
    default:
      return false
  }
}

/** Flat JSON data: a primitive, or an array or plain object whose members are primitives. */
function isFlatJsonData(node: any): boolean {
  if (isPrimitiveLiteral(node)) return true
  if (node?.type === 'ArrayExpression')
    return node.elements.every((e: any) => e !== null && isPrimitiveLiteral(e))
  if (node?.type === 'ObjectExpression')
    return node.properties.every((p: any) => {
      if (
        p.type !== 'Property' ||
        p.kind !== 'init' ||
        p.computed ||
        p.method ||
        p.shorthand
      )
        return false
      const key =
        p.key.type === 'Identifier'
          ? p.key.name
          : p.key.type === 'Literal'
          ? String(p.key.value)
          : undefined
      return (
        key !== undefined && !FORBIDDEN.has(key) && isPrimitiveLiteral(p.value)
      )
    })
  return false
}

/** Methods that change the array or object they are called on. */
const MUTATOR =
  /(?:\.|\?\.)\s*(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear)\s*$/
/** Calls that change their first argument. */
const MUTATING_CALL =
  /(?:Object\s*\.\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\s*\.\s*(?:set|defineProperty|deleteProperty|setPrototypeOf))\s*\(\s*$/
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

/** Is the mention at `at` an entry of an `export { … }` list? */
function inExportList(masked: string, at: number): boolean {
  let i = at - 1
  while (
    i >= 0 &&
    (isWord(masked[i]) || isSpace(masked[i]) || masked[i] === ',')
  )
    i--
  return masked[i] === '{' && wordBefore(masked, i) === 'export'
}

/**
 * Is the mention of a candidate at `at` (length `len`) one that keeps the vouch: a member read
 * that writes nothing, `k in NAME`, `typeof NAME`, or an `export { … }` entry?
 */
function harmless(masked: string, at: number, len: number): boolean {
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
  if (!member) {
    if (ASSIGNMENT.test(masked.slice(j, j + 4))) return false
    const prev = wordBefore(masked, at)
    return prev === 'in' || prev === 'typeof' || inExportList(masked, at)
  }
  const before = masked.slice(Math.max(0, at - 80), at)
  if (/(?:\+\+|--|\bdelete)\s*$/.test(before) || MUTATING_CALL.test(before))
    return false
  // Bounded, so a name used often in a large file is not a copy of the rest of it each time.
  const rest = masked.slice(j, j + 2000)
  const path = memberChain(rest)
  const after = rest.slice(path.length)
  if (ASSIGNMENT.test(after) || /^\s*(?:\+\+|--)/.test(after)) return false
  // A mutator call, or `valueOf`, which hands back the object itself.
  if (/^\s*\(/.test(after) && (MUTATOR.test(path) || /valueOf\s*$/.test(path)))
    return false
  return true
}

function compute(source: string): Set<string> {
  const vouched = new Set<string>()
  if (!source.includes('const')) return vouched
  const masked = maskLiterals(source)
  // A direct `eval` sees module scope, so it can write anything the scan vouches for.
  if (/(?<![\w$.])eval\s*\(/.test(masked)) return vouched
  // Brace/paren/bracket depth at each offset, so only TOP-LEVEL declarations count.
  const depth = new Int32Array(masked.length + 1)
  for (let i = 0, d = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '{' || c === '(' || c === '[') d++
    else if (c === '}' || c === ')' || c === ']') d--
    depth[i] = d
  }
  // name -> offset of the name in its declaration; a second top-level declaration disqualifies.
  const candidates = new Map<string, number>()
  const refused = new Set<string>()
  const declared = /(?<![\w$.])const\s+([A-Za-z_$][\w$]*)\s*=(?!=)/g
  for (const m of masked.matchAll(declared)) {
    const name = m[1]!
    if (depth[m.index] !== 0 || (m.index > 0 && depth[m.index - 1] !== 0))
      continue
    if (candidates.has(name)) {
      refused.add(name)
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
    if (isFlatJsonData(init))
      candidates.set(name, m.index + m[0].indexOf(name, 5))
  }
  if (!candidates.size) return vouched
  // Every mention, in one pass. `x.NAME` is a property name, not a mention; `...NAME` is.
  for (const m of masked.matchAll(IDENTIFIER)) {
    const name = m[0]
    const decl = candidates.get(name)
    if (decl === undefined || m.index === decl || refused.has(name)) continue
    let p = m.index - 1
    while (p >= 0 && isSpace(masked[p])) p--
    if (masked[p] === '.' && masked[p - 1] !== '.') continue
    if (!harmless(masked, m.index, name.length)) refused.add(name)
  }
  for (const t of scanLiterals(source))
    if (t.kind === 'template')
      for (const m of source.slice(t.start, t.end).matchAll(IDENTIFIER))
        if (candidates.has(m[0])) refused.add(m[0])
  for (const name of candidates.keys())
    if (!refused.has(name)) vouched.add(name)
  return vouched
}

// The Type and Generic transforms each ask, over the same source.
let last: { source: string; vouched: Set<string> } | undefined

export function moduleJsonConstants(source: string): Set<string> {
  if (last?.source !== source) last = { source, vouched: compute(source) }
  return new Set(last.vouched)
}
