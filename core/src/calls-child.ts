/**
 * Loads one file and tries what it says: that each first line gives what it shows, and that each example keeps its rule.
 *
 * `calls.ts` starts it, in a process of its own, since it runs the file. There is no network in here, and under Node no
 * writing and no starting of programs either: a file that is being checked has no business doing those.
 */
import { writeSync } from 'node:fs'
import { Socket } from 'node:net'
import { pathToFileURL } from 'node:url'
import { otherwise } from './answer'
import { Either, misfit, Ruled } from './fits'
import { loadTJS } from './loader'
import { CALLS, write } from './write'

export interface Found {
  /** The number of the call, -1 for the file itself, and the number of calls when there are no more. */
  n: number
  /** It has begun, it is right, it is wrong, or it couldn't be tried. */
  is: 'begun' | 'right' | 'wrong' | 'untried'
  why?: string
}

const [file, run, sign, from, limit] = process.argv.slice(2)
// The file may print too, so each line of ours has a sign that it can't know.
const say = (found: Found) =>
  writeSync(1, `\n${sign}${JSON.stringify(found)}\n`)

/** What only a page has. */
const PAGE =
  /^(window|self|document|location|history|screen|localStorage|sessionStorage|indexedDB|customElements|matchMedia|getComputedStyle|requestAnimationFrame|requestIdleCallback|alert|confirm|prompt|Image|Audio|Option|Node|NodeList|Element|DocumentFragment|ShadowRoot|Text|Range|DOMParser|XMLSerializer|XMLHttpRequest|FileReader|Worker|caches|inner(Width|Height)|scroll\w*|\w+Observer|\w+Event|(HTML|SVG|CSS)\w*)$/

let needs = ''
const offline = (): never => {
  needs = 'it needs the network'
  throw new Error(needs)
}
Socket.prototype.connect = offline
const { Bun } = globalThis as any
if (Bun) globalThis.fetch = (async () => offline()) as any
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
  return PAGE.test(name)
    ? { is: 'untried', why: `it needs a page (\`${name}\`)` }
    : { is: 'wrong', why: text }
}

interface Try {
  go?: (its: unknown) => unknown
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

await loadTJS((source, path) => write(source, { run, calls: path === file }))
let its: unknown
try {
  its = await import(pathToFileURL(file).href)
} catch (error) {
  say({ n: -1, ...failed(error) })
  process.exit()
}
const tries: (Try | null)[] = (globalThis as any)[Symbol.for(CALLS)] ?? []
for (let n = Number(from); n < tries.length; n++) {
  const one = tries[n]
  if (!one) continue
  const { go, value, example } = one
  needs = ''
  say({ n, is: 'begun' })
  try {
    const shown = example(Either, Ruled)
    const why = go
      ? otherwise(shown, await inTime(go(its)), 'the answer')
      : misfit(shown, value!(), 'it')
    // A file may have its own answer for when there is no network: that isn't a wrong one.
    if (why && needs) say({ n, is: 'untried', why: needs })
    else say({ n, is: why ? 'wrong' : 'right', why })
  } catch (error) {
    say({ n, ...failed(error) })
  }
}
say({ n: tries.length, is: 'right' })
process.exit()
