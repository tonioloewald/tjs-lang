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
 * `writeLine`, past both (`writeAll`). `restore` puts every property back as it was.
 *
 * It cannot see a write that bypasses both (`fs.writeSync(1, …)`, `Bun.write(Bun.stdout, …)`).
 */
import { Console } from 'node:console'
import { format } from 'node:util'
import { writeSync } from 'node:fs'

const nap = new Int32Array(new SharedArrayBuffer(4))

/**
 * Write all of `text` to stdout before returning, however slowly it is read (board #5945).
 *
 * `process.stdout.write` does not promise that. Under Bun 1.4.2 on Linux a write to a full pipe
 * is queued where the stream's own fields do not show it (`writableLength` 0, `writableNeedDrain`
 * false), so the CLI's exit saw nothing to wait for: `tjs check --json` lost records in 17 of 500
 * runs with a slow reader, up to 1,138 of 2,000 of them, and exited 0. Waiting for the callback
 * of an empty write lost some too. A synchronous write returns what the pipe took, and `EAGAIN`
 * (a full pipe) is waited out. A reader that went away (`| head -1`) ends the writing, quietly,
 * as it ends any command's.
 *
 * @internal `write` and `wait` are the seams for the test: the race is Linux's.
 */
export function writeAll(
  text: string,
  write: (bytes: Uint8Array) => number = (bytes) => writeSync(1, bytes),
  wait: () => void = () => void Atomics.wait(nap, 0, 0, 1)
): void {
  let left: Uint8Array = Buffer.from(text)
  while (left.length > 0)
    try {
      left = left.subarray(write(left))
    } catch (e: any) {
      if (e?.code === 'EPIPE') return
      if (e?.code !== 'EAGAIN') throw e
      wait()
    }
}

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

  let restored = false
  return {
    writeLine(line) {
      writeAll(line + '\n')
    },
    write(text) {
      writeAll(text)
    },
    restore() {
      if (restored) return
      restored = true
      for (const [target, key, descriptor] of saved.reverse())
        if (descriptor) Object.defineProperty(target, key, descriptor)
        else delete (target as any)[key]
    },
  }
}
