#!/usr/bin/env bun
/**
 * TJS CLI - Command line interface for Typed JavaScript
 *
 * Commands:
 *   tjs check <file>   - Parse and type check, report errors
 *   tjs run <file>     - Transpile to JS and execute
 *   tjs types <file>   - Output type metadata as JSON
 *   tjs emit <file>    - Output transpiled JavaScript
 *
 * Options:
 *   --help, -h         - Show help
 *   --version, -v      - Show version
 */

import { check } from './commands/check'
import { run } from './commands/run'
import { types } from './commands/types'
import { emit } from './commands/emit'
import { test } from './commands/test'
import { SUPPRESSIBLE_CODES } from '../lang/diagnostics'
import { exitWhenFlushed } from './exit'

// Read from package.json, like `bin/dev.ts` already does. Hard-coded, it drifted seven
// minor versions: `tjs --version` reported 0.6.45 from a 0.13.0 package, so every bug
// report filed with that output named the wrong release.
import pkg from '../../package.json'

const VERSION = pkg.version

/** `items`, comma-separated, wrapped to the help text's width at `indent`. */
function wrapList(items: readonly string[], indent: number): string {
  const lines: string[] = []
  let line = ''
  for (const [i, item] of items.entries()) {
    const word = item + (i < items.length - 1 ? ',' : '.')
    if (line && indent + line.length + 1 + word.length > 82) {
      lines.push(line)
      line = word
    } else line = line ? `${line} ${word}` : word
  }
  if (line) lines.push(line)
  return lines.map((l) => ' '.repeat(indent) + l).join('\n')
}

const HELP = `
tjs - Typed JavaScript CLI

Usage:
  tjs <command> [options] <file>

Commands:
  check <path>    Parse and type check a TJS file, or every .tjs/.js in a directory
  run <file>      Transpile and execute a TJS file
  types <file>    Output type metadata as JSON
  emit <file>     Output transpiled JavaScript (+ docs)
  test [file]     Run tests — the inline 'test { }' blocks of .test.tjs files (or
                  of any .tjs file passed directly), with their imports; fails
                  when a test fails, cannot run, or nothing ran
  convert <src>   Convert TypeScript to JS (with runtime checks)

  check, emit, convert and test run each file's signature examples and test
  blocks, and to run them they load the modules the file imports (.tjs, .ts
  and .js files, and packages). Loading a module executes its top-level code,
  as importing it would: a module that writes a file, opens a server or
  starts a timer when imported does so during these commands too.

Options:
  -h, --help      Show this help message
  -v, --version   Show version
  --debug         Include source locations in __tjs metadata (emit command)
  --unsafe        Strip __tjs metadata for production builds (emit command)
  --dts           Generate .d.ts declaration file (emit command)
  --no-docs       Suppress documentation generation (emit command)
  --docs-dir <d>  Output docs to separate directory (emit command)
  --jfdi          Emit even if tests fail (just fucking do it)
  --emit-tjs      Output intermediate TJS instead of JS (convert command)
  -o, --output <path>
                  Output path (for emit, convert commands)
  -t, --test-name-pattern <pattern>
                  Test name pattern (for test command)
  --max-warnings <n>
                  Fail if more than n warnings (check command only). Lets CI gate
                  on type degradation without making every warning fatal — same
                  shape as eslint's flag, so a project can adopt gradually.
                  Every diagnostic is printed with its code in parentheses. A
                  warning can be silenced on one line, with a reason:
                    // tjs-ignore no-unused-vars: kept for the next commit
                  (trailing, or alone on the line above). Errors cannot be.
                  Suppressed warnings are not counted; check prints how many.
                  Codes:
${wrapList(SUPPRESSIBLE_CODES, 18)}
  --json          Machine-readable output (check command only): JSON Lines on
  --format json   stdout, one {"type":"diagnostic"} record per diagnostic (file,
                  line, column, severity, code, message, remedy), then one
                  {"type":"summary"} record (files, counts by severity and code,
                  suppressions, tjs version). Narration goes to stderr, and so
                  does anything the checked code prints (its console.log, its
                  imports', its tests'). The exit code is the same as without
                  it. Codes: DOCS-TJS.md.
  --verbose, -V   Verbose output. For 'check' over a DIRECTORY this turns the
                  per-function signature narration back on; it is off by default
                  there because the answer you want from a directory is "did
                  anything fail?". A single file always narrates.

Examples:
  tjs check src/utils.tjs
  tjs check src/ --max-warnings 0
  tjs check src/ --json > diagnostics.jsonl
  tjs run examples/hello.tjs
  tjs types lib/api.tjs > api-types.json
  tjs emit src/utils.tjs > dist/utils.js
  tjs emit --debug src/utils.tjs > dist/utils.debug.js
  tjs emit src/ -o dist/              # Emit all .tjs files in directory
  tjs emit --unsafe src/ -o dist/     # Emit without validation (production)
  tjs test                            # Run all .test.tjs files
  tjs test src/lib/                   # Run tests in directory
  tjs test -t "validation"            # Run tests matching pattern
  tjs convert src/ -o dist/            # Convert TS files to JS
  tjs convert --emit-tjs src/ -o tjs/ # Convert TS files to intermediate TJS
`

async function main() {
  const args = process.argv.slice(2)

  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(HELP)
    process.exit(0)
  }

  if (args.includes('--version') || args.includes('-v')) {
    console.log(`tjs v${VERSION}`)
    process.exit(0)
  }

  // Parse flags
  const debug = args.includes('--debug')
  const verbose = args.includes('--verbose') || args.includes('-V')
  const unsafe = args.includes('--unsafe')
  const noDocs = args.includes('--no-docs')
  const dts = args.includes('--dts')
  const jfdi = args.includes('--jfdi')
  const emitTJS = args.includes('--emit-tjs')

  // `--json`, or `--format json` (the spelling eslint and friends use). Only `json` exists.
  const formatIdx = args.findIndex((a) => a === '--format')
  if (formatIdx !== -1 && args[formatIdx + 1] !== 'json') {
    const raw = args[formatIdx + 1]
    console.error(
      `--format takes json; got ${
        raw === undefined ? '(nothing)' : `'${raw}'`
      }.\n  tjs check src/ --format json`
    )
    process.exit(2)
  }
  const json = args.includes('--json') || formatIdx !== -1

  // Parse -o <output> option
  const outputIdx = args.findIndex((a) => a === '-o' || a === '--output')
  const output = outputIdx !== -1 ? args[outputIdx + 1] : undefined

  // Parse --docs-dir <dir> option
  const docsDirIdx = args.findIndex((a) => a === '--docs-dir')
  const docsDir = docsDirIdx !== -1 ? args[docsDirIdx + 1] : undefined

  // Parse -t <pattern> option for test command
  const patternIdx = args.findIndex(
    (a) => a === '-t' || a === '--test-name-pattern'
  )
  const testPattern = patternIdx !== -1 ? args[patternIdx + 1] : undefined

  // `--max-warnings N` — let CI fail on type degradation without making every warning
  // fatal, the same shape as eslint's flag so a project can adopt the checks gradually.
  const maxWarningsIdx = args.findIndex((a) => a === '--max-warnings')
  let maxWarnings: number | undefined
  if (maxWarningsIdx !== -1) {
    const raw = args[maxWarningsIdx + 1]
    maxWarnings = Number(raw)
    // `Number(undefined)` is NaN, and `0 > NaN` is false — so a bare `--max-warnings`,
    // or a typo'd value, used to print "0 warnings exceeds --max-warnings NaN" and exit 1
    // on a CLEAN file. A CI flag that fails the build when you fumble its argument is
    // worse than no flag: the failure looks like the codebase, not the invocation.
    if (!Number.isFinite(maxWarnings) || maxWarnings < 0) {
      console.error(
        `--max-warnings needs a non-negative number; got ${
          raw === undefined ? '(nothing)' : `'${raw}'`
        }.\n` + `  tjs check src/ --max-warnings 0`
      )
      process.exit(2)
    }
  }

  // Filter out flag arguments
  const filteredArgs = args.filter((a, i) => {
    if (a.startsWith('--') || a.startsWith('-')) return false
    // Skip values that follow -o, -t, or --docs-dir
    if (
      i > 0 &&
      (args[i - 1] === '-o' ||
        args[i - 1] === '--output' ||
        args[i - 1] === '-t' ||
        args[i - 1] === '--test-name-pattern' ||
        args[i - 1] === '--max-warnings' ||
        args[i - 1] === '--format' ||
        args[i - 1] === '--docs-dir')
    )
      return false
    return true
  })

  const command = filteredArgs[0]
  const file = filteredArgs[1]

  // Some commands don't require a file argument
  const noFileRequired = ['test']

  if (!file && !noFileRequired.includes(command)) {
    console.error(`Error: No file specified for command '${command}'`)
    console.error(`Usage: tjs ${command} <file>`)
    process.exit(1)
  }

  try {
    switch (command) {
      case 'check':
        await check(file, { maxWarnings, verbose, json })
        break
      case 'run':
        await run(file)
        break
      case 'types':
        await types(file)
        break
      case 'emit':
        await emit(file, {
          debug,
          unsafe,
          output,
          verbose,
          noDocs,
          dts,
          docsDir,
          jfdi,
        })
        break
      case 'test':
        await test(file, { pattern: testPattern })
        break
      case 'convert': {
        // DYNAMIC, and load-bearing. `convert` reaches `emitters/from-ts`, which statically
        // imports `typescript` — a devDependency. A static import here put the TS compiler
        // in the CLI's entry graph, so the shipped binary died on
        // `Cannot find package 'typescript'` for any consumer without it — including on
        // `tjs --help` and `tjs --version`, which touch no TypeScript at all.
        //
        // Verbatim the bug class `src/index-tsfree.test.ts` guards for the LIBRARY entry
        // (snowfox hit it in production); the CLI entry simply had no equivalent guard.
        // `cli-tsfree.test.ts` is now that guard.
        const { convert } = await import('./commands/convert')
        await convert(file, { output, verbose, emitTJS })
        break
      }
      default:
        console.error(`Error: Unknown command '${command}'`)
        console.error(`Run 'tjs --help' for usage`)
        process.exit(1)
    }
  } catch (error: any) {
    console.error(`Error: ${error.message}`)
    process.exit(1)
  }

  // The command has finished; end the process, once its output is flushed (0.14.1 review M1).
  // `check`, `test`, `emit` and `convert` load the modules a file imports to run its examples
  // and tests, and a module that opens a timer, a server or a socket at load kept a GREEN run
  // alive forever after it printed its answer (a failing run called `process.exit(1)` and did
  // exit). Not `run`: the program it runs may be a server, meant to keep running.
  if (command !== 'run') await exitWhenFlushed(Number(process.exitCode ?? 0))
}

main()
