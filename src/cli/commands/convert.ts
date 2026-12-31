/**
 * tjs convert - Convert TypeScript files to JavaScript (via TJS)
 *
 * By default, converts TS → JS with runtime type checks and introspection.
 * Use --emit-tjs to output the intermediate TJS format instead.
 *
 * Usage:
 *   tjs convert <file.ts>              Convert single file, output to stdout
 *   tjs convert <file.ts> -o <out.js>  Convert single file to output file
 *   tjs convert <dir> -o <outdir>      Convert all .ts files in directory
 *   tjs convert --emit-tjs <file.ts>   Output intermediate TJS instead of JS
 */

import { hashbangOf } from '../../strip-comments'
import { outputFor, readEntries, shouldDescend, writeEmitted } from '../walk'
import { readFileSync, statSync } from 'fs'
import { join, basename, extname } from 'path'
import { fromTS } from '../../lang/emitters/from-ts'
import { reportWarnings } from '../warnings'
import { tjs } from '../../lang'
import {
  tallyTestResults,
  testLabel,
  type TestResultLike,
} from '../test-report'
import { findEmbeddedTests } from '../../lang/test-blocks'
import { moduleLoaderFor } from '../../lang/module-loader'
import { confirmedResults } from '../async-tests'
import { divertStdoutToStderr } from '../divert-output'
import { print, printError } from '../print'

export interface ConvertOptions {
  output?: string
  recursive?: boolean
  verbose?: boolean
  /** Output intermediate TJS instead of final JS */
  emitTJS?: boolean
}

export async function convert(
  input: string,
  options: ConvertOptions = {}
): Promise<void> {
  const { output, recursive = true, verbose = false, emitTJS = false } = options
  const stats = statSync(input)

  if (stats.isFile()) {
    // Single file conversion
    let target: string | undefined
    try {
      target = outputFor(input, output, (file) => convertedName(file, emitTJS))
    } catch (e: any) {
      printError(`Error: ${e.message}`)
      process.exit(1)
    }
    const outcome = await convertFile(input, target, verbose, emitTJS)
    if (outcome !== 'converted') process.exit(1)
  } else if (stats.isDirectory()) {
    // Directory conversion
    if (!output) {
      printError('Error: Output directory required for directory conversion')
      printError('Usage: tjs convert <dir> -o <outdir>')
      process.exit(1)
    }
    const tally = await convertDirectory(
      input,
      output,
      recursive,
      verbose,
      emitTJS
    )
    // EXIT NON-ZERO on any failure. Reporting a failure and exiting 0 is worse than not
    // reporting it: a CI step goes green while its output is incomplete.
    if (tally.failed + tally.failing > 0) process.exit(1)
  } else {
    printError(`Error: ${input} is not a file or directory`)
    process.exit(1)
  }
}

const convertedName = (file: string, emitTJS: boolean): string =>
  file.replace(/\.ts$/, '') + (emitTJS ? '.tjs' : '.js')

/**
 * The line of a test in the TypeScript, which is the file its author has open: the result has its line in
 * the converted one. Without a line when two tests have one name.
 */
function lineIn(source: string, result: TestResultLike): number | undefined {
  const same = findEmbeddedTests(source).filter(
    (t) => t.description === result.description
  )
  return !result.isSignatureTest && same.length === 1 ? same[0].line : undefined
}

/**
 * `failing`: converted and written, and one of the file's own tests fails. It is a failure of the
 * command, as a failing test is anywhere else, and `convert` exited 0 on it (#3842).
 */
type Outcome = 'converted' | 'failing' | 'failed'

interface Tally {
  converted: number
  /** of those converted, the ones with a test that fails */
  failing: number
  failed: number
  skipped: number
}

/**
 * Convert one file. Returns 'failed' on failure — it does NOT swallow.
 *
 * It used to catch its own error and return normally whenever `outputPath` was set, so
 * `convertDirectory`'s `catch { failed++ }` was UNREACHABLE: one good file and one bad
 * file reported "2 converted, 0 failed, 0 skipped" and exited 0, with the bad file
 * silently missing from the output. The failure then surfaced two steps later as
 * `Could not resolve: "./schematic"` at bundle time (issue #24).
 *
 * In the release that headlines the TS→TJS on-ramp, a batch converter that reports success
 * while dropping files makes the 100% dogfood claim unverifiable in anyone else's CI.
 */
async function convertFile(
  inputPath: string,
  outputPath?: string,
  verbose = false,
  emitTJS = false,
  /** The user-named `-o` directory, if any — writes may not escape it. */
  root?: string
): Promise<Outcome> {
  const source = readFileSync(inputPath, 'utf-8')
  const filename = basename(inputPath)

  // Captured from the ORIGINAL TypeScript, because the chain loses it at the first step:
  // `fromTS` emits TJS without the `#!`, so by the time `tjs()` runs there is nothing left
  // for it to report. `convert` had no hashbang handling at all — and it is the command the
  // migration docs point TypeScript users at, i.e. the one most likely to meet a real bin
  // script.
  const hashbang = hashbangOf(source) || undefined
  // With no `-o`, stdout IS the artifact: the checked code's output (its tests, and since
  // 0.14.1 the modules it imports) and this command's own narration go to stderr (0.14.1 review).
  const diversion = outputPath === undefined ? divertStdoutToStderr() : null

  let outcome: Outcome = 'converted'
  try {
    const tjsResult = fromTS(source, { emitTJS: true, filename })

    // Unconditional, not behind --verbose. Conversion is exactly the moment a TS author
    // learns which annotations survived and which degraded to `any` — hiding the remedy
    // behind a flag they have no reason to pass makes the guidance arrive never. This is
    // the release's own measured finding: a shown remedy is repaired ~80% of the time, a
    // bare diagnostic 0%.
    reportWarnings(inputPath, tjsResult.warnings)

    let code: string

    if (emitTJS) {
      // Output intermediate TJS — after checking WE CAN READ IT.
      //
      // `--emit-tjs` used to write whatever `fromTS` produced and exit 0. Every one of the
      // seven remaining compat-corpus failures is a file that converts happily and then
      // cannot be compiled, so the user got a `.tjs` labelled success that `tjs check`
      // rejects with exit 1. A converter reporting success for output it never looked at is
      // the same failure `docs/postmortem-ts-emitter.md` is about, one command along.
      //
      // The check is free in the sense that matters: we own both halves. `fromTS` produces
      // TJS and `tjs()` is the parser that has to read it, so asking is a function call.
      // It costs a second parse on the `--emit-tjs` path, which is the right trade against
      // handing someone a broken file and calling it done.
      //
      // `runTests: false` deliberately — this is a syntax check, not a test run. Executing
      // a converted file's inline tests as a side effect of converting it would be a
      // surprise, and the non-emitTJS branch below already reports them where it is expected.
      //
      // Thrown, not returned: the surrounding catch already prints `✗ <file>: <message>` and
      // returns 'failed', which propagates to `process.exit(1)`. That path was built for
      // exactly this and only the emitTJS branch was routing around it.
      try {
        tjs(tjsResult.code, { filename, runTests: false })
      } catch (e: any) {
        throw new Error(
          `converted, but the result is not valid TJS — ${e.message}\n` +
            `  This is a converter bug, not a problem with your source. The .tjs was NOT ` +
            `written.\n  Please report it: https://github.com/tonioloewald/tjs-lang/issues`,
          { cause: e }
        )
      }
      code = tjsResult.code
    } else {
      // Chain through tjs() for full JS with runtime checks.
      //
      // With a loader, so the inline tests can call what this module imports (#40, #4583): a
      // `.tjs` module through the transpiler, and `.ts`, `.js` and packages as Bun loads them.
      const moduleLoader = moduleLoaderFor(inputPath, source, filename)
      const jsResult = tjs(tjsResult.code, {
        filename,
        runTests: 'report',
        moduleLoader,
      })

      // Report test results.
      //
      // Three-way, matching `tjs test`: passed / INCONCLUSIVE / failed. `inconclusive` is
      // already set by the runner for a test it could not *execute* — an unresolved
      // cross-module import, a module-level throw — and this reporter used to filter on
      // `!r.passed`, which swallowed the distinction and printed every one as `✗ … failed`.
      //
      // A runner that could not construct its harness has not observed a failing test, and
      // saying otherwise is not a cosmetic problem. tosijs saw **13 failures on every
      // build** from two files, in a build that exits 0, and learned to scroll past them —
      // which is exactly the ambient-noise condition that hides a real failure the day one
      // appears. It did: the #37 `new`-stripping regression initially read as "more of the
      // usual convert noise" (#40).
      const testResults = await confirmedResults(
        jsResult.testResults ?? [],
        jsResult,
        { filename, moduleLoader, path: inputPath }
      )
      if (testResults.length > 0) {
        const { passed, inconclusive, failed } = tallyTestResults(testResults)

        if (failed.length > 0) {
          outcome = 'failing'
          printError(`${inputPath}: ${passed} passed, ${failed.length} failed`)
          for (const f of failed)
            printError(
              `  ✗ ${testLabel({ ...f, line: lineIn(source, f) })}: ${f.error}`
            )
        }
        // On stdout and never counted as a failure — visible, but not alarming, so the `✗`
        // lines above stay worth reading. Detail only when it is likely to be wanted.
        if (inconclusive.length > 0) {
          print(
            `${inputPath}: ${passed} passed, ${inconclusive.length} inconclusive` +
              ` (not run — the harness could not execute them` +
              (verbose || failed.length > 0 ? ')' : '; --verbose for detail)')
          )
          if (verbose || failed.length > 0) {
            for (const s of inconclusive)
              print(
                `  ? ${testLabel({ ...s, line: lineIn(source, s) })}: ${
                  s.error
                }`
              )
          }
        } else if (failed.length === 0 && verbose) {
          printError(`  ✓ ${testResults.length} tests passed`)
        }
      }

      code = jsResult.code
    }

    if (outputPath) {
      // Same boundary as `emit`. `convert` NEVER handled the `#!` line — the CHANGELOG
      // claimed it was "handled in preprocess, which every path goes through", and the path
      // that writes the file is where it has to be re-attached. `convert` is the command
      // the migration docs point TypeScript users at, so it is the one most likely to meet
      // a real bin script.
      writeEmitted(outputPath, code, hashbang, root)
      print(`✓ ${inputPath} -> ${outputPath}`)
    } else {
      // Same as `emit`: stdout is an artifact sink and carries the `#!` line too.
      const out = diversion!.write
      out(hashbang ? `${hashbang}\n${code}` : code)
      if (!code.endsWith('\n')) out('\n')
    }
    return outcome
  } catch (error: any) {
    printError(`✗ ${inputPath}: ${error.message}`)
    return 'failed'
  } finally {
    diversion?.restore()
  }
}

async function convertDirectory(
  inputDir: string,
  outputDir: string,
  recursive: boolean,
  verbose: boolean,
  emitTJS: boolean,
  /** The ORIGINAL `-o` directory — constant through the recursion, so a nested write
   * cannot escape the tree the user actually named. */
  root: string = outputDir
): Promise<Tally> {
  // Shared entry listing — see `readEntries`, and `emit` for the three hazards it closes.
  const entries = readEntries(inputDir)
  let converted = 0
  let failing = 0
  let failed = 0
  let skipped = 0

  for (const { name: entry, isFile, isDirectory } of entries) {
    const inputPath = join(inputDir, entry)

    if (isDirectory && recursive && shouldDescend(entry)) {
      // `shouldDescend` — SHARED with the other walks, because this one had neither
      // exclusion. `tjs convert . -o out` mirrored `node_modules` and every dot-directory
      // into the output: 913 real `.ts` files in this repo alone, converted and written.
      //
      // Recurse into subdirectory — and CARRY THE TALLY UP. A nested failure used to
      // vanish at the recursion boundary as well as at the try/catch.
      const sub = await convertDirectory(
        inputPath,
        join(outputDir, entry),
        recursive,
        verbose,
        emitTJS,
        root
      )
      converted += sub.converted
      failing += sub.failing
      failed += sub.failed
      skipped += sub.skipped
    } else if (isFile && extname(entry) === '.ts') {
      // Skip test files and declaration files
      if (entry.endsWith('.test.ts') || entry.endsWith('.d.ts')) {
        skipped++
        if (verbose) {
          print(`- Skipping ${inputPath}`)
        }
        continue
      }

      const outputPath = join(outputDir, convertedName(entry, emitTJS))
      const outcome = await convertFile(
        inputPath,
        outputPath,
        verbose,
        emitTJS,
        root
      )
      if (outcome === 'failed') failed++
      else converted++
      if (outcome === 'failing') failing++
    }
  }

  if (verbose || converted > 0 || failed > 0) {
    print(
      `\nDirectory ${inputDir}: ${converted} converted, ${failed} failed, ${skipped} skipped` +
        (failing ? `; tests fail in ${failing}` : '')
    )
  }
  return { converted, failing, failed, skipped }
}
