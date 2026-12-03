/**
 * The `tjs` command line, declared in ONE place (#4619, #4620).
 *
 * Every flag is a row of `FLAGS`, every command a row of `COMMANDS` naming the flags it takes
 * and how many paths. `parseArgs` accepts exactly that and refuses the rest:
 *
 *   - an unknown flag, or a flag the command does not take, is exit 2, naming the flag and
 *     the nearest one the command does take. The CLI used to ignore it, so
 *     `tjs check src --max-warning 0` (one letter short) ran an UNGATED check and passed a
 *     zero-warning CI gate on a tree full of warnings. A gate a typo disables is not a gate.
 *   - a path a one-path command cannot use is exit 2. `tjs check a b` checked `a` and ignored
 *     `b`, so tooling that passed its staged files checked the first one; `check` now takes
 *     every path, and the others refuse a second one instead of dropping it.
 *
 * The parse result is typed by the table: a command's `flags` object has exactly the keys
 * the command declares, so `tjs.ts` cannot read a flag the parser would refuse (a type
 * error), and `cli-args-wiring.test.ts` fails on a declared flag the dispatch never reads,
 * which would be accepted and ignored: the original bug, by another route.
 */

/** A flag's spellings (canonical first) and, for a flag that takes one, its value. */
interface FlagSpec {
  readonly names: readonly [string, ...string[]]
  /** Placeholder shown in help and errors. Present exactly when the flag takes a value. */
  readonly value?: string
  /** What the value must be, for the error when it is missing or wrong. */
  readonly needs?: string
  /** Turns the raw value into the flag's value; returns `undefined` to refuse it. */
  readonly parse?: (raw: string) => unknown
}

export const FLAGS = {
  maxWarnings: {
    names: ['--max-warnings'],
    value: '<n>',
    needs: 'a non-negative number',
    // `Number('')` is 0 and `Number(undefined)` NaN, and `0 > NaN` is false: a bare or
    // fumbled `--max-warnings` used to print "0 warnings exceeds --max-warnings NaN" and fail
    // a CLEAN file, so the failure looked like the codebase rather than the invocation.
    parse: (raw: string) => {
      const n = raw.trim() === '' ? NaN : Number(raw)
      return Number.isFinite(n) && n >= 0 ? n : undefined
    },
  },
  json: { names: ['--json'] },
  // The spelling eslint and friends use. Only `json` exists.
  format: {
    names: ['--format'],
    value: 'json',
    needs: 'json',
    parse: (raw: string) => (raw === 'json' ? ('json' as const) : undefined),
  },
  verbose: { names: ['--verbose', '-V'] },
  output: { names: ['--output', '-o'], value: '<path>', needs: 'a path' },
  debug: { names: ['--debug'] },
  unsafe: { names: ['--unsafe'] },
  dts: { names: ['--dts'] },
  noDocs: { names: ['--no-docs'] },
  docsDir: { names: ['--docs-dir'], value: '<dir>', needs: 'a directory' },
  jfdi: { names: ['--jfdi'] },
  emitTJS: { names: ['--emit-tjs'] },
  testNamePattern: {
    names: ['--test-name-pattern', '-t'],
    value: '<pattern>',
    needs: 'a pattern',
  },
} as const satisfies Record<string, FlagSpec>

export type FlagName = keyof typeof FLAGS

interface CommandSpec {
  /** The path argument as help writes it: `<path>...`, `<file>`, `[path]`. */
  readonly usage: string
  /** How many paths: `max` is `Infinity` for a command that takes any number. */
  readonly paths: { readonly min: number; readonly max: number }
  readonly flags: readonly FlagName[]
}

export const COMMANDS = {
  check: {
    usage: '<path>...',
    paths: { min: 1, max: Infinity },
    flags: ['maxWarnings', 'json', 'format', 'verbose'],
  },
  run: { usage: '<file>', paths: { min: 1, max: 1 }, flags: [] },
  types: { usage: '<file>', paths: { min: 1, max: 1 }, flags: [] },
  emit: {
    usage: '<path>',
    paths: { min: 1, max: 1 },
    flags: [
      'output',
      'debug',
      'unsafe',
      'dts',
      'noDocs',
      'docsDir',
      'jfdi',
      'verbose',
    ],
  },
  test: {
    usage: '[path]',
    paths: { min: 0, max: 1 },
    flags: ['testNamePattern'],
  },
  convert: {
    usage: '<path>',
    paths: { min: 1, max: 1 },
    flags: ['output', 'emitTJS', 'verbose'],
  },
} as const satisfies Record<string, CommandSpec>

export type CommandName = keyof typeof COMMANDS

/** Accepted by every command, anywhere on the line, before anything else is looked at. */
export const HELP_FLAGS = ['--help', '-h'] as const
export const VERSION_FLAGS = ['--version', '-v'] as const

type FlagValue<F extends FlagName> = (typeof FLAGS)[F] extends {
  parse: (raw: string) => infer R
}
  ? Exclude<R, undefined>
  : (typeof FLAGS)[F] extends { value: string }
  ? string
  : true

type FlagsOf<C extends CommandName> = {
  [F in (typeof COMMANDS)[C]['flags'][number]]?: FlagValue<F>
}

/** One invocation, discriminated by `command`: narrowing it narrows `flags`. */
export type Invocation = {
  [C in CommandName]: { command: C; paths: string[]; flags: FlagsOf<C> }
}[CommandName]

export type ParseResult =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'run'; invocation: Invocation }
  | { kind: 'error'; message: string; exitCode: 1 | 2 }

const SPELLINGS = new Map<string, FlagName>(
  (Object.keys(FLAGS) as FlagName[]).flatMap((f) =>
    FLAGS[f].names.map((n) => [n, f] as const)
  )
)

const isCommand = (c: string | undefined): c is CommandName =>
  c !== undefined && Object.prototype.hasOwnProperty.call(COMMANDS, c)

const spec = (f: FlagName): FlagSpec => FLAGS[f]

/** `--output <path> (-o)`: a flag as an error message lists it. */
function describeFlag(f: FlagName): string {
  const [name, ...aliases] = spec(f).names
  const value = spec(f).value
  return (
    name +
    (value ? ` ${value}` : '') +
    (aliases.length ? ` (${aliases.join(', ')})` : '')
  )
}

/** Commands other than `except` that take flag `f`, as prose: `tjs emit and tjs convert`. */
function ownersOf(f: FlagName, except: CommandName): string {
  const owners = (Object.keys(COMMANDS) as CommandName[])
    .filter(
      (c) =>
        c !== except && (COMMANDS[c].flags as readonly string[]).includes(f)
    )
    .map((c) => `tjs ${c}`)
  return owners.length <= 2
    ? owners.join(' and ')
    : `${owners.slice(0, -1).join(', ')} and ${owners[owners.length - 1]}`
}

/**
 * Optimal string alignment distance: Levenshtein plus adjacent transposition, so `--jsno`
 * is one edit from `--json`, as a typist would count it.
 */
function distance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) =>
      i === 0 ? j : j === 0 ? i : 0
    )
  )
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + cost
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  return d[a.length][b.length]
}

/**
 * The candidate `typed` most plausibly meant, or `undefined` when none is close. Compared
 * without the dashes, and without case for a word (so `-json` and `--JSON` find `--json`).
 * A one-letter flag is suggested only on an exact match, case included: every one-letter
 * flag is one edit from every other, and `-V` (verbose) is not `-v` (version).
 */
export function nearest(
  typed: string,
  candidates: readonly string[]
): string | undefined {
  const bare = (s: string) => {
    const word = s.replace(/^-+/, '')
    return word.length > 1 ? word.toLowerCase() : word
  }
  const t = bare(typed)
  let best: string | undefined
  let bestDistance = Infinity
  for (const c of candidates) {
    const b = bare(c)
    const d = distance(t, b)
    const limit =
      t.length < 3 || b.length < 3
        ? 0
        : Math.max(1, Math.floor(Math.max(t.length, b.length) / 4))
    if (d <= limit && d < bestDistance) {
      best = c
      bestDistance = d
    }
  }
  return best
}

/** One line per refused flag, then one line saying what the command does take. */
function unknownFlags(spellings: string[], command: CommandName): string {
  const accepted = COMMANDS[command].flags as readonly FlagName[]
  const candidates = [
    ...accepted.flatMap((f) => spec(f).names),
    ...HELP_FLAGS,
    ...VERSION_FLAGS,
  ]
  const lines = spellings.map((spelling) => {
    // A real flag of another command was most likely meant for that command; say so
    // rather than guess at a near spelling of one of this command's flags.
    const known = SPELLINGS.get(spelling)
    const guess = known ? undefined : nearest(spelling, candidates)
    const why = known
      ? ` (it is a flag of ${ownersOf(known, command)})`
      : guess
      ? ` (did you mean ${guess}?)`
      : ''
    return `unknown flag ${spelling} for tjs ${command}${why}`
  })
  lines.push(
    accepted.length
      ? `tjs ${command} takes: ${accepted.map(describeFlag).join(', ')}`
      : `tjs ${command} takes no flags`
  )
  return lines.join('\n')
}

function badValue(
  spelling: string,
  f: FlagName,
  command: CommandName,
  raw: string | undefined
): string {
  const example: Partial<Record<FlagName, string>> = {
    maxWarnings: 'tjs check src/ --max-warnings 0',
    format: 'tjs check src/ --format json',
  }
  return (
    `${spelling} needs ${spec(f).needs}; got ${
      raw === undefined ? '(nothing)' : `'${raw}'`
    }.` + (example[f] ? `\n  ${example[f]}` : `\n  tjs ${command} --help`)
  )
}

const usageError = (message: string): ParseResult => ({
  kind: 'error',
  message: `${message}\nRun 'tjs --help' for usage.`,
  exitCode: 2,
})

/**
 * Parse `argv` (without `bun tjs.ts`). A flag that takes a value takes the next argument,
 * whatever it looks like (`-t -foo` is the pattern `-foo`), or `--flag=value`.
 */
export function parseArgs(argv: readonly string[]): ParseResult {
  if (
    argv.length === 0 ||
    argv.some((a) => (HELP_FLAGS as readonly string[]).includes(a))
  )
    return { kind: 'help' }
  if (argv.some((a) => (VERSION_FLAGS as readonly string[]).includes(a)))
    return { kind: 'version' }

  // Split into flags and positionals first, with the GLOBAL table (which flags take a
  // value is the same for every command), so a flag may come before the command.
  const positionals: string[] = []
  const given: { spelling: string; inline?: string; value?: string }[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('-')) {
      positionals.push(a)
      continue
    }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1
    const spelling = eq === -1 ? a : a.slice(0, eq)
    const inline = eq === -1 ? undefined : a.slice(eq + 1)
    const f = SPELLINGS.get(spelling)
    if (f !== undefined && spec(f).value !== undefined && inline === undefined)
      given.push({ spelling, value: argv[++i] })
    else given.push({ spelling, inline })
  }

  const [command, ...paths] = positionals
  if (command === undefined)
    return {
      kind: 'error',
      message: `Error: no command given.\nRun 'tjs --help' for usage.`,
      exitCode: 1,
    }
  if (!isCommand(command)) {
    const guess = nearest(command, Object.keys(COMMANDS))
    return {
      kind: 'error',
      message:
        `Error: Unknown command '${command}'` +
        (guess ? ` (did you mean ${guess}?)` : '') +
        `\nRun 'tjs --help' for usage`,
      exitCode: 1,
    }
  }

  const accepted = COMMANDS[command].flags as readonly FlagName[]
  const unknown = given.filter((g) => {
    const f = SPELLINGS.get(g.spelling)
    return f === undefined || !accepted.includes(f)
  })
  if (unknown.length)
    return usageError(
      unknownFlags(
        unknown.map((g) => g.spelling),
        command
      )
    )

  const flags: Record<string, unknown> = {}
  for (const g of given) {
    const f = SPELLINGS.get(g.spelling)!
    const s = spec(f)
    if (s.value === undefined) {
      if (g.inline !== undefined)
        return usageError(`${g.spelling} takes no value; got '${g.inline}'.`)
      flags[f] = true
      continue
    }
    if (f in flags)
      return usageError(
        `${g.spelling} given twice; give it once (which value was meant is not for the CLI to guess).`
      )
    const raw = g.inline ?? g.value
    if (raw === undefined)
      return usageError(badValue(g.spelling, f, command, raw))
    const value = s.parse ? s.parse(raw) : raw
    if (value === undefined)
      return usageError(badValue(g.spelling, f, command, raw))
    flags[f] = value
  }

  const { min, max } = COMMANDS[command].paths
  if (paths.length < min)
    return {
      kind: 'error',
      message: `Error: No file specified for command '${command}'\nUsage: tjs ${command} ${COMMANDS[command].usage}`,
      exitCode: 1,
    }
  if (paths.length > max)
    return usageError(
      `tjs ${command} takes ${max === 1 ? 'one path' : `${max} paths`}; got ${
        paths.length
      }: ${paths.join(', ')}` +
        `\n  tjs ${command} ${COMMANDS[command].usage}` +
        `\nOnly tjs check takes several paths.`
    )

  return {
    kind: 'run',
    invocation: { command, paths, flags } as Invocation,
  }
}
