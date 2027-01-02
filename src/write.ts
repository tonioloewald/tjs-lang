/**
 * Writes the JavaScript of a TJS module.
 *
 * What comes out is the author's own text, with the few places changed that JavaScript reads otherwise, so it can be
 * read, and every line has the number it had. What the compiler adds stands on the first line.
 */
import { parse } from 'acorn'
import {
  bare,
  oneLine,
  read,
  Refused,
  refuse,
  namesAreShown,
  showsItself,
  type Node,
  type Note,
  type Way,
} from './read'
import { never } from './never'
import { outside } from './outside'
import { reach } from './reach'

export interface Options {
  /** Where the JavaScript imports `run.ts` from. */
  run?: string
  /** What a `.tjs` file beside this one is imported as: `.js`, where they are all written to files. */
  extension?: string
  /** Whether the module leaves its first lines where whoever checks it can call them: see `Call`. */
  calls?: boolean
}

/**
 * What a file says that can be tried: that a function's first line gives what it shows, or that an example keeps its
 * rule. The module made with `calls` has them in `globalThis[CALLS]`, in the same order: `null` for one that nobody can
 * try, and for the others a function `example` that takes `Either`, `Ruled` and `Each`, with either a function `go` that takes the
 * module and makes the call, or a function `value` that gives what the example shows. `waits` says that the function is
 * `async`.
 */
export interface Call {
  /** Where in the file it says so. */
  at: number
  /** `seats(3, 12.5)`, or `3 whole?`. */
  text: string
  /** Why nobody can try it. */
  why?: string
  /** A first line, a rule that has to accept its own example, or an example that has to keep its rule. */
  kind: 'line' | 'rule' | 'example'
}
export const CALLS = 'tjs.calls'

/** A function that the file can name: what messages call it, and the code that gets it. */
interface Reached {
  name: string
  /** What gets the function: `api.save`. */
  code?: string
  /** Whether getting it is calling it. */
  isGetter?: boolean
  /** Why it can't be got. */
  why?: string
}

/** The functions of `run.ts` that compiled code may call. */
type Helper =
  | 'Check'
  | 'Each'
  | 'Either'
  | 'Equals'
  | 'Fits'
  | 'Gives'
  | 'Name'
  | 'Ruled'
  | 'TypeOf'

/** Whether a rule is asked about anything in it. */
const hasRule = (note: Note): boolean =>
  note.ways.some(
    ({ example, rule }) =>
      rule ||
      example?.items?.some(hasRule) ||
      example?.fields?.some((field: Node) => hasRule(field.note))
  )

const FUNCTIONS = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
])

const isNode = (value: any): value is Node =>
  !!value && typeof value === 'object' && typeof value.type === 'string'

/** A node's own nodes, in the order of the text, and whether each is a statement in a row of them. */
function children(node: Node): { child: Node; inRow: boolean }[] {
  const found = new Map<number, { child: Node; inRow: boolean }>()
  for (const [key, value] of Object.entries(node)) {
    const inRow = key === 'body' || key === 'consequent'
    if (Array.isArray(value)) {
      for (const child of value)
        if (isNode(child)) found.set(child.start, { child, inRow })
    }
    // In `{ a = 1 }` the name and the default start at one place, and the default holds both.
    else if (isNode(value)) {
      const other = found.get(value.start)
      if (!other || other.child.end <= value.end)
        found.set(value.start, { child: value, inRow: false })
    }
  }
  return [...found.values()].sort((a, b) => a.child.start - b.child.start)
}

/** The name of a parameter that is one, and not `{ a, b }`. */
const nameIn = (parameter: Node): string | undefined =>
  parameter.type === 'RestElement'
    ? nameIn(parameter.argument)
    : parameter.type === 'AssignmentPattern'
    ? nameIn(parameter.left)
    : parameter.name

/** Whether JavaScript gives it the name of what it is assigned to, if it has none. */
const takesName = (node: Node) =>
  /^(Arrow)?Function|^Class/.test(bare(node).type)

const IDENTIFIER = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u
const BEGINS_ONE = /^[\p{ID_Start}$_]/u
/** What can't be in a made name: what is in no name, and two dots of Japanese, which are in one only since Node 20. */
const IN_NO_NAME = /[^\p{ID_Continue}$]|[\u30fb\uff65]/gu
const isOfWord = (sign = ' ') => /[\w$]/.test(sign)

const quoted = (text: string) =>
  /['\\\n\r]/.test(text) ? JSON.stringify(text) : `'${text}'`
const newLines = (text: string) => text.replace(/[^\n]/g, '')

class Writer {
  private helpers = new Map<Helper, string>()
  private names = new Map<string, string>()
  /** How many of the names that begin like this are taken. */
  private taken = new Map<string, number>()
  /** Each word in the file, in its text and its comments too. */
  private words: Set<string>
  /**
   * What stands on the first line, after the import. Each is a `var`: where files import each other in a ring, a
   * function may be called before this line has run, and then doesn't check.
   */
  private first: string[] = []
  private last: string[] = []
  private reached = new Map<Node, Reached>()
  /** Which functions check what they are given. */
  private others: ReturnType<typeof reach>
  readonly calls: Call[] = []
  /** The names of `.tjs` files that are imported by another name. */
  private fromHere = new Set<Node>()
  private tries: string[] = []
  /** What the module is called there. */
  private its = ''
  /**
   * For each function around the place being written, the names it needs for itself. `null` where there is no body to
   * declare one in: a parameter's default, a field of a class.
   */
  private own: (string[] | null)[] = [[]]
  /** Around what the function being written gives back, where a rule is asked about it. */
  private giving: ((text: string) => string) | undefined

  constructor(
    private source: string,
    private tree: Node,
    private options: Options
  ) {
    this.others = reach(tree)
    this.words = new Set(source.match(/[\p{ID_Continue}$]+/gu))
    // `it\u0024` is `it$`.
    const spelled = (node: Node) => {
      if (node.name) this.words.add(node.name)
      for (const { child } of children(node)) spelled(child)
    }
    if (source.includes('\\u')) spelled(tree)
  }

  module(): string {
    this.its = this.fresh('its')
    this.findFunctions()
    const { source, tree } = this
    const body = this.write(tree)
    if (this.options.calls) {
      this.tryRules(tree)
      const tries = this.tries.map((one) => `\n  ${one},`).join('')
      this.last.push(`globalThis[Symbol.for('${CALLS}')] = [${tries}\n]`)
    }
    const [module_] = this.own
    if (module_!.length) this.first.unshift(`let ${module_!.join(', ')};`)
    const imports = [...this.helpers].map(([name, as]) => `${name} as ${as}`)
    if (imports.length)
      this.first.unshift(
        `import { ${imports.join(', ')} } from ${JSON.stringify(
          this.options.run ?? 'tjs-lang'
        )};`
      )
    // After `'use client'`, which has to come first, or `#!/usr/bin/env node`, which has a line of its own.
    const directives = tree.body.filter((one: Node) => one.directive)
    const at = directives.length
      ? directives.at(-1).end
      : source.startsWith('#!')
      ? source.indexOf('\n') + 1 || source.length
      : 0
    // Nothing before this place is changed: it is a directive or a comment.
    const added = this.first.length ? `${this.first.join(' ')} ` : ''
    const end = this.last.length ? `\n${this.last.join('\n')}\n` : ''
    const apart = directives.length && added ? '; ' : ''
    return body.slice(0, at) + apart + added + body.slice(at) + end
  }

  // --- Names ------------------------------------------------------------------------------------------------------

  /** A name that is nowhere in the file. */
  private fresh(name: string): string {
    // What is made for `{ 404: (a: 3) => … }` is called after it, and no name begins with a digit.
    const word = name.replace(IN_NO_NAME, '')
    const first = `${BEGINS_ONE.test(word) ? '' : 'it'}${word}$`
    for (;;) {
      const n = (this.taken.get(first) ?? 0) + 1
      this.taken.set(first, n)
      const found = n > 1 ? `${first}${n}` : first
      if (!this.words.has(found)) return found
    }
  }

  private helper(name: Helper): string {
    if (!this.helpers.has(name)) this.helpers.set(name, this.fresh(name))
    return this.helpers.get(name)!
  }

  /** What JavaScript calls a rule inside the file: `whole?` is `whole$`. */
  private ruleName(name: string): string {
    if (!this.names.has(name))
      this.names.set(name, this.fresh(name.slice(0, -1)))
    return this.names.get(name)!
  }

  private nameOf = (name: string) =>
    name.endsWith('?') ? this.ruleName(name) : name

  // --- Which functions can be called by a name --------------------------------------------------------------------

  private findFunctions() {
    const all: { value: Node; name: string }[] = []
    for (const one of this.tree.body as Node[]) {
      const declared =
        one.type === 'ExportNamedDeclaration' ? one.declaration : one
      if (one.type === 'ExportDefaultDeclaration') {
        const value = bare(one.declaration)
        all.push({ value, name: value.id?.name ?? '' })
      } else if (declared?.type === 'VariableDeclaration') {
        for (const { id, init } of declared.declarations)
          if (init && id.name) all.push({ value: init, name: id.name })
      } else if (declared?.id)
        all.push({ value: declared, name: declared.id.name })
    }
    for (const { value, name } of all)
      this.findIn(value, {
        name,
        code: name ? this.nameOf(name) : `${this.its}.default`,
      })
  }

  /** A function, and the ones in a class or a record. */
  private findIn(value: Node, its: Reached) {
    const node = bare(value)
    const { name, code } = its
    const member = (
      { key, kind, computed }: Node,
      name: string,
      code?: string
    ): Reached => {
      const called = computed ? 'it' : String(key.name ?? key.value)
      const dot = IDENTIFIER.test(called)
      return {
        ...its,
        name: (name && `${name}.`) + called,
        isGetter: kind === 'get',
        code:
          computed || !code
            ? undefined
            : code + (dot ? `.${called}` : `[${JSON.stringify(called)}]`),
      }
    }
    if (FUNCTIONS.has(node.type))
      this.reached.set(node, { ...its, name: name || 'it' })
    else if (/^Class/.test(node.type)) {
      const members: Node[] = node.body.body.filter((one: Node) => one.value)
      const made = members.find((one) => one.kind === 'constructor')
      const passed = made ? this.passedTo(made.value.params) : []
      const one = passed && code && `new ${code}(${passed.join(', ')})`
      for (const each of members)
        this.findIn(
          each.value,
          each === made
            ? { ...its, name: `new ${name || 'it'}` }
            : each.key.type === 'PrivateIdentifier'
            ? {
                name: `#${each.key.name}`,
                why: 'it is private',
              }
            : each.static
            ? member(each, name, code)
            : member(each, '', one)
        )
    } else if (node.type === 'ObjectExpression') {
      for (const one of node.properties)
        if (one.value) this.findIn(one.value, member(one, name, code))
    }
    // `export const save = later((text: 'Ada') => …)`: what `later` gives back hands on what it is given.
    else if (node.type === 'CallExpression')
      for (const one of node.arguments)
        if (FUNCTIONS.has(bare(one).type))
          this.findIn(one, {
            ...its,
            code: undefined,
            why: `it is handed to \`${oneLine(this.text(node.callee))}\``,
          })
  }

  // --- Writing ----------------------------------------------------------------------------------------------------

  private text = (node: Node) => this.source.slice(node.start, node.end)

  /** The lines of a text that leaves out the rule after a default. */
  private lines = ({ right, end }: Node) =>
    newLines(this.source.slice(right.end, end))

  /** What is written for a node, with a space where it would touch a word that the node didn't: `return(a) == b`. */
  private apart({ start, end }: Node, made: string): string {
    const { source } = this
    const before = isOfWord(source[start - 1])
    // `b${` is a text with a sign after it.
    const after = isOfWord(source[end]) && !isOfWord(source[end - 1])
    return (
      (before && isOfWord(made[0]) ? ' ' : '') +
      made +
      (after && isOfWord(made.at(-1)) ? ' ' : '')
    )
  }

  /** A node as it is in the text, but for what is different inside it. */
  private asIs(node: Node, from = node.start, to = node.end): string {
    let [text, at] = ['', from]
    for (const { child, inRow } of children(node)) {
      if (child.start < at || child.end > to) continue
      text += this.source.slice(at, child.start)
      text += this.apart(child, this.write(child, inRow))
      at = child.end
    }
    return text + this.source.slice(at, to)
  }

  private write(node: Node, inRow = false): string {
    if (FUNCTIONS.has(node.type)) return this.writeFunction(node)
    switch (node.type) {
      case 'Note':
        return newLines(this.text(node))
      case 'Identifier':
        return this.nameOf(node.name) + (node.note ? this.write(node.note) : '')
      case 'AssignmentPattern':
        return node.rule
          ? this.asIs(node, node.start, node.right.end) + this.lines(node)
          : this.asIs(node)
      case 'Given':
        return this.writeGiven(node)
      case 'BinaryExpression':
        return this.writeBinary(node)
      case 'UnaryExpression':
        return node.operator === 'typeof'
          ? this.writeTypeof(node)
          : this.asIs(node)
      case 'ObjectExpression':
        // `{}` is filled by names, and has to have none at first. One with names in it stays as it is: on Node it
        // would take 50 times as long to make.
        return node.properties.length
          ? this.asIs(node)
          : `{ __proto__: null ${this.source.slice(node.start + 1, node.end)}`
      case 'VariableDeclarator':
        return this.writeDeclarator(node)
      case 'ReturnStatement': {
        if (!this.giving) return this.asIs(node)
        const { argument, end } = node
        return argument
          ? this.source.slice(node.start, argument.start) +
              this.apart(argument, this.giving(this.alone(argument))) +
              this.source.slice(argument.end, end)
          : `return ${this.giving('undefined')};`
      }
      case 'PropertyDefinition':
        return this.within(null, () => this.asIs(node))
      case 'StaticBlock': {
        const names: string[] = []
        const text = this.within(names, () => this.asIs(node))
        return names.length
          ? text.replace('{', `{ let ${names.join(', ')};`)
          : text
      }
      case 'ExpressionStatement': {
        const text = this.asIs(node)
        // `given` may come out as `(…)`, which would be taken for a call of what is on the line above.
        const joins =
          /^[([`+\-/]/.test(text) && text[0] !== this.source[node.start]
        return inRow && joins ? `;${text}` : text
      }
      case 'Literal':
        return this.fromHere.has(node)
          ? this.text(node).replace(/\.tjs(?=.$)/, this.options.extension!)
          : this.text(node)
      case 'ImportDeclaration':
      case 'ImportExpression':
      case 'ExportAllDeclaration':
        this.noteFrom(node)
        return this.asIs(node)
      case 'ImportSpecifier':
      case 'ExportSpecifier':
        return this.writeSpecifier(node)
      case 'ExportNamedDeclaration':
        return this.writeExport(node)
    }
    return this.asIs(node)
  }

  /** A value as one argument of a call: `a, b` would be two. */
  private alone = (node: Node) =>
    node.type === 'SequenceExpression'
      ? `(${this.write(node)})`
      : this.write(node)

  private within<T>(names: string[] | null, go: () => T): T {
    this.own.push(names)
    const result = go()
    this.own.pop()
    return result
  }

  /**
   * The text between two places with its signs changed: each of `changes` is a sign that is there, in their order, and
   * what it becomes. What is in a comment stays.
   */
  private between(
    from: number,
    to: number,
    changes: [string, string][]
  ): string {
    let [text, at] = ['', from]
    for (const [sign, becomes] of changes) {
      const gap = /(?:\s|\/\/.*|\/\*[^]*?\*\/)*/y
      gap.lastIndex = at
      text += gap.exec(this.source)![0] + becomes
      at = gap.lastIndex
      if (!this.source.startsWith(sign, at))
        throw new Error(`expected ${sign} at ${at}: a mistake in the compiler`)
      at += sign.length
    }
    return text + this.source.slice(at, to)
  }

  // --- == and typeof ----------------------------------------------------------------------------------------------

  private writeBinary(node: Node): string {
    const { left, right, operator } = node
    if (!/^[=!]==?$/.test(operator)) return this.asIs(node)
    // `typeof x == 'number'` compares two texts, and only for 'object' and 'null' is it another one in TJS.
    if (left.operator === 'typeof' && typeof right.value === 'string')
      return ['object', 'null'].includes(right.value)
        ? this.asIs(node)
        : this.asIs(left) + this.source.slice(left.end, node.end)
    if (operator.length === 3) return this.asIs(node)
    const [a, b] = [this.write(left), this.write(right)]
    const gap = this.between(left.end, right.start, [[operator, '']])
    const not = operator === '!=' ? '!' : ''
    return `${not}${this.helper('Equals')}(${a},${gap.replace(
      /^ (?= )/,
      ''
    )}${b})`
  }

  private writeTypeof(node: Node): string {
    const { argument } = node
    // A name that was never declared has a `typeof` too, and can't be handed to a function.
    if (bare(argument).type === 'Identifier') {
      const name = this.write(bare(argument))
      return `(typeof ${name} === 'object' && ${name} === null ? 'null' : typeof ${name})`
    }
    return `${this.helper('TypeOf')}(${this.write(argument)})`
  }

  // --- given ------------------------------------------------------------------------------------------------------

  private writeGiven(node: Node): string {
    const { about, lines, otherwise } = node
    const values: Node[] = lines.flatMap((line: Node) => line.values)
    // It is worked out once. A name needs no working out, if nothing is called in between that could change it.
    const again =
      about &&
      values.length > 1 &&
      !(
        bare(about).type === 'Identifier' &&
        values.every(({ type }) => type === 'Literal' || type === 'Identifier')
      )
    const name = again ? this.fresh('given') : ''
    const names = this.own.at(-1)!
    if (again) names?.push(name)
    const asked = about ? this.write(about) : ''

    const opens: [string, string] = ['{', '']
    let at = about ? about.end : node.start + 'given'.length
    let text = ''
    for (const line of lines as Node[]) {
      text += this.between(
        at,
        line.start,
        at === line.start ? [] : text ? [] : [opens]
      )
      text += line.values
        .map((value: Node, n: number) => {
          const next = line.values[n + 1]
          const test = about
            ? `${this.helper('Equals')}(${again ? name : asked}, ${this.write(
                value
              )})`
            : this.writeTest(value, line.values.length > 1)
          return (
            test +
            (next ? this.between(value.end, next.start, [[',', ' ||']]) : '')
          )
        })
        .join('')
      text +=
        this.between(line.values.at(-1).end, line.answer.start, [[':', ' ?']]) +
        this.write(line.answer) +
        ' :'
      at = line.end
    }
    const last: [string, string][] = [
      ['else', ''],
      [':', ''],
    ]
    text += this.between(
      at,
      otherwise.start,
      lines.length ? last : [opens, ...last]
    )
    text += this.write(otherwise)
    text += this.between(otherwise.end, node.end, [['}', '']])
    if (!about || (!again && values.length)) return `(${text})`
    if (!again) return `(${asked}, ${text})`
    return names
      ? `(${name} = ${asked}, ${text})`
      : `((${name}) => (${text}))(${asked})`
  }

  private writeTest(value: Node, isOneOfSome: boolean): string {
    const text = this.write(value)
    return value.type === 'ConditionalExpression' ||
      (isOneOfSome && value.type === 'LogicalExpression')
      ? `(${text})`
      : text
  }

  // --- Examples ---------------------------------------------------------------------------------------------------

  /** A note as `run.ts` takes it. */
  private example(note: Note): string {
    const ways = note.ways.map((way) => this.way(way))
    return ways.length > 1
      ? `${this.helper('Either')}(${ways.join(', ')})`
      : ways[0]
  }

  private way({ example, rule }: Way): string {
    const name = rule && this.ruleName(rule.name)
    if (!example) return name!
    const plain = this.exampleText(example, (note) => this.example(note))
    const text = example.isEach ? `${this.helper('Each')}(${plain})` : plain
    return name ? `${this.helper('Ruled')}(${text}, ${name})` : text
  }

  private exampleText(example: Node, each: (note: Note) => string): string {
    if (example.type === 'ListExample')
      return `[${example.items.map(each).join(', ')}]`
    if (example.type === 'RecordExample')
      return example.fields.length
        ? `{ ${example.fields
            .map(({ name, note }: Node) => {
              const key = IDENTIFIER.test(name) ? name : JSON.stringify(name)
              return `${key}: ${each(note)}`
            })
            .join(', ')} }`
        : '{}'
    return typeof example.value === 'string' && /^`|\n/.test(example.raw)
      ? JSON.stringify(example.value)
      : example.raw
  }

  /** What a call would pass for a note: the first of its ways. Nothing, where a rule stands alone. */
  private passed(note: Note): string | undefined {
    const { example } = note.ways[0]
    if (!example) return
    let whole = true
    const text = this.exampleText(example, (inner) => {
      const found = this.passed(inner)
      if (!found) whole = false
      return found ?? ''
    })
    return whole ? text : undefined
  }

  /** What the file's own examples would pass to a function, or nothing if one is missing. */
  private passedTo(params: Node[]): string[] | undefined {
    const passed = params.map(({ type, note, right }: Node) => {
      if (type === 'AssignmentPattern')
        return this.default(right) ?? 'undefined'
      const text = note && this.passed(note)
      // `...names: ['Ada']` is a list, and is given one by one.
      return type === 'RestElement' ? text?.slice(1, -1) : text
    })
    // What may be left out is left out.
    while (params[passed.length - 1]?.type === 'AssignmentPattern') passed.pop()
    return passed.every((one) => typeof one === 'string')
      ? (passed as string[])
      : undefined
  }

  /** An example where a check needs it: a plain one in its place, and any other made once, on the first line. */
  private placed(text: string, name: string): string {
    if (!/[[{(]/.test(text)) return text
    const as = this.fresh(name)
    this.first.push(`var ${as} = ${text};`)
    return as
  }

  /** A default that shows what it is, as an example does, or nothing. */
  private default(node: Node): string | undefined {
    return showsItself(node) ? oneLine(this.text(bare(node))) : undefined
  }

  /** That default as an example, where a name in brackets is one too. */
  private shownBy(node: Node): string {
    const value = bare(node)
    if (value.type === 'ArrayExpression')
      return `[${value.elements
        .map((one: Node) => this.shownBy(one))
        .join(', ')}]`
    if (value.type !== 'ObjectExpression' || !value.properties.length)
      return oneLine(this.text(value))
    const text = `{ ${value.properties
      .map(
        ({ start, key, computed, value }: Node) =>
          `${oneLine(
            computed ? `[${key.raw}]` : this.source.slice(start, key.end)
          )}: ${this.shownBy(value)}`
      )
      .join(', ')} }`
    return namesAreShown(value) ? `${this.helper('Each')}(${text})` : text
  }

  /** The same as an example, with the rule that it has to keep. */
  private defaultExample({ right, rule }: Node): string | undefined {
    const text = showsItself(right) ? this.shownBy(right) : undefined
    return rule
      ? `${this.helper('Ruled')}(${text}, ${this.ruleName(rule.name)})`
      : text
  }

  // --- Functions --------------------------------------------------------------------------------------------------

  private writeFunction(node: Node): string {
    const { params, body, result, id } = node
    const isRule = !!id?.name.endsWith('?')
    const its = this.reached.get(node)
    const name = this.others.found.has(node)
      ? its?.name ?? id?.name ?? this.others.called.get(node) ?? 'it'
      : undefined
    if (result || isRule) this.tryCall(node, its)
    const about = name && !isRule ? this.aboutCall(node, name) : undefined
    // A first line that shows an answer was held to it when this was compiled. Where a rule says which answers will
    // do, nobody knows the next one.
    const giving =
      about && result && hasRule(result)
        ? (text: string) =>
            `${this.helper(
              node.async ? 'Gives' : 'Check'
            )}(${given}, ${text}, ${quoted(`what ${name} gives`)}, ${about(
              false
            )})`
        : undefined
    const given = giving && this.placed(this.example(result), `${name}_gives`)

    const exampleOf = (parameter: Node) => {
      if (!name && !isRule) return
      if (parameter.note) return this.example(parameter.note)
      if (parameter.type === 'AssignmentPattern')
        return this.defaultExample(parameter)
    }
    /** Asks whether a parameter, whose value has the name `as`, is what its example shows. */
    const check = (parameter: Node, as: string, unlessMissing = false) => {
      const example = exampleOf(parameter)
      if (!example) return ''
      const called = nameIn(parameter)
      const placed = this.placed(
        example,
        `${id?.name ?? name}_${called ?? 'given'}`
      )
      if (isRule)
        return `if (${
          unlessMissing ? `${as} !== undefined && ` : ''
        }!${this.helper('Fits')}(${placed}, ${as})) return false`
      const place = quoted(called ?? `what ${name} is given`)
      return `${unlessMissing ? `${as} === undefined || ` : ''}${this.helper(
        'Check'
      )}(${placed}, ${as}, ${place}, ${about!()})`
    }

    // `{ a, b }` takes its value apart, and `b = a.size` works something out, before the body could check anything. So
    // the first such one that comes with or after an example moves into the body, with everything after it.
    const works = (one: Node) =>
      !nameIn(one) ||
      (one.type === 'AssignmentPattern' && !showsItself(one.right))
    const found = params.findIndex(
      (one: Node, n: number) =>
        works(one) && params.slice(0, n + 1).some(exampleOf)
    )
    // A default may read what comes after it once it is called, so each that works something out goes with it.
    const late = found < 0 ? params.length : params.findIndex(works)

    const names: string[] = []
    const first: string[] = []
    let [text, at] = ['', node.start]
    if (id) {
      text += this.source.slice(at, id.start) + this.write(id)
      at = id.end
    }
    for (const parameter of params.slice(0, late)) {
      text +=
        this.source.slice(at, parameter.start) +
        this.within(null, () => this.write(parameter))
      at = parameter.end
      const called = nameIn(parameter)
      const asked = called && check(parameter, called)
      if (asked) first.push(asked)
    }

    let moved = ''
    if (found < 0) {
      // No new line may come between `)` and `=>`, so those of a result go after the arrow.
      let lines = ''
      if (result) {
        text += this.source.slice(at, result.start)
        lines = newLines(this.text(result))
        at = result.end
      }
      text += this.source.slice(at, body.start) + lines
    } else {
      text += this.source.slice(at, params[late].start)
      at = params[late].start
      const header: string[] = []
      for (const parameter of params.slice(late)) {
        const isRest = parameter.type === 'RestElement'
        const other: Node | undefined =
          parameter.type === 'AssignmentPattern' ? parameter.right : undefined
        const plain: Node = other
          ? parameter.left
          : isRest
          ? parameter.argument
          : parameter
        const called = nameIn(parameter)
        const as = this.fresh(called ?? 'given')
        // A function's `length` counts the parameters before the first that has a default.
        header.push((isRest ? '...' : '') + as + (other ? ' = undefined' : ''))
        const asked = check(parameter, as, !!other)
        moved += this.quiet(at, parameter.start) + (asked ? `${asked}; ` : '')
        const end = plain.note?.start ?? plain.end
        const apart = this.within(names, () =>
          this.asIs(plain, plain.start, end)
        )
        // Declared here one after another, each sees the ones before it, and nobody sees a later one: as in JavaScript.
        moved += `let ${apart} = `
        if (other) {
          const text =
            this.quiet(plain.end, other.start).replace(/^ +/, '') +
            this.within(names, () => this.write(other)) +
            this.lines(parameter)
          // A function without a name gets the one that it is given to, and only there.
          moved +=
            called && takesName(other)
              ? `${as}; if (${called} === undefined) ${called} = ${text}`
              : `${as} !== undefined ? ${as} : ${text}`
        } else moved += as
        moved += '; '
        if (parameter.note) moved += newLines(this.text(parameter.note))
        at = parameter.end
      }
      if (result) {
        moved += this.quiet(at, result.start) + newLines(this.text(result))
        at = result.end
      }
      moved += this.quiet(at, body.start)
      const arrow = node.type === 'ArrowFunctionExpression' ? ' =>' : ''
      text += `${header.join(', ')})${arrow} `
    }

    if (isRule) this.nameRule(node)
    const outer = this.giving
    this.giving = giving
    let inside = this.within(names, () => this.write(body))
    this.giving = outer
    if (giving && body.type !== 'BlockStatement') inside = giving(inside)
    else if (giving && body.body.at(-1)?.type !== 'ReturnStatement')
      inside = `${inside.slice(0, -1)}; return ${giving('undefined')} }`
    if (names.length) first.unshift(`let ${names.join(', ')}`)
    if (!first.length && !moved) return text + inside
    const asked = first.map((one) => `${one}; `).join('')
    if (body.type !== 'BlockStatement')
      return moved || names.length || isRule
        ? `${text}{ ${asked}${moved}return (${inside}) }`
        : `${text}(${first.join(', ')}, ${inside})`
    // `'use server'` has to come first. Said again where it stood, it does nothing.
    const directives = body.body.filter((one: Node) => one.directive)
    const said = directives
      .map((one: Node) => ` ${one.expression.raw};`)
      .join('')
    // What moved has names of its own, and so has the body: a default doesn't see what the body declares.
    return moved
      ? `${text}{${said} ${asked}${moved}${inside} }`
      : `${text}{${said} ${asked}${inside.slice(1).replace(/^ +/, '')}`
  }

  /** What is between two nodes, without its signs: only its lines and its comments. */
  private quiet = (from: number, to: number) =>
    this.source
      .slice(from, to)
      .replace(/(\s+|\/\/.*|\/\*[^]*?\*\/)|[^]/g, (_, kept) => kept ?? '')

  /**
   * What a refusal adds: the function's first line, and a call that works, unless the call wasn't what was wrong. Made
   * when the first check asks for it.
   */
  private aboutCall(node: Node, name: string) {
    const made = new Map<boolean, string>()
    return (withCall = true) => {
      if (made.has(withCall)) return made.get(withCall)!
      const { params, result } = node
      const line = `${name}(${params.map(this.text).join(', ')})${
        result ? this.text(result) : ''
      }`
      const passed = withCall && this.passedTo(params)
      const call = passed ? `\n  This works: ${name}(${passed.join(', ')})` : ''
      const as = this.fresh(name)
      made.set(withCall, as)
      this.first.push(
        `var ${as} = ${JSON.stringify(`\n  ${oneLine(line)}${call}`)};`
      )
      return as
    }
  }

  /** Leaves what a function's first line says for whoever checks the file to try. */
  private tryCall(node: Node, its?: Reached) {
    const { params, result, id, start } = node
    const isRule = !!id?.name.endsWith('?')
    const passed = this.passedTo(params)
    // A rule that shows no example has nothing to be tried with.
    if (!this.options.calls || (isRule && !passed)) return
    const given = its?.isGetter ? '' : `(${passed?.join(', ') ?? '…'})`
    const name = its?.name ?? id?.name
    this.leave(
      {
        at: result?.start ?? start,
        text: name
          ? name + given
          : oneLine(this.source.slice(start, result.end)),
        why:
          its?.why ??
          (!its?.code
            ? 'it is inside something'
            : !passed
            ? 'not every parameter has an example'
            : undefined),
        kind: isRule ? 'rule' : 'line',
      },
      result ? this.example(result) : 'true',
      `${its?.code}${given}`,
      node.async
    )
  }

  /** The same for every example or default with a rule: it has to keep it. */
  private tryRules(node: Node) {
    const isDefault = node.type === 'AssignmentPattern'
    if (node.rule && (isDefault || node.example)) {
      const { start } = isDefault ? node.right : node
      const text = oneLine(this.source.slice(start, node.end))
      const passed = isDefault
        ? this.default(node.right)
        : this.passed({ ways: [node] } as Note)
      this.leave(
        {
          at: start,
          text:
            text.length > 60 ? `${text.slice(0, 30)}…${text.slice(-25)}` : text,
          why: passed ? undefined : 'not everything in it has an example',
          kind: 'example',
        },
        isDefault ? this.defaultExample(node)! : this.way(node as Way),
        `(${passed})`
      )
    }
    for (const { child } of children(node)) this.tryRules(child)
  }

  private leave(call: Call, example: string, code: string, waits = false) {
    this.calls.push(call)
    const makers = (['Either', 'Ruled', 'Each'] as const)
      .map((one) => this.helper(one))
      .join(', ')
    const go = `${call.kind === 'example' ? 'value' : 'go'}: (${
      this.its
    }) => ${code}`
    this.tries.push(
      call.why
        ? 'null'
        : `{ ${go}, example: (${makers}) => (${example})${
            waits ? ', waits: true' : ''
          } }`
    )
  }

  private nameRule({ id, body }: Node) {
    const [only, more] = body.body
    const says =
      only?.type === 'ReturnStatement' && !more && only.argument
        ? `, ${JSON.stringify(oneLine(this.text(only.argument)))}`
        : ''
    this.first.push(
      `${this.helper('Name')}(${this.ruleName(id.name)}, '${id.name}'${says});`
    )
  }

  // --- Declarations, and what goes in and out of the file ---------------------------------------------------------

  private writeDeclarator(node: Node): string {
    const { id, init } = node
    if (!id.note) return this.asIs(node)
    const name: string | undefined = id.name
    const example = this.placed(this.example(id.note), name ?? 'given')
    return (
      (name ? this.write(id) : this.asIs(id)) +
      this.source.slice(id.end, init.start) +
      `${this.helper('Check')}(${example}, ${this.write(init)}, '${
        name ?? 'the value'
      }')`
    )
  }

  private writeSpecifier(node: Node): string {
    const { imported, exported, local } = node
    const outer: Node = imported ?? exported
    const isRule = (one: Node) => !!one.name?.endsWith('?')
    if (!isRule(outer) && !isRule(local)) return this.text(node)
    const quoted = isRule(outer) ? `'${outer.name}'` : this.text(outer)
    const from = node.from
      ? isRule(local)
        ? `'${local.name}'`
        : this.text(local)
      : this.nameOf(local.name)
    return imported ? `${quoted} as ${from}` : `${from} as ${quoted}`
  }

  private noteFrom({ source }: Node) {
    if (this.options.extension && /^\.\.?\/.*\.tjs$/.test(source?.value))
      this.fromHere.add(source)
  }

  private writeExport(node: Node): string {
    const { declaration, source, specifiers } = node
    this.noteFrom(node)
    if (source) for (const one of specifiers) one.from = true
    const name = declaration?.id?.name
    if (!name?.endsWith('?')) return this.asIs(node)
    // JavaScript can export `whole?` by that name, and can't declare it.
    this.last.push(`export { ${this.ruleName(name)} as '${name}' };`)
    return (
      this.source.slice(node.start + 'export'.length, declaration.start) +
      this.write(declaration)
    )
  }
}

/** The JavaScript of a TJS module, and what the file says that can be tried. */
export function writeCalls(source: string, options: Options = {}) {
  const tree = read(source)
  outside(source, tree)
  never(source, tree)
  const writer = new Writer(source, tree, options)
  const code = writer.module()
  reread(code)
  return { code, calls: writer.calls }
}

/** What was written has to be JavaScript. If it isn't, a mistake of the compiler is found here, and not by who loads it. */
export function reread(code: string) {
  try {
    parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
  } catch (error: any) {
    const { pos, loc, message } = error
    // A `given` of thousands of lines is deeper than acorn can go, and not than JavaScript can.
    if (message.startsWith('Not enough stack space')) return
    const text = oneLine(code.slice(Math.max(0, pos - 30), pos + 30))
    throw new Refused(
      `The compiler wrote something for this line that isn't JavaScript: \`${text}\` (${message}). That is its mistake and ` +
        'not yours. Please report it, with the line, at https://github.com/tonioloewald/tjs-lang/issues.',
      pos,
      loc.line,
      0
    )
  }
}

/** The JavaScript of a TJS module. */
export const write = (source: string, options?: Options): string =>
  writeCalls(source, options).code

export { refuse }
