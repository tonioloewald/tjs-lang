/**
 * Reads a TJS module into a tree.
 *
 * It is acorn's own parser, asked to take a little more at the few places where docs/tjs.md adds something:
 * an example after a colon, a rule's `?`, and `given`. What isn't one of those is read by acorn and comes out as
 * acorn's tree, so a regular expression or a missing semicolon means what it means in JavaScript. No text is
 * rewritten before it is read.
 */
import * as acorn from 'acorn'

const { Parser, getLineInfo, tokTypes: tt } = acorn
// Its types leave these out.
const { tokContexts } = acorn as any

/** What is wrong at a place in a file, by its line. */
export function refusal(source: string, at: number, message: string): Refused {
  const { line, column } = getLineInfo(source, at)
  return new Refused(message, at, line, column)
}

export function refuse(source: string, at: number, message: string): never {
  throw refusal(source, at, message)
}

export interface Node {
  type: string
  start: number
  end: number
  [more: string]: any
}

/** What comes after a colon: one or more ways a value may be, with `|` between. */
export interface Note extends Node {
  type: 'Note'
  ways: Way[]
}

/** An example, a rule, or an example that has to keep a rule. */
export interface Way extends Node {
  type: 'Way'
  example: Node | null
  /** It has a `!!`: the example is empty, and that is the point of it. */
  meant: boolean
  rule: Node | null
}

/** A file that isn't TJS, and where. The message is a sentence for whoever wrote it. */
export class Refused extends SyntaxError {
  override name = 'Refused'
  constructor(
    message: string,
    readonly at: number,
    readonly line: number,
    readonly column: number
  ) {
    super(message)
  }
}

const SETTINGS = {
  ecmaVersion: 'latest',
  sourceType: 'module',
  // Without them nobody can tell where `(a)` starts, and who edits the text has to.
  preserveParens: true,
} as const

const OPENS = new Set([tt.parenL, tt.bracketL, tt.braceL, tt.dollarBraceL])
const CLOSES = new Set([tt.parenR, tt.bracketR, tt.braceR])

// What could go on with the line before it in JavaScript, and could as well be the first thing in a line of `given`.
const EITHER = new Set([
  tt.parenL,
  tt.bracketL,
  tt.backQuote,
  tt.plusMin,
  tt.slash,
])

// What can't come after the name `given` in JavaScript, and can after the word. `(` is looked at more closely.
const AFTER_GIVEN = (type: any) =>
  type.startsExpr &&
  type !== tt.bracketL &&
  type !== tt.backQuote &&
  type !== tt.plusMin &&
  type !== tt.incDec

// What `given (a) …` comes to before its `{`, if it is a call. The braces of these two are their own.
const NO_QUESTION = new Set([
  tt.eof,
  tt.semi,
  tt.comma,
  tt._function,
  tt._class,
])

const NEW_LINE = /[\n\r\u2028\u2029]/

const EXAMPLES = "'Ada', 3, true, [3] or { name: 'Ada' }"

const isNull = (example: Node | null) =>
  example?.type === 'Literal' && example.value === null

/** An example that nothing can be seen in, and that doesn't say so with `!!`. */
const isEmpty = ({ example, meant }: Way) =>
  !!example &&
  !meant &&
  (example.type === 'Literal'
    ? isNull(example) || example.value === '' || example.value === 0
    : !(example.items ?? example.fields).length)

/** A node without the brackets around it. */
export const bare = (node: Node): Node =>
  node.type === 'ParenthesizedExpression' ? bare(node.expression) : node

/** The names that a pattern gives, each with its default. */
export const namesIn = (
  id: Node | null | undefined,
  other?: Node
): { name: string; other?: Node }[] => {
  switch (id?.type) {
    case 'Identifier':
      return [{ name: id.name, other }]
    case 'AssignmentPattern':
      return namesIn(id.left, id.right)
    case 'RestElement':
      return namesIn(id.argument)
    // `[(a)] = list`
    case 'ParenthesizedExpression':
      return namesIn(id.expression)
    case 'ObjectPattern':
      return id.properties.flatMap((one: Node) => namesIn(one.value ?? one))
    case 'ArrayPattern':
      return id.elements.flatMap((one: Node | null) => namesIn(one))
  }
  return []
}

/** Whether a default shows what it is, as an example does: `3`, `'Ada'`, `[{ a: 1 }]`, and not `now()`. */
export const showsItself = (node: Node): boolean => {
  const value = bare(node)
  switch (value.type) {
    case 'Literal':
      return ['string', 'number', 'boolean'].includes(typeof value.value)
    case 'UnaryExpression':
      return value.operator === '-' && showsItself(value.argument)
    case 'ArrayExpression':
      return value.elements.every((one: Node | null) => one && showsItself(one))
    case 'ObjectExpression':
      return value.properties.every(
        (one: Node) =>
          one.type === 'Property' &&
          (!one.computed || namesAreShown(value)) &&
          !one.shorthand &&
          showsItself(one.value)
      )
  }
  return false
}

const IN_QUOTES =
  "In brackets stands an example of a name, in quotes: `{ ['Ada']: 36 }` takes any names, with a number for each."
const ALL_OR_NONE =
  'Either every name in a record is an example, in brackets, or none is.'

/** `{ ['Ada']: 36 }` as a default: its names are examples too, as they are after a colon. */
export const namesAreShown = ({ properties }: Node): boolean =>
  properties.length > 0 &&
  properties.every(
    ({ computed, key }: Node) =>
      computed && key.type === 'Literal' && typeof key.value === 'string'
  )

/** `'small' | 'large'`, which JavaScript works out to 0. Of two numbers it may be meant. */
const isChoice = (node: Node): boolean => {
  const value = bare(node)
  return (
    value.type === 'BinaryExpression' &&
    value.operator === '|' &&
    [value.left, value.right].some(
      (one) =>
        isChoice(one) ||
        isNull(bare(one)) ||
        (showsItself(one) && typeof bare(one).value !== 'number')
    )
  )
}

/** A piece of the file on one line, without its comments. */
export const oneLine = (text: string) =>
  text
    .replace(
      /('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)|\/\/.*|\/\*[^]*?\*\/ ?/g,
      (_, string) => string ?? ''
    )
    .replace(/\s*[\n\r\u2028\u2029]\s*/g, ' ')
    .trim()

const ONE_DEFAULT =
  'A default is one value: `|` after it works on the bits of numbers, as in JavaScript. ' +
  'What may be one of several has an example, as in `name: 3 | null`.'

class Peeked extends Error {}

/** acorn doesn't describe the insides that it lets a plugin extend, hence `any`. */
export class Reader extends (Parser as any) {
  /** Names with a `?` that the text may declare, and those it turned out to. */
  hints = new Set<string>()
  declared = new Set<string>()
  /** The rules that examples and defaults are held to. */
  asked: Node[] = []

  private peeking = false
  private naming = false
  private atTop = false
  private inSpecifier = false
  private inParameters = false
  private inLoop = false
  private asyncArguments = false
  /** How many brackets are open, and how many were at the line of `given` being read. */
  private open = 0
  private lineOpen = -1
  private heritageOpen = -1
  /** Where a note stands in brackets that may yet turn out not to be parameters. */
  private loose = -1
  private arrowResult: Note | null = null
  private leftAtColon: unknown = null
  private doubt: { name: string; start: number } | null = null

  // --- Saying no -------------------------------------------------------------------------------------------------

  raise(at: number, message: string): never {
    if (this.peeking) throw new Peeked()
    return refuse(this.input, at, message)
  }

  /** A function has a name of its own: not that of a parameter or of another function, which JavaScript allows. */
  get treatFunctionsAsVar() {
    return false
  }

  raiseRecoverable(at: number, message: string): never {
    return this.raise(at, message)
  }

  unexpected(at: number = this.start): never {
    const { doubt } = this
    // Up to where it went well: what doesn't fit may be the line after.
    const until = Math.min(at, this.lastTokEnd)
    if (doubt && !NEW_LINE.test(this.input.slice(doubt.start, until)))
      this.raise(
        doubt.start,
        `There is no rule \`${doubt.name}?\` in this file: declare it or import it. ` +
          `If a choice is meant (a ? b : c), put a space before the \`?\`.`
      )
    const word =
      this.type === tt.eof
        ? 'The file ends'
        : `\`${this.input.slice(at, Math.max(this.end, at + 1))}\` can't be`
    this.raise(at, `${word} here.`)
  }

  checkUnreserved(name: Node) {
    if (name.name === 'eval')
      this.raise(
        name.start,
        'There is no `eval` in TJS. `Eval` from tosijs-vm runs a program that reaches only what you hand it: `npm install tosijs-vm`.'
      )
    super.checkUnreserved(name)
  }

  // --- Looking around ---------------------------------------------------------------------------------------------

  finishToken(type: any, value: unknown) {
    super.finishToken(type, value)
    if (OPENS.has(type)) this.open++
    else if (CLOSES.has(type)) this.open--
  }

  /**
   * acorn keeps a list of what it is inside of, to tell a division from a regular expression. At a colon it takes the
   * `function` it is in off that list, and a function with a result goes on after one.
   */
  updateContext(before: unknown) {
    if (this.type === tt.colon) {
      const inside = this.curContext()
      this.leftAtColon = inside.token === 'function' ? inside : null
    }
    super.updateContext(before)
  }

  private get onNewLine(): boolean {
    return NEW_LINE.test(this.input.slice(this.lastTokEnd, this.start))
  }

  /** A second reader of the same text, whose answer changes nothing here. */
  private peek<T>(at: number, look: (ahead: Reader) => T): T | false {
    const options = { ...this.options, onComment: null, onToken: null }
    const ahead = new (this.constructor as any)(options, this.input) as Reader
    ahead.peeking = true
    ahead.pos = ahead.lastTokEnd = at
    ahead.exprAllowed = false
    try {
      ahead.nextToken()
      return look(ahead)
    } catch (error) {
      if (error instanceof Peeked) return false
      throw error
    }
  }

  // --- Rules: a name that ends in `?` -----------------------------------------------------------------------------

  /** Takes the `?` that stands right after a name into the name. */
  private mark(name: Node): Node {
    if (this.type !== tt.question || this.start !== name.end) return name
    this.next()
    name.name += '?'
    name.end = this.lastTokEnd
    return name
  }

  private get atRule(): boolean {
    return this.type === tt.name && this.input[this.end] === '?'
  }

  parseFunction(node: Node, statement: number, ...more: unknown[]) {
    this.naming = true
    // acorn's sign for a declaration. Nothing is open yet but the file.
    this.atTop = (statement & 1) === 1 && this.scopeStack.length === 1
    super.parseFunction(node, statement, ...more)
    if (node.id?.name.endsWith('?') && (node.async || node.generator))
      this.raise(
        node.start,
        'A rule answers `true` or `false` at once, so it has no `async` and no `*`.'
      )
    return node
  }

  parseFunctionParams(node: Node) {
    this.naming = false
    super.parseFunctionParams(node)
  }

  parseIdent(anyWord?: boolean): Node {
    const { naming } = this
    this.naming = false
    const name = super.parseIdent(anyWord)
    if (!naming && !this.inSpecifier) return name
    this.mark(name)
    if (naming && name.name.endsWith('?')) {
      if (!this.atTop)
        this.raise(
          name.start,
          `A rule is declared at the top of a file, not inside something: \`function ${name.name}(…)\`.`
        )
      this.declared.add(name.name)
    }
    return name
  }

  parseImportSpecifier() {
    this.inSpecifier = true
    const node = super.parseImportSpecifier()
    this.inSpecifier = false
    if (node.local.name.endsWith('?')) this.declared.add(node.local.name)
    return node
  }

  parseExportSpecifier(exported: unknown) {
    this.inSpecifier = true
    const node = super.parseExportSpecifier(exported)
    this.inSpecifier = false
    return node
  }

  // --- Examples ---------------------------------------------------------------------------------------------------

  /** The colon is behind it, and is part of it. */
  parseNote(): Note {
    const node = this.startNodeAt(this.lastTokStart, this.lastTokStartLoc)
    node.ways = []
    do node.ways.push(this.parseWay())
    while (this.eat(tt.bitwiseOR))
    if (this.type === tt.logicalOR)
      this.raise(this.start, 'Between two examples comes one `|`.')
    // `3 | null` says something with its `null`.
    for (const way of node.ways as Way[])
      if (isEmpty(way) && !(isNull(way.example) && node.ways.length > 1)) {
        const text = this.input.slice(way.example!.start, way.example!.end)
        this.raise(
          way.start,
          `\`${text}\` is empty, so it shows nothing. Write one that does, such as ${EXAMPLES}, or \`${text}!!\` if empty is what it is about.`
        )
      }
    return this.finishNode(node, 'Note')
  }

  private parseWay(): Way {
    const node = this.startNode()
    node.example = this.atRule ? null : this.parseExample()
    node.meant = false
    node.rule = null
    if (node.example && this.type === tt.prefix && this.value === '!') {
      this.next()
      if (
        this.type !== tt.prefix ||
        this.value !== '!' ||
        this.start !== this.lastTokEnd
      )
        this.raise(
          this.lastTokStart,
          'An example that is meant to be empty has `!!` after it, and then a space.'
        )
      this.next()
      node.meant = true
    }
    node.rule = this.readRule()
    return this.finishNode(node, 'Way')
  }

  /** The rule after an example or a default, if there is one. */
  private readRule(): Node | null {
    if (this.atRule) {
      const rule = this.mark(super.parseIdent())
      this.asked.push(rule)
      return rule
    }
    if (this.type === tt.name && !this.onNewLine)
      this.raise(
        this.start,
        `A rule's name ends in \`?\`, as in \`3 whole?\`. \`${this.value}\` doesn't.`
      )
    return null
  }

  private parseExample(): Node {
    switch (this.type) {
      case tt.string:
      case tt._true:
      case tt._false:
      case tt._null:
        return super.parseExprAtom()
      case tt.num:
        if (typeof this.value === 'bigint') break
        return super.parseExprAtom()
      case tt.plusMin: {
        const node = this.startNode()
        if (this.value === '+') break
        this.next()
        if (this.type !== tt.num || typeof this.value === 'bigint') break
        node.value = -this.value
        this.next()
        node.raw = this.input.slice(node.start, this.lastTokEnd)
        return this.finishNode(node, 'Literal')
      }
      case tt.backQuote: {
        const node = this.startNode()
        const { quasis, end } = this.parseTemplate()
        if (quasis.length > 1)
          this.raise(
            node.start,
            'An example says what it is: no `${…}` goes in one.'
          )
        node.value = quasis[0].value.cooked
        node.raw = this.input.slice(node.start, end)
        return this.finishNode(node, 'Literal')
      }
      case tt.bracketL:
        return this.parseListExample()
      case tt.braceL:
        return this.parseRecordExample()
    }
    const what =
      this.type === tt.name
        ? `\`${this.value}\` is a name`
        : this.type === tt.eof
        ? 'The file ends here'
        : `\`${this.input.slice(this.start, this.end)}\` isn't one`
    this.raise(
      this.start,
      `After the colon comes an example, such as ${EXAMPLES}. ${what}.`
    )
  }

  private parseListExample(): Node {
    const node = this.startNode()
    this.next()
    node.items = []
    while (!this.eat(tt.bracketR)) {
      if (node.items.length) {
        this.expect(tt.comma)
        if (this.eat(tt.bracketR)) break
      }
      node.items.push(this.parseNote())
    }
    return this.finishNode(node, 'ListExample')
  }

  private parseRecordExample(): Node {
    const node = this.startNode()
    const names = new Set<string>()
    this.next()
    node.fields = []
    while (!this.eat(tt.braceR)) {
      if (node.fields.length) {
        this.expect(tt.comma)
        if (this.eat(tt.braceR)) break
      }
      const field = this.startNode()
      const isEach = this.eat(tt.bracketL)
      if (isEach && this.type !== tt.string) this.raise(this.start, IN_QUOTES)
      const key =
        this.type === tt.string ? super.parseExprAtom() : this.parseIdent(true)
      field.name = key.name ?? key.value
      if (isEach) this.expect(tt.bracketR)
      if (node.fields.length && isEach !== node.isEach)
        this.raise(field.start, ALL_OR_NONE)
      node.isEach = isEach
      if (this.type === tt.question)
        this.raise(
          key.start,
          `A field that may be left out has \`| null\` after its example, and no \`?\` after \`${field.name}\`.`
        )
      if (field.name === '__proto__')
        this.raise(key.start, "A record can't have a field named `__proto__`.")
      if (names.has(field.name))
        this.raise(key.start, `\`${field.name}\` is in this record already.`)
      names.add(field.name)
      if (this.type === tt.eq)
        this.raise(
          key.start,
          `Only a parameter has a default. A field that may be left out has \`| null\` after its example: \`${field.name}: 3 | null\`.`
        )
      if (!this.eat(tt.colon))
        this.raise(
          key.start,
          `\`${field.name}\` needs an example after it: \`${field.name}: 'Ada'\`.`
        )
      field.note = this.parseNote()
      node.fields.push(this.finishNode(field, 'Field'))
    }
    return this.finishNode(node, 'RecordExample')
  }

  // --- Where a note may stand -------------------------------------------------------------------------------------

  /** The example after a parameter, if it has one. */
  private noteParameter(parameter: Node) {
    if (this.type !== tt.colon) return
    this.next()
    parameter.note = this.parseNote()
    if (parameter.type === 'AssignmentPattern' || this.type === tt.eq)
      this.raise(
        parameter.start,
        'A parameter has an example (`name: 3`) or a default (`name = 3`), which is an example too, and not both. ' +
          'A rule may come after either: `name = 3 whole?`.'
      )
    parameter.end = this.lastTokEnd
  }

  /** The rule after a parameter's default, if it has one. */
  private ruleDefault(parameter: Node) {
    const { right, start } = parameter
    const rule = this.readRule()
    if (!rule) return
    if (!showsItself(right))
      this.raise(
        right.start,
        `\`${rule.name}\` is asked about values like the default, so the default has to be written out, as in \`name = 3 ${rule.name}\`.`
      )
    if (this.type === tt.bitwiseOR) this.raise(start, ONE_DEFAULT)
    parameter.rule = rule
    parameter.end = this.lastTokEnd
  }

  private oneDefault({ type, start, right }: Node) {
    if (type !== 'AssignmentPattern') return
    if (isChoice(right)) this.raise(start, ONE_DEFAULT)
    this.namesInDefault(right)
  }

  /** Of a name that is worked out nobody expects a check. One that is written there looks like an example. */
  private namesInDefault(node: Node | null) {
    const { elements, properties } = node ? bare(node) : ({} as Node)
    elements?.forEach((one: Node | null) => this.namesInDefault(one))
    if (!properties) return
    const isWritten = ({ computed, key }: Node) =>
      computed &&
      (typeof key.value === 'string' ||
        (key.type === 'TemplateLiteral' && !key.expressions.length))
    const written = properties.find(isWritten)
    if (written && !namesAreShown(bare(node!)))
      this.raise(
        written.start,
        properties.every(isWritten) ? IN_QUOTES : ALL_OR_NONE
      )
    for (const { value } of properties) if (value) this.namesInDefault(value)
  }

  parseBindingList(close: unknown, ...more: unknown[]) {
    const outer = this.inParameters
    this.inParameters = close === tt.parenR
    const list = super.parseBindingList(close, ...more)
    this.inParameters = outer
    return list
  }

  parseBindingListItem(parameter: Node) {
    if (this.inParameters) {
      if (this.type === tt.question)
        this.raise(
          parameter.start,
          'A parameter that may be left out has a default (`name = 3`), or `| null` after its example.'
        )
      if (parameter.type === 'AssignmentPattern') this.ruleDefault(parameter)
      this.oneDefault(parameter)
      this.noteParameter(parameter)
    }
    return parameter
  }

  parseFunctionBody(node: Node, isArrow: boolean, ...more: unknown[]) {
    if (!isArrow && this.type === tt.colon) {
      if (node.generator)
        this.raise(
          this.start,
          'A generator gives one thing after another, so it has no example of what it gives.'
        )
      const { leftAtColon } = this
      this.next()
      node.result = this.parseNote()
      // acorn took this brace for a value's, since it came after an example. It opens the body of the function.
      if (this.type === tt.braceL) {
        this.context.pop()
        if (leftAtColon) this.context.push(leftAtColon)
        this.context.push(tokContexts.b_stat)
      }
    }
    super.parseFunctionBody(node, isArrow, ...more)
  }

  parseVar(node: Node, isFor: boolean, kind: string, ...more: unknown[]) {
    if (kind === 'var')
      this.raise(
        node.start,
        'There is no `var` in TJS: write `const`, or `let` if it changes.'
      )
    const outer = this.inLoop
    this.inLoop = isFor
    super.parseVar(node, isFor, kind, ...more)
    this.inLoop = outer
    return node
  }

  parseVarId(declaration: Node, kind: string) {
    super.parseVarId(declaration, kind)
    const { name } = declaration.id
    if (name && this.type === tt.question && this.start === this.lastTokEnd)
      this.raise(
        declaration.start,
        `A rule is a function: \`function ${name}?(…) { … }\`.`
      )
    if (!this.eat(tt.colon)) return
    if (this.inLoop)
      this.raise(
        this.lastTokStart,
        'What a loop counts or goes through has no example.'
      )
    if (kind !== 'const')
      this.raise(
        declaration.start,
        'Only a `const` has an example, since a `let` can become something else.'
      )
    declaration.id.note = this.parseNote()
    declaration.id.end = this.lastTokEnd
  }

  // `(name: 'Ada') => …` looks like a value in brackets until the arrow.

  parseParenItem(item: Node) {
    if (this.type === tt.colon) {
      if (this.loose < 0) this.loose = this.start
      this.noteParameter(item)
    }
    return item
  }

  /** Of `(name = 3 whole?) => …` the default is an assignment until the arrow. */
  parseMaybeAssign(forInit?: unknown, errors?: unknown, after?: unknown): Node {
    const node = super.parseMaybeAssign(forInit, errors, after)
    if (after !== this.parseParenItem || node.operator !== '=') return node
    const { start } = this
    this.ruleDefault(node)
    if (node.rule && this.loose < 0) this.loose = start
    return node
  }

  private settle(isArrow: boolean, outer: number) {
    if (this.loose >= 0 && !isArrow)
      this.raise(
        this.loose,
        this.input[this.loose] === ':'
          ? 'An example after a colon belongs to a parameter, a result or a `const`.'
          : 'A rule stands after an example, or after the default of a parameter.'
      )
    this.loose = outer
  }

  parseParenAndDistinguishExpression(...all: unknown[]) {
    const { start, loose } = this
    this.loose = -1
    const node = super.parseParenAndDistinguishExpression(...all)
    this.settle(
      node.type === 'ArrowFunctionExpression' && node.start === start,
      loose
    )
    return node
  }

  /** In `a ? (b) : c` what comes after the colon is no result, and no arrow comes after it. */
  private readArrowResult() {
    if (this.type !== tt.colon) return
    const isResult = this.peek(this.end, (ahead) => {
      ahead.parseNote()
      return ahead.type === tt.arrow
    })
    if (!isResult) return
    this.next()
    this.arrowResult = this.parseNote()
  }

  shouldParseArrow(list: unknown) {
    this.readArrowResult()
    return super.shouldParseArrow(list)
  }

  shouldParseAsyncArrow() {
    this.readArrowResult()
    return super.shouldParseAsyncArrow()
  }

  parseArrowExpression(node: Node, ...more: unknown[]) {
    if (this.arrowResult) node.result = this.arrowResult
    this.arrowResult = null
    super.parseArrowExpression(node, ...more)
    node.params.forEach((one: Node) => this.oneDefault(one))
    return node
  }

  /** acorn's, except that in `async (…)` each may have an example. */
  parseExprList(
    close: unknown,
    mayTrail: boolean,
    mayBeEmpty: boolean,
    errors: any
  ) {
    if (!this.asyncArguments)
      return super.parseExprList(close, mayTrail, mayBeEmpty, errors)
    this.asyncArguments = false
    const list: Node[] = []
    while (!this.eat(close)) {
      if (list.length) {
        this.expect(tt.comma)
        if (mayTrail && this.afterTrailingComma(close)) break
      }
      if (this.type === tt.ellipsis) {
        list.push(this.parseParenItem(this.parseSpread(errors)))
        if (errors && this.type === tt.comma && errors.trailingComma < 0)
          errors.trailingComma = this.start
      } else
        list.push(this.parseMaybeAssign(false, errors, this.parseParenItem))
    }
    return list
  }

  // --- given ------------------------------------------------------------------------------------------------------

  parseClassSuper(node: Node) {
    const outer = this.heritageOpen
    this.heritageOpen = this.open
    super.parseClassSuper(node)
    this.heritageOpen = outer
  }

  /** `given` is a word of TJS where JavaScript couldn't go on after a name, and a name everywhere else. */
  private get atGiven(): boolean {
    if (this.type !== tt.name || this.value !== 'given' || this.containsEsc)
      return false
    // `class A extends given {` is JavaScript.
    if (this.open === this.heritageOpen) return false
    return this.peek(this.end, (ahead) => {
      if (ahead.onNewLine || !AFTER_GIVEN(ahead.type)) return false
      if (ahead.type === tt.name) return ahead.value !== 'of'
      if (ahead.type !== tt.parenL) return true
      // `given(a)` is a call, unless a `{` comes on its line where JavaScript couldn't have one: after a value.
      for (;;) {
        while (ahead.open > 0 && ahead.type !== tt.eof) ahead.next()
        const before = ahead.type
        ahead.next()
        if (ahead.onNewLine || ahead.open < 0 || NO_QUESTION.has(ahead.type))
          return false
        if (ahead.type === tt.braceL && !before.beforeExpr) return true
      }
    })
  }

  parseExprAtom(errors: unknown, forInit: unknown, forNew: unknown) {
    if (this.type === tt.name) {
      if (!forNew && this.atGiven) return this.parseGiven()
      if (this.atRule) {
        const name = this.value
        if (this.hints.has(`${name}?`)) return this.mark(super.parseIdent())
        this.doubt = { name, start: this.start }
      }
    }
    return super.parseExprAtom(errors, forInit, forNew)
  }

  private parseGiven(): Node {
    const node = this.startNode()
    const outer = this.lineOpen
    this.next()
    node.about = this.type === tt.braceL ? null : this.parseMaybeAssign()
    if (this.type !== tt.braceL)
      this.raise(this.start, '`given` has its lines in `{ }`.')
    this.overrideContext(tokContexts.b_expr)
    this.lineOpen = this.open
    this.next()
    node.lines = []
    node.otherwise = null
    while (this.type !== tt.braceR) {
      if (node.otherwise)
        this.raise(this.start, '`else` is the last line of a `given`.')
      if (this.eat(tt._else)) {
        node.otherwise = this.parseAnswer()
        continue
      }
      const line = this.startNode()
      line.values = []
      do line.values.push(this.parseMaybeConditional())
      while (this.eat(tt.comma))
      line.answer = this.parseAnswer()
      node.lines.push(this.finishNode(line, 'GivenLine'))
    }
    if (!node.otherwise)
      this.raise(
        node.start,
        'A `given` ends with `else: …`, so that there is always an answer.'
      )
    this.lineOpen = outer
    this.next()
    return this.finishNode(node, 'Given')
  }

  private parseAnswer(): Node {
    if (!this.eat(tt.colon))
      this.raise(
        this.start,
        'In a line of `given`, `:` comes before the answer.'
      )
    const answer = this.parseMaybeAssign()
    if (this.type === tt.comma || this.type === tt.semi)
      this.raise(
        this.start,
        `A line of \`given\` ends where the line does, without a \`${
          this.input[this.start]
        }\`.`
      )
    if (this.type !== tt.braceR && !this.onNewLine)
      this.raise(this.start, 'Each answer of a `given` has a line of its own.')
    return answer
  }

  /** In a `given`, what could start a line starts one: `-1: 'less'` isn't taken from the line above it. */
  private get startsLine(): boolean {
    return (
      EITHER.has(this.type) &&
      this.open - (OPENS.has(this.type) ? 1 : 0) === this.lineOpen &&
      this.onNewLine
    )
  }

  parseExprOp(left: Node, ...more: unknown[]): Node {
    return this.startsLine ? left : super.parseExprOp(left, ...more)
  }

  parseSubscript(
    base: Node,
    start: unknown,
    startLoc: unknown,
    noCalls: unknown,
    maybeAsync: boolean,
    ...more: unknown[]
  ): Node {
    if (this.startsLine) return base
    const go = () =>
      super.parseSubscript(base, start, startLoc, noCalls, maybeAsync, ...more)
    if (!maybeAsync || this.type !== tt.parenL) return go()
    const { loose } = this
    this.loose = -1
    this.asyncArguments = true
    const node = go()
    this.settle(node.type === 'ArrowFunctionExpression', loose)
    return node
  }
}

// `function whole?`, and `whole?` in the braces of an import. It may find one in a comment, so it is only a hint. It
// begins where a word does: a long word without a `?` was read again from each of its letters.
const LATER = '[\\p{ID_Continue}$\\u200c\\u200d]'
const NAME = `[\\p{ID_Start}$_]${LATER}*\\?`
// Each piece can be read in one way only: where `//` may end anywhere, a line of 80 slashes can be read in more ways than
// anyone can try.
const NOTHING =
  '(?:\\s|\\*|//.*(?:[\\n\\r\\u2028\\u2029]|$)|/\\*(?:[^*]|\\*(?!/))*\\*/)*'
const MAY_BE_RULE = new RegExp(
  `\\bfunction\\b${NOTHING}(${NAME})|(?<!${LATER})(${NAME})(?=\\s*(?:,|\\}|as\\b))`,
  'gu'
)

const same = (a: Set<string>, b: Set<string>) =>
  a.size === b.size && [...a].every((one) => b.has(one))

/** The tree of a TJS module, or `Refused`. */
export function read(source: string): Node {
  const { tree, unknown } = readPart(source)
  if (unknown)
    refuse(
      source,
      unknown.start,
      `There is no rule \`${unknown.name}\` in this file: declare it or import it.`
    )
  return tree
}

/**
 * The tree of something that may be a part of a module, and the first rule in it that it doesn't have itself.
 *
 * In `ok?(1)` the `?` belongs to the name if `ok?` is a rule of this file, which may be declared further down. So
 * the text is read with a guess at its rules, and once more with the ones it declared if the guess was wrong.
 */
export function readPart(
  source: string,
  Kind: typeof Reader = Reader
): { tree: Node; unknown?: Node } {
  const attempt = (hints: Set<string>) => {
    const reader = new (Kind as any)(SETTINGS, source) as Reader
    reader.hints = hints
    try {
      const tree: Node = reader.parse()
      const { declared, asked } = reader
      return {
        tree,
        declared,
        unknown: asked.find((one) => !declared.has(one.name)),
      }
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      return { error, declared: reader.declared }
    }
  }
  const hints = new Set(
    Array.from(source.matchAll(MAY_BE_RULE), (found) => found[1] ?? found[2])
  )
  const first = attempt(hints)
  const last = same(hints, first.declared) ? first : attempt(first.declared)
  if (last.tree) return last
  throw first.error ?? last.error
}
