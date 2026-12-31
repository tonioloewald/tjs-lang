/**
 * End the CLI once its output has reached the reader (0.14.1 review M1).
 *
 * `check`, `test`, `emit` and `convert` load the modules a file imports, to run its signature
 * examples and test blocks (#40, #4583). A module that opens a timer, a server or a socket at
 * load keeps the event loop alive, so a command that had FINISHED, and printed its answer, never
 * exited: a green `tjs check src` in CI hung until the job timed out. Those commands now end by
 * calling this, and `run` (whose program may be a server meant to keep running) does not.
 *
 * `process.exit` does not wait for a stream that is still writing. What the commands print
 * themselves is out by then: it is written synchronously (`print.ts`), so this exits at once (no
 * turn of the event loop in which a timer the user's code left behind could write after the last
 * record). What the CHECKED code printed may still be queued; where its stream says so, this waits
 * for it. It cannot promise that text: Bun queues some of it without the stream saying so (board
 * #5945). A stream whose reader went away (`| head -1`) does not hold the exit.
 */

/** The part of a stream the exit looks at. */
export interface FlushableStream {
  writableLength: number
  writableNeedDrain?: boolean
  destroyed?: boolean
  write(chunk: string, callback: (error?: Error | null) => void): boolean
  once(event: 'error', listener: (error: Error) => void): unknown
}

export interface ExitDeps {
  streams?: FlushableStream[]
  exit?: (code: number) => void
}

/** Exit with `code` once `streams` (stdout and stderr) have flushed. */
export function exitWhenFlushed(
  code: number,
  deps: ExitDeps = {}
): void | Promise<void> {
  const streams = deps.streams ?? [
    process.stdout as unknown as FlushableStream,
    process.stderr as unknown as FlushableStream,
  ]
  const exit = deps.exit ?? ((c: number) => process.exit(c))
  const pending = streams.filter(
    (s) => !s.destroyed && (s.writableLength > 0 || s.writableNeedDrain)
  )
  if (pending.length === 0) {
    exit(code)
    return
  }
  // An empty write completes after every write queued before it: its callback is "flushed".
  // An error (the reader closed the pipe) settles it as well.
  return Promise.all(
    pending.map(
      (s) =>
        new Promise<void>((settle) => {
          s.once('error', () => settle())
          s.write('', () => settle())
        })
    )
  ).then(() => exit(code))
}

const drained: Array<() => void> = []
const onBeforeExit = () => drained.at(-1)?.()

/**
 * `then`, if the process is about to end because nothing is left that could settle what is awaited. Bun ends it
 * with 0, and quietly, so a check that never got to its answer passed. Only the newest is asked: what waits for
 * one module can go on, and the command as a whole can't. Returns what takes it back.
 */
export function onDrained(then: () => void): () => void {
  if (drained.length === 0) process.on('beforeExit', onBeforeExit)
  drained.push(then)
  return () => {
    const at = drained.lastIndexOf(then)
    if (at >= 0) drained.splice(at, 1)
    if (drained.length === 0) process.off('beforeExit', onBeforeExit)
  }
}
