/**
 * Generates `src/lang/known-globals.ts`: the CLOSED set of global names a `.tjs` file may use
 * without declaring them, which the linter's `no-undef` rule checks a name against (#4735).
 *
 * Run `bun run build:globals`. NOT part of `make`, like `build:css-properties`: the inputs are
 * other packages' type declarations, which move when those packages are upgraded, not when our
 * sources change. `known-globals.test.ts` re-renders the file from what is installed and fails
 * when the two disagree, so an upgrade that adds a global says so; re-run this and review the
 * diff.
 *
 * ## Sources, and why these
 *
 * A `.tjs` file can run in a browser, a worker, Node or Bun, and the linter does not know which,
 * so the set is their UNION. A name is reported only if no target has it: a typo, or a flag a
 * build forgot to define. The answer must not depend on the host running the check, so the set
 * is read from declarations, never from the host's `globalThis`.
 *
 * 1. **TypeScript's `lib.esnext.full.d.ts`**, followed through its `/// <reference lib>` chain:
 *    the ECMAScript globals plus the DOM, DOM iterable, WebWorker imports and ScriptHost libs.
 * 2. **`@types/node`**: `process`, `Buffer`, `require`, `__dirname`, and the rest.
 * 3. **`bun-types`**: `Bun`, and what Bun adds.
 *
 * Only VALUES count. `declare var|let|const|function|class|enum`, and a `declare namespace` that
 * contains a value (`Intl`, `WebAssembly`, `CSS`). An interface or a type-only namespace
 * (`NodeJS`) names nothing at run time, so using it is a ReferenceError and stays reported.
 * In a module file, only what sits inside `declare global { }` is global.
 *
 * Added by hand, because no declaration file can declare them: `undefined` and `globalThis`.
 *
 * `render()` is pure (the test imports it); the write happens only when this file is the entry
 * point.
 */
import ts from 'typescript'
import {
  readFileSync,
  readdirSync,
  statSync,
  existsSync,
  writeFileSync,
} from 'node:fs'
import { join, dirname } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const NODE_MODULES = join(ROOT, 'node_modules')

/** Names no declaration file declares, because the language itself provides them. */
const INTRINSIC = ['undefined', 'globalThis']

const isDeclareOrGlobal = (node: ts.Node, inGlobal: boolean) =>
  inGlobal ||
  !!ts
    .getModifiers(node as ts.HasModifiers)
    ?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)

/**
 * Does a namespace body declare anything that exists at run time? A `var`, `function` or
 * `enum` does. A `class` alone does not count: `@types/node` declares classes inside
 * `namespace NodeJS` to name types (`NodeJS.Timeout`), and there is no `NodeJS` at run time.
 */
function hasValues(body: ts.ModuleBody | undefined): boolean {
  if (!body) return false
  if (ts.isModuleDeclaration(body)) return hasValues(body.body)
  if (!ts.isModuleBlock(body)) return false
  return body.statements.some(
    (s) =>
      ts.isVariableStatement(s) ||
      ts.isFunctionDeclaration(s) ||
      ts.isEnumDeclaration(s) ||
      (ts.isModuleDeclaration(s) && hasValues(s.body))
  )
}

/** The global VALUE names one declaration file declares. */
export function globalsOf(fileName: string, text: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false)
  const isModule = sf.statements.some(
    (s) =>
      ts.isImportDeclaration(s) ||
      ts.isExportDeclaration(s) ||
      ts.isExportAssignment(s) ||
      ts.isImportEqualsDeclaration(s)
  )
  const out: string[] = []
  const visit = (statements: readonly ts.Statement[], inGlobal: boolean) => {
    for (const s of statements) {
      if (ts.isModuleDeclaration(s)) {
        const global = (s.flags & ts.NodeFlags.GlobalAugmentation) !== 0
        if (global && s.body && ts.isModuleBlock(s.body)) {
          visit(s.body.statements, true)
        } else if (ts.isStringLiteral(s.name)) {
          // `declare module 'fs' { … }`: its own names are the module's; only a
          // `global { }` inside it reaches the global scope.
          if (s.body && ts.isModuleBlock(s.body))
            for (const inner of s.body.statements)
              if (
                ts.isModuleDeclaration(inner) &&
                (inner.flags & ts.NodeFlags.GlobalAugmentation) !== 0 &&
                inner.body &&
                ts.isModuleBlock(inner.body)
              )
                visit(inner.body.statements, true)
        } else if (
          (inGlobal || !isModule) &&
          isDeclareOrGlobal(s, inGlobal) &&
          hasValues(s.body)
        ) {
          out.push(s.name.text)
        }
        continue
      }
      if (!inGlobal && isModule) continue
      // `declare global { export import Bun = BunModule }`: how bun-types declares `Bun`.
      if (inGlobal && ts.isImportEqualsDeclaration(s)) {
        out.push(s.name.text)
        continue
      }
      if (!isDeclareOrGlobal(s, inGlobal)) continue
      if (ts.isVariableStatement(s)) {
        for (const d of s.declarationList.declarations)
          if (ts.isIdentifier(d.name)) out.push(d.name.text)
      } else if (
        (ts.isFunctionDeclaration(s) ||
          ts.isClassDeclaration(s) ||
          ts.isEnumDeclaration(s)) &&
        s.name
      ) {
        out.push(s.name.text)
      }
    }
  }
  visit(sf.statements, false)
  return out
}

/** TypeScript's lib files, from `lib.esnext.full.d.ts` through every `/// <reference lib>`. */
function tsLibFiles(): string[] {
  const libDir = join(NODE_MODULES, 'typescript', 'lib')
  const seen = new Set<string>()
  const queue = ['esnext.full']
  while (queue.length) {
    const lib = queue.shift()!
    if (seen.has(lib)) continue
    seen.add(lib)
    const text = readFileSync(join(libDir, `lib.${lib}.d.ts`), 'utf8')
    for (const m of text.matchAll(/\/\/\/\s*<reference\s+lib="([^"]+)"/g))
      queue.push(m[1].toLowerCase())
  }
  return [...seen].sort().map((lib) => join(libDir, `lib.${lib}.d.ts`))
}

/**
 * Files that declare globals only a test runner provides. bun-types' `test-globals.d.ts`
 * (`test`, `it`, `describe`, `expect`) says so itself: "Do not include this file in
 * ./index.d.ts"; it is loaded only by a test file's triple-slash directive. A `.tjs` test block
 * gets `expect` from TJS's own harness, and its body is not linted.
 */
const TEST_ONLY = new Set(['test-globals.d.ts', 'vitest-globals.d.ts'])

/** Every `.d.ts` under a package directory. */
function dtsFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const f of readdirSync(d).sort()) {
      if (f === 'node_modules' || TEST_ONLY.has(f)) continue
      const p = join(d, f)
      if (statSync(p).isDirectory()) walk(p)
      else if (f.endsWith('.d.ts')) out.push(p)
    }
  }
  walk(dir)
  return out
}

const versionOf = (pkg: string) =>
  JSON.parse(readFileSync(join(NODE_MODULES, pkg, 'package.json'), 'utf8'))
    .version as string

/** The sources, with each one's version, and the names each contributes. */
export function collect(): {
  sources: Array<{ name: string; version: string; count: number }>
  names: string[]
} {
  const groups: Array<{ name: string; files: string[] }> = [
    { name: 'typescript (lib.esnext.full.d.ts)', files: tsLibFiles() },
    {
      name: '@types/node',
      files: dtsFiles(join(NODE_MODULES, '@types', 'node')),
    },
    { name: 'bun-types', files: dtsFiles(join(NODE_MODULES, 'bun-types')) },
  ]
  const all = new Set<string>(INTRINSIC)
  const sources = groups.map(({ name, files }) => {
    const pkg = name.split(' ')[0]
    const mine = new Set<string>()
    for (const f of files)
      for (const n of globalsOf(f, readFileSync(f, 'utf8'))) mine.add(n)
    const before = all.size
    for (const n of mine) all.add(n)
    return { name, version: versionOf(pkg), count: all.size - before }
  })
  return { sources, names: [...all].sort() }
}

/** The generated module's text. Pure. */
export function render(c: ReturnType<typeof collect>): string {
  const list = c.names.join(' ')
  const lines: string[] = []
  // One string, split once: a 1,800-entry array literal costs more bytes in every bundle.
  for (let i = 0; i < list.length; ) {
    let end = Math.min(list.length, i + 92)
    if (end < list.length) end = list.lastIndexOf(' ', end) + 1 || end
    lines.push(`  '${list.slice(i, end)}'`)
    i = end
  }
  return `/**
 * GENERATED by \`bun run build:globals\` (scripts/build-globals.ts). Never hand-edit:
 * \`known-globals.test.ts\` compares this file to a fresh render and fails on a difference.
 *
 * The global VALUE names a \`.tjs\` file may use without declaring them, for the linter's
 * \`no-undef\` rule (#4735): the union of a browser, a worker, Node and Bun.
 *
 * Sources (names each added, in order):
${c.sources.map((s) => ` *   ${s.name} ${s.version}: ${s.count}`).join('\n')}
 *   by hand: ${INTRINSIC.join(', ')}
 */
const NAMES =
${lines.join(' +\n')}

let set: ReadonlySet<string> | undefined

/** Is \`name\` a global some target provides? */
export function isKnownGlobal(name: string): boolean {
  set ??= new Set(NAMES.split(' '))
  return set.has(name)
}

/** Every name, sorted (for "did you mean"). */
export const knownGlobalNames = (): readonly string[] => NAMES.split(' ')

/** How many names the set holds (${c.names.length}). */
export const KNOWN_GLOBAL_COUNT = ${c.names.length}
`
}

if (import.meta.main) {
  const out = join(ROOT, 'src', 'lang', 'known-globals.ts')
  if (!existsSync(dirname(out))) throw new Error(`no ${dirname(out)}`)
  const c = collect()
  writeFileSync(out, render(c))
  console.log(
    `wrote ${out}: ${c.names.length} names (${c.sources
      .map((s) => `${s.name} +${s.count}`)
      .join(', ')})`
  )
}
