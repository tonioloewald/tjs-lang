/**
 * NOTHING OF OURS RUNS A FILE'S TESTS BY PARSING IT (#4752).
 *
 * `parse()` and `preprocess()` run the source's `test { }` bodies unless they are given
 * `dangerouslySkipTests: true`. That is their documented default, for a caller who asks for a file to be
 * checked. A caller of ours that only wants to READ one ran its tests by accident three times: the module
 * loader (#40), the linter, and the emitter twice.
 *
 * So each use of either in what we ship, and in our scripts, is parsed: a call that passes the flag, or
 * one listed here with its reason. A use that is no call is refused, because a call through another name
 * can't be seen. (AJS source has its own parser, which has no tests to run.)
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { dirname, join, relative, resolve } from 'path'
import ts from 'typescript'
import { parse, preprocess } from './parser'

const ROOT = join(import.meta.dir, '..', '..')
const RUNNERS = new Set(['parse', 'preprocess'])
/** The modules that hand the two out. */
const SOURCES = new Set([
  'src/lang/parser.ts',
  'src/lang/transpiler.ts',
  'src/lang/index.ts',
  'src/transpiler/parser.ts',
])

/** A use without the flag, as `file: text`, and why. */
const ALLOWED: Record<string, string> = {
  'src/lang/parser.ts: preprocess(source, { dialect, moduleLoader: options.moduleLoader, filename: options.filename, dangerouslySkipTests: options.dangerouslySkipTests, })':
    "parse() hands its own caller's choice on",
}

/** Every use of the two in a file that does not pass the flag. */
function unflagged(text: string, file: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const names = new Set<string>()
  const found: string[] = []
  const say = (n: ts.Node) =>
    found.push(`${file}: ${n.getText(sf).replace(/\s+/g, ' ')}`)
  if (file === 'src/lang/parser.ts') RUNNERS.forEach((n) => names.add(n))

  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue
    const from = (st.moduleSpecifier as ts.StringLiteral).text
    if (!from.startsWith('.')) continue
    const base = resolve(ROOT, dirname(file), from)
    const target = [`${base}.ts`, join(base, 'index.ts'), base].find(
      (p) => /\.ts$/.test(p) && existsSync(p)
    )
    if (!target || !SOURCES.has(relative(ROOT, target))) continue
    const bound = st.importClause.namedBindings
    if (bound && ts.isNamespaceImport(bound)) say(st)
    else if (bound)
      for (const e of bound.elements)
        if (RUNNERS.has((e.propertyName ?? e.name).text)) names.add(e.name.text)
  }
  if (names.size === 0) return found

  const passes = (call: ts.CallExpression) =>
    call.arguments.length > 1 &&
    ts.isObjectLiteralExpression(call.arguments[1]) &&
    call.arguments[1].properties.some(
      (p) =>
        ts.isPropertyAssignment(p) &&
        p.name.getText(sf) === 'dangerouslySkipTests' &&
        p.initializer.kind === ts.SyntaxKind.TrueKeyword
    )
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) || ts.isTypeQueryNode(n)) return
    if (ts.isIdentifier(n) && names.has(n.text)) {
      const up = n.parent
      const isName =
        (ts.isPropertyAccessExpression(up) && up.name === n) || // JSON.parse
        (ts.isPropertyAssignment(up) && up.name === n) ||
        (ts.isFunctionDeclaration(up) && up.name === n) ||
        (ts.isMethodDeclaration(up) && up.name === n)
      if (!isName) {
        if (ts.isCallExpression(up) && up.expression === n) {
          if (!passes(up)) say(up)
        } else say(up)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found
}

const sources = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (e.name === 'node_modules' || e.name.startsWith('.')) return []
        const path = join(dir, e.name)
        if (e.isDirectory()) return sources(path)
        return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name)
          ? [path]
          : []
      })
    : []

describe("a caller that only reads a file does not run the file's tests", () => {
  it('apparatus: the two do run them, and the flag stops it', () => {
    const g = globalThis as any
    const source = `test 'ran' { globalThis.__ran = (globalThis.__ran ?? 0) + 1 }`
    const ran = (f: () => unknown) => {
      delete g.__ran
      f()
      const n = g.__ran ?? 0
      delete g.__ran
      return n
    }
    expect(ran(() => preprocess(source))).toBe(1)
    expect(ran(() => parse(source))).toBe(1)
    expect(ran(() => preprocess(source, { dangerouslySkipTests: true }))).toBe(
      0
    )
    expect(ran(() => parse(source, { dangerouslySkipTests: true }))).toBe(0)
  })

  it('apparatus: the scan sees each way of leaving the flag out', () => {
    const at = 'src/cli/made-up.ts'
    const head = `import { preprocess, parse as read } from '../lang/parser'\n`
    expect(
      unflagged(`${head}preprocess(s, { dangerouslySkipTests: true })`, at)
    ).toEqual([])
    expect(
      unflagged(`${head}JSON.parse(s); const o = { parse: 1 }`, at)
    ).toEqual([])
    for (const use of [
      'preprocess(s)',
      'read(s, {})',
      'read(s, { dangerouslySkipTests: false })',
      'read(s, options)',
      'const f = preprocess',
      'xs.map(preprocess)',
    ])
      expect(unflagged(head + use, at), use).toHaveLength(1)
    expect(unflagged(`import * as p from '../lang/parser'`, at)).toHaveLength(1)
    // another module's parse is another function
    expect(unflagged(`import { parse } from 'acorn'\nparse(s)`, at)).toEqual([])
  })

  it('each of ours passes it', () => {
    const files = ['src', 'bin', 'scripts', 'demo/src', 'editors'].flatMap(
      (d) => sources(join(ROOT, d))
    )
    expect(files.length).toBeGreaterThan(150) // apparatus: the trees were read
    const found = files.flatMap((f) =>
      unflagged(readFileSync(f, 'utf8'), relative(ROOT, f))
    )
    expect(found.filter((f) => !(f in ALLOWED))).toEqual([])
    // and an entry that names nothing is stale
    expect(Object.keys(ALLOWED).filter((k) => !found.includes(k))).toEqual([])
  })
})
