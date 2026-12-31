/**
 * Run a module's tests the way the page does, asynchronously, when the build-time run could not
 * (#3828, 2026-11-14).
 *
 * `tjs()` is synchronous, so its build-time test run cannot execute a module containing a
 * top-level `await` or a test body that awaits: every test came back inconclusive, and a genuinely
 * failing test in the same file was hidden with them. The page runs tests with the async runner
 * `tjs()` also returns (`testRunner`); the CLI now does the same when the build-time run reports
 * that the module could not execute.
 *
 * A module with `import` statements gets its imports the way the build-time run gets them
 * (#4583): pass the `filename` and `moduleLoader` it was transpiled with, and `prepareTestImports`
 * evaluates and binds them. Without them, such a module cannot run here, and its tests stay as the
 * build-time run left them.
 */
import { testUtils } from '../lang/tests'
import { prepareTestImports } from '../lang/emitters/js'
import { stripModuleSyntaxParsed } from '../lang/strip-exports'
import type { TestResultLike } from './test-report'
import { parse, type Node } from 'acorn'
import { simple } from 'acorn-walk'
import { dirname, resolve } from 'node:path'

const MODULE_FAILED = /^Module could not be executed for testing/

/** Does the module `await` at its top level? */
function awaitsAtTop(code: string): boolean {
  const parses = (allowAwaitOutsideFunction: boolean) => {
    try {
      // as a script: a module may always await at its top
      parse(
        stripModuleSyntaxParsed(code, { keepTopLevelAwait: true }) ?? code,
        {
          ecmaVersion: 'latest',
          sourceType: 'script',
          allowAwaitOutsideFunction,
        }
      )
      return true
    } catch {
      return false
    }
  }
  return /\bawait\b/.test(code) && !parses(false) && parses(true)
}

const moduleFailed = (r: TestResultLike): boolean =>
  !!r.inconclusive && MODULE_FAILED.test(String(r.error ?? ''))

/**
 * The build-time run could not execute the module, so the async runner may do better. One that awaits at
 * its top says so only by what is missing after: a test read a constant that was never set (#4614), or a
 * variable before it was.
 */
function needsAsyncRun(results: TestResultLike[], code: string): boolean {
  return (
    results.some(moduleFailed) ||
    (results.some((r) => !r.passed) && awaitsAtTop(code))
  )
}

/** What the module was transpiled with, and where it is, if `filename` is only its name. */
interface TestImports {
  filename: string
  moduleLoader: unknown
  path?: string
}

/**
 * What the module's tests came to: the build-time run's results, or the async runner's where it does better.
 *
 * Where the module can't run that way either, what the build-time run found STANDS. A page that waits for
 * something only a browser has, or loads a file that isn't there, had a failing test and a failing example
 * replaced by "could not be executed", which is no failure, and `tjs check` passed it.
 */
export async function settledResults(
  results: TestResultLike[],
  result: { code: string; testRunner?: string },
  imports?: TestImports
): Promise<TestResultLike[]> {
  if (!needsAsyncRun(results, result.code)) return results
  const again = await runTestsAsync(result, imports)
  if (!again) return results
  return again.some(moduleFailed) && results.some((r) => !r.inconclusive)
    ? results
    : again
}

/** How long a module's tests may take, in all. */
const RUN_LIMIT_MS = 30_000

/**
 * `run`, or a refusal where it never ends. Bun ends the process, quietly and with 0, once nothing is left that
 * could settle what is awaited: `tjs check` over a page that waits for an event stopped there, and passed.
 */
async function orStuck<T>(run: Promise<T>): Promise<T> {
  let stuck: (why: string) => void = () => {}
  const never = new Promise<never>((_, reject) => {
    stuck = (why) => reject(new Error(why))
  })
  const drained = () => {
    setTimeout(() => {}, 0) // the process goes on
    stuck('it awaits something that never happens here')
  }
  process.once('beforeExit', drained)
  const late = setTimeout(
    () => stuck(`it had not finished after ${RUN_LIMIT_MS / 1000} seconds`),
    RUN_LIMIT_MS
  )
  late.unref?.()
  try {
    return await Promise.race([run, never])
  } finally {
    clearTimeout(late)
    process.off('beforeExit', drained)
  }
}

/** `import('./x')` in the module, from where the module is: here, it would be from this file. */
function importFrom(filename: string) {
  return async (specifier: unknown, options?: ImportCallOptions) => {
    const name = String(specifier)
    const at = /^(?:node|bun|data|file|blob|https?):/.test(name)
      ? name
      : Bun.resolveSync(name, dirname(resolve(filename)))
    // Bun takes one it has no plugin for as a file to serve, and gives its path
    if (at.endsWith('.tjs'))
      throw new Error(`'${name}' is a .tjs module, loaded by import() here`)
    return import(at, options)
  }
}

/** The module's own `import(…)` calls, made to `__tjs_import`. As it is, where it can't be read. */
function rewriteDynamicImports(code: string): string {
  if (!/\bimport\s*\(/.test(code)) return code
  const starts: number[] = []
  try {
    simple(
      parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        allowAwaitOutsideFunction: true,
        allowReturnOutsideFunction: true,
      }),
      { ImportExpression: (n: Node) => void starts.push(n.start) } as any
    )
  } catch {
    return code
  }
  let out = code
  for (const at of starts.sort((a, b) => b - a))
    out = out.slice(0, at) + '__tjs_import' + out.slice(at + 'import'.length)
  return out
}

/**
 * Results from the async runner, or null when it cannot run here (no runner, or the module
 * imports something and no loader was given).
 */
export async function runTestsAsync(
  result: {
    code: string
    testRunner?: string
  },
  imports?: TestImports
): Promise<TestResultLike[] | null> {
  if (!result.testRunner) return null
  const hasImports = /^\s*import\s/m.test(result.code)
  if (hasImports && !imports) return null
  // Imports removed and `export` dropped, by parsing; a top-level `await` stays, since this body
  // runs as an async function.
  const body = hasImports
    ? stripModuleSyntaxParsed(result.code, { keepTopLevelAwait: true })
    : result.code.replace(/^export /gm, '')
  if (body === null) return null
  const prepared = hasImports ? prepareTestImports(result.code, imports!) : null
  const explain = prepared?.explain ?? ((e?: string) => e)
  // Each reference to an import reads its exporting module's current value (the 0.14.1
  // review's M2). Code the rewrite cannot parse runs as it is, with its imports undefined.
  const code = `${body}\nreturn await ${result.testRunner}`
  const live = rewriteDynamicImports(
    prepared?.rewrite(code, { async: true }) ?? code
  )
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  let out: any
  try {
    out = await orStuck(
      new AsyncFunction('__tjs_ti', '__tjs_import', `${testUtils}\n${live}`)(
        prepared?.context,
        importFrom(imports?.path ?? imports?.filename ?? 'module.tjs')
      )
    )
  } catch (e: any) {
    return [
      {
        description: 'module',
        passed: false,
        inconclusive: true,
        error: `Module could not be executed for testing: ${explain(
          String(e?.message ?? e)
        )}`,
      },
    ]
  }
  const sig = (d: string) => /signature example$/.test(d)
  // A block that died on a name that is not defined could not RUN: inconclusive, the build-time
  // rule (an import that was not loaded, a browser global, a typo all look alike here).
  const unbound = (e: unknown) =>
    /^[A-Za-z_$][\w$]* is not defined$/.test(String(e ?? ''))
  return [
    ...(out.results ?? []).map((r: any) => ({
      description: r.description,
      passed: !!r.passed,
      ...(!r.passed && unbound(r.error) ? { inconclusive: true } : {}),
      error: explain(r.error),
      isSignatureTest: sig(String(r.description)),
    })),
    ...(out.inconclusive ?? []).map((r: any) => ({
      description: r.description,
      passed: false,
      inconclusive: true,
      error: explain(r.error),
      isSignatureTest: sig(String(r.description)),
    })),
  ]
}
