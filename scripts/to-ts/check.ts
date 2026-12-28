/**
 * What the types say of the converted program: the comparisons and tests that TJS answered in its
 * own way, and that `tsc` lets by because a type isn't known.
 */
import ts from 'typescript'
import { dirname, join, relative } from 'node:path'
import type { Finding } from './repo'

export interface Checked {
  findings: Finding[]
  /** Comparisons where neither side's type is known. They come up as the types are written. */
  unknownBoth: number
  /** `tsc`'s errors, counted by code. */
  errors: Map<number, { count: number; says: string }>
}

export function checkRepo(repo: string, files: string[]): Checked {
  const path = join(repo, 'tsconfig.json')
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(path, ts.sys.readFile).config,
    ts.sys,
    dirname(path)
  )
  const program = ts.createProgram(
    // The project's own files too: the type of `import.meta.inlineTest` comes in with its tests.
    [
      ...new Set([
        ...config.fileNames,
        ...files.map((file) => join(repo, file)),
      ]),
    ],
    { ...config.options, noEmit: true }
  )
  const checker = program.getTypeChecker()
  const findings: Finding[] = []
  const errors: Checked['errors'] = new Map()
  let unknownBoth = 0

  const converted = new Set(files.map((file) => join(repo, file)))
  for (const source of program.getSourceFiles()) {
    const { fileName } = source
    const isConverted = converted.has(fileName)
    // The project's tests too: they are where a refusal somebody relied on is written down.
    if (!isConverted && !config.fileNames.includes(fileName)) continue
    if (source.isDeclarationFile) continue
    for (const error of isConverted
      ? program.getSemanticDiagnostics(source)
      : []) {
      const known = errors.get(error.code)
      if (known) known.count += 1
      else
        errors.set(error.code, {
          count: 1,
          says: ts
            .flattenDiagnosticMessageText(error.messageText, ' ')
            .slice(0, 110),
        })
    }
    const find = (node: ts.Node, kind: Finding['kind'], text: string) =>
      findings.push({
        file: relative(repo, source.fileName),
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        kind,
        text,
      })
    const visit = (node: ts.Node) => {
      if (ts.isBinaryExpression(node)) {
        const operator = node.operatorToken.kind
        if (
          isConverted &&
          (operator === ts.SyntaxKind.EqualsEqualsToken ||
            operator === ts.SyntaxKind.ExclamationEqualsToken)
        ) {
          const sides = [node.left, node.right].map((side) =>
            kindsOf(checker.getTypeAtLocation(side))
          )
          if (sides.every((side) => side.has('anything'))) unknownBoth += 1
          else if (mayCoerce(sides[0], sides[1]))
            find(node, 'equality', code(node))
        }
        if (
          operator === ts.SyntaxKind.InstanceOfKeyword &&
          node.right.getText() === 'Error' &&
          !isCaught(node.left, checker) &&
          !holdsError(checker.getTypeAtLocation(node.left), checker)
        )
          find(node, 'refusal', code(node))
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'toBeInstanceOf' &&
        /Error$/.test(node.arguments[0]?.getText() ?? '')
      ) {
        const expected = node.expression.expression
        if (
          ts.isCallExpression(expected) &&
          expected.arguments[0] &&
          !holdsError(checker.getTypeAtLocation(expected.arguments[0]), checker)
        )
          find(node, 'refusal', code(node))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { findings, errors, unknownBoth }
}

const code = (node: ts.Node) => `\`${node.getText().replace(/\s+/g, ' ')}\``

type Kind =
  | 'nothing'
  | 'number'
  | 'word' // text that is no number: 'web'
  | 'text' // text that may be one: '', '5', any string
  | 'boolean'
  | 'object'
  | 'anything'

function kindsOf(type: ts.Type): Set<Kind> {
  if (type.isUnion()) return new Set(type.types.flatMap((t) => [...kindsOf(t)]))
  const { flags } = type
  if (
    flags &
    (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)
  )
    return new Set(['anything'])
  if (flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void))
    return new Set(['nothing'])
  if (type.isStringLiteral())
    return new Set([Number.isNaN(Number(type.value)) ? 'word' : 'text'])
  if (flags & ts.TypeFlags.StringLike) return new Set(['text'])
  if (flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike))
    return new Set(['number'])
  if (flags & ts.TypeFlags.BooleanLike) return new Set(['boolean'])
  return new Set(['object'])
}

/** Whether `==` could convert one side to the other's type, which TJS never did. */
function mayCoerce(a: Set<Kind>, b: Set<Kind>): boolean {
  const converts = (x: Kind, y: Kind): boolean => {
    if (x === 'nothing' || y === 'nothing') return false
    // No number, true or false is ever equal to a word.
    if (x === 'word' || y === 'word') return false
    return x !== y || x === 'anything'
  }
  return [...a].some((x) => [...b].some((y) => converts(x, y)))
}

function holdsError(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.isUnion()) return type.types.some((t) => holdsError(t, checker))
  return (
    checker.typeToString(type) === 'Error' ||
    !!type.getBaseTypes?.()?.some((base) => holdsError(base, checker))
  )
}

/** Whether a name is what a `catch` or a promise's `catch` was given. */
function isCaught(node: ts.Expression, checker: ts.TypeChecker): boolean {
  const declared = checker.getSymbolAtLocation(node)?.valueDeclaration
  return (
    !!declared &&
    (ts.isCatchClause(declared.parent) ||
      (ts.isParameter(declared) &&
        /\.(?:catch|then)$/.test(
          ts.isCallExpression(declared.parent.parent)
            ? declared.parent.parent.expression.getText()
            : ''
        )))
  )
}
