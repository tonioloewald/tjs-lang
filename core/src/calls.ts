/**
 * Holds a file to what it says: each function's first line is called, and has to give what it shows.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { devNull } from 'node:os'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Found } from './calls-child'
import { refusal, type Refused } from './read'
import { writeCalls, type Call } from './write'

export interface Tried {
  /** How many were as the file says. */
  right: number
  wrong: Refused[]
  /** What couldn't be tried, and why. */
  untried: { line: number; column: number; text: string; why: string }[]
}

export interface How {
  /** The program that runs the file: Node, if there is one, since it can be told not to write. */
  runtime?: string
  /** How long a call may take, in milliseconds. */
  limit?: number
  /** Where `calls-child` and `run` are. */
  folder?: string
}

const WRONG = {
  line: "doesn't give what its first line says",
  rule: 'is a rule that refuses its own example',
  example: "doesn't keep its own rule",
}

/** Tries what a file says. It throws a `Refused` where the file itself is refused. */
export async function tryCalls(path: string, how: How = {}): Promise<Tried> {
  const file = realpathSync(path)
  const source = readFileSync(file, 'utf8')
  const { calls } = writeCalls(source, { calls: true })
  const tried: Tried = { right: 0, wrong: [], untried: [] }
  const put = (
    { at, text, kind }: Call,
    { is, why = '' }: Omit<Found, 'n'>
  ) => {
    if (is === 'right') return tried.right++
    const wrong = refusal(source, at, `\`${text}\` ${WRONG[kind]}: ${why}.`)
    const { line, column } = wrong
    if (is === 'wrong') tried.wrong.push(wrong)
    else tried.untried.push({ line, column, text, why })
  }
  const left = calls.filter((one) => !one.why)
  let next = left.length ? 0 : calls.length
  while (next < calls.length) next = await round(next)
  for (const one of calls)
    if (one.why) put(one, { is: 'untried', why: one.why })
  const inOrder = (a: { line: number; column: number }, b: typeof a) =>
    a.line - b.line || a.column - b.column
  tried.wrong.sort(inOrder)
  tried.untried.sort(inOrder)
  return tried

  function unloaded(why?: string) {
    for (const one of left)
      put(one, { is: 'untried', why: `the file doesn't load: ${why}` })
  }

  /** Starts at one call, goes on until one ends the process or never ends, and says where to go on. */
  async function round(start: number): Promise<number> {
    const { limit = 2000, folder = dirname(fileURLToPath(import.meta.url)) } =
      how
    const place = (name: string) =>
      [`${folder}/${name}.js`, `${folder}/${name}.ts`].find(existsSync)!
    const child = place('calls-child')
    // As it is published it runs in either, and here only Bun reads it.
    const node = child.endsWith('.js') && (globalThis as any).Bun?.which('node')
    const runtime = how.runtime ?? (node || process.execPath)
    const sign = randomUUID()
    const isNode = /node(\.exe)?$/.test(runtime)
    const program = spawn(
      runtime,
      [
        ...(isNode
          ? ['--permission', '--allow-fs-read=*', '--no-warnings']
          : // What a project loads first may load its `.tjs` files too, and without their calls.
            [`--config=${devNull}`]),
        child,
        file,
        place('run'),
        sign,
        String(start),
        String(limit),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    )
    program.stderr.resume()
    let next = 0
    let begun = false
    let isOver = false
    let why = 'it ended the process'
    let timer: ReturnType<typeof setTimeout> | undefined
    const wait = (time: number, said = time) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        why = `it took more than ${said / 1000} s`
        program.kill('SIGKILL')
      }, time)
    }
    // Loading what a file imports may take longer than a call.
    wait(limit * 5)
    await new Promise<void>((over) => {
      createInterface({ input: program.stdout }).on('line', (line) => {
        if (!line.startsWith(sign)) return
        const { n, ...found } = JSON.parse(line.slice(sign.length)) as Found
        next = n + 1
        begun = found.is === 'begun'
        // A call that waits is stopped in there, and this is for one that never lets go.
        if (begun) return wait(limit * 2, limit)
        if (calls[n]) return put(calls[n], found)
        if (n < 0) unloaded(found.why)
        next = calls.length
        over()
      })
      program.on('close', over)
      program.on('exit', (code) => {
        // What Node says of an option that it doesn't know.
        if (isNode && code === 9) why = 'it takes Node 22.15 or newer'
        // A program that the file started may hold on to what it prints to.
        clearTimeout(timer)
        if (!isOver) timer = setTimeout(over, 500)
      })
      program.on('error', () => {
        why = `${runtime} didn't start`
        over()
      })
    })
    // Else `tjs check` would end when these do, with nothing left to say.
    isOver = true
    clearTimeout(timer)
    program.stdout.destroy()
    program.stderr.destroy()
    if (!next) {
      unloaded(why)
      return calls.length
    }
    if (begun) put(calls[next - 1], { is: 'untried', why })
    return next
  }
}
