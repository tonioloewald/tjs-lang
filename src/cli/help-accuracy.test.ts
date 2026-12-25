/**
 * `--help` describes the CLI that exists, and `--version` reports this package.
 *
 * Both had drifted, in the way documentation always drifts — silently, and in the output
 * users quote back in bug reports:
 *
 *   - `VERSION` was hard-coded `'0.6.45'` in a 0.13.0 package. Seven minor versions of
 *     wrong, and `bin/dev.ts` had been reading `pkg.version` correctly the whole time.
 *   - `--max-warnings`, the release's flagship CI ergonomic, appeared in no help text and
 *     no document except one CHANGELOG line.
 *
 * A flag nobody can discover is a flag nobody uses, and a version string nobody can trust
 * makes every bug report name the wrong release. Neither is caught by a test that only
 * exercises behaviour, so this file reads the help text itself.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import pkg from '../../package.json'
import {
  COMMANDS,
  FLAGS,
  HELP_FLAGS,
  VERSION_FLAGS,
  type FlagName,
} from './args'

const SOURCE = readFileSync(join(import.meta.dir, 'tjs.ts'), 'utf8')
// The help the CLI PRINTS, not a slice of its source: the source holds a template with an
// interpolation in it, and what a user reads is the output.
const HELP = Bun.spawnSync([
  'bun',
  join(import.meta.dir, 'tjs.ts'),
  '--help',
]).stdout.toString()

describe('the version is the package version', () => {
  it('is not hard-coded', () => {
    expect(SOURCE).toContain('pkg.version')
    expect(
      /const VERSION = '[\d.]+'/.test(SOURCE),
      'a literal version string drifts — read it from package.json'
    ).toBe(false)
  })

  it('matches package.json', async () => {
    const proc = Bun.spawn(
      ['bun', join(import.meta.dir, 'tjs.ts'), '--version'],
      { stdout: 'pipe', stderr: 'ignore' }
    )
    const out = await new Response(proc.stdout).text()
    expect(out.trim()).toBe(`tjs v${pkg.version}`)
  })
})

/**
 * The help lists, per command, exactly the flags that command takes (#4619).
 *
 * Read against the table the parser enforces (`./args`), in both directions: a flag the
 * command accepts and the help omits is undiscoverable, and a flag the help lists under a
 * command that refuses it fails with exit 2 for anyone who follows the help. (This used to
 * regex the parser's `args.includes('--x')` calls out of the source, and checked only that
 * each flag appeared SOMEWHERE in the help; there are no such calls now.)
 */
describe('every flag the CLI parses is documented, under its command', () => {
  /**
   * `<command> options:` sections: the flags on each entry line (the part before its
   * description), and those entry heads themselves, which carry a value flag's placeholder.
   */
  const sections = new Map<string, Set<string>>()
  const heads = new Map<string, string[]>()
  let current: Set<string> | undefined
  let currentHeads: string[] = []
  for (const line of HELP.split('\n')) {
    const header = /^(\w+) options:$/.exec(line)
    if (header || line === 'Help and version:') {
      current = new Set()
      currentHeads = []
      sections.set(header ? header[1] : '*', current)
      heads.set(header ? header[1] : '*', currentHeads)
      continue
    }
    if (line && !line.startsWith(' ')) current = undefined
    if (current && /^ {2}-/.test(line)) {
      const head = line.slice(2).split(/\s{2,}/)[0]
      currentHeads.push(head)
      for (const m of head.matchAll(/(?<![\w-])-{1,2}[a-zA-Z][\w-]*/g))
        current.add(m[0])
    }
  }

  it('a flag that takes a value shows the placeholder the parser names in its errors', () => {
    for (const [command, spec] of Object.entries(COMMANDS))
      for (const f of spec.flags as readonly FlagName[]) {
        const { names, value } = FLAGS[f] as {
          names: readonly string[]
          value?: string
        }
        if (!value) continue
        const head = heads
          .get(command)
          ?.find((h) => h.split(/[\s,]+/).includes(names[0]))
        expect(head, `${command} ${names[0]}`).toContain(`${names[0]} ${value}`)
      }
  })

  it('found the sections — apparatus', () => {
    expect(sections.get('check')).toContain('--max-warnings')
    expect(sections.get('*')).toContain('--help')
  })

  it('help and version are listed once, under "Help and version"', () => {
    expect([...sections.get('*')!].sort()).toEqual(
      [...HELP_FLAGS, ...VERSION_FLAGS].sort()
    )
  })

  it('says where --version is accepted, and that run hands on what follows its file', () => {
    // 0.14.2 review: `-v` after a command is refused (it is most likely `-V`), and after
    // `run`'s file every argument is the program's (M2). Both are what a user needs to know
    // to read the exit 2, and neither is visible from the flag table.
    const prose = HELP.replace(/\s+/g, ' ')
    expect(prose).toMatch(
      /--version Show the version: alone or before the command only/
    )
    expect(prose).toMatch(/Everything after run's file goes to the program/)
    expect(prose).toMatch(/process\.argv/)
  })

  for (const [command, spec] of Object.entries(COMMANDS)) {
    const accepted = (spec.flags as readonly FlagName[])
      .flatMap((f) => [...FLAGS[f].names])
      .sort()
    if (accepted.length === 0) {
      it(`tjs ${command} takes no flags, and the help says so`, () => {
        expect(sections.has(command)).toBe(false)
        const sentence = HELP.replace(/\s+/g, ' ').match(
          /[^.]*\btake no flags\./
        )
        expect(sentence?.[0]).toMatch(new RegExp(`\\b${command}\\b`))
      })
      continue
    }
    it(`tjs ${command}: the help lists exactly the flags it accepts`, () => {
      expect([...(sections.get(command) ?? [])].sort()).toEqual(accepted)
    })
  }

  it('every command is in the command list, with its paths as the parser takes them', () => {
    for (const [command, spec] of Object.entries(COMMANDS))
      expect(HELP).toContain(`  ${command} ${spec.usage}`)
  })
})

describe('the help text describes what commands actually do', () => {
  it('mentions that `test` runs inline test blocks, not only .test.tjs files', () => {
    // `tjs test <file.tjs>` gained inline-test running in this release while the help
    // still said "Run .test.tjs test files".
    const testLine = HELP.slice(
      HELP.indexOf('  test '),
      HELP.indexOf('  convert ')
    )
    expect(testLine).toMatch(/inline|test \{ \}/)
  })

  it('says that check, emit, convert and test EXECUTE the modules a file imports (review M6)', () => {
    // 0.14.1 started loading a file's imports to run its signature examples and test blocks
    // (#40, #4583), so an unused import's `writeFileSync` runs under `tjs check` and its
    // `Bun.serve` starts a server. That is ESM semantics, and what `bun test` does, but v0.14.0
    // executed none of it and nothing said so. One paragraph names all four commands.
    // Read as prose: the help text wraps wherever a line fills up.
    const paragraph = HELP.split(/\n\s*\n/)
      .map((p) => p.replace(/\s+/g, ' '))
      .find((p) => /top-level code/.test(p))
    expect(paragraph, 'no paragraph says imports are executed').toBeDefined()
    expect(paragraph).toMatch(/execut/i)
    expect(paragraph).toMatch(/import/)
    for (const command of ['check', 'emit', 'convert', 'test'])
      expect(paragraph).toMatch(new RegExp(`\\b${command}\\b`))
    // What gets executed, said plainly: every kind of import, not only .tjs.
    expect(paragraph).toMatch(/packages/)
    expect(paragraph).toMatch(/\.js/)
    // and why: to run the examples and tests
    expect(paragraph).toMatch(/signature examples/)
    expect(paragraph).toMatch(/test blocks/)
  })
})

/**
 * `--max-warnings` behaves, and a fumbled argument does not fail the build.
 *
 * The release's flagship CI ergonomic had NO behavioural test, and `Number(undefined)` is
 * `NaN` while `0 > NaN` is `false` — so a bare `--max-warnings`, or a typo'd value,
 * printed `0 warnings exceeds --max-warnings NaN` and exited 1 on a CLEAN file.
 *
 * A CI flag that fails the build when you fumble its argument is worse than no flag: the
 * failure looks like the codebase rather than the invocation, and the message names a
 * value nobody typed.
 */
describe('--max-warnings', () => {
  const CLI = join(import.meta.dir, 'tjs.ts')
  // A directory of its own, removed afterwards: two files a run used to leave in TMPDIR (#4945).
  const tmp = mkdtempSync(join(tmpdir(), 'tjs-maxwarn-'))
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))

  const run = async (file: string, ...flags: string[]) => {
    const proc = Bun.spawn(['bun', CLI, 'check', file, ...flags], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { code: await proc.exited, text: out + err }
  }

  const clean = join(tmp, 'clean.tjs')
  const warns = join(tmp, 'warns.tjs')
  writeFileSync(clean, 'function ok(n: 0): 0 { return n * 2 }\n')
  // An unresolvable annotation degrades to unchecked WITH a warning — the exact thing the
  // flag exists to gate on.
  writeFileSync(warns, 'function warn(x: NotAType): 0 { return 0 }\n')

  it('a clean file passes at zero', async () => {
    expect((await run(clean, '--max-warnings', '0')).code).toBe(0)
  })

  it('a warning trips the gate at zero', async () => {
    expect((await run(warns, '--max-warnings', '0')).code).toBe(1)
  })

  it('the same warning passes under a higher ceiling', async () => {
    // The control: exiting 1 unconditionally would satisfy the test above.
    expect((await run(warns, '--max-warnings', '5')).code).toBe(0)
  })

  it('warnings alone do not fail the build without the flag', async () => {
    expect((await run(warns)).code).toBe(0)
  })

  it('a MISSING value is rejected as a usage error, not a build failure', async () => {
    const r = await run(clean, '--max-warnings')
    expect(r.code).toBe(2) // usage error, distinct from 1 = the check failed
    expect(r.text).toContain('non-negative number')
    expect(r.text).not.toContain('NaN')
  })

  it('a non-numeric value is rejected the same way', async () => {
    const r = await run(clean, '--max-warnings', 'abc')
    expect(r.code).toBe(2)
    expect(r.text).toContain("'abc'")
  })
})

/**
 * Every invocation the CLI PRINTS actually runs.
 *
 * `--max-warnings`'s own error text recommends `tjs check src/ --max-warnings 0`, and
 * `check` was the only command that could not take a directory — so following the
 * diagnostic produced a raw `EISDIR: illegal operation on a directory, read`. A tool whose
 * diagnostic recommends an invocation it rejects sends the reader looking for their own
 * mistake.
 *
 * Help text is a claim like any other. This harvests the example invocations out of
 * `--help` and the `--max-warnings` message and RUNS them, which is the only way that
 * class of drift gets caught — the previous tests here asserted on wording.
 */
describe('printed invocations are runnable', () => {
  const CLI = join(import.meta.dir, 'tjs.ts')
  const dir = mkdtempSync(join(tmpdir(), 'tjs-help-'))
  const spawn = async (args: string[]) => {
    const proc = Bun.spawn(['bun', CLI, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      cwd: dir,
    })
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { code: await proc.exited, text: out + err }
  }

  it('`check` accepts a directory', async () => {
    writeFileSync(join(dir, 'a.tjs'), `function a(n: 0) { return n }\n`)
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'sub', 'b.tjs'), `function b(n: 0) { return n }\n`)
    const r = await spawn(['check', '.'])
    expect(r.code).toBe(0)
    // Recursive, like every sibling walker.
    expect(r.text).toContain('b.tjs')
  })

  it('the invocation the --max-warnings error recommends actually runs', async () => {
    // Not "does it mention a directory" — does it WORK. Its own file: it used to rely on the
    // previous test having written one, and failed alone or in random order (#3612).
    writeFileSync(join(dir, 'a.tjs'), `function a(n: 0) { return n }\n`)
    const r = await spawn(['check', '.', '--max-warnings', '99'])
    expect(r.text).not.toContain('EISDIR')
    expect(r.code).toBe(0)
  })

  it('a directory with no source files is a clear error, not a crash', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'tjs-help-empty-'))
    const proc = Bun.spawn(['bun', CLI, 'check', empty], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const text = await new Response(proc.stderr).text()
    expect(await proc.exited).toBe(1)
    // Assert on the SUBSTANCE, not the wording: it must name what it wanted. "No source
    // files found" was true and useless — it reads like the path is wrong.
    expect(text).toContain('.tjs')
    expect(text.toLowerCase()).toContain('no ')
    rmSync(empty, { recursive: true, force: true })
  })

  it('a parse failure anywhere in the tree fails the run', async () => {
    // The control: walking a directory must not turn a hard error into a summary nobody
    // reads. One bad file, non-zero exit.
    const bad = mkdtempSync(join(tmpdir(), 'tjs-help-bad-'))
    writeFileSync(join(bad, 'ok.tjs'), `function a(n: 0) { return n }\n`)
    writeFileSync(join(bad, 'bad.tjs'), `function ( { \n`)
    const proc = Bun.spawn(['bun', CLI, 'check', bad], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    await new Response(proc.stdout).text()
    await new Response(proc.stderr).text()
    expect(await proc.exited).toBe(1)
    rmSync(bad, { recursive: true, force: true })
  })

  afterAll(() => rmSync(dir, { recursive: true, force: true }))
})
