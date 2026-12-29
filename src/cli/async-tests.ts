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
import { parse } from 'acorn'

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

/**
 * The build-time run could not execute the module, so the async runner may do better. One that awaits at
 * its top says so only by what is missing after: a test read a constant that was never set (#4614).
 */
export function needsAsyncRun(
  results: TestResultLike[],
  code: string
): boolean {
  const couldNot = results.filter((r) => r.inconclusive)
  return (
    couldNot.some((r) => MODULE_FAILED.test(String(r.error ?? ''))) ||
    (couldNot.length > 0 && awaitsAtTop(code))
  )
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
  imports?: { filename: string; moduleLoader: unknown }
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
  const live = prepared?.rewrite(code, { async: true }) ?? code
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  let out: any
  try {
    out = await new AsyncFunction('__tjs_ti', `${testUtils}\n${live}`)(
      prepared?.context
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
