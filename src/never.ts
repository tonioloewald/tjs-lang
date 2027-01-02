/**
 * Finds what a file asks of a value that can never be, by what its own first line says: `value == 'low'`, where
 * `value: 3` is a number.
 *
 * Whoever wrote that wants more than the first line lets in, and would only hear of it from a caller who was refused. So
 * the file is refused, with what to write. It looks at names that have an example or a default and that nothing is
 * assigned to. What it can't tell, such as what a rule that stands alone lets in, it leaves.
 */
import { ownNames } from './outside'
import { bare, namesIn, oneLine, refuse, showsItself, type Node } from './read'

type Kind =
  | 'text'
  | 'a number'
  | 'true or false'
  | 'a list'
  | 'a record'
  | 'nothing'

/** What a name can be, and the text that says so. */
interface Its {
  kinds: Set<Kind>
  says: Node
}

const isNode = (value: any): value is Node =>
  !!value && typeof value === 'object' && typeof value.type === 'string'

/** The kind of an example, or of a value that is written out. */
function kindOf(node: Node): Kind | undefined {
  const its = bare(node)
  switch (its.type) {
    case 'ListExample':
    case 'ArrayExpression':
      return 'a list'
    case 'RecordExample':
    case 'ObjectExpression':
      return 'a record'
    case 'TemplateLiteral':
      return its.expressions.length ? undefined : 'text'
    case 'UnaryExpression':
      return its.operator === '-' && kindOf(its.argument) === 'a number'
        ? 'a number'
        : undefined
    case 'Identifier':
      return its.name === 'undefined' ? 'nothing' : undefined
    case 'Literal':
      return its.regex || its.bigint
        ? undefined
        : its.value === null
        ? 'nothing'
        : typeof its.value === 'string'
        ? 'text'
        : typeof its.value === 'number'
        ? 'a number'
        : 'true or false'
  }
}

/** What a parameter or a `const` can be, if what is written after it says so. */
function itsKinds(node: Node): Its | undefined {
  const { note, right } = node
  if (node.type === 'AssignmentPattern') {
    const kind = showsItself(right) && kindOf(right)
    return kind ? { kinds: new Set([kind]), says: node } : undefined
  }
  const ways: Node[] | undefined = note?.ways
  // A rule alone says nothing here of what it lets in, and `null` alone lets in anything.
  if (!ways?.every(({ example }) => example)) return
  const kinds = new Set(ways.map(({ example }) => kindOf(example)!))
  return kinds.size === 1 && kinds.has('nothing')
    ? undefined
    : { kinds, says: node }
}

/** What `typeof` calls the kinds that have a name of their own there, and an example of each. */
const TYPES = new Map<unknown, [Kind, string]>([
  ['string', ['text', "'Ada'"]],
  ['number', ['a number', '3']],
  ['boolean', ['true or false', 'true']],
])

export function never(source: string, tree: Node) {
  const text = (node: Node) => oneLine(source.slice(node.start, node.end))
  /** A value that is written out, as an example has it: what is empty in it says that it is meant. */
  const exampleOf = (node: Node): string => {
    const its = bare(node)
    if (kindOf(its) === 'nothing') return 'null'
    const inside: string[] | undefined =
      its.elements?.map(exampleOf) ??
      its.properties?.map(({ key, computed, value }: Node) => {
        const name = computed ? `[${text(key)}]` : text(key)
        return `${name}: ${exampleOf(value)}`
      })
    if (inside?.length)
      return its.elements
        ? `[${inside.join(', ')}]`
        : `{ ${inside.join(', ')} }`
    const isEmpty = inside || /^(''|""|``|-?\s*[0.]+)$/.test(text(its))
    return text(its) + (isEmpty ? '!!' : '')
  }
  /** Names that something is assigned to, anywhere in the file. */
  const changed = new Set<string>()
  const scopes: Map<string, Its | undefined>[] = []

  const findChanged = (node: Node) => {
    const to =
      node.type === 'AssignmentExpression' || /^For(In|Of)/.test(node.type)
        ? node.left
        : node.type === 'UpdateExpression'
        ? node.argument
        : undefined
    for (const { name } of namesIn(to && bare(to))) changed.add(name)
    for (const value of Object.values(node))
      for (const one of Array.isArray(value) ? value : [value])
        if (isNode(one)) findChanged(one)
  }
  findChanged(tree)

  function compare(one: Node, other: Node, all: Node) {
    const a = bare(one)
    const isType = a.type === 'UnaryExpression' && a.operator === 'typeof'
    const { type, name } = isType ? bare(a.argument) : a
    if (type !== 'Identifier' || changed.has(name)) return
    const its = scopes.findLast((one) => one.has(name))?.get(name)
    if (!its) return
    const b = bare(other)
    const [kind, example] = isType
      ? TYPES.get(b.value) ?? []
      : [kindOf(b), exampleOf(b)]
    if (!kind || its.kinds.has(kind)) return
    const { right, rule, note, end } = its.says
    const is = [...its.kinds].map((one) => (one === 'nothing' ? 'null' : one))
    const short = (text: string) => (text.length > 60 ? '…' : text)
    refuse(
      source,
      all.start,
      `\`${name}\` is ${is.join(' or ')} here, as its ${
        right ? 'default' : 'example'
      } says, and never ${isType ? kind : `\`${text(b)}\``}. ${advice()}`
    )

    function advice() {
      if (kind === 'a list' || kind === 'a record')
        return 'Nothing is ever the same as one that is written there, since `==` never looks inside. `SameContents(a, b)` does.'
      if (!right) {
        const shows = oneLine(source.slice(note.ways[0].start, end))
        return `If it may be that too, say so: \`${name}: ${short(
          shows
        )} | ${example}\`.`
      }
      if (kind === 'nothing')
        return 'Whoever leaves it out gives it its default, and `null` is refused, so nobody needs to ask.'
      const shows = exampleOf(right) + (rule ? ` ${rule.name}` : '')
      return (
        `If it may be that too, write \`${name}: ${short(
          shows
        )} | ${example} | null\`, ` +
        `and \`${name} ?? ${short(
          text(right)
        )}\` in the body for whoever leaves it out.`
      )
    }
  }
  const look = (one: Node, other: Node, all: Node) => {
    compare(one, other, all)
    compare(other, one, all)
  }

  /** What is declared right in something, and what each of it can be. */
  const own = (node: Node, names: Set<string>) => {
    const all = new Map<string, Its | undefined>()
    for (const name of names) all.set(name, undefined)
    const note = (id: Node, its = id) => {
      if (id.type === 'Identifier') all.set(id.name, itsKinds(its))
    }
    for (const one of node.params ?? [])
      note(one.left ?? one.argument ?? one, one)
    for (const one of Array.isArray(node.body) ? node.body : [])
      for (const { id } of (one.declaration ?? one).declarations ?? []) note(id)
    return all
  }

  const walk = (node: Node) => {
    if (node.type === 'BinaryExpression' && /^[=!]==?$/.test(node.operator))
      look(node.left, node.right, node)
    else if (node.type === 'Given' && node.about)
      for (const { values } of node.lines)
        for (const one of values) look(node.about, one, one)
    else if (node.type === 'SwitchStatement')
      for (const { test } of node.cases)
        if (test) look(node.discriminant, test, test)
    const names = ownNames(node)
    if (names.size) scopes.push(own(node, names))
    for (const value of Object.values(node))
      for (const one of Array.isArray(value) ? value : [value])
        if (isNode(one)) walk(one)
    if (names.size) scopes.pop()
  }
  walk(tree)
}
