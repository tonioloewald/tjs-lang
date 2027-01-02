/**
 * What TypeScript is told of a TJS module: the text of a `.d.ts`.
 *
 * An example gives the kind, and a type says no more than that, so a rule isn't in it: the function itself asks. Each
 * function has its first line above it too, since that shows a call and what comes back, which its type doesn't.
 */
import {
  bare,
  namesAreShown,
  namesIn,
  oneLine,
  read,
  type Node,
  type Note,
  type Way,
} from './read'

const FUNCTIONS =
  /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/
const IDENTIFIER = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u

const isRule = (name?: string) => !!name?.endsWith('?')
const isNothing = ({ example }: Way) =>
  example?.type === 'Literal' && example.value === null
/** Whether a value may be left out: one of its ways is `null`. */
const isOptional = (note?: Note) =>
  !!note && note.ways.length > 1 && note.ways.some(isNothing)
const either = (types: string[]) => {
  const all = [...new Set(types)]
  return all.includes('any') ? 'any' : all.join(' | ')
}
/** `a | b` and `() => a` need brackets before `[]`. What is inside others doesn't count. */
function closed(type: string) {
  let outside = type.replace(/"(?:[^"\\]|\\.)*"/g, '')
  for (let before = ''; before !== outside; ) {
    before = outside
    outside = outside.replace(/\{[^{}]*\}|\([^()]*\)|\[[^[\]]*\]|<[^<>]*>/g, '')
  }
  return /[|>]/.test(outside) ? `(${type})` : type
}
const named = (name: string) =>
  IDENTIFIER.test(name) ? name : JSON.stringify(name)
const nameOf = (key: Node) => named(String(key.name ?? key.value))
/** `b?: undefined` for what others beside a record have, as TypeScript says of a list of them: then it can be asked. */
const record = (fields: [name: string, type: string][], others: string[]) => {
  const own = new Set(fields.map(([name]) => name.replace(/\?$/, '')))
  const not = [...new Set(others)].filter((name) => !own.has(name))
  return `{ ${[
    ...fields.map(([name, type]) => `${name}: ${type}`),
    ...not.map((name) => `${name}?: undefined`),
  ].join('; ')} }`
}

class Declarer {
  /** What is declared at the top of the file, by its name. */
  private declared = new Map<string, Node>()
  private imported = new Map<string, Node>()
  private done = new Set<string>()
  private lines: string[] = []

  constructor(
    private source: string,
    private tree: Node,
    private extension: string
  ) {}

  text(): string {
    const { body } = this.tree as Node & { body: Node[] }
    for (const one of body) {
      if (one.type === 'ImportDeclaration')
        for (const { local } of one.specifiers)
          this.imported.set(local.name, one)
      const declared = /^Export(Named|Default)/.test(one.type)
        ? one.declaration
        : one
      for (const each of declared?.declarations ?? [declared])
        if (each?.id?.name) this.declared.set(each.id.name, each)
    }
    for (const one of body) this.declareExport(one)
    // Without it, TypeScript takes everything here for exported.
    return `${[...this.lines, 'export {};'].join('\n')}\n`
  }

  private slice = ({ start, end }: Node) => this.source.slice(start, end)

  private declareExport(node: Node) {
    const { declaration, source, specifiers } = node
    if (node.type === 'ExportAllDeclaration') {
      const as = node.exported ? ` as ${this.outer(node.exported)}` : ''
      this.lines.push(`export *${as} from ${this.from(source)};`)
    } else if (node.type === 'ExportDefaultDeclaration') {
      const value = bare(declaration)
      const name = value.id?.name ?? value.name
      if (this.declared.has(name) || this.imported.has(name)) {
        this.declareName(name, node)
        this.lines.push(`export { ${this.inner(name)} as default };`)
      } else {
        const as = this.fresh('it')
        this.declareValue(as, value, node)
        this.lines.push(`export { ${as} as default };`)
      }
    } else if (node.type === 'ExportNamedDeclaration') {
      if (declaration) {
        for (const { id } of declaration.declarations ?? [declaration])
          for (const { name } of namesIn(id)) {
            const as = this.inner(name)
            if (isRule(name)) {
              this.declareName(name, node)
              this.lines.push(`export { ${as} as ${JSON.stringify(name)} };`)
            } else if (this.done.has(name)) this.lines.push(`export { ${as} };`)
            else this.declareName(name, node, 'export declare')
          }
        return
      }
      const all = specifiers.map(({ local, exported }: Node) => {
        const name = local.name ?? local.value
        if (!source) this.declareName(name, node)
        const from = source ? this.outer(local) : this.inner(name)
        const to = this.outer(exported)
        return from === to ? from : `${from} as ${to}`
      })
      const from = source ? ` from ${this.from(source)}` : ''
      this.lines.push(`export { ${all.join(', ')} }${from};`)
    }
  }

  /** What a module calls it: `"whole?"`, which TypeScript has to have in quotes. */
  private outer = ({ name, value }: Node) =>
    name && !isRule(name) ? name : JSON.stringify(name ?? value)

  private inner = (name: string) =>
    isRule(name) ? this.fresh(name.slice(0, -1)) : name

  private fresh(name: string) {
    let found = name
    while (this.declared.has(found) || this.imported.has(found)) found += '$'
    return found
  }

  private from = ({ value }: Node) =>
    JSON.stringify(
      /^\.\.?\//.test(value) ? value.replace(/\.tjs$/, this.extension) : value
    )

  private declareName(name: string, at: Node, how = 'declare') {
    if (this.done.has(name)) return
    this.done.add(name)
    const from = this.imported.get(name)
    if (from) {
      const { imported, type } = from.specifiers.find(
        (one: Node) => one.local.name === name
      )
      const as = this.inner(name)
      const what =
        type === 'ImportNamespaceSpecifier'
          ? `* as ${as}`
          : type === 'ImportDefaultSpecifier'
          ? as
          : `{ ${this.outer(imported)} as ${as} }`
      this.lines.push(`import ${what} from ${this.from(from.source)};`)
      return
    }
    const node = this.declared.get(name)
    // `export const { a, b } = …`: what they are isn't said.
    if (!node) this.lines.push(`${how} const ${name}: any;`)
    else if (node.type !== 'VariableDeclarator')
      this.declareValue(this.inner(name), node, this.holder(node) ?? at, how)
    else if (node.id.note)
      this.lines.push(
        `${this.comment(
          this.holder(node) ?? at
        )}${how} const ${name}: ${this.noteType(node.id.note, true)};`
      )
    else if (node.init)
      this.declareValue(name, bare(node.init), this.holder(node) ?? at, how)
    else this.lines.push(`${how} let ${name}: any;`)
  }

  /** The statement at the top of the file that a name is declared in. */
  private holder = (node: Node): Node | undefined =>
    this.tree.body.find(
      (one: Node) => one.start <= node.start && node.end <= one.end
    )

  private declareValue(name: string, value: Node, at: Node, how = 'declare') {
    if (FUNCTIONS.test(value.type))
      this.lines.push(
        `${this.comment(
          at,
          value,
          name
        )}${how} function ${name}${this.signature(value)};`
      )
    else if (/^Class/.test(value.type)) this.declareClass(name, value, at, how)
    else
      this.lines.push(
        `${this.comment(at)}${how} const ${name}: ${this.valueType(value)};`
      )
  }

  private declareClass(name: string, node: Node, at: Node, how: string) {
    const above = this.comment(at)
    const base = node.superClass && bare(node.superClass)
    let from = ''
    if (base?.type === 'Identifier') {
      if (this.declared.has(base.name) || this.imported.has(base.name))
        this.declareName(base.name, at)
      from = ` extends ${base.name}`
    } else if (base) {
      // `class extends mixed(Base)`: TypeScript wants a name there.
      const as = this.fresh(`${name}$base`)
      this.lines.push(`declare const ${as}: any;`)
      from = ` extends ${as}`
    }
    const members: string[] = []
    const has = new Set<string>()
    for (const one of node.body.body as Node[]) {
      const { key, value, kind, computed } = one
      if (!key || key.type === 'PrivateIdentifier') continue
      const isStatic = one.static ? 'static ' : ''
      if (computed && !/^Symbol\.\w+$/.test(this.slice(key))) continue
      const its = computed ? `[${this.slice(key)}]` : nameOf(key)
      const said = (text: string) =>
        members.push(
          `${this.comment(
            one,
            value,
            kind === 'constructor' ? `new ${name}` : its
          )}${isStatic}${text};`.replace(/^/gm, '  ')
        )
      if (one.type === 'PropertyDefinition')
        said(`${its}: ${value ? this.valueType(bare(value)) : 'any'}`)
      else if (kind === 'constructor') {
        said(`constructor${this.signature(value, false)}`)
        for (const { expression } of value.body.body) {
          const { left } = expression ?? {}
          if (
            expression?.type === 'AssignmentExpression' &&
            left.object?.type === 'ThisExpression' &&
            left.property.type === 'Identifier' &&
            !left.computed
          )
            has.add(left.property.name)
        }
      } else if (kind === 'get') said(`get ${its}${this.signature(value)}`)
      else if (kind === 'set') said(`set ${its}${this.signature(value, false)}`)
      else said(its + this.signature(value))
    }
    const own = new Set(node.body.body.map((one: Node) => one.key?.name))
    for (const field of has)
      if (!own.has(field)) members.push(`  ${field}: any;`)
    const body = members.length ? `{\n${members.join('\n')}\n}` : '{}'
    this.lines.push(`${above}${how} class ${name}${from} ${body}`)
  }

  // --- Types ------------------------------------------------------------------------------------------------------

  /** `(count: number, price?: number): number` */
  private signature(node: Node, hasResult = true, arrow = ':'): string {
    const { params } = node
    const canLeaveOut = params.map(
      ({ type, note }: Node) =>
        type === 'AssignmentPattern' ||
        type === 'RestElement' ||
        isOptional(note)
    )
    const taken = new Set<string>()
    const given = params.map((one: Node, n: number) => {
      const isRest = one.type === 'RestElement'
      const pattern = isRest ? one.argument : one.left ?? one
      let name = pattern.name ?? 'its'
      while (taken.has(name)) name += '$'
      taken.add(name)
      const type = one.note
        ? this.noteType(one.note)
        : one.right
        ? this.valueType(bare(one.right), true)
        : isRest
        ? 'any[]'
        : 'any'
      if (isRest) return `...${name}: ${type}`
      // TypeScript lets only the last ones be left out.
      return canLeaveOut.slice(n).every(Boolean)
        ? `${name}?: ${type}`
        : canLeaveOut[n] && !one.note
        ? `${name}: ${either([type, 'undefined'])}`
        : `${name}: ${type}`
    })
    if (!hasResult) return `(${given.join(', ')})`
    const type = isRule(node.id?.name)
      ? 'boolean'
      : node.result
      ? this.noteType(node.result, true)
      : 'any'
    const gives = node.generator
      ? `${node.async ? 'Async' : ''}Generator<any, any, any>`
      : node.async
      ? `Promise<${type}>`
      : type
    return `(${given.join(', ')})${arrow} ${gives}`
  }

  /** `comes`: whether it is what comes back, and not what is passed, where a name more is let in. */
  private noteType(note: Note, comes = false): string {
    return this.anyOf([note], comes)
  }

  private anyOf(notes: Note[], comes: boolean): string {
    // Alone, `null` says nothing about what it may be.
    if (notes.some(({ ways }) => ways.length === 1 && isNothing(ways[0])))
      return 'any'
    const ways = notes.flatMap((note) => note.ways)
    const names = comes
      ? ways.flatMap(({ example }) =>
          example?.type === 'RecordExample' && !example.isEach
            ? example.fields.map(({ name }: Node) => named(name))
            : []
        )
      : []
    return either(
      ways.flatMap((way) =>
        isNothing(way) ? ['null', 'undefined'] : this.wayType(way, comes, names)
      )
    )
  }

  private wayType({ example, rule }: Way, comes: boolean, names: string[]) {
    if (example) return this.exampleType(example, comes, names)
    // A rule that stands alone takes what its own example is.
    const [parameter] = this.declared.get(rule!.name)?.params ?? []
    return parameter?.note ? this.noteType(parameter.note, comes) : 'any'
  }

  private exampleType(example: Node, comes: boolean, names: string[]): string {
    if (example.type === 'ListExample')
      return example.items.length
        ? `${closed(this.anyOf(example.items, comes))}[]`
        : 'any[]'
    if (example.type !== 'RecordExample') return this.valueType(example)
    if (!example.fields.length) return 'Record<string, any>'
    if (example.isEach)
      return `Record<string, ${this.anyOf(
        example.fields.map(({ note }: Node) => note),
        comes
      )}>`
    return record(
      example.fields.map(({ name, note }: Node) => [
        `${named(name)}${isOptional(note) ? '?' : ''}`,
        this.noteType(note, comes),
      ]),
      names
    )
  }

  /** What can be said of a value by its text. A default that is given for a parameter is an example of it. */
  private valueType(
    value: Node,
    isDefault = false,
    names: string[] = []
  ): string {
    switch (value.type) {
      case 'Literal':
        if (value.regex) return 'RegExp'
        return value.value === null ? 'any' : typeof value.value
      case 'TemplateLiteral':
        return 'string'
      case 'UnaryExpression':
        return value.operator === '!'
          ? 'boolean'
          : value.operator === 'typeof'
          ? 'string'
          : value.argument.type === 'Literal' && value.operator !== 'void'
          ? typeof value.argument.value === 'bigint'
            ? 'bigint'
            : 'number'
          : 'any'
      case 'ArrayExpression': {
        const given = value.elements.map((one: Node | null) => one && bare(one))
        const beside = isDefault
          ? []
          : given.flatMap((one: Node | null) =>
              one?.type === 'ObjectExpression'
                ? one.properties.flatMap(({ key }: Node) =>
                    key ? nameOf(key) : []
                  )
                : []
            )
        const items = given.map((one: Node | null) =>
          !one || one.type === 'SpreadElement'
            ? 'any'
            : this.valueType(one, isDefault, beside)
        )
        return items.length ? `${closed(either(items))}[]` : 'any[]'
      }
      case 'ObjectExpression': {
        const { properties } = value
        if (isDefault && namesAreShown(value))
          return `Record<string, ${either(
            properties.map((one: Node) =>
              this.valueType(bare(one.value), isDefault)
            )
          )}>`
        if (
          !properties.length ||
          properties.some(
            (one: Node) => one.type === 'SpreadElement' || one.computed
          )
        )
          return 'Record<string, any>'
        const fields = new Map<string, string>()
        for (const { key, value, kind } of properties as Node[]) {
          const name = nameOf(key)
          // What can be read and set is one field, and what reads it may say what it is.
          if (kind !== 'set')
            fields.set(
              name,
              kind === 'get'
                ? this.signature(value).slice(4)
                : this.valueType(bare(value), isDefault)
            )
          else if (!fields.has(name)) fields.set(name, 'any')
        }
        return record([...fields], names)
      }
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        return isDefault
          ? '(...given: any[]) => any'
          : this.signature(value, true, ' =>')
      default:
        return 'any'
    }
  }

  // --- Comments ---------------------------------------------------------------------------------------------------

  /** The comment that stands above something, and under it the first line of the function that it is. */
  private comment(at: Node, value?: Node, name?: string): string {
    const above = this.source.slice(0, at.start)
    const before = above.trimEnd()
    // With an empty line between, it is the file's, or about something else.
    const isIts = above.slice(before.length).split('\n').length < 3
    const from = isIts && before.endsWith('*/') ? before.lastIndexOf('/**') : -1
    const said =
      from >= 0 && !before.slice(from, -2).includes('*/')
        ? before
            .slice(from + 3, -2)
            .replace(/^\s*\* ?/gm, '')
            .trim()
        : ''
    const line =
      value &&
      FUNCTIONS.test(value.type) &&
      (value.result || value.params.some((one: Node) => one.note ?? one.rule))
        ? `\`${name}${this.firstLine(value, at.kind === 'get')}\``
        : ''
    const all = [said, line].filter(Boolean).join('\n\n')
    if (!all) return ''
    const lines = all.replace(/\*\//g, '*\\/').split('\n')
    return lines.length === 1
      ? `/** ${lines[0]} */\n`
      : `/**\n${lines.map((one) => ` * ${one}`.trimEnd()).join('\n')}\n */\n`
  }

  private firstLine({ params, result }: Node, isGetter: boolean) {
    const text = (node: Node) => oneLine(this.slice(node))
    const given = isGetter ? '' : `(${params.map(text).join(', ')})`
    return given + (result ? text(result) : '')
  }
}

/** The `.d.ts` of a module. Other TJS modules are imported by the `extension` that they get. */
export const declare = (source: string, extension = '.js'): string =>
  new Declarer(source, read(source), extension).text()
