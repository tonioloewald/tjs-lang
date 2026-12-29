/** Converts a whole repo in place: its `.tjs` files, what names them, and its settings. */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { tjs } from '../../src/lang'
import { moduleLoaderFor } from '../../src/lang/module-loader'
import ts from 'typescript'
import { blankDocComments, maskLiterals } from '../../src/strip-comments'
import { needsAsyncRun, runTestsAsync } from '../../src/cli/async-tests'
import type { TestResultLike } from '../../src/cli/test-report'
import { applyEdits, lineAt } from './edits'
import { dropIsMonadicError, writeMeaning } from './meaning'
import { firstDifference } from './same-program'
import {
  CannotConvert,
  toTypeScriptSyntax,
  TYPE_DECLARATION,
  type NoteKind,
} from './syntax'
import type { KindOf } from './types'

export interface Finding {
  file: string
  line: number
  kind: NoteKind | 'mention'
  text: string
}

export interface Converted {
  /** The new files, relative to the repo. */
  files: string[]
  /** What couldn't be converted, which stays as it was. */
  left: Finding[]
  findings: Finding[]
  examples: number
  merged: number
}

const git = (repo: string, ...args: string[]): string => {
  const run = Bun.spawnSync(['git', '-C', repo, ...args])
  if (run.exitCode) throw new Error(run.stderr.toString().trim())
  return run.stdout.toString()
}

const lines = (text: string) => text.split('\n').filter(Boolean)

/** The `Type`s each file declares, and which names each file may use as types. */
function typesOf(repo: string, files: string[]): (file: string) => KindOf {
  const declared = new Map<string, Set<string>>()
  const sources = new Map<string, { plain: string; code: string }>()
  for (const file of files) {
    const plain = blankDocComments(readFileSync(join(repo, file), 'utf8'))
    const code = maskLiterals(plain)
    sources.set(file, { plain, code })
    declared.set(
      file,
      new Set([...code.matchAll(TYPE_DECLARATION)].map((found) => found[2]))
    )
  }
  return (file) => {
    const { plain, code } = sources.get(file)!
    const types = new Set(declared.get(file))
    const values = new Set<string>()
    for (const found of code.matchAll(
      /\bimport\s*\{([^}]*)\}\s*from\s*(['"])/g
    )) {
      const at = found.index + found[0].length
      const from = plain.slice(at, plain.indexOf(found[2], at))
      const target = declared.get(join(dirname(file), from))
      for (const item of found[1].split(',')) {
        const [name, as = name] = item.trim().split(/\s+as\s+/)
        if (target?.has(name)) types.add(as)
        else if (target) values.add(as)
      }
    }
    for (const found of code.matchAll(/\b(?:const|let|function)\s+([A-Z]\w*)/g))
      values.add(found[1])
    // A capitalised name from anywhere else is a class: `HTMLElement`, or a package's.
    return (name) =>
      types.has(name)
        ? 'declared'
        : /^[A-Z]\w*[a-z]/.test(name) && !values.has(name)
        ? 'class'
        : 'value'
  }
}

/** The functions of a file whose worked example runs and passes, as `tjs check` runs them. */
async function provenExamples(
  file: string,
  source: string
): Promise<Set<string>> {
  const filename = basename(file)
  const moduleLoader = moduleLoaderFor(file, source, filename)
  const result = tjs(source, {
    filename,
    dialect: 'tjs',
    moduleLoader,
    runTests: 'report',
  })
  let results: TestResultLike[] = result.testResults ?? []
  if (needsAsyncRun(results, result.code))
    results =
      (await runTestsAsync(result, { filename, moduleLoader })) ?? results
  return new Set(
    results
      .filter((one) => one.passed)
      .map(
        (one) => /^([\w$]+) signature example$/.exec(one.description ?? '')?.[1]
      )
      .filter((name) => name !== undefined)
  )
}

export async function convertRepo(where: string): Promise<Converted> {
  const repo = resolve(where)
  if (git(repo, 'status', '--porcelain').trim())
    throw new Error(
      `${repo} has uncommitted changes. Commit or put them aside first: this rewrites files in place.`
    )
  const files = lines(git(repo, 'ls-files', '*.tjs'))
  if (!files.length) throw new Error(`${repo} has no .tjs files`)
  const typesFor = typesOf(repo, files)

  const out: Converted = {
    files: [],
    left: [],
    findings: [],
    examples: 0,
    merged: 0,
  }
  const written = new Map<string, string>()
  for (const file of files) {
    const source = readFileSync(join(repo, file), 'utf8')
    const kindOf = typesFor(file)
    const target = file.replace(/\.tjs$/, '.ts')
    try {
      if (existsSync(join(repo, target)))
        throw new CannotConvert(1, `${basename(target)} is there already`)
      const proven = await provenExamples(join(repo, file), source)
      const syntax = toTypeScriptSyntax(source, {
        kindOf,
        proven: (name) => proven.has(name),
      })
      const meaning = writeMeaning(syntax.text, kindOf)
      const difference = firstDifference(source, syntax.text, kindOf)
      if (difference)
        throw new CannotConvert(
          1,
          `the TypeScript isn't the same program, which is a bug in to-ts: ${difference}`
        )
      written.set(target, meaning.text)
      out.examples += proven.size
      out.merged += meaning.merged
      for (const { offset, kind, text } of [
        ...syntax.notes.map((n) => ({ ...n, offset: meaning.at(n.offset) })),
        ...meaning.notes,
      ])
        out.findings.push({
          file: target,
          line: lineAt(meaning.text, offset),
          kind,
          text,
        })
    } catch (error) {
      if (!(error instanceof CannotConvert)) throw error
      out.left.push({
        file,
        line: error.line,
        kind: 'mention',
        text: error.message,
      })
    }
  }

  // All or nothing: half a repo in each language is a state nobody asked for.
  if (out.left.length) return out
  for (const [file, text] of written) {
    writeFileSync(join(repo, file), text)
    unlinkSync(join(repo, file.replace(/\.ts$/, '.tjs')))
    out.files.push(file)
  }
  out.findings.push(
    ...settings(repo, files),
    ...defineInBuilds(repo),
    ...renameMentions(repo, files)
  )
  return out
}

const RENAMED_IN = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.json',
  '.css',
  '.toml',
])

/**
 * `./iban.tjs` is `./iban.ts` now, in imports, comments and settings alike. What still says `.tjs`
 * after that (a glob, a test of file names, a page of documentation) is a finding.
 */
function renameMentions(repo: string, files: string[]): Finding[] {
  const names = new Set(files.map((file) => basename(file, '.tjs')))
  const findings: Finding[] = []
  const tracked = [
    ...lines(git(repo, 'ls-files')),
    ...lines(git(repo, 'ls-files', '--others', '--exclude-standard')),
  ]
  for (const file of new Set(tracked)) {
    const path = join(repo, file)
    const extension = extname(file)
    const isProse = extension === '.md'
    if (!isProse && !RENAMED_IN.has(extension)) continue
    if (
      !existsSync(path) ||
      /(?:^|\/)(?:package-lock\.json|bun\.lock)$/.test(file)
    )
      continue
    const before = readFileSync(path, 'utf8')
    if (!/\.tjs\b|\btjs(?:-lang)?\b|tjsPlugin/.test(before)) continue
    if (isProse) {
      const count = before.split(/\.tjs\b/).length - 1
      if (count)
        findings.push({
          file,
          line: lineAt(before, before.search(/\.tjs\b/)),
          kind: 'mention',
          text: `names a .tjs file${count > 1 ? `, ${count} times` : ''}`,
        })
      continue
    }
    let after = before.replace(/([\w-]+)\.tjs\b/g, (all, name) =>
      names.has(name) ? `${name}.ts` : all
    )
    if (extension === '.ts' && after.includes('isMonadicError('))
      after = dropIsMonadicError(after)
    if (after !== before) writeFileSync(path, after)
    after.split('\n').forEach((line, index) => {
      if (
        /\.tjs\b|['"]tjs-lang\b|tjsPlugin|\btjs (?:check|test|run|emit)\b/.test(
          line
        )
      )
        findings.push({
          file,
          line: index + 1,
          kind: 'mention',
          text: `\`${line.trim().slice(0, 160)}\``,
        })
    })
  }
  return findings
}

const NO_TESTS = `'import.meta.inlineTest': 'false'`

/** Every `Bun.build({ … })` of the repo, told to leave the inline tests out. */
function defineInBuilds(repo: string): Finding[] {
  const findings: Finding[] = []
  for (const name of lines(git(repo, 'ls-files', '*.ts', '*.js', '*.mjs'))) {
    const path = join(repo, name)
    if (!existsSync(path)) continue
    const text = readFileSync(path, 'utf8')
    if (!text.includes('Bun.build(')) continue
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
    const edits: Array<{ start: number; end: number; text: string }> = []
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.getText() === 'Bun.build'
      ) {
        const [options] = node.arguments
        const define =
          options &&
          ts.isObjectLiteralExpression(options) &&
          options.properties.find((one) => one.name?.getText() === 'define')
        const at =
          !options || !ts.isObjectLiteralExpression(options)
            ? null
            : !define
            ? options
            : ts.isPropertyAssignment(define) &&
              ts.isObjectLiteralExpression(define.initializer)
            ? define.initializer
            : null
        if (at)
          edits.push({
            start: at.getStart() + 1,
            end: at.getStart() + 1,
            text: define ? ` ${NO_TESTS},` : `\n    define: { ${NO_TESTS} },`,
          })
        else
          findings.push({
            file: name,
            line: lineAt(text, node.getStart()),
            kind: 'mention',
            text: `this build needs define: { ${NO_TESTS} }`,
          })
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
    if (edits.length) writeFileSync(path, applyEdits(text, edits).text)
  }
  return findings
}

const BUNFIG = `# import.meta.inlineTest is Bun's test functions while \`bun test\` runs, and nothing otherwise.
[define]
"import.meta.inlineTest" = "globalThis.__inlineTest"

[test]
preload = ["tosijs-ui/inline-tests"]
`

const COLLECTOR = `// Runs the tests written inside the source files (\`if (import.meta.inlineTest)\` and \`@example\`).
import { collectInlineTests } from 'tosijs-ui/inline-tests'

await collectInlineTests('src')
`

const TSCONFIG = `{
  "compilerOptions": {
    "target": "esnext",
    "module": "esnext",
    "moduleResolution": "bundler",
    "lib": ["ESNext", "DOM", "DOM.Iterable"],
    "types": ["bun"],
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "resolveJsonModule": true,
    "skipLibCheck": true
  },
  "include": ["src"]
}
`

/** What a repo needs to run its inline tests and be type-checked, where it has nothing of its own. */
function settings(repo: string, files: string[]): Finding[] {
  const bunfig = join(repo, 'bunfig.toml')
  const is = existsSync(bunfig) ? readFileSync(bunfig, 'utf8') : ''
  const findings: Finding[] = []
  if (
    !is.replace(/\[test\]|preload\s*=\s*\["tjs-lang\/bun-plugin"\]/g, '').trim()
  )
    writeFileSync(bunfig, BUNFIG)
  else
    findings.push({
      file: 'bunfig.toml',
      line: 1,
      kind: 'mention',
      text: 'has settings of its own: add the define and the preload that inline tests need, and drop tjs-lang/bun-plugin',
    })
  const collector = join(
    repo,
    dirname(files[0]).split('/')[0],
    'inline.test.ts'
  )
  if (!existsSync(collector)) writeFileSync(collector, COLLECTOR)
  const tsconfig = join(repo, 'tsconfig.json')
  if (!existsSync(tsconfig)) writeFileSync(tsconfig, TSCONFIG)
  return findings
}
