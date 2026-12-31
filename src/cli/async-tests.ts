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
import { onDrained } from './exit'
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

/** What the module was transpiled with, and where it is: `filename` may be only its name. */
interface TestImports {
  filename: string
  moduleLoader: unknown
  path: string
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
  imports?: TestImports,
  // A module that could not start at all is waited for as long as it takes, as ever: its tests may ask a
  // model. For one that has results, there is something to fall back on.
  limit = results.some(moduleFailed) ? undefined : RUN_LIMIT_MS
): Promise<TestResultLike[]> {
  if (!needsAsyncRun(results, result.code)) return results
  // The async runner does not know lines; the build-time run did, per test. (When the module can't execute
  // that way either, there is ONE result for the whole of it, reported at the top of the file.)
  const lines = new Map<string, number>()
  for (const { line, subjectLine, description } of results) {
    const at = line ?? subjectLine
    if (at && description && !lines.has(description)) lines.set(description, at)
  }
  const again = (await runTestsAsync(result, imports, limit))?.map((r) => ({
    ...r,
    line: r.line ?? lines.get(r.description ?? ''),
  }))
  if (!again?.some(moduleFailed)) return again ?? results
  const found = results.filter((r) => !r.inconclusive)
  if (again.every((r) => r.inconclusive)) return found.length ? results : again
  // it stopped part of the way: what ran there, and what else is known
  return [
    ...again,
    ...found.filter((r) => !again.some((a) => a.description === r.description)),
  ]
}

/**
 * The same, for a command that only fails a file for its tests (`emit`, `convert`), and has never waited for one
 * that awaits: the build-time run's results, with a FAILURE looked at again where the module awaits at its top.
 * `let v = 0; v = await …` was still 0 there, and `convert` failed a module that is right.
 */
export const confirmedResults = async (
  results: TestResultLike[],
  result: { code: string; testRunner?: string },
  imports: TestImports
): Promise<TestResultLike[]> =>
  results.some((r) => !r.passed && !r.inconclusive) && awaitsAtTop(result.code)
    ? settledResults(results, result, imports, RUN_LIMIT_MS)
    : results

/** How long to wait for better results than there are. */
const RUN_LIMIT_MS = 30_000

/**
 * `run`, or a refusal where it never ends (`onDrained`): `tjs check` over a page that waits for an event stopped
 * there, and passed. And after `limit`, if there is one: a server it started keeps the process going.
 */
async function orStuck<T>(run: Promise<T>, limit?: number): Promise<T> {
  let stuck: (why: string) => void = () => {}
  const never = new Promise<never>((_, reject) => {
    stuck = (why) => reject(new Error(why))
  })
  const settled = onDrained(() => {
    setTimeout(() => {}, 0) // the process goes on
    stuck('it awaits something that never happens here')
  })
  const late =
    limit === undefined
      ? undefined
      : setTimeout(
          () => stuck(`it had not finished after ${limit / 1000} seconds`),
          limit
        )
  late?.unref?.()
  try {
    return await Promise.race([run, never])
  } finally {
    clearTimeout(late)
    settled()
  }
}

/** `import('./x')` in the module, from where the module is: here, it would be from this file. */
function importFrom(filename: string) {
  // (no second argument: TJS doesn't read `import(x, { with: … })`, so no module has one)
  return async (specifier: unknown) => {
    const name = String(specifier)
    const at = /^(?:node|bun|data|file|blob|https?):/.test(name)
      ? name
      : Bun.resolveSync(name, dirname(resolve(filename)))
    const loaded = await import(at)
    // Without a plugin for it Bun takes it as a file to serve, and gives its path
    if (at.endsWith('.tjs') && typeof loaded.default === 'string')
      throw new Error(
        `'${name}' is a .tjs module, and import() of one needs tjs-lang/bun-plugin (--preload tjs-lang/bun-plugin)`
      )
    return loaded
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
  imports?: TestImports,
  limit?: number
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
  // (each result is put where it is found if the run is stopped: one that failed before was lost with it)
  const ran: { results: any[]; inconclusive: any[] } = {
    results: [],
    inconclusive: [],
  }
  const runner = result.testRunner
    .replace('const __results = []', 'const __results = __tjs_ran.results')
    .replace(
      'const __inconclusive = []',
      'const __inconclusive = __tjs_ran.inconclusive'
    )
  const code = `${body}\nreturn await ${runner}`
  const live = rewriteDynamicImports(
    prepared?.rewrite(code, { async: true }) ?? code
  )
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  let stopped: TestResultLike | undefined
  try {
    await orStuck(
      new AsyncFunction(
        '__tjs_ti',
        '__tjs_import',
        '__tjs_ran',
        `${testUtils}\n${live}`
      )(prepared?.context, importFrom(imports?.path ?? 'module.tjs'), ran),
      limit
    )
  } catch (e: any) {
    stopped = {
      description: 'module',
      passed: false,
      inconclusive: true,
      error: `Module could not be executed for testing${
        ran.results.length ? ' to its end' : ''
      }: ${explain(String(e?.message ?? e))}`,
    }
  }
  const sig = (d: string) => /signature example$/.test(d)
  // A block that died on a name that is not defined could not RUN: inconclusive, the build-time
  // rule (an import that was not loaded, a browser global, a typo all look alike here).
  const unbound = (e: unknown) =>
    /^[A-Za-z_$][\w$]* is not defined$/.test(String(e ?? ''))
  return [
    ...ran.results.map((r: any) => ({
      description: r.description,
      passed: !!r.passed,
      ...(!r.passed && unbound(r.error) ? { inconclusive: true } : {}),
      error: explain(r.error),
      isSignatureTest: sig(String(r.description)),
    })),
    ...ran.inconclusive.map((r: any) => ({
      description: r.description,
      passed: false,
      inconclusive: true,
      error: explain(r.error),
      isSignatureTest: sig(String(r.description)),
    })),
    ...(stopped ? [stopped] : []),
  ]
}
