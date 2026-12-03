/**
 * tjs emit - Output transpiled JavaScript
 *
 * Usage:
 *   tjs emit <file.tjs>                 Emit single file to stdout
 *   tjs emit <file.tjs> -o <out.js>     Emit single file to output
 *   tjs emit <dir> -o <outdir>          Emit all .tjs files in directory
 *   tjs emit --unsafe <file.tjs>        Emit without __tjs metadata (production)
 *   tjs emit --dts <file.tjs>           Also generate .d.ts declaration file
 *   tjs emit --no-docs <file.tjs>       Suppress documentation generation
 *   tjs emit --docs-dir <dir>           Output docs to separate directory
 *   tjs emit --jfdi <file.tjs>          Emit even if tests fail (just fucking do it)
 */

import { rewriteTjsSpecifiers } from '../../lang/emitted-specifiers'
import { readEntries, shouldDescend, writeEmitted } from '../walk'
import { readFileSync, statSync, existsSync } from 'fs'
import { join, basename, extname } from 'path'
import { tjs, dialectForSource } from '../../lang'
import { generateDocs } from '../../lang/docs'
import { reportWarnings } from '../warnings'
import { tallyTestResults, testLabel } from '../test-report'
import { generateDTS } from '../../lang/emitters/dts'
import { moduleLoaderFor } from '../../lang/module-loader'
import { divertStdoutToStderr } from '../divert-output'

export interface EmitOptions {
  /** Include source locations in __tjs metadata */
  debug?: boolean
  /** Output path (file or directory) */
  output?: string
  /** Strip __tjs metadata for production builds */
  unsafe?: boolean
  /** Recursive directory processing */
  recursive?: boolean
  /** Verbose output */
  verbose?: boolean
  /** Suppress documentation generation */
  noDocs?: boolean
  /** Output docs to separate directory (default: alongside JS) */
  docsDir?: string
  /** Emit even if tests fail (just fucking do it) */
  jfdi?: boolean
  /** Generate .d.ts TypeScript declaration file alongside JS */
  dts?: boolean
}

export async function emit(
  input: string,
  options: EmitOptions = {}
): Promise<void> {
  const { output, recursive = true } = options

  // Check if input exists
  if (!existsSync(input)) {
    console.error(`Error: ${input} does not exist`)
    process.exit(1)
  }

  const stats = statSync(input)

  if (stats.isFile()) {
    // Exit code follows the outcome. A single-file emit that failed used to exit 0 with no
    // file written whenever `-o` was given.
    // `-o outdir/` (a trailing separator) or `-o` naming an existing directory means
    // `outdir/<name>.js`. It was taken as the file to write: ENOENT on `open 'outdir/'`
    // when missing, EISDIR when present (#4126).
    const target =
      output &&
      (/[\\/]$/.test(output) ||
        (existsSync(output) && statSync(output).isDirectory()))
        ? join(output, basename(input).replace(/\.tjs$/, '') + '.js')
        : output
    if (!(await emitFile(input, target, options))) process.exit(1)
  } else if (stats.isDirectory()) {
    if (!output) {
      console.error('Error: Output directory required for directory emit')
      console.error('Usage: tjs emit <dir> -o <outdir>')
      process.exit(1)
    }
    const tally = await emitDirectory(input, output, recursive, options)
    if (tally.failed > 0) process.exit(1)
  } else {
    console.error(`Error: ${input} is not a file or directory`)
    process.exit(1)
  }
}

/**
 * A sibling artifact path (`.d.ts`, `.md`) derived from the emitted file's path.
 *
 * `outputPath.replace(/\.js$/, …)` only matches a literal `.js`, so `-o out/a.mjs` — the
 * normal ask for a `"type": "module"` package — produced `docsPath === outputPath` and the
 * generated MARKDOWN overwrote the module it had just written. Exit 0, `✓ a.tjs -> out/a.mjs`,
 * and the file starts with a fenced code block. With `--dts` it happened twice.
 *
 * Stripping whatever extension is actually there fixes the common case; the equality check
 * is what makes it safe in general, because a derived path equal to the artifact is a BUG,
 * never a user's intent.
 */
function siblingPath(outputPath: string, suffix: string): string | null {
  const stem = outputPath.replace(/\.[^./\\]+$/, '')
  const candidate = `${stem}${suffix}`
  return candidate === outputPath ? null : candidate
}

/**
 * Emit ONE file. Returns whether it actually produced output.
 *
 * It used to return `void` and swallow its own error whenever `outputPath` was set, so
 * `emitDirectory`'s `catch { failed++ }` was unreachable for the entire practical surface:
 * a directory containing one broken file reported `2 emitted, 0 failed`, exit 0, with the
 * broken file's output ABSENT. `tjs emit` is the documented production build path, so a CI
 * step went green having produced a missing module. `convert` fixed exactly this (issue
 * #24) and `emit`, its structural twin, never got the same treatment.
 */
async function emitFile(
  inputPath: string,
  outputPath: string | undefined,
  options: EmitOptions,
  /** The user-named `-o` directory, if any — writes may not escape it. */
  root?: string
): Promise<boolean> {
  const source = readFileSync(inputPath, 'utf-8')
  const filename = basename(inputPath)
  // With no `-o`, stdout IS the artifact: whatever the checked code prints while its tests
  // run (its own top level, its test blocks, and since 0.14.1 the modules it imports) goes to
  // stderr, or `tjs emit file.tjs > out.js` wrote it into the JavaScript (0.14.1 review).
  const diversion = outputPath === undefined ? divertStdoutToStderr() : null

  try {
    // Use 'report' mode to get test results without throwing.
    // `.js`/`.mjs` ⇒ plain-JS semantics preserved; `.tjs` ⇒ native modes.
    const result = tjs(source, {
      filename,
      dialect: dialectForSource(inputPath, source),
      moduleLoader: moduleLoaderFor(inputPath, source, filename),
      debug: options.debug,
      runTests: 'report',
    })

    // Warnings to STDERR, so `tjs emit file.tjs > out.js` still produces clean output.
    // `emit` was silent about degraded annotations, which is the worst place for it: the
    // author is generating the artifact they will ship, and the moment to learn a type
    // was dropped is before that, not after.
    reportWarnings(inputPath, result.diagnostics ?? result.warnings, source)

    // Test results: passed / INCONCLUSIVE / failed, the classification `tjs test` and `convert`
    // use (test-report.ts). An inconclusive test could not RUN (it names something only the
    // page or the host provides); it is reported and does not stop the emit. Counting it as a
    // failure made `check` pass a file that `emit` refused (#3994 A4.1). All narration goes to
    // STDERR, so `tjs emit file.tjs > out.js` writes only JavaScript (#2118).
    const testResults = result.testResults || []
    const { passed, inconclusive, failed } = tallyTestResults(testResults)
    const failures = failed
    const hasFailures = failures.length > 0
    const testSummary =
      `${hasFailures ? '✗' : '✓'} ${inputPath}: ${passed} passed` +
      (failed.length ? `, ${failed.length} failed` : '') +
      (inconclusive.length ? `, ${inconclusive.length} inconclusive` : '')
    // A failure is reported now (nothing is written); a success after the file's own
    // output line, so a directory emit reads file by file (#4126). The test line belonging to
    // the NEXT file used to sit between a file's output line and its own.
    const reportTests = () => {
      if (hasFailures || (options.verbose && testResults.length > 0)) {
        console.error(testSummary)
        for (const f of failures)
          console.error(`  ✗ ${testLabel(f)}: ${f.error}`)
      }
      for (const r of inconclusive)
        console.error(`  ? ${testLabel(r)} — inconclusive: ${r.error ?? ''}`)
    }
    if (hasFailures) reportTests()

    // Don't emit if tests failed (unless --jfdi)
    if (hasFailures && !options.jfdi) {
      console.error(`  (use --jfdi to emit anyway)`)
      // A failed signature test means NO FILE IS WRITTEN, so it is a failure and must be
      // reported as one. A bare `return` here was counted as success.
      return false
    }

    let code = result.code

    // Strip __tjs metadata if unsafe mode
    if (options.unsafe) {
      code = stripTJSMetadata(code)
    }

    if (outputPath) {
      // Emitted files name each other by what was emitted (`./x.js`), so the output loads
      // without a `.tjs` loader (tosijs-native finding 5). Only when WRITING files: stdout
      // output is for piping, where the source's specifiers are the honest ones.
      code = rewriteTjsSpecifiers(code)
      // `writeEmitted` — re-attaches the `#!` line and refuses to write THROUGH a symlink.
      writeEmitted(outputPath, code, result.hashbang, root)
      if (options.verbose) {
        const suffix = hasFailures ? ' (tests failed, --jfdi)' : ''
        console.error(`✓ ${inputPath} -> ${outputPath}${suffix}`)
      }
      if (!hasFailures) reportTests()

      // Generate .d.ts if requested
      if (options.dts) {
        try {
          const dtsContent = generateDTS(result, source)
          const dtsPath = siblingPath(outputPath, '.d.ts')
          if (!dtsPath) {
            console.error(
              `✗ ${inputPath}: --dts would overwrite ${outputPath}; choose a different -o`
            )
            return false
          }

          // Through the same boundary as the JS. `emit` writes THREE files and only the
          // first went through `writeEmitted`, so `emit --dts` still destroyed a symlink's
          // target — the identical defect, surviving in a sibling site twenty lines below
          // the fix for it.
          writeEmitted(dtsPath, dtsContent, undefined, root)
          if (options.verbose) {
            console.error(`  ${dtsPath}`)
          }
        } catch (dtsError: any) {
          if (options.verbose) {
            console.error(`  .d.ts skipped: ${dtsError.message}`)
          }
        }
      }

      // Generate docs unless suppressed
      if (!options.noDocs) {
        try {
          const docs = generateDocs(source)
          const docsPath = options.docsDir
            ? join(
                options.docsDir,
                `${basename(outputPath).replace(/\.[^./\\]+$/, '')}.md`
              )
            : siblingPath(outputPath, '.md')
          if (!docsPath) {
            console.error(
              `✗ ${inputPath}: docs would overwrite ${outputPath}; choose a different -o`
            )
            return false
          }

          // Ensure docs directory exists
          writeEmitted(
            docsPath,
            docs.markdown,
            undefined,
            options.docsDir ?? root
          )
          if (options.verbose) {
            console.error(`  📄 ${docsPath}`)
          }
        } catch (docsError: any) {
          // Don't fail emit if docs generation fails
          if (options.verbose) {
            console.error(`  ⚠ docs skipped: ${docsError.message}`)
          }
        }
      }
    } else {
      // STDOUT is an artifact sink too — the `#!` line belongs here as well.
      //
      // `tjs emit bin.tjs > bin.js` is the FIRST example in `--help`, appears in
      // `docs/WASM-QUICKSTART.md` and `guides/tjs-examples.md`, and is what
      // `functions/package.json`'s build script actually runs. Moving the hashbang to the
      // file-write seam fixed `-o` and silently regressed this branch — the same
      // sibling-site miss, inside the fix for that class. A file and a pipe are two
      // consumers of one decision; they must not be written in two places.
      const out = diversion!.write
      out(result.hashbang ? `${result.hashbang}\n${code}` : code)
      if (!code.endsWith('\n')) out('\n')
      if (!hasFailures) reportTests()
    }
    return true
  } catch (error: any) {
    // This is a real transpilation error (syntax, parse, etc.)
    console.error(`✗ ${inputPath}: ${error.message}`)
    // REPORTED, not swallowed. The caller decides the exit code — a single-file emit exits
    // non-zero, and a directory emit counts it and exits non-zero at the end.
    return false
  } finally {
    diversion?.restore()
  }
}

/**
 * Emit a directory tree, RETURNING the tally so nested failures reach the exit code.
 *
 * This returned `void`, so a failure in a subdirectory was counted locally, printed, and
 * then dropped at the recursion boundary — the same defect `convert` fixed in issue #24
 * ("a nested failure used to vanish at the recursion boundary as well as at the
 * try/catch"). `emit` is the structural twin and never got the fix.
 */
async function emitDirectory(
  inputDir: string,
  outputDir: string,
  recursive: boolean,
  options: EmitOptions,
  /** The ORIGINAL `-o` directory — constant through the recursion, so a nested write
   * cannot escape the tree the user actually named. */
  root: string = outputDir
): Promise<{ emitted: number; failed: number; skipped: number }> {
  // The SAME entry listing the other walks use — see `readEntries`. This was
  // `readdirSync` + `statSync`, which follows links: a dangling one killed the whole run
  // with a raw ENOENT and emitted zero files, a linked directory wrote output derived from
  // a file outside the tree the user named, and a cycle recursed 33 levels before ELOOP.
  const entries = readEntries(inputDir)
  let emitted = 0
  let failed = 0
  let skipped = 0

  for (const { name: entry, isFile, isDirectory } of entries) {
    const inputPath = join(inputDir, entry)

    if (isDirectory) {
      // The same shared policy `convert` was missing — one definition, three walks.
      if (recursive && shouldDescend(entry)) {
        const subOutputDir = join(outputDir, entry)
        const sub = await emitDirectory(
          inputPath,
          subOutputDir,
          recursive,
          options,
          root
        )
        emitted += sub.emitted
        failed += sub.failed
        skipped += sub.skipped
      }
    } else if (isFile && extname(entry) === '.tjs') {
      // Skip test files for production emit
      if (entry.endsWith('.test.tjs')) {
        skipped++
        if (options.verbose) {
          console.log(`- Skipping test: ${inputPath}`)
        }
        continue
      }

      const outputPath = join(outputDir, entry.replace(/\.tjs$/, '.js'))
      // Count what `emitFile` REPORTS. The `try/catch` here was unreachable: `emitFile`
      // swallowed its own error whenever an output path was set, so a broken file was
      // tallied as emitted and the missing output went unremarked.
      if (
        await emitFile(
          inputPath,
          outputPath,
          { ...options, verbose: true },
          root
        )
      ) {
        emitted++
      } else {
        failed++
      }
    }
  }

  if (options.verbose || emitted > 0 || failed > 0) {
    console.log(
      `\n${inputDir}: ${emitted} emitted, ${failed} failed, ${skipped} skipped`
    )
  }
  return { emitted, failed, skipped }
}

/**
 * Strip __tjs metadata from transpiled code for production builds.
 * This removes runtime validation, giving pure JS performance.
 */
function stripTJSMetadata(code: string): string {
  // Remove __tjs property assignments from function declarations
  // Pattern: function foo(x) { ... }\nfoo.__tjs = { ... };
  code = code.replace(/\n\w+\.__tjs\s*=\s*\{[^}]*\};?/g, '')

  // Remove __tjs from object method shorthand and arrow functions
  // Pattern: const foo = (x) => { ... };\nfoo.__tjs = { ... };
  code = code.replace(/;\s*\w+\.__tjs\s*=\s*\{[^}]*\};?/g, ';')

  // Remove standalone __tjs assignments that might remain
  code = code.replace(/^\w+\.__tjs\s*=\s*\{[^}]*\};?\n?/gm, '')

  // Clean up any double newlines left behind
  code = code.replace(/\n{3,}/g, '\n\n')

  return code
}
