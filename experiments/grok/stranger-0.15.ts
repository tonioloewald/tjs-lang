/**
 * Can a stranger who has read the page write a module that compiles? (#6121, the last line of the plan's "Done")
 *
 * A reader gets `docs/tjs-0.15.md` as far as it teaches, and a module to write. `tjs check` and a test that the reader
 * doesn't see judge it. A module that is refused goes back once, with what `tjs check` printed: run it again with
 * `--probe 'again: claude haiku'` when the first answers are in.
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Answer, Probe, Study } from '../../scripts/grok/grok'
import { write } from '../../core/src/write'

const ROOT = join(import.meta.dir, '../..')

/** The page up to what is for us: without the draft's note and its marks. */
export const PAGE = readFileSync(join(ROOT, 'docs/tjs-0.15.md'), 'utf8')
  .split('\n---\n')[0]
  .replace(/^<!--.*-->\n/, '')
  .replace(/^>.*\n/gm, '')
  .replace(/ *◇/g, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim()

interface Task {
  wanted: string
  test: string
  /** One that does it, and one that compiles and doesn't. */
  right: string
  wrong: string
}
export const TASKS: Record<string, Task> = {
  total: {
    wanted: `total.tjs exports \`total(items)\`. An item has a name, a price and a count. It gives the sum of price times count, and
when that is more than 100, a tenth comes off. A count that isn't a whole number is refused.`,
    test: `
      const tea = { name: 'Tea', price: 2.5, count: 4 }
      near(M.total([tea]), 10)
      near(M.total([tea, { name: 'Pot', price: 55, count: 2 }]), 108)
      near(M.total([{ name: 'Pot', price: 50, count: 2 }]), 100)
      near(M.total([]), 0)
      refused(() => M.total([{ ...tea, count: 1.5 }]))
      refused(() => M.total([tea, { ...tea, price: '3' }]))
      refused(() => M.total([{ price: 1, count: 1 }]))`,
    right: `function whole?(n: 3) { return n % 1 == 0 }
export function total(items: [{ name: 'Tea', price: 2.5, count: 4 whole? }]): 10 {
  const sum = items.reduce((all, { price, count }) => all + price * count, 0)
  return sum > 100 ? sum * 0.9 : sum
}`,
    wrong: `export function total(items: [{ name: 'Tea', price: 2.5, count: 4 }]): 10 {
  return items.reduce((all, { price, count }) => all + price * count, 0)
}`,
  },
  unread: {
    wanted: `shelf.tjs exports \`unread(text)\`. The text is JSON: a list of books, each with a title, whether it was read, and a rating,
which is a number and may be left out. It gives the titles of those that weren't read, in alphabetical order. Text that
holds anything else is refused.`,
    test: `
      const books = [{ title: 'Ulysses', read: false }, { title: 'Emma', read: false, rating: 4.5 }, { title: 'Dune', read: true, rating: null }]
      same(M.unread(JSON.stringify(books)), ['Emma', 'Ulysses'])
      same(M.unread('[]'), [])
      refused(() => M.unread('[{"title":3,"read":false}]'))
      refused(() => M.unread('[{"title":"Emma","read":"no"}]'))
      refused(() => M.unread('[{"title":"Emma","read":false,"rating":"good"}]'))
      refused(() => M.unread('{"books":[]}'))
      refused(() => M.unread('Emma'))`,
    right: `export function unread(text: '[{"title":"Emma","read":false}]'): ['Emma'] {
  const books: [{ title: 'Emma', read: false, rating: 4.5 | null }] = JSON.parse(text)
  return books.filter((book) => !book.read).map((book) => book.title).sort()
}`,
    wrong: `export function unread(text: '[{"title":"Emma","read":false}]'): ['Emma'] {
  const books: [{ title: 'Emma', read: false }] = JSON.parse(text)
  return books.filter((book) => !book.read).map((book) => book.title)
}`,
  },
  badge: {
    wanted: `badge.tjs exports \`badge(status, days)\`, the words beside an invoice. \`days\` is how many days it is past its due date. A
'draft' is 'Not sent yet', and what is 'paid' is 'Paid'. One that is 'sent' is 'Due' as long as it isn't past its due date,
'Late' up to 30 days past it, and 'Very late' after that. Any other status is 'Unknown'.`,
    test: `
      same(M.badge('draft', 90), 'Not sent yet')
      same(M.badge('paid', 90), 'Paid')
      same([-3, 0, 1, 30, 31].map((days) => M.badge('sent', days)), ['Due', 'Due', 'Late', 'Late', 'Very late'])
      same(M.badge('lost', 1), 'Unknown')
      refused(() => M.badge('sent', '3'))`,
    right: `export function badge(status: 'sent', days: 3): 'Late' {
  return given {
    status == 'draft': 'Not sent yet'
    status == 'paid': 'Paid'
    status != 'sent': 'Unknown'
    days <= 0: 'Due'
    days <= 30: 'Late'
    else: 'Very late'
  }
}`,
    wrong: `export function badge(status: 'sent', days: 3): 'Late' {
  return given status {
    'draft': 'Not sent yet'
    'paid': 'Paid'
    else: 'Late'
  }
}`,
  },
  address: {
    wanted: `address.tjs exports \`address(host, port)\`. The port is a whole number from 1 to 65535. It may be left out, and is then 80.
It gives 'http://example.com:8080', and for port 80 'http://example.com'. A host is refused if it has no dot in it, unless
it is 'localhost', and so is a port that isn't one.`,
    test: `
      same(M.address('example.com', 8080), 'http://example.com:8080')
      same(M.address('example.com', 80), 'http://example.com')
      same(M.address('example.com'), 'http://example.com')
      same(M.address('localhost', 1), 'http://localhost:1')
      for (const port of [0, 65536, 80.5, '80']) refused(() => M.address('example.com', port))
      refused(() => M.address('example', 80))
      refused(() => M.address(3))`,
    right: `function port?(n: 8080) { return n % 1 == 0 && n >= 1 && n <= 65535 }
function host?(name: 'example.com') { return name == 'localhost' || name.includes('.') }
export function address(host: 'example.com' host?, port: 8080 port? | null): 'http://example.com:8080' {
  return port == null || port == 80 ? \`http://\${host}\` : \`http://\${host}:\${port}\`
}`,
    wrong: `export function address(host: 'example.com', port = 80): 'http://example.com' {
  return port == 80 ? \`http://\${host}\` : \`http://\${host}:\${port}\`
}`,
  },
}

const CHECK = (test: string) => `
  import { isDeepStrictEqual } from 'node:util'
  const same = (a, b) => { if (!isDeepStrictEqual(a, b)) throw 'wrong' }
  const near = (a, b) => { if (!(Math.abs(a - b) < 1e-9)) throw 'wrong' }
  const refused = (call) => { try { call() } catch { return } throw 'wrong' }
  const M = await import('./module.mjs')
  try { ${test}
    console.log('right')
  } catch { console.log('wrong') }`

const verdicts = new Map<string, { is: string; says: string }>()
/** What a module comes to: `refused`, with what `tjs check` says, `right`, or `wrong`. */
export function verdictOf(task: string, text: string) {
  const key = JSON.stringify([task, text])
  const known = verdicts.get(key)
  if (known) return known
  const dir = mkdtempSync(join(tmpdir(), 'stranger-'))
  const run = (...command: string[]) =>
    Bun.spawnSync([process.execPath, ...command], { cwd: dir, timeout: 30_000 })
  const found = { is: 'refused', says: '' }
  try {
    writeFileSync(join(dir, `${task}.tjs`), text)
    const { exitCode, stdout } = run(join(ROOT, 'core/src/tjs.ts'), 'check')
    found.says = stdout.toString().trim()
    if (!exitCode) {
      const js = write(text, { run: join(ROOT, 'core/src/run.ts') })
      writeFileSync(join(dir, 'module.mjs'), js)
      writeFileSync(join(dir, 'check.mjs'), CHECK(TASKS[task].test))
      found.is = run('check.mjs').stdout.toString().trim() || 'wrong'
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
  verdicts.set(key, found)
  return found
}
/** The module in an answer: its one block of code. */
export const moduleIn = (answer: string): string | undefined => {
  const blocks = [...answer.matchAll(/^```\w*\n([\s\S]*?)^```/gm)]
  return blocks.length === 1 ? blocks[0][1] : undefined
}

const ASK =
  'Answer with the whole module, in one block of code, and nothing else.'
const fenced = (text: string) => `\`\`\`tjs\n${text.trim()}\n\`\`\``
const probe = (id: string, kind: string, task: string, more = ''): Probe => {
  const is = (answer: string) => {
    const text = moduleIn(answer)
    return text === undefined ? 'none' : verdictOf(task, text).is
  }
  const { right, wrong, wanted } = TASKS[task]
  return {
    id,
    kind,
    shown: `This is all there is to read about a language, TJS:

${PAGE}

---

Write this module in TJS. ${wanted}

${more}${ASK}`,
    outcomes: {
      right: (a) => is(a) === 'right',
      refused: (a) => is(a) === 'refused',
      'compiles, and is wrong': (a) => is(a) === 'wrong',
      'no module': (a) => is(a) === 'none',
    },
    known: {
      right: [fenced(right)],
      refused: [fenced(`${right}\nvar old = 1`)],
      'compiles, and is wrong': [fenced(wrong)],
      'no module': ['I would write a function.'],
    },
    good: ['right'],
  }
}

/** What was refused, each given back to who wrote it. */
const again: Probe[] = []
const kept = join(import.meta.dir, 'stranger-0.15.answers.json')
const counts = new Map<string, number>()
if (existsSync(kept))
  for (const { probe: task, reader, text } of JSON.parse(
    readFileSync(kept, 'utf8')
  ).answers as Answer[]) {
    if (!TASKS[task]) continue
    const n = (counts.get(task + reader) ?? 0) + 1
    counts.set(task + reader, n)
    const left = moduleIn(text)
    if (left === undefined || verdictOf(task, left).is !== 'refused') continue
    const more = `You wrote this:

${fenced(left)}

The compiler refuses it:

\`\`\`
${verdictOf(task, left).says}
\`\`\`

`
    again.push(probe(`again: ${reader}, ${task} ${n}`, 'repair', task, more))
  }

const study: Study = {
  name: 'A stranger reads the page, and writes a module',
  question: `Is the page enough to write TJS by? Four modules, two readers, three times each, and the page is all they are given.
Decided before anyone was asked (2027-01-01):

- **18 of 24** right the first time, and **22 of 24** once the refused ones have been given back, with what the compiler
  said. Fewer, and the page or the compiler's words have to change before there is a release candidate.
- Each refusal is read. One of something that the page seems to allow is a fault of the page or of the compiler, and not
  of the reader, however it was put right.
- A module that compiles and is wrong is read too. Where the page led there, that counts for more than a refusal.`,
  probes: [
    ...Object.keys(TASKS).map((task) => probe(task, 'write', task)),
    ...again,
  ],
}
export default study
