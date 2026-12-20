/**
 * The capability calls in the VM's shipped source and the battery atoms', PARSED: for `capability-signal.test.ts` (every
 * call passes its signal) and `egress-expansion.test.ts` (every capability method is exercised).
 * A probe, not shipped (package.json files excludes every .probe.ts), so the scans that read
 * shipped files skip it.
 */
import ts from 'typescript'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'

/**
 * The functions that hand an atom a store, as ONE pattern every parsed guard shares (re-review
 * 10, m1: three copies drifted when the VM's funnel was renamed `guestStoreOf`, and the egress
 * guard went blind to `cache`'s store calls). `STORE_ACCESSOR_CALL` is the same set, as text.
 */
export const STORE_ACCESSORS = /^(storeOf|guestStoreOf|procedureStoreOf)$/
export const STORE_ACCESSOR_CALL =
  /\b(?:storeOf|guestStoreOf|procedureStoreOf)\s*\(/

// every shipped file of src/vm, by readdir (a hand list is where a new call would be missed),
// and of src/batteries, where the battery atoms have lived since 0.15 (named relative to
// src/vm: `../batteries/atoms.ts`). They left the VM's files, not the lists.
const shipped = (f: string) =>
  f.endsWith('.ts') &&
  !f.endsWith('.d.ts') &&
  !/\.(test|probe|bench)\.ts$/.test(f) &&
  !f.includes('.test.')
export const FILES = [
  ...(readdirSync(import.meta.dir, { recursive: true }) as string[])
    .filter(shipped)
    .sort(),
  ...(
    readdirSync(join(import.meta.dir, '..', 'batteries'), {
      recursive: true,
    }) as string[]
  )
    .filter(shipped)
    .sort()
    .map((f) => `../batteries/${f}`),
]

function enclosingName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) && p.name) return p.name.text
    if (
      ts.isVariableDeclaration(p) &&
      ts.isIdentifier(p.name) &&
      p.initializer &&
      ts.isCallExpression(p.initializer) &&
      p.initializer.expression.getText() === 'defineAtom'
    )
      return p.name.text
  }
  return '<module>'
}

export function capabilityCalls(
  file: string
): Array<{ key: string; signalled: boolean }> {
  const path = join(import.meta.dir, file)
  const sf = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  )
  const decls = new Map<string, ts.Expression>()
  const collect = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer)
      decls.set(n.name.text, n.initializer)
    ts.forEachChild(n, collect)
  }
  collect(sf)
  const unwrap = (e: ts.Expression): ts.Expression => {
    while (
      ts.isAsExpression(e) ||
      ts.isNonNullExpression(e) ||
      ts.isParenthesizedExpression(e) ||
      ts.isAwaitExpression(e)
    )
      e = e.expression
    return e
  }
  const isCapability = (e: ts.Expression, depth = 0): boolean => {
    if (depth > 8) return false
    e = unwrap(e)
    const text = e.getText(sf)
    if (text.startsWith('ctx.capabilities')) return true
    if (
      ts.isCallExpression(e) &&
      STORE_ACCESSORS.test(e.expression.getText(sf))
    )
      return true
    if (ts.isIdentifier(e) && decls.has(e.text))
      return isCapability(decls.get(e.text)!, depth + 1)
    return false
  }
  const out: Array<{ key: string; signalled: boolean }> = []
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression)
      if (
        (ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
        isCapability(callee.expression)
      ) {
        const last = n.arguments[n.arguments.length - 1]
        const signalled =
          !!last &&
          ((ts.isObjectLiteralExpression(last) &&
            last.properties.some(
              (p) =>
                (ts.isPropertyAssignment(p) ||
                  ts.isShorthandPropertyAssignment(p)) &&
                p.name.getText(sf) === 'signal'
            )) ||
            (ts.isIdentifier(last) && last.text === 'call'))
        out.push({
          key: `${file} › ${enclosingName(n)} › ${callee
            .getText(sf)
            .replace(/\s+/g, '')
            .replace(/\?\./g, '.')}`,
          signalled,
        })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}
