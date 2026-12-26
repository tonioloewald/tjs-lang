/**
 * While `tjs check --json` runs, what the CHECKED code prints goes to stderr (0.14.1 review M3).
 *
 * `--json` promises JSON Lines on stdout and nothing else. But `check` executes the module to run
 * its signature examples and tests, and loads (executes) the modules it imports to do that, so
 * their `console.log` landed among the records: the guide's own `main.tjs` printed
 * `calculate(3, 4) = 14` before the summary, and every per-line `JSON.parse` consumer threw on it.
 *
 * The output is MOVED, not dropped: someone debugging a test wants to see what it printed. Every
 * console method that writes to stdout (under Bun that includes `trace`, `table`, `group` and
 * `count`) is replaced by the same method of a console writing to stderr, and
 * `process.stdout.write` by `process.stderr.write`. The records go to the real stdout through
 * `writeLine`, past both (`writeAll`). `restore` puts every property back as it was. The CLI's own
 * `print` follows the diversion too (`divertPrint`): while stdout is the artifact, it is stderr.
 *
 * It cannot see a write that bypasses both (`fs.writeSync(1, …)`, `Bun.write(Bun.stdout, …)`).
 */
import { Console } from 'node:console'
import { format } from 'node:util'
import { divertPrint, writeAll } from './print'

/** The console methods that write to stdout, and the stateful ones paired with them. */
const STDOUT_METHODS = [
  'log',
  'info',
  'debug',
  'dir',
  'dirxml',
  'table',
  'group',
  'groupCollapsed',
  'groupEnd',
  'count',
  'countReset',
  'time',
  'timeEnd',
  'timeLog',
] as const

export interface Diversion {
  /** Write `line` and a newline to the real stdout. */
  writeLine(line: string): void
  /** Write `text` as is to the real stdout (an artifact: emitted JavaScript, JSON). */
  write(text: string): void
  /** Put `console` and `process.stdout.write` back as they were. */
  restore(): void
}

/** Send console output and `process.stdout` writes to stderr until `restore()`. */
export function divertStdoutToStderr(): Diversion {
  const { stdout, stderr } = process
  const saved: Array<[object, string, PropertyDescriptor | undefined]> = []
  const replace = (target: object, key: string, value: unknown) => {
    saved.push([target, key, Object.getOwnPropertyDescriptor(target, key)])
    Object.defineProperty(target, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    })
  }

  // `any`: the type `node:console`'s Console has here declares none of the methods it has.
  const toStderr: any = new Console({ stdout: stderr, stderr })
  for (const m of STDOUT_METHODS)
    if (typeof toStderr[m] === 'function')
      replace(console, m, toStderr[m].bind(toStderr))
  // Bun's `Console#trace` prints the stack and drops the message (Bun 1.4.2), so it is built
  // here the way Node builds it: a `Trace: message` error's stack, to stderr.
  const trace = (...args: unknown[]) => {
    const error = new Error(format(...args))
    error.name = 'Trace'
    Error.captureStackTrace?.(error, trace) // the stack starts at the caller, not here
    toStderr.error(error.stack)
  }
  replace(console, 'trace', trace)
  replace(stdout, 'write', (...args: unknown[]) =>
    (stderr.write as (...a: unknown[]) => boolean)(...args)
  )

  const undivertPrint = divertPrint()
  let restored = false
  return {
    writeLine(line) {
      writeAll(1, line + '\n')
    },
    write(text) {
      writeAll(1, text)
    },
    restore() {
      if (restored) return
      restored = true
      undivertPrint()
      for (const [target, key, descriptor] of saved.reverse())
        if (descriptor) Object.defineProperty(target, key, descriptor)
        else delete (target as any)[key]
    },
  }
}
