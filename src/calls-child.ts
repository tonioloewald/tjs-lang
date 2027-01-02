/**
 * Loads one file and tries what it says: that each first line gives what it shows, and that each example keeps its rule.
 *
 * `calls.ts` starts it, in a process of its own, since it runs the file. There is no network in here, and under Node no
 * writing and no starting of programs either: a file that is being checked has no business doing those.
 */
import dgram from 'node:dgram'
import dns from 'node:dns'
import { writeSync } from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { Server, Socket } from 'node:net'
import { pathToFileURL } from 'node:url'
import threads from 'node:worker_threads'
import { otherwise } from './answer'
import { Each, Either, misfit, Ruled } from './fits'
import { loadTJS } from './loader'
import { PAGE, WORDS } from './page'
import { Refused } from './read'
import { CALLS, write } from './write'

export interface Found {
  /** The number of the call, -1 for the file itself, -2 before it is loaded, and the number of calls when there are no more. */
  n: number
  /** It has begun, it is right, it is wrong, or it couldn't be tried. */
  is: 'begun' | 'right' | 'wrong' | 'untried'
  why?: string
  /** The line that it is about, where the file itself doesn't load. */
  line?: number
}

const [file, run, sign, from, limit] = process.argv.slice(2)
// The file may print too, so each line of ours has a sign that it can't know.
const say = (found: Found) =>
  writeSync(1, `\n${sign}${JSON.stringify(found)}\n`)

// Whoever started this stops it when a call takes too long, unless they have ended themselves. Nothing in here can stop
// what never lets go, so somebody beside it does.
const until = new Float64Array(new SharedArrayBuffer(8))
const wait = (time: number) => (until[0] = Date.now() + time)
wait(Number(limit) * 10)
new threads.Worker(
  `const { until, parent } = require('node:worker_threads').workerData
  setInterval(() => {
    if (Date.now() > until[0] || process.ppid !== parent) process.kill(process.pid, 'SIGKILL')
  }, 100)`,
  { eval: true, workerData: { until, parent: process.ppid } }
).unref()

let needs = ''
const never = (why: string) =>
  function (): never {
    needs = why
    throw new Error(why)
  }
const offline = never('it needs the network')
const { Bun } = globalThis as any
const asks = /^(lookup|resolve|reverse)/
for (const [of, names] of [
  [Socket.prototype, ['connect']],
  // Waiting for somebody to call is the network too.
  [Server.prototype, ['listen']],
  [http.Server.prototype, ['listen']],
  // (Up to Node 24.13 `bind` looks an address up first, and that is refused. In 24.24 it was let through.)
  [dgram.Socket.prototype, ['connect', 'send', 'bind']],
  [dns, Object.keys(dns).filter((one) => asks.test(one))],
  [dns.promises, Object.keys(dns.promises).filter((one) => asks.test(one))],
  [globalThis, ['WebSocket', 'EventSource']],
  [Bun ?? {}, ['connect', 'udpSocket', 'listen', 'serve']],
] as [any, string[]][])
  for (const name of names) if (of[name]) of[name] = offline
if (Bun) globalThis.fetch = (async () => offline()) as any
// Nothing would hold it to what this process may do.
const worker = never('it starts a worker')
Object.assign(threads, { Worker: worker })
if (Bun) Object.assign(globalThis, { Worker: worker })
// For who imports them by their names.
syncBuiltinESMExports()
// What a call leaves behind isn't what was asked.
for (const late of ['unhandledRejection', 'uncaughtException'])
  process.on(late, () => {})

/** Why a call couldn't be made, or that it was made and the file is wrong. */
function failed(error: any): Omit<Found, 'n'> {
  if (needs) return { is: 'untried', why: needs }
  const text = String(error?.message ?? error)
    .split('\n')[0]
    .replace(/\.$/, '')
  if (error?.code === 'ERR_ACCESS_DENIED')
    return { is: 'untried', why: 'it writes a file, or starts a program' }
  const [, name] =
    (error instanceof ReferenceError &&
      /^(?:Can't find variable: )?([\w$]+)/.exec(text)) ||
    []
  if (!name) return { is: 'untried', why: text }
  return PAGE.has(name)
    ? { is: 'untried', why: `it needs a page (\`${name}\`)` }
    : {
        is: 'wrong',
        why: WORDS.test(name)
          ? `${text}. If the page's is meant, write \`window.${name}\``
          : text,
      }
}

/**
 * Why the file doesn't load. What is wrong in it or in a file beside it is the file's fault; a package that isn't
 * installed isn't, and nobody can say whose fault the rest is.
 */
function unloaded(error: any): Omit<Found, 'n'> {
  const text = String(error?.message ?? error).replace(/\.$/, '')
  const isWrong =
    error instanceof Refused ||
    /^Cannot find module '(\.|\/|[a-z]:)/i.test(text) ||
    (error instanceof SyntaxError &&
      / an export named |^Export named /.test(text))
  const [, line] =
    String(error?.stack)
      .split('\n')
      .find(
        (one) => one.includes(pathToFileURL(file).href) || one.includes(file)
      )
      ?.match(/\.tjs:(\d+)/) ?? []
  return {
    ...(isWrong ? { is: 'wrong', why: text } : failed(error)),
    line: line ? Number(line) : undefined,
  }
}

interface Try {
  go?: (its: unknown) => unknown
  /** It is `async`, so what it shows is what its promise brings. */
  waits?: boolean
  value?: () => unknown
  example: (...makers: unknown[]) => unknown
}

const inTime = <T>(answer: T) =>
  Promise.race([
    answer,
    new Promise<never>((_, no) =>
      setTimeout(
        () => no(new Error(`it took more than ${Number(limit) / 1000} s`)),
        Number(limit)
      )
    ),
  ])

try {
  await loadTJS((source, path) => write(source, { run, calls: path === file }))
} catch {
  // An older Node has no way to load one.
  process.exit(9)
}
say({ n: -2, is: 'begun' })
let its: unknown
try {
  its = await import(pathToFileURL(file).href)
} catch (error) {
  say({ n: -1, ...unloaded(error) })
  process.exit()
}
const tries: (Try | null)[] = (globalThis as any)[Symbol.for(CALLS)] ?? []
for (let n = Number(from); n < tries.length; n++) {
  const one = tries[n]
  if (!one) continue
  const { go, waits, value, example } = one
  needs = ''
  wait(Number(limit) * 4)
  say({ n, is: 'begun' })
  try {
    const shown = example(Either, Ruled, Each)
    const answer: any = go?.(its)
    const why = !go
      ? misfit(shown, value!(), 'it')
      : waits
      ? otherwise(shown, await inTime(answer), 'the answer')
      : typeof answer?.then === 'function'
      ? 'it gives a promise, and only an `async` function is read as one that does. Write `async` before it'
      : otherwise(shown, answer, 'the answer')
    // A file may have its own answer for when there is no network: that isn't a wrong one.
    if (why && needs) say({ n, is: 'untried', why: needs })
    else say({ n, is: why ? 'wrong' : 'right', why })
  } catch (error) {
    say({ n, ...failed(error) })
  }
}
say({ n: tries.length, is: 'right' })
process.exit()
