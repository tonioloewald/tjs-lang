/**
 * Every capability call from a run is told how to stop: its last argument carries the call's
 * `signal` (0.14.5 pre-release review M-A).
 *
 * Abandoning a host call ends the run: one still running after its timeout, once told to stop,
 * halts it. That is only fair to a call that WAS told: the store and procedure calls were given no
 * signal, so a slow store ended runs that 0.14.4 let catch the timeout and retry. Parsed, so a new
 * capability call without the signal fails here by name.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'

// every shipped file of src/vm, by readdir (a hand list is where a new call would be missed)
const FILES = (readdirSync(import.meta.dir, { recursive: true }) as string[])
  .filter(
    (f) =>
      f.endsWith('.ts') &&
      !f.endsWith('.d.ts') &&
      !/\.(test|probe|bench)\.ts$/.test(f) &&
      !f.includes('.test.')
  )
  .sort()

const SYNC_DOM =
  'synchronous (the DOM and Web Storage APIs return before the call does), so never abandoned; and no entry imports atoms/browser.ts'
const ALLOWED: Record<string, string> = {
  'atoms/browser.ts › <module> › caps.querySelector': SYNC_DOM,
  'atoms/browser.ts › <module> › caps.getItem': SYNC_DOM,
  'atoms/browser.ts › <module> › caps.setItem': SYNC_DOM,
  'runtime.ts › transpileCode › ctx.capabilities.code.transpile':
    'synchronous: the host transpiles before the call returns, so it is never abandoned',
  'runtime.ts › runCode › ctx.capabilities.code.transpile':
    'synchronous: the host transpiles before the call returns, so it is never abandoned',
}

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

function capabilityCalls(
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
      /^(storeOf|procedureStoreOf)$/.test(e.expression.getText(sf))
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

describe('every capability call passes its signal', () => {
  const calls = FILES.flatMap(capabilityCalls)

  it('the scan sees the calls (apparatus)', () => {
    expect(calls.length).toBeGreaterThan(15)
    expect(calls.map((c) => c.key)).toContain(
      'runtime.ts › storeGet › storeOf(ctx).get'
    )
    expect(FILES).toContain('atoms/batteries.ts')
  })

  it('no capability call without the signal, unless listed with a reason', () => {
    expect(
      calls.filter((c) => !c.signalled && !(c.key in ALLOWED)).map((c) => c.key)
    ).toEqual([])
  })

  it('no stale entry', () => {
    const unsignalled = calls.filter((c) => !c.signalled).map((c) => c.key)
    expect(
      Object.keys(ALLOWED).filter((k) => !unsignalled.includes(k))
    ).toEqual([])
  })
})
