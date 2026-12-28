/**
 * Whether the TypeScript is still the program the TJS was.
 *
 * `syntax.ts` finds a signature by its brackets, and a scan like that can be wrong without a word:
 * an argument taken for a parameter, an annotation cut one bracket short. So each file is compared
 * with what TJS's own compiler reads: both become plain JavaScript, both are parsed, and the two
 * trees must match but for what the conversion is meant to change (tests, types, examples of
 * required parameters, a `try`'s missing `catch`).
 */
import { parse } from 'acorn'
import ts from 'typescript'
import { preprocess } from '../../src/lang/parser'
import { applyEdits, type Edit } from './edits'
import type { KindOf } from './types'

/** Where the two first differ, or null when they are the same program. */
export function firstDifference(
  source: string,
  typescript: string,
  kindOf: KindOf
): string | null {
  const read = preprocess(source, { dangerouslySkipTests: true })
  const options = { ecmaVersion: 'latest', sourceType: 'module' } as const
  const before = parse(read.source, options)
  const after = parse(withoutTypes(typescript), options)
  return compare(
    simplify(before, {
      kindOf,
      required: new Set([
        ...read.requiredValueOffsets,
        ...read.typeNameValueOffsets,
      ]),
    }),
    simplify(after, { kindOf }),
    ''
  )
}

/**
 * The JavaScript in what the converter wrote: the text less the types it puts there. TypeScript
 * finds them and nothing more, for its emitter may not write JavaScript here
 * (`no-ts-emitter.test.ts`); and any other syntax of its own stays, for acorn to refuse.
 */
export function withoutTypes(typescript: string): string {
  const file = ts.createSourceFile(
    'x.ts',
    typescript,
    ts.ScriptTarget.Latest,
    true
  )
  const edits: Edit[] = []
  const drop = (start: number, end: number) =>
    edits.push({ start, end, text: '' })
  const visit = (node: ts.Node) => {
    if (ts.isTypeAliasDeclaration(node)) {
      drop(node.getStart(), node.end)
      return
    }
    // From its colon, or its opening `<`, which is just before where TypeScript has it start.
    const { type, typeArguments } = node as {
      type?: ts.TypeNode
      typeArguments?: ts.NodeArray<ts.TypeNode>
    }
    if (type) drop(type.pos - 1, type.end)
    if (typeArguments) drop(typeArguments.pos - 1, typeArguments.end + 1)
    if (
      (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) &&
      node.isTypeOnly
    )
      drop(node.getStart(), (node.propertyName ?? node.name).getStart())
    ts.forEachChild(node, (child) => {
      if (!ts.isTypeNode(child)) visit(child)
    })
  }
  visit(file)
  return applyEdits(typescript, edits).text
}

interface Known {
  kindOf: KindOf
  required?: Set<number>
}

const isGenerated = (node: any): boolean =>
  node?.type === 'CallExpression' &&
  node.callee.type === 'MemberExpression' &&
  node.callee.object.name === '__tjs_rt'

const isTypeDeclaration = (node: any): boolean =>
  (node?.type === 'VariableDeclaration' &&
    isGenerated(node.declarations[0].init) &&
    node.declarations[0].init.callee.property.name === 'Type') ||
  (node?.type === 'ExportNamedDeclaration' &&
    isTypeDeclaration(node.declaration))

const isInlineTest = (node: any): boolean =>
  node?.type === 'IfStatement' &&
  node.test.type === 'MemberExpression' &&
  node.test.object.type === 'MetaProperty'

/** The tree without positions, and without what the conversion is meant to change. */
function simplify(node: any, known: Known): any {
  if (Array.isArray(node))
    return node
      .filter(
        (item) =>
          !isTypeDeclaration(item) &&
          !isInlineTest(item) &&
          item?.id?.name !== 'isSame'
      )
      .filter((item) => item?.type !== 'EmptyStatement' && !isEmptyExport(item))
      .filter(
        (item) =>
          !/^(?:Import|Export)Specifier$/.test(item?.type) ||
          known.kindOf((item.imported ?? item.local).name) !== 'declared'
      )
      .map((item) => simplify(item, known))
  if (!node || typeof node !== 'object' || node instanceof RegExp)
    return typeof node === 'bigint' ? String(node) : node
  if (node.type === 'AssignmentPattern' && known.required?.has(node.right.end))
    return simplify(node.left, known)
  // TJS's own compiler has already rewritten `typeof`; what the conversion does about it is
  // `meaning.ts`'s business.
  const typeofValue = rewrittenTypeof(node)
  if (typeofValue)
    return {
      type: 'UnaryExpression',
      operator: 'typeof',
      prefix: true,
      argument: simplify(typeofValue, known),
    }
  if (isGenerated(node) && /^Is(?:Not)?$/.test(node.callee.property.name))
    return deepComparison(
      node.callee.property.name,
      simplify(node.arguments, known)
    )
  if (
    node.type === 'CallExpression' &&
    /^(?:Is(?:Not)?|isSame)$/.test(node.callee.name)
  )
    return deepComparison(
      node.callee.name.replace('isSame', 'Is'),
      simplify(node.arguments, known)
    )
  if (
    node.type === 'UnaryExpression' &&
    node.operator === '!' &&
    node.argument.callee?.name === 'isSame'
  )
    return deepComparison('IsNot', simplify(node.argument.arguments, known))
  // The two write the `catch` a TJS `try` leaves out in their own ways.
  if (
    node.type === 'CatchClause' &&
    (node.param?.name === '__try_err' || isReturnTheError(node))
  )
    return 'the error is returned'
  const out: any = {}
  for (const key of Object.keys(node))
    if (!['start', 'end', 'raw', 'range', 'loc'].includes(key))
      out[key] = simplify(node[key], known)
  return out
}

/** The `x` of a `typeof x` that TJS's compiler has written as `TypeOf(x)`. */
function rewrittenTypeof(node: any): any {
  if (!isGenerated(node) || node.callee.property.name !== 'TypeOf') return null
  const [value] = node.arguments
  // A name that may not exist: `TypeOf(typeof x === 'undefined' ? undefined : x)`.
  return value.type === 'ConditionalExpression' &&
    value.test.left?.operator === 'typeof' &&
    value.consequent.name === 'undefined'
    ? value.alternate
    : value
}

const deepComparison = (name: string, args: any[]) => ({ type: name, args })

const isEmptyExport = (node: any): boolean =>
  node?.type === 'ExportNamedDeclaration' &&
  !node.declaration &&
  !node.source &&
  !node.specifiers.length

function isReturnTheError(clause: any): boolean {
  const [only, more] = clause.body.body
  return (
    !more &&
    only?.type === 'ReturnStatement' &&
    only.argument?.type === 'ConditionalExpression' &&
    only.argument.test.operator === 'instanceof' &&
    only.argument.test.left.name === clause.param?.name &&
    only.argument.consequent.name === clause.param?.name
  )
}

function compare(a: any, b: any, path: string): string | null {
  if (a === b || (a instanceof RegExp && b instanceof RegExp)) return null
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object')
    return `${path}: ${show(a)} became ${show(b)}`
  if (a.type !== b.type) return `${path}: ${show(a)} became ${show(b)}`
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    const name = a.id?.name ?? a.key?.name
    const found = compare(
      a[key],
      b[key],
      `${path}${name ? ` ${name}` : ''}.${key}`
    )
    if (found) return found
  }
  return null
}

const show = (value: any): string =>
  JSON.stringify(value, (_, v) => (v instanceof RegExp ? String(v) : v))?.slice(
    0,
    200
  )
