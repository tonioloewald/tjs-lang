/**
 * The `tjs` command line refuses what it does not understand (#4619, #4620).
 *
 * #4619: an unknown flag was IGNORED. `tjs check src --max-warning 0` (one letter short)
 * dropped the flag and ran an ungated check, so a zero-warning CI gate passed on a tree full
 * of warnings. A gate a typo disables is not a gate. Every command now exits 2 on a flag it
 * does not take, naming the flag and the nearest one it does take.
 *
 * #4620: `tjs check a b` checked `a` and ignored `b`, so tooling that hands its staged files
 * to `tjs check --json` checked one of them and reported the rest clean. `check` now checks
 * every path, as one report; the one-path commands refuse a second path instead of dropping
 * it.
 *
 * Each row spawns the CLI on a fixture the command would otherwise ACCEPT (exit 0), so the
 * refusal is the flag's or the path's doing and nothing else.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMMANDS, FLAGS, nearest } from './args'

const CLI = join(import.meta.dir, 'tjs.ts')
const root = mkdtempSync(join(tmpdir(), 'tjs-cli-args-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const write = (name: string, body: string) => {
  const full = join(root, name)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, body)
  return full
}

const GOOD = write('good.tjs', `function add(a: 1, b: 2): 3 { return a + b }\n`)
const GOOD2 = write(
  'good2.tjs',
  `function mul(a: 2, b: 3): 6 { return a * b }\n`
)
// An unresolvable annotation degrades to unchecked WITH a warning: what a gate gates on.
const WARNS = write('warns.tjs', `function warn(x: NotAType): 0 { return 0 }\n`)
// A failing signature example: an ERROR, so `check` exits 1 on this file.
const BAD = write('bad.tjs', `function bad(a: 2, b: 3): 0 { return a + b }\n`)
// Prints when run, so a row can tell whether the command ran at all.
const LOUD = write('loud.tjs', `console.log('RAN-' + 'LOUD')\n`)
const TS = write(
  'conv.ts',
  `export function f(n: number): number { return n }\n`
)
// A preload that does nothing (`--preload`, #4920): an absolute path resolves from any cwd.
const PRELOAD = write('preload.js', `globalThis.__tjsPreloaded = true\n`)
const DIR = join(root, 'dir')
write('dir/a.tjs', `function a(n: 0) { return n }\n`)
write('dir/sub/b.tjs', `function b(n: 0) { return n }\n`)

// Spawned from THIS directory, not the fixture root: `tjs run` fails to import its own temp
// module when the cwd is under macOS's symlinked tmpdir (/var -> /private/var), which is
// unrelated to argument parsing (and predates it).
const spawn = (cwd: string | undefined, args: string[]) => {
  const p = Bun.spawnSync(['bun', CLI, ...args], {
    cwd,
    timeout: 60_000,
    killSignal: 'SIGKILL',
  })
  const out = p.stdout.toString()
  const err = p.stderr.toString()
  return { code: p.exitCode, out, err, text: out + err }
}
const tjs = (...args: string[]) => spawn(undefined, args)

/** A path each command accepts, so `tjs <command> <path>` alone exits 0. */
const VALID: Record<keyof typeof COMMANDS, string> = {
  check: GOOD,
  run: GOOD,
  types: GOOD,
  emit: GOOD,
  test: GOOD,
  convert: TS,
}

describe('apparatus', () => {
  it('every command has a fixture, and each fixture is accepted on its own', () => {
    expect(Object.keys(VALID).sort()).toEqual(Object.keys(COMMANDS).sort())
    for (const [command, path] of Object.entries(VALID)) {
      const r = tjs(command, path)
      expect(r.code, `${command} ${path}: ${r.text}`).toBe(0)
    }
  })
})

describe('#4619: an unknown flag is an error, on every command', () => {
  for (const [command, path] of Object.entries(VALID)) {
    it(`tjs ${command} refuses an unknown flag BEFORE the path`, () => {
      const r = tjs(command, '--no-such-flag', path)
      expect(r.code, r.text).toBe(2)
      expect(r.err).toContain('--no-such-flag')
      expect(r.err).toContain(`tjs ${command}`)
    })

    // After `run`'s file, every argument is the PROGRAM's (0.14.2 review M2): see the
    // passthrough rows below.
    if (command === 'run') continue

    it(`tjs ${command} refuses --no-such-flag after the path (exit 2, named)`, () => {
      const r = tjs(command, path, '--no-such-flag')
      expect(r.code, r.text).toBe(2)
      expect(r.err).toContain('--no-such-flag')
      expect(r.err).toContain(`tjs ${command}`)
    })

    it(`tjs ${command} refuses an unknown short flag`, () => {
      const r = tjs(command, path, '-Z')
      expect(r.code, r.text).toBe(2)
      expect(r.err).toContain('-Z')
    })
  }

  it('the reported case: --max-warning 0 no longer passes a warning file', () => {
    // The gate, spelled correctly, fails this file...
    expect(tjs('check', WARNS, '--max-warnings', '0').code).toBe(1)
    // ...and one letter short it used to be dropped, leaving an ungated run: exit 0.
    const r = tjs('check', WARNS, '--max-warning', '0')
    expect(r.code, r.text).toBe(2)
    expect(r.err).toContain(
      'unknown flag --max-warning for tjs check (did you mean --max-warnings?)'
    )
  })

  const nearMisses: [string, string[], string][] = [
    ['check', [GOOD, '--jsno'], '--json'],
    ['check', [GOOD, '--verbos'], '--verbose'],
    ['check', [GOOD, '--fromat', 'json'], '--format'],
    ['emit', [GOOD, '--no-doc'], '--no-docs'],
    ['emit', [GOOD, '--outptu', 'x.js'], '--output'],
    ['emit', [GOOD, '--docs-di', 'docs'], '--docs-dir'],
    ['convert', [TS, '--emit-tj'], '--emit-tjs'],
    ['test', [GOOD, '--test-name-patern', 'x'], '--test-name-pattern'],
  ]
  for (const [command, args, suggestion] of nearMisses) {
    it(`tjs ${command} ${args
      .slice(1)
      .join(' ')} suggests ${suggestion}`, () => {
      const r = tjs(command, ...args)
      expect(r.code, r.text).toBe(2)
      expect(r.err).toContain(`did you mean ${suggestion}?`)
    })
  }

  it('a flag of ANOTHER command is refused, and says whose it is', () => {
    // `--debug` is an emit flag; `check` never read it.
    const r = tjs('check', GOOD, '--debug')
    expect(r.code, r.text).toBe(2)
    expect(r.err).toContain('--debug')
    expect(r.err).toContain('tjs emit')
  })

  it('run and types take no flags, and say so', () => {
    // `run`'s own flags come before its file; after it they are the program's.
    for (const args of [
      ['run', '--verbose', GOOD],
      ['types', GOOD, '--verbose'],
    ]) {
      const r = tjs(...args)
      expect(r.code, r.text).toBe(2)
      expect(r.err).toContain(`tjs ${args[0]} takes no flags`)
    }
  })

  it('a refused invocation runs nothing', () => {
    // Without the refusal, `run` would execute the program and print RAN-LOUD.
    expect(tjs('run', LOUD).out).toContain('RAN-LOUD')
    const r = tjs('run', '--no-such-flag', LOUD)
    expect(r.code).toBe(2)
    expect(r.text).not.toContain('RAN-LOUD')
    // and says where the program's arguments go
    expect(r.err).toContain('after the file')
  })

  it('a boolean flag given a value is refused, not silently set', () => {
    const r = tjs('check', GOOD, '--json=false')
    expect(r.code, r.text).toBe(2)
    expect(r.err).toContain('--json')
  })

  it('a value flag given twice is refused rather than one value winning', () => {
    const r = tjs('check', WARNS, '--max-warnings', '0', '--max-warnings', '9')
    expect(r.code, r.text).toBe(2)
    expect(r.err).toContain('--max-warnings')
  })

  it('a value flag missing its value is refused', () => {
    const r = tjs('emit', GOOD, '-o')
    expect(r.code, r.text).toBe(2)
    expect(r.err).toContain('-o')
  })

  it('--flag=value is the same as --flag value', () => {
    expect(tjs('check', WARNS, '--max-warnings=0').code).toBe(1)
    expect(tjs('check', WARNS, '--max-warnings=5').code).toBe(0)
  })

  it('every documented flag of every command is still accepted', () => {
    // The control for the refusals above: a parser that refused everything would pass them.
    for (const [command, spec] of Object.entries(COMMANDS)) {
      for (const flag of spec.flags) {
        const f = FLAGS[flag] as { names: readonly string[]; value?: string }
        for (const name of f.names) {
          const args = [command, VALID[command as keyof typeof COMMANDS], name]
          if (f.value) {
            // A value each flag accepts, written under the fixture root.
            const value =
              flag === 'maxWarnings'
                ? '9'
                : flag === 'format'
                ? 'json'
                : flag === 'testNamePattern'
                ? 'add'
                : flag === 'preload'
                ? PRELOAD
                : flag === 'output'
                ? join(root, 'out', `${command}-${name.replace(/-/g, '')}.js`)
                : join(root, 'out', `${command}-docs`)
            args.push(value)
          }
          const r = tjs(...args)
          expect(r.code, `${args.join(' ')}: ${r.text}`).toBe(0)
        }
      }
    }
    // It starts the CLI once per flag: 1.5 s here, 4.0 s of the default 5 on GitHub's runner.
  }, 30_000)
})

describe('--help works before or after the command', () => {
  for (const command of Object.keys(COMMANDS)) {
    for (const flag of ['--help', '-h']) {
      it(`tjs ${command} ${flag}`, () => {
        const r = tjs(command, flag)
        expect(r.code).toBe(0)
        expect(r.out).toContain('Usage:')
      })
    }
  }

  it('--help wins over an unknown flag (asking for help is never an error)', () => {
    const r = tjs('check', GOOD, '--max-warning', '0', '--help')
    expect(r.code).toBe(0)
    expect(r.out).toContain('Usage:')
  })

  it('tjs --help, and tjs with nothing at all', () => {
    for (const args of [['--help'], ['-h'], [], ['--help', 'check']]) {
      const r = tjs(...args)
      expect(r.code, args.join(' ')).toBe(0)
      expect(r.out).toContain('Usage:')
    }
  })
})

/**
 * `-v`/`--version` only alone or before the command (0.14.2 review, verified minor).
 *
 * It used to be honoured anywhere on the line, ahead of everything else, so
 * `tjs check src --max-warnings 0 -v` (meaning `-V`, --verbose) printed the version and
 * exited 0: one wrong letter turned a CI gate into a pass, which is what #4619 exists to
 * stop. It even beat a value position (`tjs test f.tjs -t -v`).
 */
describe('--version only before the command', () => {
  it('tjs -v, tjs --version and tjs -v <command> print the version', () => {
    for (const args of [['-v'], ['--version'], ['-v', 'check', GOOD]]) {
      const r = tjs(...args)
      expect(r.code, args.join(' ')).toBe(0)
      expect(r.out).toMatch(/^tjs v\d/)
    }
  })

  for (const [command, path] of Object.entries(VALID)) {
    for (const flag of ['-v', '--version']) {
      // `run`'s flags come before its file (after it they are the program's).
      const args = command === 'run' ? [command, flag, path] : [command, flag]
      const shown = command === 'run' ? `run ${flag} <file>` : args.join(' ')
      it(`tjs ${shown} is refused (exit 2), not a version`, () => {
        const r = tjs(...args)
        expect(r.code, r.text).toBe(2)
        expect(r.out).not.toMatch(/tjs v\d/)
        expect(r.err).toContain('before the command')
      })
    }
  }

  it('the reported case: -v for -V no longer passes a warning gate', () => {
    // Exit 1 is what the gate says about this file...
    expect(tjs('check', WARNS, '--max-warnings', '0', '-V').code).toBe(1)
    // ...and with -v it printed the version and exited 0.
    const r = tjs('check', WARNS, '--max-warnings', '0', '-v')
    expect(r.code, r.text).toBe(2)
    expect(r.out).not.toMatch(/tjs v\d/)
    expect(r.err).toContain('did you mean -V (--verbose)?')
  })

  it('a value position takes -v as the value (tjs test f.tjs -t -v)', () => {
    const r = tjs('test', GOOD, '-t', '-v')
    expect(r.out).not.toMatch(/tjs v\d/)
    expect(r.code, r.text).toBe(0)
    expect(r.out).toContain('passed')
  })
})

/**
 * `tjs run <file> ...`: everything after the file is the program's (0.14.2 review M2).
 *
 * #4619 refused it: `tjs run a.tjs input.txt --port 3000` exited 2 ("takes one path", "unknown
 * flag --port"), where 0.14.1 ran the program with those arguments in `process.argv`. The file
 * ends tjs's own arguments now, as `--` does before it. `process.argv` is the command line as
 * typed, unchanged, exactly as on 0.14.1: `[bun, tjs, 'run', <file>, ...args]`, with a `--`
 * after the file passed through as one of them.
 */
describe('tjs run passes the arguments after the file to the program', () => {
  // Prints the arguments after its own path, wherever that is on the line.
  const ARGV = write(
    'argv.tjs',
    `const i = process.argv.findIndex((a) => a.endsWith('argv.tjs'))\n` +
      `console.log('ARGS=' + JSON.stringify(process.argv.slice(i + 1)))\n`
  )
  // Prints process.argv after the interpreter and the CLI script.
  const WHOLE = write(
    'whole.tjs',
    `console.log('ARGV=' + JSON.stringify(process.argv.slice(2)))\n`
  )
  const argsOf = (r: { out: string }) =>
    JSON.parse(/^ARGS=(.*)$/m.exec(r.out)?.[1] ?? 'null')

  it('tjs run argv.tjs a --b: the program sees a and --b, and exits 0', () => {
    const r = tjs('run', ARGV, 'a', '--b')
    expect(r.code, r.text).toBe(0)
    expect(argsOf(r)).toEqual(['a', '--b'])
  })

  it('tjs run argv.tjs -- --port 1: the program receives -- --port 1 (-- passed through)', () => {
    const r = tjs('run', ARGV, '--', '--port', '1')
    expect(r.code, r.text).toBe(0)
    expect(argsOf(r)).toEqual(['--', '--port', '1'])
  })

  it("a second path, and the help and version flags, are the program's after the file", () => {
    const r = tjs('run', ARGV, GOOD, '-v', '--help', '-h', '--version')
    expect(r.code, r.text).toBe(0)
    expect(argsOf(r)).toEqual([GOOD, '-v', '--help', '-h', '--version'])
    expect(r.out).not.toContain('Usage:')
  })

  it("-- before the file ends tjs's arguments too", () => {
    const r = tjs('run', '--', ARGV, 'a')
    expect(r.code, r.text).toBe(0)
    expect(argsOf(r)).toEqual(['a'])
  })

  it('process.argv is the command line unchanged, as on 0.14.1', () => {
    const r = tjs('run', WHOLE, 'x', '--', '-y')
    expect(r.code, r.text).toBe(0)
    expect(JSON.parse(/^ARGV=(.*)$/m.exec(r.out)?.[1] ?? 'null')).toEqual([
      'run',
      WHOLE,
      'x',
      '--',
      '-y',
    ])
  })

  it('tjs run --bogus f.tjs is still refused, and runs nothing', () => {
    const r = tjs('run', '--bogus', LOUD)
    expect(r.code, r.text).toBe(2)
    expect(r.err).toContain('unknown flag --bogus for tjs run')
    expect(r.text).not.toContain('RAN-LOUD')
  })

  it('-- is refused by the other commands, and says why', () => {
    const r = tjs('check', GOOD, '--', GOOD2)
    expect(r.code, r.text).toBe(2)
    expect(r.err).toContain('tjs run')
  })
})

describe('#4620: tjs check checks every path it is given', () => {
  it('a failure in the SECOND file fails the run', () => {
    expect(tjs('check', GOOD).code).toBe(0)
    const r = tjs('check', GOOD, BAD)
    expect(r.code, r.text).toBe(1)
    expect(r.text).toContain('bad.tjs')
  })

  it('a warning in the second file counts against --max-warnings', () => {
    expect(tjs('check', GOOD, '--max-warnings', '0').code).toBe(0)
    expect(tjs('check', GOOD, WARNS, '--max-warnings', '0').code).toBe(1)
    expect(tjs('check', WARNS, GOOD, '--max-warnings', '0').code).toBe(1)
  })

  it('--json emits ONE summary covering every path', () => {
    const r = tjs('check', GOOD, WARNS, DIR, '--json')
    const records = r.out
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
    const summaries = records.filter((x) => x.type === 'summary')
    expect(summaries.length).toBe(1)
    expect(records[records.length - 1].type).toBe('summary')
    // good.tjs, warns.tjs, dir/a.tjs, dir/sub/b.tjs
    expect(summaries[0].files).toBe(4)
    expect(summaries[0].counts.bySeverity.warning).toBeGreaterThan(0)
    const files = records
      .filter((x) => x.type === 'diagnostic')
      .map((x) => x.file)
    expect(files.some((f: string) => f.endsWith('warns.tjs'))).toBe(true)
  })

  it('files and directories mix', () => {
    const r = tjs('check', DIR, GOOD2)
    expect(r.code, r.text).toBe(0)
    expect(r.text).toContain('b.tjs')
    expect(r.text).toContain('good2.tjs')
  })

  it('a file named twice (directly and through its directory) is checked once', () => {
    const r = tjs('check', DIR, join(DIR, 'a.tjs'), '--json')
    const summary = r.out
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
      .pop()
    expect(summary.files).toBe(2)
  })

  it('a missing path fails the run and is named, wherever it appears', () => {
    const r = tjs('check', GOOD, join(root, 'nope.tjs'))
    expect(r.code, r.text).toBe(1)
    expect(r.err).toContain('nope.tjs')
  })

  it('several FILES do not narrate signatures; one file still does', () => {
    // One file: the signatures are the output you came for. Several (a pre-commit hook's
    // staged files) or a directory: the question is "did anything fail?".
    expect(tjs('check', GOOD).out).toContain('add(')
    const r = tjs('check', GOOD, GOOD2)
    expect(r.out).toContain('good.tjs')
    expect(r.out).not.toContain('add(')
    expect(tjs('check', GOOD, GOOD2, '--verbose').out).toContain('add(')
  })
})

describe('#4620: a one-path command refuses a second path', () => {
  // Not `run`: a second path after its file is the program's argument (review M2).
  const second: [string, string[]][] = [
    ['types', [GOOD, GOOD2]],
    ['emit', [GOOD, GOOD2]],
    ['convert', [TS, TS]],
    ['test', [GOOD, GOOD2]],
  ]
  for (const [command, paths] of second) {
    it(`tjs ${command} ${paths.length} paths: exit 2, naming the extra`, () => {
      const r = tjs(command, ...paths)
      expect(r.code, r.text).toBe(2)
      expect(r.err).toContain(`tjs ${command}`)
      expect(r.err).toContain(paths[1])
      expect(r.text).not.toContain('RAN-LOUD')
    })
  }

  it('one path is still fine, and test still takes none', () => {
    expect(tjs('emit', GOOD).code).toBe(0)
    // No path: every .test.tjs under the cwd. The fixture root has none, which is a
    // failure of its own ("nothing ran") but NOT a usage error.
    expect(spawn(root, ['test']).code).not.toBe(2)
  })
})

describe('nearest()', () => {
  it('suggests a close spelling and nothing for a distant one', () => {
    const names = ['--max-warnings', '--json', '--format', '--verbose']
    expect(nearest('--max-warning', names)).toBe('--max-warnings')
    expect(nearest('--jsno', names)).toBe('--json')
    expect(nearest('--completely-different', names)).toBeUndefined()
  })
})
