/**
 * tjs run - Transpile and execute a TJS file
 *
 * Executes the entire file as a script, with full TJS runtime support.
 */

import { writeEmitted } from '../walk'
import { readFileSync, unlinkSync } from 'fs'
import { resolve, basename, dirname, join } from 'path'
import { pathToFileURL } from 'url'
import { plugin } from 'bun'
import * as runtime from '../../lang/runtime'
import { tjsPlugin } from '../../bun-plugin/build-plugin'
import { transpileTjsFile } from '../../bun-plugin/transpile-file'
import { reportWarnings } from '../warnings'
import { printError } from '../print'

export async function run(file: string): Promise<void> {
  const absolutePath = resolve(file)
  const source = readFileSync(absolutePath, 'utf-8')

  let tempModule: string | undefined

  try {
    // The entry is transpiled by the SAME function the Bun plugin uses for every `.tjs` file
    // (`transpileTjsFile`: dialect from the file, the wasm module loader), so the entry and the
    // files it imports cannot be compiled two different ways (#4567).
    //
    // transpileToJS preprocesses internally. This used to call preprocess()
    // first and hand it the ALREADY-preprocessed source — so every source was
    // preprocessed twice. The first pass consumes the `wasm` blocks, so the
    // second pass saw none, emitted no wasm bootstrap, and the file ran with
    // `wasmBuffer` undefined while every wasm{} block silently fell back to JS.
    // It produced correct answers, which is exactly why nobody noticed.
    // runTests: false — `run` executes your program, it does not test it.
    //
    // The transpile-time test harness EXECUTES the module to run signature tests.
    // So `tjs run` on any file with a passing signature test evaluated the module
    // twice and fired every top-level side effect twice: `console.log('hi')` printed
    // "hi\nhi". (It went unnoticed because a file whose signature test *failed*
    // aborted before the second run.) Tests belong to `tjs test` / `tjs check`;
    // the bun plugin already takes this same position for the same reason.
    const result = transpileTjsFile(absolutePath, source, { runTests: false })

    // As `check` prints them, with line and code (#4585), to stderr.
    reportWarnings(absolutePath, result.diagnostics ?? result.warnings, source)

    // Install TJS runtime globally (emitted code expects globalThis.__tjs)
    runtime.installRuntime()

    // Load the `.tjs` files the entry IMPORTS through the Bun plugin (#4567).
    //
    // Nothing did before. Inside a project whose bunfig.toml preloads `tjs-lang/bun-plugin`
    // that preload loaded them; anywhere else Bun's default file loader turned
    // `./point.tjs` into a module whose only export is the file's path, so every named import
    // failed at link time ("Export named 'Point' not found") and was reported as a syntax error
    // in the importing file. Whether a two-file program ran depended on the working directory.
    //
    // Bun runs the FIRST registered `onLoad` that matches, so under such a preload this
    // registration is inert and the project's loader (the same plugin) handles them.
    // `convertTs` follows the preload's environment switch; tests stay off, as for the entry.
    await plugin(
      tjsPlugin({
        runTests: false,
        convertTs: process.env.TJS_CONVERT_TS === '1',
      })
    )

    // Run the emitted code as a real ES MODULE, not as a function body.
    //
    // This used to be `new AsyncFunction(result.code)`, which cannot work for any
    // source that imports or exports: `import`/`export` are module-only syntax and
    // are a SyntaxError inside a function body. So `tjs run` rejected every file
    // with an import (examples/json-schema.tjs) or an export (examples/datetime.tjs)
    // — and reported it as a syntax error in the *source*, pointing at a line the
    // user never wrote.
    //
    // The module is written beside the source rather than in a temp dir so that
    // relative imports and node_modules resolution both work exactly as they would
    // for the original file. Emitted code is standalone (it reads globalThis.__tjs,
    // installed above, and inlines its own Type/Generic/… fallbacks), so it needs
    // nothing injected around it.
    //
    // The entry is delivered this way rather than imported through the plugin so that its
    // warnings print (above) even when a project preload, which reports none, owns `onLoad`.
    tempModule = join(
      dirname(absolutePath),
      `.${basename(absolutePath)}.${process.pid}.tjsrun.mjs`
    )
    // Through the shared boundary even though this is a TEMP file: the path is derived
    // from the user's own directory, so it is exactly as symlink-exposed as `emit`'s
    // output. No hashbang — `result.code` is a fragment and this is imported as a module.
    writeEmitted(tempModule, result.code)
    await import(pathToFileURL(tempModule).href)
  } catch (error: any) {
    const importError = describeImportError(error)
    if (importError) {
      // A module-link failure is about the import graph, not the entry's syntax: JSC reports
      // it as a SyntaxError, and this used to print "Syntax error in main.tjs" for an export
      // missing from ANOTHER file (#4567).
      printError(`Import error while running ${file}:`)
      printError(`  ${importError}`)
    } else if (error.name === 'SyntaxError' && error.formatWithContext) {
      // A transpile error, possibly in an IMPORTED file (the plugin's loader throws it through
      // `import()`): name the file it is in, which the transpiler records as `filename`.
      printError(`Syntax error in ${errorFile(error, file)}:\n`)
      printError(error.formatWithContext(2))
      printError()
    } else if (error.name === 'SyntaxError') {
      printError(`Syntax error in ${errorFile(error, file)}:`)
      printError(`  ${error.message}`)
      if (error.line) {
        printError(`  at line ${error.line}, column ${error.column}`)
      }
    } else {
      printError(`Runtime error: ${error.message}`)
    }
    // Clean up BEFORE exiting: process.exit() terminates immediately and does NOT
    // run `finally` blocks. Relying on the one below meant every FAILING run left
    // its temp module behind in the user's source directory — the success path
    // cleaned up, so it looked fine right up until something broke.
    cleanup()
    process.exit(1)
  } finally {
    cleanup()
  }

  function cleanup() {
    if (!tempModule) return
    try {
      unlinkSync(tempModule)
    } catch {
      // Best effort — never let cleanup mask the program's own outcome.
    }
    tempModule = undefined
  }
}

/**
 * The file a transpile error belongs to. The transpiler labels it with the BASENAME of the
 * file it was compiling; when that is the entry, keep the path the user typed.
 */
function errorFile(error: any, entry: string): string {
  const name = typeof error?.filename === 'string' ? error.filename : ''
  return name && name !== basename(entry) ? name : entry
}

/**
 * A plain-English account of a module-link failure, or undefined if `error` is not one.
 *
 * JSC reports a missing export as a `SyntaxError` whose message names the module that lacks
 * it, and Bun reports an unresolvable specifier as a `ResolveMessage`. Neither is a syntax
 * error in the file being run, which is how both used to read.
 */
export function describeImportError(error: any): string | undefined {
  if (error?.name === 'ResolveMessage') return String(error.message)
  if (error?.name !== 'SyntaxError') return undefined
  const message = String(error.message ?? '')
  let m = /^Export named '([^']+)' not found in module '([^']+)'/.exec(message)
  if (m) return `'${m[2]}' has no export named '${m[1]}'`
  m = /^export '([^']+)' not found in '([^']+)'/.exec(message)
  if (m) return `'${m[2]}' has no export named '${m[1]}'`
  m = /^Missing 'default' export in module '([^']+)'/.exec(message)
  if (m) return `'${m[1]}' has no default export`
  return undefined
}
