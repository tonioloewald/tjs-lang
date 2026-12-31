#!/usr/bin/env bun
/**
 * TJS CLI - Command line interface for Typed JavaScript
 *
 * Commands, flags and paths are declared in `./args` (one table, which the parser enforces
 * and the dispatch below is typed by); `HELP` documents them, per command, and
 * `help-accuracy.test.ts` holds the two to each other.
 */

import { check } from './commands/check'
import { run } from './commands/run'
import { types } from './commands/types'
import { emit } from './commands/emit'
import { test } from './commands/test'
import { parseArgs } from './args'
import { runPreload } from './preload'
import { SUPPRESSIBLE_CODES } from '../lang/diagnostics'
import { exitWhenFlushed, onDrained } from './exit'

// Read from package.json, like `bin/dev.ts` already does. Hard-coded, it drifted seven
// minor versions: `tjs --version` reported 0.6.45 from a 0.13.0 package, so every bug
// report filed with that output named the wrong release.
import pkg from '../../package.json'
import { print, printError } from './print'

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
  tjs <command> [options] <path>

Commands:
  check <path>... Parse and type check TJS files, or every .tjs/.js in a
                  directory. Every path given is checked, as one report with
                  one exit code
  run <file> [args...]
                  Transpile and execute a TJS file. Everything after the file
                  is the program's, flags and -- included: tjs reads none of
                  it, and the program finds it in process.argv, which is the
                  command line unchanged (tjs, run, the file, then its args)
  types <file>    Output type metadata as JSON
  emit <path>     Output transpiled JavaScript (+ docs)
  test [path]     Run tests — the inline 'test { }' blocks of .test.tjs files (or
                  of any .tjs file passed directly), with their imports; fails
                  when a test fails, cannot run, or nothing ran
  convert <path>  Convert TypeScript to JS (with runtime checks)

  check, emit, convert and test run each file's signature examples and test
  blocks, and to run them they load the modules the file imports (.tjs, .ts
  and .js files, and packages). Loading a module executes its top-level code,
  as importing it would: a module that writes a file, opens a server or
  starts a timer when imported does so during these commands too.

Help and version:
  -h, --help      Show this help message, before or after the command
                  (tjs --help, tjs check --help)
  -v, --version   Show the version: alone or before the command only (tjs -v).
                  After a command it is an error, since -v there is most
                  likely -V (--verbose) mistyped

  A flag the command does not take, or a second path given to a command that
  takes one, is an error (exit 2) rather than ignored: a gate a typo disables
  is not a gate. A flag that takes a value takes it as the next argument, or
  after an equals sign (--max-warnings=0). run and types take no flags.
  Everything after run's file goes to the program, not to tjs.

check options:
  --max-warnings <n>
                  Fail if more than n warnings. Lets CI gate on type degradation
                  without making every warning fatal — same shape as eslint's
                  flag, so a project can adopt gradually. The budget covers
                  every path given.
                  Every diagnostic is printed with its code in parentheses. A
                  warning can be silenced on one line, with a reason:
                    // tjs-ignore no-unused-vars: kept for the next commit
                  (trailing, or alone on the line above). Errors cannot be.
                  Suppressed warnings are not counted; check prints how many.
                  Codes:
${wrapList(SUPPRESSIBLE_CODES, 18)}
  --json          Machine-readable output: JSON Lines on stdout, one
  --format json   {"type":"diagnostic"} record per diagnostic (file, line,
                  column, severity, code, message, remedy), then one
                  {"type":"summary"} record for the whole run (files, counts by
                  severity and code, suppressions, tjs version). Narration goes
                  to stderr, and so does anything the checked code prints (its
                  console.log, its imports', its tests'). The exit code is the
                  same as without it. Codes: DOCS-TJS.md.
  --verbose, -V   Narrate every function's signature. A single file always
                  does; several paths, or a directory, do not unless asked,
                  because the answer you want from them is "did anything fail?".
  --preload <module>
                  Import a module first, resolved from the working directory:
                  a DOM or globals that the checked files' imports need when
                  they load (a web-component library defines its elements at
                  import). With happy-dom, write dom.ts:
                    import { GlobalRegistrator } from '@happy-dom/global-registrator'
                    GlobalRegistrator.register()
                  and run tjs check src/ --preload ./dom.ts
                  Prefer a path: a bare name resolves as Bun resolves an
                  import, auto-install included.

emit options:
  -o, --output <path>
                  Output file, or directory when emitting a directory
  --debug         Include source locations in __tjs metadata
  --unsafe        Leave out the __tjs metadata (types, docs). A smaller file;
                  what the functions check, they still check
  --dts           Generate .d.ts declaration file
  --no-docs       Suppress documentation generation
  --docs-dir <dir>
                  Output docs to a separate directory
  --jfdi          Emit even if tests fail (just fucking do it)
  --verbose, -V   Report each file written, and passing test results

convert options:
  -o, --output <path>
                  Output file, or directory (required) when converting one
  --emit-tjs      Output intermediate TJS instead of JS
  --verbose, -V   Report skipped files, and passing test results

test options:
  -t, --test-name-pattern <pattern>
                  Run only the tests whose names match the pattern
  --preload <module>
                  As for check; bun test, run for files that use bun:test,
                  preloads it too

Examples:
  tjs check src/utils.tjs
  tjs check src/ --max-warnings 0
  tjs check src/ --json > diagnostics.jsonl
  tjs check a.tjs b.tjs lib/ --json   # Several paths, one report
  tjs check src/ --preload ./dom.ts   # Imports need a DOM at load
  tjs run examples/hello.tjs
  tjs run server.tjs --port 3000      # --port 3000 is the program's
  tjs types lib/api.tjs > api-types.json
  tjs emit src/utils.tjs > dist/utils.js
  tjs emit --debug src/utils.tjs > dist/utils.debug.js
  tjs emit src/ -o dist/              # Emit all .tjs files in directory
  tjs emit --unsafe src/ -o dist/     # Emit without the __tjs metadata
  tjs test                            # Run all .test.tjs files
  tjs test src/lib/                   # Run tests in directory
  tjs test -t "validation"            # Run tests matching pattern
  tjs convert src/ -o dist/            # Convert TS files to JS
  tjs convert --emit-tjs src/ -o tjs/ # Convert TS files to intermediate TJS
`

async function main() {
  // Every flag and path goes through the one table (`./args`): an unknown flag, a flag the
  // command does not take, or a path it cannot use is refused there (exit 2), never ignored
  // (#4619, #4620). Nothing below reads argv.
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.kind === 'help') {
    print(HELP)
    process.exit(0)
  }
  if (parsed.kind === 'version') {
    print(`tjs v${VERSION}`)
    process.exit(0)
  }
  if (parsed.kind === 'error') {
    printError(parsed.message)
    process.exit(parsed.exitCode)
  }
  const inv = parsed.invocation
  // (`run`'s program may end so, as any program does)
  if (inv.command !== 'run')
    onDrained(() => {
      printError(
        `Error: tjs ${inv.command} stopped before it had finished: something it loaded awaits what never happens`
      )
      process.exit(1)
    })

  try {
    // Each case reads its flags as `inv.flags.<name>`, and only those its row in COMMANDS
    // declares (a type error otherwise); `cli-args-wiring.test.ts` fails on a declared flag a
    // case does not read, which the parser would accept and the command ignore.
    switch (inv.command) {
      case 'check':
        // Before anything loads: what the checked files' imports need at load (#4920).
        if (inv.flags.preload) await runPreload(inv.flags.preload)
        await check(inv.paths, {
          maxWarnings: inv.flags.maxWarnings,
          verbose: inv.flags.verbose,
          json: inv.flags.json || inv.flags.format === 'json',
        })
        break
      case 'run':
        // The program's arguments are whatever followed its file; parseArgs stopped there
        // and did not read them. The program reads them in `process.argv`, which is left
        // exactly as typed (`[bun, tjs, 'run', <file>, ...args]`), as on 0.14.1 (review M2).
        await run(inv.paths[0])
        break
      case 'types':
        await types(inv.paths[0])
        break
      case 'emit':
        await emit(inv.paths[0], {
          debug: inv.flags.debug,
          unsafe: inv.flags.unsafe,
          output: inv.flags.output,
          verbose: inv.flags.verbose,
          noDocs: inv.flags.noDocs,
          dts: inv.flags.dts,
          docsDir: inv.flags.docsDir,
          jfdi: inv.flags.jfdi,
        })
        break
      case 'test':
        await test(inv.paths[0], {
          pattern: inv.flags.testNamePattern,
          preload: inv.flags.preload
            ? await runPreload(inv.flags.preload)
            : undefined,
        })
        break
      case 'convert': {
        // DYNAMIC, and load-bearing. `convert` reaches `emitters/from-ts`, which statically
        // imports `typescript` — a devDependency. A static import here put the TS compiler
        // in the CLI's entry graph, so the shipped binary died on
        // `Cannot find package 'typescript'` for any consumer without it — including on
        // `tjs --help` and `tjs --version`, which touch no TypeScript at all.
        //
        // Verbatim the bug class `src/index-tsfree.test.ts` guards for the LIBRARY entry
        // (a closed-source app hit it in production); the CLI entry simply had no equivalent guard.
        // `cli-tsfree.test.ts` is now that guard.
        const { convert } = await import('./commands/convert')
        await convert(inv.paths[0], {
          output: inv.flags.output,
          verbose: inv.flags.verbose,
          emitTJS: inv.flags.emitTJS,
        })
        break
      }
      default: {
        // Every row of COMMANDS has a case: adding a command without one fails to compile.
        const unhandled: never = inv
        throw new Error(`unhandled command ${JSON.stringify(unhandled)}`)
      }
    }
  } catch (error: any) {
    printError(`Error: ${error.message}`)
    process.exit(1)
  }

  // The command has finished; end the process, once its output is flushed (0.14.1 review M1).
  // `check`, `test`, `emit` and `convert` load the modules a file imports to run its examples
  // and tests, and a module that opens a timer, a server or a socket at load kept a GREEN run
  // alive forever after it printed its answer (a failing run called `process.exit(1)` and did
  // exit). Not `run`: the program it runs may be a server, meant to keep running.
  if (inv.command !== 'run')
    await exitWhenFlushed(Number(process.exitCode ?? 0))
}

main()
