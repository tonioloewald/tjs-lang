/**
 * THE example reader: what an example is, in every position that takes one.
 *
 * An example is TJS's type notation, a JavaScript expression read for what it shows. Two
 * positions take a whole one: a `Type`'s `example:` (and its `= …` default), and a function's
 * return example (`): …`, `):! …`, `):? …`). They had separate readers, and the readers
 * disagreed (#4578, from tosijs-native):
 *
 *   - the Type example was read by `readTypeExpression` and `isOneExpression`
 *     (parser-transforms.ts): the extent on the literal-masked view, then "is it exactly one
 *     JavaScript expression", by acorn;
 *   - the return example was read by `extractReturnExampleFromSource` (js-tests.ts, a bracket
 *     counter that ended at the first `{` after any content, so `{ id: '' } | { error: '' }`
 *     lost its second member) and then by `transformReturnDefaults` (js.ts) or
 *     `parseReturnExample` (js-tests.ts), two hand-rolled scans that turned each `=` inside
 *     the object into `:`, including the `=` of `=>`. So `{ getItem: (key) => null }`, which a
 *     Type accepted, became `(key) :> null` and "Could not parse return type", with no line.
 *
 * Both positions now read through here. The grammar is one JavaScript expression, plus two
 * TJS forms:
 *
 *   - **an arrow whose parameters carry examples** (#4586): `(method: '', args: {}) => …`.
 *     The return is the body read as an example, or a return example, `(n: 0):! '' => …`
 *     (`:`, `:!` and `:?` alike: inside an example nothing is run or checked). An `async`
 *     arrow returns a promise of it. Nested anywhere, parameter examples included;
 *   - **`key = value` members** of a top-level object, where the position allows a default
 *     (`defaults: true`, the return position: `:? { value: 0, error = '' }`).
 *
 * One text, two readings:
 *
 *   - `js`, the VALUE: arrows lose their annotations (`(method, args) => …`) and `key = value`
 *     members become `key : value`. What a `Type` emits. Byte-identical to the input when
 *     there is nothing to rewrite, and it keeps the input's line breaks (an annotation's line
 *     breaks move after the `=>`, where JavaScript allows them).
 *   - `node`, the TYPE: an acorn expression in which a parameter's example is its default
 *     (the way `inferTypeFromValue` reads a parameter, and the way the parameter position
 *     already reads `cb: (x: 0) => 0`) and a return example is the arrow's body.
 *
 * At run time an arrow in a `Type` example still means only "a function here" (#3595): the
 * value is checked with `typeof`, calls through it are not wrapped, and the example's own
 * function has no checks, because its annotations are gone from `js`.
 *
 * Literal-blind by construction: every structural question is asked of the masked view
 * (`maskLiterals`), every byte copied from the source, and splices are by offset.
 *
 * One scanner is NOT this reader: `extractReturnTypeValue` (parser-params.ts) finds where a
 * return example ends while the parameter rewrite strips it. It is shared with AJS, where it
 * is linear and charged to the transform's work budget, and this reader is neither (an acorn
 * parse per candidate end). `example-grammar.test.ts` holds the two to the same extents.
 */
// Aliased: the self-hosting canary (`bootstrap.test.ts`) concatenates the parser modules into
// one scope, where a bare `parse` is the TJS parser's own, and injects acorn's as `parseJS`.
import { parse as parseJS } from 'acorn'
import { maskLiterals, matchingBrace, countNewlines } from '../strip-comments'

export interface ExampleOptions {
  /**
   * Accept `key = value` members of a top-level object: a return example's defaulted
   * members. A `Type` example has no such form.
   */
  defaults?: boolean
  /**
   * `readExampleAt` only: a top-level `=>` ends the example. An arrow's return example
   * (`(x: 0): 0 => x`) ends there; an arrow-shaped one is parenthesized, as everywhere.
   */
  endAtArrow?: boolean
}

export interface Example {
  /** The example as a JavaScript value (see the module comment). */
  js: string
  /** The example read as a type: the acorn expression `inferTypeFromValue` reads. */
  node: any
  /** The members written `key = value`, when `defaults` allowed them. */
  defaults: string[]
}

/** Read one example's text, or `null` when it is not one example. */
export function readExample(
  text: string,
  options: ExampleOptions = {}
): Example | null {
  if (!text.trim()) return null
  let src = text
  let masked = maskLiterals(text)
  if (!balanced(masked)) return null
  const defaults: string[] = []
  if (options.defaults) {
    const members = defaultMembers(masked)
    for (const { at } of members) {
      // `=` becomes `:`, one character for one, so every offset (and the masked view) holds.
      src = `${src.slice(0, at)}:${src.slice(at + 1)}`
      masked = `${masked.slice(0, at)}:${masked.slice(at + 1)}`
    }
    defaults.push(...members.map((m) => m.key))
  }
  const js = rewrite(src, masked, 0, src.length, false)
  const jsNode = oneExpression(js)
  if (!jsNode) return null
  const typed = rewrite(src, masked, 0, src.length, true)
  const node = typed === js ? jsNode : oneExpression(typed)
  if (!node) return null
  return { js, node, defaults }
}

/**
 * Where the example starting at `start` ends, and its text: the extent rule for every
 * position. It ends at the first top-level `,` `;` closing bracket or comment; at a newline
 * when what precedes is a complete example and the next line does not continue it (`|`, `&`,
 * `?`, `:`, `.`); and at a top-level `{` after a complete example, which is a `Type`'s block
 * or a function's body. `null` when the text there is not one example.
 *
 * It was `readTypeExpression` (parser-transforms.ts), written because the Type sites read one
 * TOKEN: `Type Opt = '' | undefined` emitted `Type(…, '') | undefined` (bitwise OR, so `Opt`
 * was the number 0), an object default stopped at its first `}`, and `example: A | B` read
 * nothing, so the block became `Type('X')`, which accepts every value. A position whose
 * example cannot be read reports it; it never checks nothing in silence.
 */
export function readExampleAt(
  source: string,
  start: number,
  options: ExampleOptions = {}
): { value: string; end: number } | null {
  // The member's EXTENT first, on the masked view, so a delimiter inside a string or a nested
  // object does not end it. (Parsing straight from `start` let acorn read `0, default: 5` as a
  // comma EXPRESSION.)
  const masked = maskLiterals(source)
  const complete = (end: number) =>
    readExample(source.slice(start, end), options) !== null
  // A LEADING `|`, the multi-line union style Prettier writes, belongs to no member.
  const lead = masked.slice(start).match(/^\s*\|(?!\|)/)
  if (lead) start += lead[0].length
  let depth = 0
  let end = start
  for (; end < masked.length; end++) {
    const c = masked[end]
    // `Type T = 0.0 { … }`, `function f():! 0 { … }`: at the top level, a `{` after a
    // COMPLETE example is a block, not an object literal (`= { a: 0 }` has nothing before it).
    if (c === '{' && depth === 0 && complete(end)) break
    if (
      options.endAtArrow &&
      depth === 0 &&
      c === '=' &&
      masked[end + 1] === '>'
    )
      break
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) break
      depth--
    } else if (depth === 0 && (c === ',' || c === ';')) break
    else if (depth === 0 && c === '\n') {
      // A newline ends the member only when what came before is COMPLETE and the next line
      // does not CONTINUE it. Ending it unconditionally truncated a multi-line union to its
      // first line: `Type X = 'a' |\n 0` became the NUMBER 0.
      const next = masked.slice(end + 1).match(/^\s*(\S)/)?.[1]
      const continues = next !== undefined && '|&?:.'.includes(next)
      if (!continues && complete(end)) break
    } else if (depth === 0 && c === '/' && /[/*]/.test(masked[end + 1] ?? ''))
      break
  }
  const value = source.slice(start, end).trim()
  if (!readExample(value, options)) return null
  return { value, end: start + source.slice(start, end).trimEnd().length }
}

/** Every bracket closes, and closes the kind it opened. */
function balanced(masked: string): boolean {
  const stack: string[] = []
  const OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '(' || c === '[' || c === '{') stack.push(c)
    else if (c === ')' || c === ']' || c === '}')
      if (stack.pop() !== OPEN[c]) return false
  }
  return stack.length === 0
}

/** The text as exactly one expression: its acorn node, or `null`. */
function oneExpression(text: string): any {
  try {
    // The newline keeps a trailing line comment from swallowing the closing paren.
    const program: any = parseJS(`(${text}\n)`, { ecmaVersion: 'latest' })
    if (program.body.length !== 1) return null
    const stmt = program.body[0]
    return stmt.type === 'ExpressionStatement' ? stmt.expression : null
  } catch {
    return null
  }
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*/
const IDENT_CHAR = /[A-Za-z0-9_$]/

/**
 * The `=` of each `key = value` member of a top-level object: depth one inside a `{` opened at
 * the top level, at the start of a member, and not `==`, `===` or `=>`.
 */
function defaultMembers(masked: string): Array<{ at: number; key: string }> {
  const out: Array<{ at: number; key: string }> = []
  const stack: string[] = []
  let memberStart = false
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]
    if (c === '(' || c === '[' || c === '{') {
      stack.push(c)
      memberStart = stack.length === 1 && c === '{'
      continue
    }
    if (c === ')' || c === ']' || c === '}') {
      stack.pop()
      memberStart = false
      continue
    }
    if (stack.length === 1 && stack[0] === '{') {
      if (c === ',') {
        memberStart = true
        continue
      }
      if (memberStart && IDENT_CHAR.test(c)) {
        const key = IDENT.exec(masked.slice(i))?.[0]
        memberStart = false
        if (!key) continue
        let j = i + key.length
        while (j < masked.length && /\s/.test(masked[j])) j++
        if (masked[j] === '=' && masked[j + 1] !== '=' && masked[j + 1] !== '>')
          out.push({ at: j, key })
        i += key.length - 1
        continue
      }
      if (!/\s/.test(c)) memberStart = false
    }
  }
  return out
}

/** The first index at or after `i` (and before `to`) that is not whitespace. */
function skipSpace(masked: string, i: number, to: number): number {
  while (i < to && /\s/.test(masked[i])) i++
  return i
}

/**
 * Index of the first top-level `=>` in [from, to), or -1 when a top-level `,` `;` or an
 * unmatched closing bracket comes first.
 */
function topLevelArrow(masked: string, from: number, to: number): number {
  let depth = 0
  for (let i = from; i < to; i++) {
    const c = masked[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return -1
      depth--
    } else if (depth === 0) {
      if (c === '=' && masked[i + 1] === '>') return i
      if (c === ',' || c === ';') return -1
    }
  }
  return -1
}

/** Where the expression starting at `from` ends: a top-level `,` `;` or unmatched closer. */
function expressionEnd(masked: string, from: number, to: number): number {
  let depth = 0
  for (let i = from; i < to; i++) {
    const c = masked[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return i
      depth--
    } else if (depth === 0 && (c === ',' || c === ';')) return i
  }
  return to
}

/** The first top-level `=` in [from, to) that is a default: not `==`, `=>`, `<=`, `>=`, `!=`. */
function defaultEquals(masked: string, from: number, to: number): number {
  let depth = 0
  for (let i = from; i < to; i++) {
    const c = masked[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === '=' && depth === 0) {
      if (masked[i + 1] === '=' || masked[i + 1] === '>') {
        i++
        continue
      }
      if ('<>!='.includes(masked[i - 1] ?? '')) continue
      return i
    }
  }
  return -1
}

/** A `(` that opens a call's arguments rather than an arrow's parameters. */
function isCallParen(masked: string, open: number): boolean {
  let p = open - 1
  while (p >= 0 && /\s/.test(masked[p])) p--
  if (p < 0) return false
  const c = masked[p]
  if (c === ')' || c === ']') return true
  if (!IDENT_CHAR.test(c)) return false
  let w = p
  while (w >= 0 && IDENT_CHAR.test(masked[w])) w--
  return masked.slice(w + 1, p + 1) !== 'async'
}

interface Arrow {
  open: number
  close: number
  /** The return example's span, when one is written. */
  ret: { start: number; end: number } | null
  arrow: number
  bodyEnd: number
}

/** The arrow whose parameter list opens at `open`, or null. */
function arrowAt(masked: string, open: number, to: number): Arrow | null {
  const close = matchingBrace(masked, open)
  if (close < 0 || close >= to) return null
  const k = skipSpace(masked, close + 1, to)
  let ret: Arrow['ret'] = null
  let arrow: number
  if (masked[k] === '=' && masked[k + 1] === '>') arrow = k
  else if (masked[k] === ':') {
    // A return example runs to the first top-level `=>`, as for any arrow: an arrow-shaped
    // return example is parenthesized, `(x: 0):! (() => 0) => …`.
    const start = masked[k + 1] === '!' || masked[k + 1] === '?' ? k + 2 : k + 1
    arrow = topLevelArrow(masked, start, to)
    if (arrow < 0) return null
    ret = { start, end: arrow }
  } else return null
  return {
    open,
    close,
    ret,
    arrow,
    bodyEnd: expressionEnd(masked, arrow + 2, to),
  }
}

/**
 * [from, to) of `src` with every arrow in it rewritten: for its value (`typed` false) or for
 * its type (`typed` true). Text that is not part of an arrow's annotations is copied.
 */
function rewrite(
  src: string,
  masked: string,
  from: number,
  to: number,
  typed: boolean
): string {
  let out = ''
  let copied = from
  for (let i = from; i < to; i++) {
    if (masked[i] !== '(' || isCallParen(masked, i)) continue
    const a = arrowAt(masked, i, to)
    if (!a) continue
    out += src.slice(copied, i) + rewriteArrow(src, masked, a, typed)
    copied = a.bodyEnd
    i = a.bodyEnd - 1
  }
  return out + src.slice(copied, to)
}

function rewriteArrow(
  src: string,
  masked: string,
  a: Arrow,
  typed: boolean
): string {
  const params = rewriteParams(src, masked, a.open + 1, a.close, typed)
  if (!a.ret)
    return `(${params})${src.slice(a.close + 1, a.arrow + 2)}${rewrite(
      src,
      masked,
      a.arrow + 2,
      a.bodyEnd,
      typed
    )}`
  // For the type, the return example IS the body; for the value it leaves, and its line
  // breaks go after the `=>` (JavaScript allows none between the parameters and the `=>`).
  if (typed)
    return `(${params}) => (${rewrite(
      src,
      masked,
      a.ret.start,
      a.ret.end,
      true
    ).trim()})`
  const gap = src.slice(a.close + 1, a.arrow)
  return `(${params}) =>${'\n'.repeat(countNewlines(gap))}${rewrite(
    src,
    masked,
    a.arrow + 2,
    a.bodyEnd,
    false
  )}`
}

/** An arrow's parameter list, [from, to): see `rewriteParam`. */
function rewriteParams(
  src: string,
  masked: string,
  from: number,
  to: number,
  typed: boolean
): string {
  let out = ''
  let depth = 0
  let start = from
  for (let i = from; i <= to; i++) {
    const c = masked[i]
    if (i === to || (c === ',' && depth === 0)) {
      out += rewriteParam(src, masked, start, i, typed)
      if (i < to) out += ','
      start = i + 1
    } else if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
  }
  return out
}

/**
 * One parameter, [from, to). `name: example` (also `name?: example`, `...name: example` and
 * `name: example = default`) loses its example in the value and keeps it, as the default, in
 * the type. Anything else (`name`, `name = default`, a destructuring pattern) is JavaScript
 * already; only an arrow nested in it is rewritten.
 */
function rewriteParam(
  src: string,
  masked: string,
  from: number,
  to: number,
  typed: boolean
): string {
  let p = skipSpace(masked, from, to)
  const rest = masked.startsWith('...', p)
  if (rest) p += 3
  const name = IDENT.exec(masked.slice(p, to))?.[0]
  if (!name) return rewrite(src, masked, from, to, typed)
  const nameEnd = p + name.length
  let q = skipSpace(masked, nameEnd, to)
  if (masked[q] === '?' && masked[q + 1] === ':') q++
  if (masked[q] !== ':') return rewrite(src, masked, from, to, typed)
  const exampleStart = q + 1
  const eq = defaultEquals(masked, exampleStart, to)
  const exampleEnd = eq < 0 ? to : eq
  // Trailing whitespace (the line break before a `)`) is the list's, not the example's.
  const valueEnd =
    exampleStart + src.slice(exampleStart, exampleEnd).trimEnd().length
  const head = src.slice(from, nameEnd)
  if (typed) {
    // A rest element cannot have a default, so a rest parameter's item type is not recorded.
    if (rest) return head
    const example = rewrite(src, masked, exampleStart, valueEnd, true).trim()
    return `${head} = (${example})`
  }
  // The value: the annotation leaves and its line breaks stay; a default stays as written.
  const tail =
    eq < 0
      ? src.slice(valueEnd, to)
      : src.slice(valueEnd, eq + 1) + rewrite(src, masked, eq + 1, to, false)
  return `${head}${'\n'.repeat(
    countNewlines(src.slice(nameEnd, valueEnd))
  )}${tail}`
}
