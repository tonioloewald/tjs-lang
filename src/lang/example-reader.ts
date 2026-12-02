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
 * Both positions now read through here. The grammar is one JavaScript expression, plus
 * `key = value` members of a top-level object where the position allows a default
 * (`defaults: true`, the return position: `:? { value: 0, error = '' }`).
 *
 * One text, two readings:
 *
 *   - `js`, the VALUE: `key = value` members become `key : value`. Byte-identical to the
 *     input when there is nothing to rewrite.
 *   - `node`, the TYPE: the acorn expression `inferTypeFromValue` reads.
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
import { maskLiterals } from '../strip-comments'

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
  let js = text
  const masked = maskLiterals(text)
  if (!balanced(masked)) return null
  const defaults: string[] = []
  if (options.defaults) {
    const members = defaultMembers(masked)
    // `=` becomes `:`, one character for one, so every offset holds.
    for (const { at } of members) js = `${js.slice(0, at)}:${js.slice(at + 1)}`
    defaults.push(...members.map((m) => m.key))
  }
  const node = oneExpression(js)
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
