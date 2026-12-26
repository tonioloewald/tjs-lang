/**
 * How the CLI prints: synchronously, so that everything is out before the process exits.
 *
 * Bun drops whatever is still queued at `process.exit`, and more is queued than it looks:
 * `process.stdout.write` to a full pipe always, without the stream's own fields showing it on
 * Linux, and `console.log` too once anything has read `process.stdout` or `process.stderr`, which
 * makes the pipe non-blocking (measured on Bun 1.4.2, macOS and Linux). Our own diversion reads
 * them, and so may the code a command loads. `tjs types` printed 65,536 bytes of any larger
 * answer through a pipe and exited 0; `tjs check --json` lost records on a slow reader (#5945).
 *
 * So no command uses `console` or the streams (`print.test.ts` parses for it).
 */
import { writeSync } from 'node:fs'

const nap = new Int32Array(new SharedArrayBuffer(4))

/**
 * Write all of `text` to `fd` before returning, however slowly it is read. A synchronous write
 * returns what the pipe took, and a full pipe (`EAGAIN`) is waited out. A reader that went away
 * (`| head -1`) ends the writing, quietly, as it ends any command's.
 *
 * @internal `write` and `wait` are the seams for the test.
 */
export function writeAll(
  fd: 1 | 2,
  text: string,
  write: (bytes: Uint8Array) => number = (bytes) => writeSync(fd, bytes),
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

let diversions = 0

/** `print` goes to stderr until the returned function is called (`divertStdoutToStderr`). */
export function divertPrint(): () => void {
  diversions++
  return () => void diversions--
}

/** A line of the command's own, to stdout; to stderr while stdout is the artifact. */
export function print(line = ''): void {
  writeAll(diversions > 0 ? 2 : 1, line + '\n')
}

/** A line of the command's own, to stderr. */
export function printError(line = ''): void {
  writeAll(2, line + '\n')
}
