/**
 * tjs test - Run TJS test files
 *
 * Usage:
 *   tjs test                     Run all .test.tjs files
 *   tjs test <file>              Run specific test file
 *   tjs test <dir>               Run all .test.tjs files in directory
 *   tjs test -t <pattern>        Run tests matching pattern
 *
 * A `.test.tjs` file's TJS `test '…' { }` blocks run here, with the file's imports resolved, as
 * `tjs test file.tjs` runs any file's. A file that uses `bun:test` (`test(name, fn)`) also runs
 * under `bun test` with the TJS plugin preloaded, through temporary wrapper files, since Bun's
 * test runner only recognizes standard extensions. A run that ran nothing fails.
 */

import { findFiles, writeEmitted } from '../walk'
import {
  readdirSync,
  statSync,
  unlinkSync,
  rmdirSync,
  existsSync,
  mkdirSync,
} from 'fs'
import { join, dirname, resolve, relative } from 'path'
import { spawn } from 'bun'
import { parse as parseModule } from 'acorn'
import {
  tallyTestResults,
  testLabel,
  isCouldNotRun,
  type TestResultLike,
} from '../test-report'
import { needsAsyncRun, runTestsAsync } from '../async-tests'
import { moduleLoaderFor } from '../../lang/module-loader'
import { print, printError } from '../print'
import { sourceKindForFilename } from '../../lang/dialect'

export interface TestOptions {
  pattern?: string // -t, --test-name-pattern
  timeout?: number // --timeout
  watch?: boolean // --watch
  coverage?: boolean // --coverage
  bail?: number // --bail
  /** A module already imported (`--preload`, #4920), which `bun test` preloads too */
  preload?: string
}

/** Every `.test.tjs` under `dir`. See `findFiles` for the two exclusions it applies. */
function findTestFiles(dir: string): string[] {
  return findFiles(dir, (name) => name.endsWith('.test.tjs'))
}

// Get the plugin path relative to cwd
function getPluginPath(): string {
  // Find the tjs-plugin relative to this file
  const pluginPath = resolve(
    dirname(import.meta.path),
    '../../bun-plugin/tjs-plugin.ts'
  )
  return pluginPath
}

// Create temporary wrapper directory
function getTempDir(): string {
  const tempDir = join(process.cwd(), '.tjs-test-temp')
  if (!existsSync(tempDir)) {
    mkdirSync(tempDir, { recursive: true })
  }
  return tempDir
}

// Generate wrapper .test.ts files that import .test.tjs files
function generateWrappers(testFiles: string[], tempDir: string): string[] {
  const wrappers: string[] = []

  for (const testFile of testFiles) {
    const relativePath = relative(tempDir, testFile)

    // Handle potential name collisions by including directory info
    const uniqueName = testFile
      .replace(process.cwd(), '')
      .replace(/[/\\]/g, '_')
      .replace('.test.tjs', '.test.ts')
      .replace(/^_/, '')
    const uniqueWrapperPath = join(tempDir, uniqueName)

    const wrapperContent = `// Auto-generated wrapper for TJS test\nimport '${relativePath}';\n`
    // Shared boundary — see `writeEmitted`. Consistency over exception: a guard that
    // allows "but this one is internal" is a guard that grows exceptions.
    writeEmitted(uniqueWrapperPath, wrapperContent)
    wrappers.push(uniqueWrapperPath)
  }

  return wrappers
}

// Clean up wrapper files
function cleanupWrappers(wrappers: string[], tempDir: string): void {
  for (const wrapper of wrappers) {
    try {
      unlinkSync(wrapper)
    } catch {
      // Ignore cleanup errors
    }
  }

  // Remove the temp directory if empty. This was `unlinkSync`, which cannot remove a
  // directory, so every run left `.tjs-test-temp/` behind in the user's project.
  try {
    const remaining = readdirSync(tempDir)
    if (remaining.length === 0) {
      rmdirSync(tempDir)
    }
  } catch {
    // Ignore
  }
}

/** A file's inline test results, or the error that stopped its transpile. */
async function inlineResults(
  file: string
): Promise<{ results: TestResultLike[]; code: string } | { error: string }> {
  const { readFileSync } = await import('fs')
  const { tjs, dialectForSource } = await import('../../lang')
  try {
    const source = readFileSync(file, 'utf-8')
    const moduleLoader = moduleLoaderFor(file, source, file)
    const result = tjs(source, {
      filename: file,
      dialect: dialectForSource(file, source),
      moduleLoader,
      runTests: 'report',
    })
    let results: TestResultLike[] = result.testResults ?? []
    // The build-time run is synchronous; a module it could not execute (an `await`) runs the
    // way the page runs it (#3828).
    if (needsAsyncRun(results, result.code))
      results =
        (await runTestsAsync(result, { filename: file, moduleLoader })) ??
        results
    return { results, code: result.code }
  } catch (e: any) {
    return { error: e.message }
  }
}

/**
 * Print one file's results. Under `tjs test` a `test` block that could not run is a failure,
 * with the reason (`isCouldNotRun`); a signature example that could not run stays `?`.
 * Returns the number of failures.
 */
function reportInline(file: string, results: TestResultLike[]): number {
  const { passed, inconclusive, failed } = tallyTestResults(results, {
    blocksMustRun: true,
  })
  for (const r of results) if (r.passed) print(`  ✓ ${testLabel(r)}`)
  for (const r of inconclusive)
    print(`  ? ${testLabel(r)} — inconclusive: ${r.error ?? ''}`)
  for (const r of failed)
    printError(
      `  ✗ ${testLabel(r)} — ${
        isCouldNotRun(r)
          ? `could not run: ${r.error ?? ''}`
          : r.error ?? 'failed'
      }`
    )
  const couldNotRun = failed.filter(isCouldNotRun).length
  print(
    `\n${file}: ${passed} passed, ${failed.length} failed` +
      (couldNotRun ? ` (${couldNotRun} could not run)` : '') +
      (inconclusive.length ? `, ${inconclusive.length} inconclusive` : '')
  )
  return failed.length
}

/**
 * Does the emitted module use `bun:test` (an import from it, or `test(name, fn)`,
 * `it(…)`, `describe(…)` calls)? Those tests run under `bun test`. TJS's own `test 'name' { }`
 * blocks never reach the emitted code, so they cannot be mistaken for one.
 */
function usesBunTest(code: string): boolean {
  let program: any
  try {
    program = parseModule(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowAwaitOutsideFunction: true,
    })
  } catch {
    return false
  }
  const RUNNER = new Set(['test', 'it', 'describe'])
  const visit = (node: any): boolean => {
    if (!node || typeof node !== 'object') return false
    if (Array.isArray(node)) return node.some(visit)
    if (node.type === 'ImportDeclaration' && node.source?.value === 'bun:test')
      return true
    if (node.type === 'CallExpression') {
      let callee = node.callee
      while (callee?.type === 'MemberExpression') callee = callee.object
      if (callee?.type === 'Identifier' && RUNNER.has(callee.name)) return true
    }
    for (const key of Object.keys(node))
      if (key !== 'loc' && typeof node[key] === 'object' && visit(node[key]))
        return true
    return false
  }
  return visit(program.body)
}

/**
 * Run the inline `test '…' { }` blocks (and signature tests) of one source file.
 *
 * These run at TRANSPILE time — `tjs()` executes them and returns `testResults` — so this
 * needs no test runner and no wrapper file. Reports every result and exits non-zero if any
 * test failed, if a `test` block could not run (#4583), or if the file has no tests at all:
 * a run that tested nothing is not a pass.
 *
 * A SIGNATURE example that could not run is reported `?` and does not fail the run
 * (PRINCIPLES.md: an example that cannot be evaluated is inconclusive).
 */
async function runInlineTests(file: string): Promise<void> {
  const got = await inlineResults(file)
  if ('error' in got) {
    printError(`✗ ${file}: ${got.error}`)
    // its types are not TJS's, and "Unexpected token" doesn't say so
    if (sourceKindForFilename(file) === 'ts')
      printError(
        `  ${relative(
          process.cwd(),
          file
        )} is TypeScript. To run its tests, convert it: ` +
          `tjs convert ${relative(process.cwd(), file)}`
      )
    process.exit(1)
  }
  if (got.results.length === 0) {
    printError(
      `✗ ${file}: no tests to run (no \`test\` blocks or signature examples)`
    )
    process.exit(1)
  }
  if (reportInline(file, got.results) > 0) process.exit(1)
}

export async function test(
  input?: string,
  options: TestOptions = {}
): Promise<void> {
  const pluginPath = getPluginPath()

  // Determine what to test
  let testFiles: string[]

  if (!input) {
    // Find all .test.tjs files in current directory
    testFiles = findTestFiles(process.cwd())
  } else if (input.endsWith('.test.tjs')) {
    // Single test file
    testFiles = [resolve(input)]
  } else if (existsSync(input) && statSync(input).isDirectory()) {
    // Directory
    testFiles = findTestFiles(resolve(input))
  } else if (existsSync(input)) {
    // A source file that is not a `.test.tjs` wrapper — run ITS INLINE TESTS, which is
    // what CLAUDE.md has always documented this command as doing and what it never did.
    //
    // It used to fall through to the branch below and reinterpret the path as a bun-test
    // filter pattern, so `tjs test greeting.tjs` printed "No .test.tjs files found" and
    // exited **0** — indistinguishable from a passing run, and identical to what a
    // nonexistent path produced. A command that reports success while testing nothing is
    // worse than one that errors, and this is the command a CI job or a reader following
    // the docs types first.
    await runInlineTests(resolve(input))
    return
  } else {
    // Not a path at all — a filter pattern for bun test over discovered files.
    printError(`✗ No such file or directory: ${input}`)
    process.exit(1)
  }

  if (testFiles.length === 0) {
    // Exiting 0 here is the same vacuous-success trap: a mis-pathed directory in CI would
    // pass forever while running nothing.
    printError(
      input
        ? `✗ No .test.tjs files found in ${input}`
        : '✗ No .test.tjs files found'
    )
    process.exit(1)
  }

  print(`Found ${testFiles.length} TJS test file(s)`)

  // Each file's TJS `test` blocks run here, with its imports (#4583); only a file that uses
  // `bun:test` (`test(name, fn)`, `describe`) goes to `bun test`. Every file went there before,
  // where the plugin strips `test` blocks, so a file of them ran nothing and passed:
  // "0 pass, 0 fail", exit 0.
  const pattern = options.pattern ? new RegExp(options.pattern) : null
  let failures = 0
  const bunFiles: string[] = []
  for (const file of testFiles) {
    const got = await inlineResults(file)
    if ('error' in got) {
      printError(`✗ ${file}: ${got.error}`)
      failures++
      continue
    }
    const results = pattern
      ? got.results.filter((r) => pattern.test(String(r.description ?? '')))
      : got.results
    const bun = usesBunTest(got.code)
    if (bun) bunFiles.push(file)
    if (results.length > 0) failures += reportInline(file, results)
    else if (!bun && !pattern) {
      printError(
        `✗ ${file}: no tests (no \`test\` blocks, signature examples or bun:test tests)`
      )
      failures++
    }
  }
  if (bunFiles.length === 0) {
    if (failures > 0) process.exit(1)
    return
  }
  testFiles = bunFiles

  // Generate wrapper files
  const tempDir = getTempDir()
  const wrappers = generateWrappers(testFiles, tempDir)

  try {
    // Build bun test command
    const args = ['test', '--preload', pluginPath]
    if (options.preload) args.push('--preload', options.preload)

    if (options.pattern) {
      args.push('--test-name-pattern', options.pattern)
    }
    if (options.timeout) {
      args.push('--timeout', String(options.timeout))
    }
    if (options.coverage) {
      args.push('--coverage')
    }
    if (options.bail !== undefined) {
      args.push('--bail', String(options.bail))
    }

    // Add wrapper files
    args.push(...wrappers)

    // Run bun test
    const proc = spawn({
      cmd: ['bun', ...args],
      cwd: process.cwd(),
      stdout: 'inherit',
      stderr: 'inherit',
    })

    const exitCode = await proc.exited

    // Cleanup
    cleanupWrappers(wrappers, tempDir)

    if (exitCode !== 0) {
      process.exit(exitCode)
    }
    if (failures > 0) process.exit(1)
  } catch (error) {
    // Cleanup on error
    cleanupWrappers(wrappers, tempDir)
    throw error
  }
}
