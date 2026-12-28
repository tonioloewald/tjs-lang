/**
 * The TypeScript type an example stands for.
 *
 * An example shows a type only when it holds a value of it: `''` is a string, but `null`, `{}` and
 * `[]` show nothing. Those come out as `unknown`, never `any`, because `any` is where a wrong type
 * goes unnoticed: `tsc` then asks, at each use, for the type nobody wrote.
 */
import { readExample } from '../../src/lang/example-reader'

export interface TypeText {
  text: string
  /** Part of it is `unknown`: the example showed no value there. */
  vague: boolean
  /** Part of it is an expression whose type can't be read off the page (a call, a member). */
  opaque: boolean
}

const known = (text: string): TypeText => ({
  text,
  vague: false,
  opaque: false,
})
const VAGUE: TypeText = { text: 'unknown', vague: true, opaque: false }
const OPAQUE: TypeText = { text: 'unknown', vague: true, opaque: true }

const NAMES: Record<string, TypeText> = {
  string: known('string'),
  number: known('number'),
  float: known('number'),
  int: known('number'),
  unsigned: known('number'),
  uint: known('number'),
  NaN: known('number'),
  Infinity: known('number'),
  boolean: known('boolean'),
  void: known('void'),
  object: known('object'),
  any: VAGUE,
  unknown: VAGUE,
  undefined: VAGUE,
}

/** What a built-in constructor or call makes. */
const MADE: Record<string, string> = {
  Map: 'Map<unknown, unknown>',
  Set: 'Set<unknown>',
  Promise: 'Promise<unknown>',
  LegacyDate: 'Date',
  String: 'string',
  Number: 'number',
  Boolean: 'boolean',
}

/** What a name in an example stands for: a `Type` the project declares, a class, or a value. */
export type NameKind = 'declared' | 'class' | 'value'
export type KindOf = (name: string) => NameKind

export function typeOfExample(text: string, kindOf: KindOf): TypeText {
  // `string[]`, `int[][]`: TypeScript's own spelling, which TJS takes for a type's name.
  const list = text.trim().match(/^([\w$]+)((?:\[\])+)$/)
  if (list) {
    const item = typeOfExample(list[1], kindOf)
    return { ...item, text: `${item.text}${list[2]}` }
  }
  const example = readExample(text, { defaults: true })
  return example ? typeOf(example.node, kindOf) : OPAQUE
}

const several = (parts: TypeText[], text: string): TypeText => ({
  text,
  vague: parts.some((part) => part.vague),
  opaque: parts.some((part) => part.opaque),
})

const inList = (text: string): string =>
  /[|&]|=>|^typeof /.test(text) ? `(${text})[]` : `${text}[]`

function unionMembers(node: any): any[] {
  return node.type === 'BinaryExpression' && node.operator === '|'
    ? [...unionMembers(node.left), ...unionMembers(node.right)]
    : [node]
}

const isNothing = (node: any): string | null =>
  node.type === 'Literal' && node.value === null && !node.regex
    ? 'null'
    : node.type === 'Identifier' && node.name === 'undefined'
    ? 'undefined'
    : null

function union(node: any, kindOf: KindOf): TypeText {
  const members = unionMembers(node)
  const nothing = members.map(isNothing).filter(Boolean) as string[]
  const rest = members.filter((member) => !isNothing(member))
  // Two literals or more of one type are a set of values; one alone is an example of its type.
  const literals =
    rest.length > 1 &&
    rest.every(
      (m) => m.type === 'Literal' && typeof m.value === typeof rest[0].value
    )
  const types = literals
    ? rest.map((m) => known(m.raw))
    : rest.map((m) => typeOf(m, kindOf))
  const texts = types.map((type) =>
    type.text.includes('=>') ? `(${type.text})` : type.text
  )
  return several(types, [...new Set([...texts, ...nothing])].join(' | '))
}

function typeOf(node: any, kindOf: KindOf): TypeText {
  switch (node.type) {
    case 'Literal':
      if (node.regex) return known('RegExp')
      if (node.value === null) return VAGUE
      return known(typeof node.value)
    case 'TemplateLiteral':
      return known('string')
    case 'UnaryExpression':
      if (node.operator === '-' || node.operator === '+') return known('number')
      if (node.operator === '!') return known('boolean')
      return VAGUE
    case 'Identifier':
      if (Object.hasOwn(NAMES, node.name)) return NAMES[node.name]
      if (Object.hasOwn(MADE, node.name)) return known(MADE[node.name])
      return kindOf(node.name) === 'value'
        ? known(`typeof ${node.name}`)
        : known(node.name)
    case 'BinaryExpression': {
      if (node.operator === '|') return union(node, kindOf)
      const sides = [typeOf(node.left, kindOf), typeOf(node.right, kindOf)]
      if (node.operator === '+' && sides.some((s) => s.text === 'string'))
        return known('string')
      return /^[-+*/%]|\*\*$/.test(node.operator)
        ? known('number')
        : known('boolean')
    }
    case 'ArrayExpression': {
      if (!node.elements.length)
        return { text: 'unknown[]', vague: true, opaque: false }
      const items = node.elements.map((item: any) =>
        !item || item.type === 'SpreadElement' ? OPAQUE : typeOf(item, kindOf)
      ) as TypeText[]
      const texts = [...new Set(items.map((item) => item.text))]
      return several(
        items,
        inList(texts.map((t) => (t.includes('=>') ? `(${t})` : t)).join(' | '))
      )
    }
    case 'ObjectExpression':
      return objectType(node, kindOf)
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return functionType(node, kindOf)
    case 'CallExpression': {
      const { callee } = node
      if (callee.type === 'Identifier') {
        if (Object.hasOwn(MADE, callee.name)) return known(MADE[callee.name])
        if (/^[A-Z]\w*Error$|^Error$/.test(callee.name))
          return known(callee.name)
      }
      if (
        callee.type === 'MemberExpression' &&
        callee.object.name === 'Promise' &&
        callee.property.name === 'resolve'
      ) {
        const value = node.arguments[0]
          ? typeOf(node.arguments[0], kindOf)
          : VAGUE
        return { ...value, text: `Promise<${value.text}>` }
      }
      return OPAQUE
    }
    case 'NewExpression':
      if (node.callee.type !== 'Identifier') return OPAQUE
      return known(MADE[node.callee.name] ?? node.callee.name)
    default:
      return OPAQUE
  }
}

/** `partial` is for an object that merges into a default: a caller may leave out any member. */
export function objectType(
  node: any,
  kindOf: KindOf,
  partial = false
): TypeText {
  if (!node.properties.length)
    return { text: 'Record<string, unknown>', vague: true, opaque: false }
  const parts: TypeText[] = []
  const members: string[] = []
  for (const property of node.properties) {
    if (property.type !== 'Property' || property.computed) return OPAQUE
    const key =
      property.key.type === 'Identifier' ? property.key.name : property.key.raw
    const { value } = property
    const type =
      partial && value.type === 'ObjectExpression'
        ? objectType(value, kindOf, true)
        : typeOf(value, kindOf)
    parts.push(type)
    members.push(`${key}${partial ? '?' : ''}: ${type.text}`)
  }
  return several(parts, `{ ${members.join('; ')} }`)
}

function functionType(node: any, kindOf: KindOf): TypeText {
  const parts: TypeText[] = []
  const params = node.params.map((param: any, index: number) => {
    const rest = param.type === 'RestElement'
    const target = param.type === 'AssignmentPattern' ? param.left : param
    const name = rest
      ? param.argument.name
      : target.type === 'Identifier'
      ? target.name
      : `arg${index + 1}`
    const type =
      param.type === 'AssignmentPattern' ? typeOf(param.right, kindOf) : VAGUE
    parts.push(type)
    return rest ? `...${name}: unknown[]` : `${name}: ${type.text}`
  })
  // A block shows no value, and `() => {}` is how an example writes "a function to call".
  const result =
    node.body.type === 'BlockStatement'
      ? node.body.body.length
        ? VAGUE
        : known('void')
      : typeOf(node.body, kindOf)
  parts.push(result)
  const returns = node.async ? `Promise<${result.text}>` : result.text
  return several(parts, `(${params.join(', ')}) => ${returns}`)
}
