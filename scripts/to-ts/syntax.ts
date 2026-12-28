/**
 * TJS's own syntax, rewritten as TypeScript: annotations, `test` and `mock` blocks, `Type`s, doc
 * comments, `try` with no `catch`. What it means at run time where the two languages differ is
 * `meaning.ts`, which reads what this writes.
 */
import {
  blankDocComments,
  findDocCommentSpans,
  maskLiterals,
  matchingBrace,
  scanLiterals,
} from '../../src/strip-comments'
import { readExample, readExampleAt } from '../../src/lang/example-reader'
import { findTestBlocks, type TestBlockSpan } from '../../src/lang/test-blocks'
import { insertAsiProtection } from '../../src/lang/parser-transforms'
import { applyEdits, lineAt, type Edit } from './edits'
import { typeOfExample, type KindOf, type TypeText } from './types'

/** Something a person has to read. `offset` is into the text the note was made on. */
export interface Note {
  offset: number
  kind: NoteKind
  text: string
}

export type NoteKind =
  | 'predicate'
  | 'example'
  | 'merge'
  | 'typeof'
  | 'refusal'
  | 'equality'
  | 'import'

/** This file needs a person: it uses something with no counterpart in TypeScript. */
export class CannotConvert extends Error {
  constructor(readonly line: number, message: string) {
    super(message)
  }
}

export interface SyntaxOptions {
  kindOf: KindOf
  /** The functions whose worked example ran and passed, by name. */
  proven: (name: string) => boolean
}

/** Marks a parameter list whose function had `!`: its object defaults don't merge. */
export const UNCHECKED = '/*!unchecked*/'

/** What TJS returns from a `try` with no `catch`. */
export const RETURN_THE_ERROR =
  'return error instanceof Error ? error : new Error(String(error))'

const IS_SAME = `
/** Whether two values hold the same data, all the way down. It doesn't look into a Map or a Set. */
function isSame(a: unknown, b: unknown): boolean {
  if (a === b || (a == null && b == null) || (a !== a && b !== b)) return true
  if (typeof a != 'object' || typeof b != 'object' || a == null || b == null) return false
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (a instanceof Map || a instanceof Set) return false
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  const mine = Object.entries(a)
  const theirs = new Map<string, unknown>(Object.entries(b))
  return (
    mine.length === theirs.size &&
    mine.every(([key, value]) => theirs.has(key) && isSame(value, theirs.get(key)))
  )
}
`

/** Constructs none of the projects uses. A silent miss here would be a wrong program. */
const NO_COUNTERPART: Array<[RegExp, string]> = [
  [/\bconst!/, '`const!`'],
  [
    /[\w$)\]]!\./,
    '`x!.y`, which returns an error in TJS and nothing in TypeScript',
  ],
  [/^[ \t]*extend\s+[A-Z]\w*\s*\{/m, 'an `extend` block'],
  [/^[ \t]*given\s+[^\n]*\{/m, '`given`'],
  [/\bwasm\s*(?:function\b|\{|\()/, 'a wasm block: see tosijs-wasm'],
  [
    /^[ \t]*(?:export\s+)?(?:Generic|Union|Enum|FunctionPredicate)\s+[A-Z]\w*/m,
    'a Generic, Union, Enum or FunctionPredicate',
  ],
  [/^[ \t]*(?:export\s+)?Type\s+\w+\s*</m, 'a Type with a parameter'],
  [/\b(?:Eval|SafeFunction)\s*\(/, '`Eval` or `SafeFunction`: see tosijs-vm'],
  [/\bunsafe\s+[\w$]/, '`unsafe`'],
  [/^[ \t]*(?:export\s+)?class\s/m, 'a class: TJS calls one without `new`'],
  [
    /^[A-Z]\w*\s*=(?![=>])/m,
    'an assignment that may declare its name: write `const`',
  ],
  [/^[ \t]*(?:TjsCompat|TjsStrict|safety\s+\w+)\s*$/m, 'a directive'],
]

const KEYWORDS_BEFORE_A_VALUE =
  /(?:^|[^\w$.])(?:async|await|case|default|delete|do|else|extends|in|instanceof|new|of|return|throw|typeof|void|yield)$/
const NOT_A_METHOD = /(?:^|[^\w$.])(?:if|for|while|switch|catch|with|function)$/

export function toTypeScriptSyntax(
  source: string,
  options: SyntaxOptions
): { text: string; notes: Note[] } {
  // A doc comment is prose, and an apostrophe in one reads as the start of a string.
  const plain = blankDocComments(source)
  const code = maskLiterals(plain)
  const edits: Edit[] = []
  const notes: Note[] = []
  const { kindOf } = options

  for (const [pattern, what] of NO_COUNTERPART) {
    const found = pattern.exec(code)
    if (found)
      throw new CannotConvert(
        lineAt(code, found.index + found[0].search(/\S/)),
        what
      )
  }

  const functions = [
    ...code.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+([\w$]+)/gm),
  ]
  const twice = functions.find((one, i) =>
    functions.slice(0, i).some((other) => other[1] === one[1])
  )
  if (twice)
    throw new CannotConvert(
      lineAt(code, twice.index),
      `two functions called ${twice[1]}: TJS picks one by its arguments`
    )

  // ── Doc comments: `/# … #/` is TJS's, `/*# … */` is what the doc site reads in a .ts file.
  for (const [start, end] of findDocCommentSpans(source)) {
    edits.push({ start, end: start + 2, text: '/*#' })
    for (const close of source.slice(start, end).matchAll(/\*\//g))
      edits.push({
        start: start + close.index,
        end: start + close.index + 2,
        text: '*\\/',
      })
    edits.push({ start: end - 2, end, text: '*/' })
  }

  // ── Statements TJS ends at a line break where JavaScript would read on.
  const ended = insertAsiProtection(code)
  for (let from = 0, to = 0; to < ended.length; from++, to++)
    if (ended[to] !== code[from]) {
      edits.push({ start: from, end: from, text: ';' })
      from--
    }

  // ── Annotations.
  const blocks = findTestBlocks(source)
  const typeBlocks = findTypes(plain, code)
  /** Text that is read as a whole and replaced: nothing inside it is converted on its own. */
  const replaced: Array<[number, number]> = [
    ...blocks.map((b): [number, number] => [b.start, b.bodyStart]),
    ...typeBlocks.map((t): [number, number] => [t.start, t.end]),
  ]
  const isReplaced = (at: number) =>
    replaced.some(([start, end]) => at >= start && at < end)
  const replace = (start: number, end: number, text: string) => {
    replaced.push([start, end])
    edits.push({ start, end, text })
  }

  const skipSpace = (at: number) => {
    while (at < code.length && /\s/.test(code[at])) at++
    return at
  }
  const trimEnd = (from: number, to: number) => {
    while (to > from && /\s/.test(code[to - 1])) to--
    return to
  }

  /** A top-level `=` that gives a default, in [from, to). */
  const defaultAt = (from: number, to: number): number => {
    let depth = 0
    for (let i = from; i < to; i++) {
      if ('([{'.includes(code[i])) depth++
      else if (')]}'.includes(code[i])) depth--
      else if (
        depth === 0 &&
        code[i] === '=' &&
        !'=>'.includes(code[i + 1]) &&
        !'=<>!'.includes(code[i - 1])
      )
        return i
    }
    return -1
  }

  const parameters = (open: number, close: number): string[] => {
    const args: string[] = []
    let depth = 0
    let from = open + 1
    for (let i = open + 1; i <= close; i++) {
      if (i === close || (code[i] === ',' && depth === 0)) {
        const arg = parameter(from, i, from === open + 1)
        if (arg) args.push(arg)
        from = i + 1
      } else if ('([{'.includes(code[i])) depth++
      else if (')]}'.includes(code[i])) depth--
    }
    return args
  }

  /** Rewrites one parameter. Returns its example, as an argument for the worked example. */
  const parameter = (from: number, to: number, first: boolean): string => {
    let at = skipSpace(from)
    if (at >= to) return ''
    if (first && '!?'.includes(code[at])) {
      const next = skipSpace(at + 1)
      edits.push({
        start: at,
        end: next,
        text: code[at] === '!' ? UNCHECKED : '',
      })
      at = next
    }
    if (code.startsWith('...', at)) at += 3
    const nameEnd = '{['.includes(code[at])
      ? matchingBrace(code, at) + 1
      : at + (/^[\w$]*/.exec(code.slice(at, to))?.[0].length ?? 0)
    const next = skipSpace(nameEnd)
    const optional = code[next] === '?' && code[next + 1] === ':'
    const equals = defaultAt(nameEnd, to)
    if (code[next] !== ':' && !optional)
      return equals < 0 ? 'undefined' : exampleText(equals + 1, to)

    const exampleStart = skipSpace(next + (optional ? 2 : 1))
    const exampleEnd = trimEnd(exampleStart, equals < 0 ? to : equals)
    const example = source.slice(exampleStart, exampleEnd)
    // `name?: ''` is `name = ''`: TJS gives it the example.
    if (optional && equals < 0)
      edits.push({ start: next, end: next + 2, text: ' =' })
    else {
      if (optional) edits.push({ start: next, end: next + 1, text: '' })
      replace(exampleStart, exampleEnd, typeOfExample(example, kindOf).text)
    }
    return exampleText(exampleStart, exampleEnd)
  }

  const bodyEnd = (open: number) => matchingBrace(code, open) + 1

  /** An example as an argument: on one line, and a set of values by its first. */
  const exampleText = (from: number, to: number): string => {
    let depth = 0
    for (let i = from; i < to; i++) {
      if ('([{'.includes(code[i])) depth++
      else if (')]}'.includes(code[i])) depth--
      else if (depth === 0 && code[i] === '|') to = i
    }
    return onOneLine(source.slice(from, to))
  }

  for (
    let open = code.indexOf('(');
    open >= 0;
    open = code.indexOf('(', open + 1)
  ) {
    if (isReplaced(open)) continue
    const close = matchingBrace(code, open)
    if (close < 0) continue
    const before = code.slice(Math.max(0, open - 200), open).trimEnd()
    const last = before.at(-1) ?? ''
    const isFunction = /\bfunction\b\s*\*?\s*[\w$]*$/.test(before)
    const startsValue =
      !/[\w$)\]]/.test(last) || KEYWORDS_BEFORE_A_VALUE.test(before)
    // `a ? (b) : (c) => d`: the colon is the ternary's.
    const mayReturn = isFunction || !/\?$/.test(before)

    let after = skipSpace(close + 1)
    let returns: { value: string; end: number } | null = null
    const mark = code[after] === ':' && '!?'.includes(code[after + 1])
    if (code[after] === ':' && mayReturn)
      returns = readExampleAt(plain, after + (mark ? 2 : 1), {
        defaults: true,
        endAtArrow: startsValue && !isFunction,
      })
    if (returns) after = skipSpace(returns.end)

    const isArrow = !isFunction && startsValue && code.startsWith('=>', after)
    const isMethod =
      !isFunction &&
      !isArrow &&
      /[\w$\]'"]$/.test(before) &&
      !NOT_A_METHOD.test(before) &&
      !KEYWORDS_BEFORE_A_VALUE.test(before) &&
      code[after] === '{'
    if (!isArrow && !isMethod && !(isFunction && code[after] === '{')) continue

    const args = parameters(open, close)
    if (!returns) continue

    const isAsync = isArrow
      ? /\basync$/.test(before)
      : /\basync\s+(?:function\b\s*[\w$]*|[\w$]+)$/.test(before)
    if (/\bfunction\b\s*\*/.test(before) || /\*\s*[\w$]+$/.test(before))
      throw new CannotConvert(
        lineAt(code, open),
        'a generator with a return example'
      )
    const type = typeOfExample(returns.value, kindOf)
    replace(close + 1, returns.end, returnType(type, isAsync))

    // ── The worked example: `function add(a: 2, b: 3): 5` says add(2, 3) is 5.
    const declared =
      /(?:^|\n)((?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([\w$]+))$/.exec(
        before
      )
    if (!declared || code[skipSpace(close + 1) + 1] === '!') continue
    const name = declared[2]
    const at = code.lastIndexOf(declared[1], open)
    const call = `${name}(${args.join(', ')})`
    const result = onOneLine(returns.value)
    if (options.proven(name))
      edits.push(workedExample(source, at, bodyEnd(after), call, result))
    else
      notes.push({
        offset: at,
        kind: 'example',
        text: `\`${call} // ${result}\``,
      })
  }

  // ── `let x: 0 | null = null`, a variable's own example.
  for (const found of code.matchAll(/\b(?:let|const)\s+[\w$]+\s*:/g)) {
    if (isReplaced(found.index)) continue
    const from = skipSpace(found.index + found[0].length)
    let end = defaultAt(from, code.length)
    const line = readExampleAt(plain, from)
    if (line && (end < 0 || line.end < end)) end = line.end
    end = trimEnd(from, end)
    replace(from, end, typeOfExample(source.slice(from, end), kindOf).text)
  }

  // ── `try` with nothing after it: in TJS what it throws is what the function returns.
  for (const found of code.matchAll(/\btry\s*\{/g)) {
    if (isReplaced(found.index)) continue
    const close = matchingBrace(code, found.index + found[0].length - 1)
    if (/^\s*(?:catch|finally)\b/.test(code.slice(close + 1))) continue
    const indent = /[ \t]*$/.exec(source.slice(0, found.index))![0]
    edits.push({
      start: close + 1,
      end: close + 1,
      text: ` catch (error) {\n${indent}  ${RETURN_THE_ERROR}\n${indent}}`,
    })
  }

  for (const type of typeBlocks) {
    const text = type.example
      ? typeOfExample(type.example, kindOf).text
      : 'unknown'
    edits.push({
      start: type.start,
      end: type.end,
      text:
        (type.description ? `/** ${type.description} */\n` : '') +
        `${type.exported}type ${type.name} = ${text}`,
    })
    if (type.predicate)
      notes.push({
        offset: type.start,
        kind: 'predicate',
        text: `\`${type.name}\` also checked each value at run time, and nothing does now: \`${type.predicate}\``,
      })
  }

  // ── `Is` compares all the way down, which JavaScript has no function for.
  const between = /([\w$.]+)\s+Is(Not)?\s+([\w$.]+)/g
  let compares = false
  for (const found of code.matchAll(between)) {
    // Only between two names: how far a longer side reaches is the compiler's to say.
    const alone = /[(,=]\s*$/.test(code.slice(0, found.index))
    if (
      !alone ||
      !/^\s*[),;\n]/.test(code.slice(found.index + found[0].length))
    )
      throw new CannotConvert(
        lineAt(code, found.index),
        '`Is` in a longer expression'
      )
    compares = true
    const [all, left, not = '', right] = found
    edits.push({
      start: found.index,
      end: found.index + all.length,
      text: `${not && '!'}isSame(${left}, ${right})`,
    })
  }
  for (const found of code.matchAll(/(?<![\w$.])Is(Not)?(?=\s*\()/g)) {
    compares = true
    edits.push({
      start: found.index,
      end: found.index + found[0].length,
      text: found[1] ? '!isSame' : 'isSame',
    })
  }
  if (compares)
    edits.push({ start: source.length, end: source.length, text: IS_SAME })

  edits.push(...inlineTests(plain, code, blocks))
  const edited = applyEdits(source, edits)
  return {
    text: edited.text,
    notes: notes.map((note) => ({ ...note, offset: edited.at(note.offset) })),
  }
}

/** What to say of a result: nothing when the example shows only part, for `tsc` infers it all. */
const returnType = (type: TypeText, isAsync: boolean): string =>
  type.vague ? '' : `: ${isAsync ? `Promise<${type.text}>` : type.text}`

/** Text on one line, less its comments and the commas a list ended its lines with. */
function onOneLine(text: string): string {
  let out = ''
  let from = 0
  const code = (part: string) =>
    part.replace(/\s+/g, ' ').replace(/, (?=[}\])])/g, ' ')
  for (const region of scanLiterals(text)) {
    out += code(text.slice(from, region.start))
    if (!region.kind.endsWith('comment'))
      out += text.slice(region.start, region.end)
    from = region.end
  }
  return (out + code(text.slice(from))).trim()
}

const LONGEST_EXAMPLE = 140

function isLiteral(node: any): boolean {
  switch (node?.type) {
    case 'Literal':
      return !node.regex
    case 'Identifier':
      return ['undefined', 'NaN', 'Infinity'].includes(node.name)
    case 'UnaryExpression':
      return '+-'.includes(node.operator) && isLiteral(node.argument)
    case 'ArrayExpression':
      return node.elements.every(isLiteral)
    case 'ObjectExpression':
      return node.properties.every(
        (p: any) => p.type === 'Property' && !p.computed && isLiteral(p.value)
      )
    default:
      return false
  }
}

/** As a line above the function, `@example call // result`; as a test below it when that won't fit. */
function workedExample(
  source: string,
  start: number,
  end: number,
  call: string,
  result: string
): Edit {
  const line = `@example ${call} // ${result}`
  const fits =
    line.length <= LONGEST_EXAMPLE &&
    !/\n|\*\//.test(line) &&
    isLiteral(readExample(result)?.node)
  if (!fits) {
    const text = `

if (import.meta.inlineTest) {
  const { test, expect } = import.meta.inlineTest
  test('${call.slice(0, call.indexOf('('))}: its worked example', () => {
    expect(${call}).toEqual(${result})
  })
}`
    return { start: end, end, text }
  }
  // In the function's own doc comment, when it has one.
  const above = /\/\*\*(?!\/)(?:(?!\*\/)[\s\S])*\*\/[ \t]*\n$/.exec(
    source.slice(0, start)
  )
  if (!above) return { start, end: start, text: `/** ${line} */\n` }
  const close = above.index + above[0].lastIndexOf('*/')
  const alone = /\n[ \t]*$/.exec(source.slice(above.index, close))
  return alone
    ? { start: close, end: close, text: `* ${line}\n ` }
    : { start: close, end: close, text: `\n * ${line}\n ` }
}

interface TypeBlock {
  start: number
  end: number
  exported: string
  name: string
  description?: string
  example?: string
  predicate?: string
}

export const TYPE_DECLARATION =
  /^[ \t]*(export\s+)?Type\s+([A-Za-z_$][\w$]*)[ \t]*/gm

function findTypes(source: string, code: string): TypeBlock[] {
  const found: TypeBlock[] = []
  for (const match of code.matchAll(TYPE_DECLARATION)) {
    const [, exported = '', name] = match
    const start = match.index
    let at = start + match[0].length
    if (code[at] === '=') at++
    if (code[at] !== '{' || code[at - 1] === '=') {
      const example = readExampleAt(source, at)
      if (!example || /^\s*\{/.test(code.slice(example.end)))
        throw new CannotConvert(lineAt(code, start), `the Type ${name}`)
      found.push({
        start,
        end: example.end,
        exported,
        name,
        example: example.value,
      })
      continue
    }
    const end = matchingBrace(code, at) + 1
    /** A member's value, looked for between the block's own braces. */
    const member = (key: string) => {
      let depth = 0
      for (let i = at; i < end; i++) {
        if ('([{'.includes(code[i])) depth++
        else if (')]}'.includes(code[i])) depth--
        else if (
          depth === 1 &&
          new RegExp(`^${key}\\b`).test(code.slice(i, i + 20))
        )
          if (!/[\w$.]/.test(code[i - 1])) return i + key.length
      }
      return -1
    }
    const valueOf = (key: string) => {
      const from = member(key)
      return from < 0
        ? undefined
        : readExampleAt(source, code.indexOf(':', from) + 1)?.value
    }
    const predicate = member('predicate')
    found.push({
      start,
      end,
      exported,
      name,
      description: valueOf('description')?.slice(1, -1),
      example: valueOf('example'),
      predicate:
        predicate < 0
          ? undefined
          : onOneLine(
              source.slice(
                predicate - 'predicate'.length,
                matchingBrace(code, code.indexOf('{', predicate)) + 1
              )
            ),
    })
  }
  return found
}

/** `test` and `mock` blocks, each run of them in one `if (import.meta.inlineTest) { … }`. */
function inlineTests(
  source: string,
  code: string,
  blocks: TestBlockSpan[]
): Edit[] {
  const runs: TestBlockSpan[][] = []
  for (const block of blocks) {
    const run = runs.at(-1)
    if (run && !code.slice(run.at(-1)!.end, block.start).trim()) run.push(block)
    else runs.push([block])
  }
  if (runs.length > 1 && blocks.some((block) => block.kind === 'mock'))
    throw new CannotConvert(
      blocks.find((block) => block.kind === 'mock')!.line,
      '`mock`, whose names the tests elsewhere in the file can read too'
    )
  const templates = scanLiterals(blankDocComments(source)).filter(
    (region) => region.kind === 'template'
  )

  const edits: Edit[] = []
  for (const run of runs) {
    const start = run[0].start
    const end = run.at(-1)!.end
    const used = ['test', 'expect'].filter(
      (name) =>
        (name === 'test' && run.some((block) => block.kind === 'test')) ||
        new RegExp(`\\b${name}\\s*\\(`).test(code.slice(start, end))
    )
    edits.push({
      start,
      end: start,
      text: `if (import.meta.inlineTest) {\n  const { ${used.join(
        ', '
      )} } = import.meta.inlineTest\n\n  `,
    })
    for (
      let at = code.indexOf('\n', start) + 1;
      at > 0 && at < end;
      at = code.indexOf('\n', at) + 1
    ) {
      const inTemplate = templates.some((t) => at > t.start && at < t.end)
      const inMock = run.some(
        (b) => b.kind === 'mock' && at > b.start && at < b.end
      )
      if (source[at] !== '\n' && !inTemplate && !inMock)
        edits.push({ start: at, end: at, text: '  ' })
    }
    for (const block of run) {
      if (block.kind === 'mock') {
        // Its lines are already where the guard's are.
        const from =
          block.bodyStart +
          (/^[ \t]*\n\s*/.exec(
            source.slice(block.bodyStart, block.bodyEnd)
          )?.[0].length ?? 0)
        edits.push({ start: block.start, end: from, text: '' })
        const to =
          block.bodyStart +
          source.slice(block.bodyStart, block.bodyEnd).trimEnd().length
        edits.push({ start: to, end: block.end, text: '' })
        continue
      }
      const written = source
        .slice(block.start + 'test'.length, block.bodyStart - 1)
        .trim()
        .replace(/^\(\s*|\s*\)$/g, '')
      const isAsync = /\bawait\b/.test(
        code.slice(block.bodyStart, block.bodyEnd)
      )
      edits.push(
        {
          start: block.start,
          end: block.bodyStart,
          text: `test(${written || `'line ${block.line}'`}, ${
            isAsync ? 'async ' : ''
          }() => {`,
        },
        { start: block.bodyEnd, end: block.end, text: '})' }
      )
    }
    edits.push({ start: end, end, text: '\n}' })
  }
  return edits
}
