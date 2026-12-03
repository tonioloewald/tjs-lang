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
 * So the transform vouches for the names this returns (`VerifyPredicateOptions.constants`):
 * top-level `const NAME = <literal>` bindings whose initializer is JSON data (strings, numbers,
 * booleans, `null`, and arrays and plain objects of them; no names, calls, spreads, getters,
 * computed keys or `__proto__`), which the module never visibly writes. JSON data holds no
 * function, so reading it reaches no host code. A write the scan cannot see (inside a template's
 * `${…}`, or through a function the constant is passed to, or by a module that imports it) can
 * change the answer over time but cannot make the predicate call anything; a name mentioned in
 * any template is not vouched for at all, because the scan cannot read inside one.
 *
 * Text, not an AST: the module is still TJS at this stage, which acorn cannot parse. Every
 * decision is made on the literal-masked view (`maskLiterals`), and the initializer, which is
 * plain JavaScript by construction, is read with acorn.
 */
import { parseExpressionAt } from 'acorn'
import { maskLiterals, scanLiterals } from '../strip-comments'
import { FORBIDDEN_KEYS_SET as FORBIDDEN } from '../forbidden-keys'

/** JSON data as a literal: no name, call, spread, getter, computed key or prototype key. */
function isJsonData(node: any): boolean {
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
    case 'ArrayExpression':
      return node.elements.every((e: any) => e !== null && isJsonData(e))
    case 'ObjectExpression':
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
        return key !== undefined && !FORBIDDEN.has(key) && isJsonData(p.value)
      })
    default:
      return false
  }
}

const escapeName = (name: string) => name.replace(/\$/g, '\\$')

/** Methods that change the array or object they are called on. */
const MUTATORS =
  'push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear'
/** Calls that change their first argument. */
const MUTATING_CALLS =
  /(?:Object\s*\.\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\s*\.\s*(?:set|defineProperty|deleteProperty|setPrototypeOf))\s*\(\s*$/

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

/** Does the module write `name`, or a property under it, anywhere the masked view can see? */
function written(masked: string, name: string): boolean {
  const at = new RegExp(`(?<![\\w$.])${escapeName(name)}(?![\\w$])`, 'g')
  for (const m of masked.matchAll(at)) {
    const before = masked.slice(Math.max(0, m.index - 80), m.index)
    if (/(?:\+\+|--|\bdelete)\s*$/.test(before) || MUTATING_CALLS.test(before))
      return true
    // Bounded, so a name used often in a large file is not a copy of the rest of it each time.
    const rest = masked.slice(
      m.index + name.length,
      m.index + name.length + 2000
    )
    const path = memberChain(rest)
    const after = rest.slice(path.length)
    if (
      path &&
      /^\s*(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])?=(?!=)/.test(after)
    )
      return true
    if (path && /^\s*(?:\+\+|--)/.test(after)) return true
    if (
      new RegExp(`(?:\\.|\\?\\.)\\s*(?:${MUTATORS})\\s*$`).test(path) &&
      /^\s*\(/.test(after)
    )
      return true
  }
  return false
}

export function moduleJsonConstants(source: string): Set<string> {
  const found = new Set<string>()
  if (!source.includes('const')) return found
  const masked = maskLiterals(source)
  // Brace/paren/bracket depth at each offset, so only TOP-LEVEL declarations count.
  const depth = new Int32Array(masked.length + 1)
  for (let i = 0, d = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '{' || c === '(' || c === '[') d++
    else if (c === '}' || c === ')' || c === ']') d--
    depth[i] = d
  }
  const templates = scanLiterals(source).filter((r) => r.kind === 'template')
  const declared = /(?<![\w$.])const\s+([A-Za-z_$][\w$]*)\s*=(?!=)/g
  const seen = new Map<string, number>()
  for (const m of masked.matchAll(declared)) {
    const name = m[1]!
    seen.set(name, (seen.get(name) ?? 0) + 1)
    if (depth[m.index] !== 0 || (m.index > 0 && depth[m.index - 1] !== 0))
      continue
    let init: any
    try {
      init = parseExpressionAt(source, m.index + m[0].length, {
        ecmaVersion: 'latest',
      })
    } catch {
      continue
    }
    if (isJsonData(init)) found.add(name)
  }
  for (const name of [...found]) {
    const word = new RegExp(`(?<![\\w$])${escapeName(name)}(?![\\w$])`, 'g')
    const inTemplate = [...source.matchAll(word)].some((w) =>
      templates.some((t) => w.index >= t.start && w.index < t.end)
    )
    if (seen.get(name) !== 1 || inTemplate || written(masked, name))
      found.delete(name)
  }
  return found
}
