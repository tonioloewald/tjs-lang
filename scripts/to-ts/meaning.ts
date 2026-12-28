/**
 * Where TJS and JavaScript mean different things by the same text, the difference is written out:
 *
 * - an object given to a checked function merges into its default object;
 * - `typeof null` is `'null'`;
 * - the `Legacy…` escapes and `isMonadicError` are ordinary JavaScript here;
 * - `toBe` in an inline test compares by value.
 *
 * It reads what `syntax.ts` wrote, which TypeScript can parse, so each place is found in the
 * syntax tree. What can't be decided from the text is a note for a person.
 */
import ts from 'typescript'
import { readExample } from '../../src/lang/example-reader'
import { applyEdits, lineAt, type Edit, type Edited } from './edits'
import { CannotConvert, RETURN_THE_ERROR, UNCHECKED, type Note } from './syntax'
import { objectType, typeOfExample, type KindOf } from './types'

export function writeMeaning(
  text: string,
  kindOf: KindOf
): Edited & { notes: Note[]; merged: number } {
  const file = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
  const [broken] = (file as any).parseDiagnostics as ts.DiagnosticWithLocation[]
  if (broken)
    throw new CannotConvert(
      lineAt(text, broken.start),
      `TypeScript can't read this: ${ts.flattenDiagnosticMessageText(
        broken.messageText,
        ' '
      )}`
    )

  const edits: Edit[] = []
  const notes: Note[] = []
  let merged = 0
  const written = new Set<ts.Node>()
  const textOf = (node: ts.Node) => node.getText(file)
  const replace = (start: number, end: number, by: string) =>
    edits.push({ start, end, text: by })
  const insert = (at: number, what: string) => replace(at, at, what)

  // ── Calls TJS provides ─────────────────────────────────────────────────────────────────

  const call = (node: ts.CallExpression) => {
    const { expression, arguments: args } = node
    if (!ts.isIdentifier(expression)) return
    const open = expression.end
    const name = expression.text
    const [only] = args
    if (name === 'LegacyDate') replace(expression.getStart(), open, 'new Date')
    else if (name === 'LegacyDefault') {
      replace(expression.getStart(), only.getStart(), '')
      replace(only.end, node.end, '')
    } else if (name === 'LegacyTypeOf') {
      if (isChain(only)) {
        replace(expression.getStart(), only.getStart(), 'typeof ')
        replace(only.end, node.end, '')
      } else replace(expression.getStart(), open, 'typeof ')
    } else if (name === 'isMonadicError') {
      edits.push(...instanceOfError(node))
    }
  }

  // ── `typeof null` ──────────────────────────────────────────────────────────────────────

  const typeOf = (node: ts.TypeOfExpression) => {
    const operand = node.expression
    const what = textOf(operand)
    const comparison = node.parent
    const other =
      ts.isBinaryExpression(comparison) &&
      EQUALITY.has(comparison.operatorToken.kind)
        ? comparison.left === node
          ? comparison.right
          : comparison.left
        : undefined
    if (!other || !ts.isStringLiteralLike(other)) {
      notes.push({
        offset: node.getStart(),
        kind: 'typeof',
        text: `\`${textOf(node)}\``,
      })
      return
    }
    if (other.text !== 'object' && other.text !== 'null') return
    const equal = isEqual(
      (comparison as ts.BinaryExpression).operatorToken.kind
    )
    if (other.text === 'null') {
      replace(
        comparison.getStart(),
        comparison.end,
        `${what} ${equal ? '===' : '!=='} null`
      )
      return
    }
    if (knownNotNull(comparison as ts.BinaryExpression, what)) return
    if (!isChain(operand)) {
      notes.push({
        offset: node.getStart(),
        kind: 'typeof',
        text: `\`${textOf(comparison)}\` was ${
          equal ? 'false' : 'true'
        } for null in TJS, and is ${equal ? 'true' : 'false'} here.`,
      })
      return
    }
    // `a && x !== null && typeof x == 'object'` reads as it is; next to anything else, in brackets.
    const outer = comparison.parent
    const bare = ts.isBinaryExpression(outer)
      ? outer.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        equal
        ? true
        : outer.operatorToken.kind === ts.SyntaxKind.BarBarToken
      : !ts.isPrefixUnaryExpression(outer)
    insert(
      comparison.getStart(),
      `${bare ? '' : '('}${what} ${equal ? '!== null &&' : '=== null ||'} `
    )
    if (!bare) insert(comparison.end, ')')
  }

  /** Whether null can't reach a comparison: `x != null && typeof x == 'object'`, or the line before. */
  const knownNotNull = (
    comparison: ts.BinaryExpression,
    what: string
  ): boolean => {
    let node: ts.Node = comparison
    for (; ts.isExpression(node.parent); node = node.parent) {
      const { parent } = node
      if (
        ts.isBinaryExpression(parent) &&
        parent.right === node &&
        [
          ts.SyntaxKind.AmpersandAmpersandToken,
          ts.SyntaxKind.BarBarToken,
        ].includes(parent.operatorToken.kind)
      ) {
        // Reached only when the left side was true (`&&`) or false (`||`).
        const and =
          parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        if (says(parent.left, what, and)) return true
      } else if (
        ts.isConditionalExpression(parent) &&
        ((parent.whenTrue === node && says(parent.condition, what, true)) ||
          (parent.whenFalse === node && says(parent.condition, what, false)))
      )
        return true
      else if (ts.isFunctionLike(parent)) break
    }
    while (node.parent && !ts.isStatement(node)) node = node.parent
    for (; node.parent; node = node.parent) {
      if (ts.isFunctionLike(node)) return false
      const { parent } = node
      if (ts.isIfStatement(parent)) {
        if (
          parent.thenStatement === node &&
          says(parent.expression, what, true)
        )
          return true
        if (
          parent.elseStatement === node &&
          says(parent.expression, what, false)
        )
          return true
      }
      if (!ts.isBlock(parent) && !ts.isSourceFile(parent)) continue
      const before = parent.statements.slice(
        0,
        parent.statements.indexOf(node as ts.Statement)
      )
      if (
        before.some(
          (one) =>
            ts.isIfStatement(one) &&
            leaves(one.thenStatement) &&
            says(one.expression, what, false)
        )
      )
        return true
    }
    return false
  }

  /** Whether a condition coming out `truth` means `what` isn't null. */
  const says = (
    condition: ts.Expression,
    what: string,
    truth: boolean
  ): boolean => {
    if (ts.isParenthesizedExpression(condition))
      return says(condition.expression, what, truth)
    if (
      ts.isPrefixUnaryExpression(condition) &&
      condition.operator === ts.SyntaxKind.ExclamationToken
    )
      return says(condition.operand, what, !truth)
    if (textOf(condition) === what) return truth
    if (!ts.isBinaryExpression(condition)) return false
    const { left, right, operatorToken } = condition
    const all = truth
      ? ts.SyntaxKind.AmpersandAmpersandToken
      : ts.SyntaxKind.BarBarToken
    if (operatorToken.kind === all)
      return says(left, what, truth) || says(right, what, truth)
    return (
      EQUALITY.has(operatorToken.kind) &&
      textOf(left) === what &&
      right.kind === ts.SyntaxKind.NullKeyword &&
      isEqual(operatorToken.kind) !== truth
    )
  }

  // ── Defaults ───────────────────────────────────────────────────────────────────────────

  const defaults = (fn: ts.FunctionLikeDeclaration) => {
    const [first] = fn.parameters
    if (!first) return
    const unchecked = text
      .slice(fn.parameters.pos, first.getStart())
      .includes(UNCHECKED)
    const merges: string[] = []
    for (const parameter of fn.parameters) {
      const { name, type, initializer } = parameter
      if (!initializer || type) continue
      const isLegacy =
        ts.isCallExpression(initializer) &&
        textOf(initializer.expression) === 'LegacyDefault'
      const value = isLegacy
        ? (initializer as ts.CallExpression).arguments[0]
        : initializer
      if (
        !isLegacy &&
        !unchecked &&
        ts.isIdentifier(name) &&
        ts.isObjectLiteralExpression(value) &&
        value.properties.length &&
        isChecked(fn)
      ) {
        merges.push(merge(fn, name.text, parameter, value))
        continue
      }
      const shown = typeOfExample(textOf(value), kindOf)
      // Where the default shows its type TypeScript reads it too, and better.
      if (shown.vague && !shown.opaque) insert(name.end, `: ${shown.text}`)
    }
    if (merges.length) intoBody(fn, merges)
  }

  /** A function whose `try` returns the error says so, and `tsc` then asks its callers to look. */
  const returnsError = (node: ts.TryStatement) => {
    const [only] = node.catchClause?.block.statements ?? []
    if (!only || textOf(only) !== RETURN_THE_ERROR) return
    let fn: ts.Node = node
    while (fn && !ts.isFunctionLike(fn)) fn = fn.parent
    const type = (fn as ts.FunctionLikeDeclaration | undefined)?.type
    if (!type || saysError.has(type)) return
    saysError.add(type)
    const [promised] =
      ts.isTypeReferenceNode(type) && textOf(type.typeName) === 'Promise'
        ? type.typeArguments ?? []
        : []
    insert((promised ?? type).end, ' | Error')
  }
  const saysError = new Set<ts.TypeNode>()

  /** `(at = { x: 0 })` becomes `(atGiven: { x?: number } = {})`. Returns what goes in the body. */
  const merge = (
    fn: ts.FunctionLikeDeclaration,
    name: string,
    parameter: ts.ParameterDeclaration,
    value: ts.ObjectLiteralExpression
  ): string => {
    written.add(parameter)
    const given = `${name}Given`
    const members = readExample(textOf(value))!.node
    replace(
      parameter.getStart(),
      parameter.end,
      `${given}: ${objectType(members, kindOf, true).text} = {}`
    )
    if (fn.parameters.some((p) => p !== parameter && mentions(p, name)))
      notes.push({
        offset: parameter.getStart(),
        kind: 'merge',
        text: `another parameter's default reads \`${name}\`, which is \`${given}\` there now.`,
      })
    const word = isAssigned(fn.body!, name) ? 'let' : 'const'
    return `${word} ${name} = ${mergedObject(value, given)}`
  }

  const mergedObject = (
    value: ts.ObjectLiteralExpression,
    given: string
  ): string => {
    merged += 1
    const inner: string[] = []
    const own: string[] = []
    for (const property of value.properties)
      if (
        ts.isPropertyAssignment(property) &&
        ts.isObjectLiteralExpression(property.initializer) &&
        property.initializer.properties.length
      )
        // Always there, so it isn't also written before what was given.
        inner.push(
          `${textOf(property.name)}: ${mergedObject(
            property.initializer,
            `${given}.${textOf(property.name)}`
          )}`
        )
      else own.push(textOf(property))
    return `{ ${[...own, `...${given}`, ...inner].join(', ')} }`
  }

  const intoBody = (fn: ts.FunctionLikeDeclaration, lines: string[]) => {
    const body = fn.body!
    const lineStart = text.lastIndexOf('\n', fn.getStart()) + 1
    const indent = /^[ \t]*/.exec(text.slice(lineStart))![0]
    if (!ts.isBlock(body)) {
      replace(
        (fn as ts.ArrowFunction).equalsGreaterThanToken.end,
        body.getStart(),
        ` {\n${lines
          .map((l) => `${indent}  ${l}\n`)
          .join('')}${indent}  return `
      )
      insert(body.end, `\n${indent}}`)
      return
    }
    const [first] = body.statements
    const onOneLine =
      first && !text.slice(body.getStart(), first.getStart()).includes('\n')
    insert(
      body.getStart() + 1,
      onOneLine
        ? ` ${lines.join('; ')};`
        : lines.map((line) => `\n${indent}  ${line}`).join('')
    )
  }

  // ── Tests ──────────────────────────────────────────────────────────────────────────────

  /** TJS's `toBe` compares by value, as `toEqual` does. For a string or a number they agree. */
  const matcher = (node: ts.PropertyAccessExpression) => {
    if (node.name.text !== 'toBe' || !ts.isCallExpression(node.parent)) return
    if (!/^expect\s*\(/.test(textOf(node.expression))) return
    const [expected] = node.parent.arguments
    if (expected && !isPrimitive(expected))
      replace(node.name.getStart(), node.name.end, 'toEqual')
  }

  const visit = (node: ts.Node, inTest: boolean) => {
    if (ts.isCallExpression(node)) call(node)
    else if (ts.isTypeOfExpression(node)) typeOf(node)
    else if (ts.isTryStatement(node)) returnsError(node)
    else if (ts.isFunctionLike(node) && 'body' in node && node.body)
      defaults(node as ts.FunctionLikeDeclaration)
    else if (inTest && ts.isPropertyAccessExpression(node)) matcher(node)
    else if (
      (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) &&
      kindOf((node.propertyName ?? node.name).text) === 'declared' &&
      !node.isTypeOnly
    )
      insert(node.getStart(), 'type ')
    const isGuard =
      ts.isIfStatement(node) &&
      textOf(node.expression) === 'import.meta.inlineTest'
    if (ts.isImportDeclaration(node))
      edits.push(...withoutImport(node, 'isMonadicError', text))
    ts.forEachChild(node, (child) => {
      // A default that merges is written out whole, so nothing in it is edited on its own.
      if (!written.has(child)) visit(child, inTest || isGuard)
    })
  }
  visit(file, false)
  notes.push(...testOnlyImports(file))

  for (const mark of text.matchAll(
    new RegExp(UNCHECKED.replace(/[/*]/g, '\\$&'), 'g')
  ))
    replace(mark.index, mark.index + UNCHECKED.length, '')

  const edited = applyEdits(text, edits)
  return {
    ...edited,
    notes: notes.map((note) => ({ ...note, offset: edited.at(note.offset) })),
    merged,
  }
}

const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
])

const isEqual = (kind: ts.SyntaxKind): boolean =>
  kind === ts.SyntaxKind.EqualsEqualsToken ||
  kind === ts.SyntaxKind.EqualsEqualsEqualsToken

/** A name, or members of one: reading it twice does nothing the first read didn't. */
const isChain = (node: ts.Expression): boolean =>
  ts.isIdentifier(node) ||
  node.kind === ts.SyntaxKind.ThisKeyword ||
  (ts.isPropertyAccessExpression(node) && isChain(node.expression)) ||
  (ts.isElementAccessExpression(node) &&
    isChain(node.expression) &&
    (isChain(node.argumentExpression) ||
      ts.isLiteralExpression(node.argumentExpression)))

const leaves = (node: ts.Statement): boolean =>
  ts.isReturnStatement(node) ||
  ts.isThrowStatement(node) ||
  ts.isContinueStatement(node) ||
  ts.isBreakStatement(node) ||
  (ts.isBlock(node) &&
    !!node.statements.length &&
    leaves(node.statements.at(-1)!))

/**
 * Whether TJS checks a function's arguments, and so merges its default objects: the first list
 * under "Which functions are checked" in TJS-SYNTAX.md. `to-ts.test.ts` holds this to the compiler.
 */
function isChecked(fn: ts.FunctionLikeDeclaration): boolean {
  const { parent } = fn
  if (ts.isFunctionDeclaration(fn)) return ts.isSourceFile(parent)
  if (ts.isConstructorDeclaration(fn)) return true
  if (ts.isMethodDeclaration(fn)) return !ts.isComputedPropertyName(fn.name)
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false
  if (ts.isPropertyAssignment(parent))
    return !ts.isComputedPropertyName(parent.name)
  return (
    ts.isVariableDeclaration(parent) &&
    ts.isVariableStatement(parent.parent.parent) &&
    ts.isSourceFile(parent.parent.parent.parent)
  )
}

function isPrimitive(node: ts.Expression): boolean {
  return (
    ts.isLiteralExpression(node) ||
    ts.isTemplateExpression(node) ||
    ts.isPrefixUnaryExpression(node) ||
    ts.isTypeOfExpression(node) ||
    [
      ts.SyntaxKind.TrueKeyword,
      ts.SyntaxKind.FalseKeyword,
      ts.SyntaxKind.NullKeyword,
    ].includes(node.kind) ||
    (ts.isIdentifier(node) && node.text === 'undefined') ||
    (ts.isBinaryExpression(node) &&
      isPrimitive(node.left) &&
      isPrimitive(node.right))
  )
}

const some = (node: ts.Node, test: (node: ts.Node) => boolean): boolean =>
  test(node) || !!ts.forEachChild(node, (child) => some(child, test))

const mentions = (node: ts.Node, name: string): boolean =>
  some(node, (one) => ts.isIdentifier(one) && one.text === name)

const isAssigned = (body: ts.Node, name: string): boolean =>
  some(
    body,
    (one) =>
      (ts.isBinaryExpression(one) &&
        ts.isIdentifier(one.left) &&
        one.left.text === name &&
        one.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        one.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
      ((ts.isPrefixUnaryExpression(one) || ts.isPostfixUnaryExpression(one)) &&
        [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(
          one.operator
        ) &&
        ts.isIdentifier(one.operand) &&
        one.operand.text === name)
  )

/** An import only the inline tests use still ships: it has to move into them, as `await import()`. */
function testOnlyImports(file: ts.SourceFile): Note[] {
  const imported = new Map<string, ts.Node>()
  const used = { inTests: new Set<string>(), outside: new Set<string>() }
  const visit = (node: ts.Node, inTest: boolean) => {
    if (ts.isImportDeclaration(node)) {
      const { name, namedBindings } = node.importClause ?? {}
      for (const one of [
        name,
        ...(namedBindings && ts.isNamedImports(namedBindings)
          ? namedBindings.elements.map((element) => element.name)
          : []),
      ])
        if (one) imported.set(one.text, one)
      return
    }
    if (ts.isIdentifier(node))
      used[inTest ? 'inTests' : 'outside'].add(node.text)
    const isGuard =
      ts.isIfStatement(node) &&
      node.expression.getText(file) === 'import.meta.inlineTest'
    ts.forEachChild(node, (child) => visit(child, inTest || isGuard))
  }
  visit(file, false)
  return [...imported]
    .filter(([name]) => used.inTests.has(name) && !used.outside.has(name))
    .map(([name, node]) => ({
      offset: node.getStart(file),
      kind: 'import',
      text: `only the inline tests use \`${name}\`.`,
    }))
}

/** `isMonadicError(x)` in a file that was TypeScript already, and the import it came from. */
export function dropIsMonadicError(text: string): string {
  const file = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
  const edits: Edit[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(file) === 'isMonadicError'
    )
      edits.push(...instanceOfError(node))
    ts.forEachChild(node, visit)
  }
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node)) visit(node)
    else edits.push(...withoutImport(node, 'isMonadicError', text))
  }
  return applyEdits(text, edits).text
}

function instanceOfError(node: ts.CallExpression): Edit[] {
  const [value] = node.arguments
  const [open, close] = ts.isPrefixUnaryExpression(node.parent)
    ? '()'
    : ['', '']
  return [
    { start: node.getStart(), end: value.getStart(), text: open },
    { start: value.end, end: node.end, text: ` instanceof Error${close}` },
  ]
}

function withoutImport(
  node: ts.ImportDeclaration,
  name: string,
  text: string
): Edit[] {
  const bindings = node.importClause?.namedBindings
  if (!bindings || !ts.isNamedImports(bindings)) return []
  const names = bindings.elements.map((element) => element.getText())
  const kept = names.filter((one) => one !== name)
  if (kept.length === names.length) return []
  if (kept.length || node.importClause?.name)
    return [
      {
        start: bindings.getStart(),
        end: bindings.end,
        text: `{ ${kept.join(', ')} }`,
      },
    ]
  const next = text[node.end] === '\n' ? node.end + 1 : node.end
  return [{ start: node.getStart(), end: next, text: '' }]
}
