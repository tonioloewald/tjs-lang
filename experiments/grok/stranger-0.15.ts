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

/** Not asked of the first page: written after it was mended, so that it wasn't mended to these. */
Object.assign(TASKS, {
  slug: {
    wanted: `slug.tjs exports \`slug(title, most)\`. It gives the title in small letters, with one '-' for each run of anything but the
letters a to z and digits, and none at either end. It is cut to \`most\` characters, a whole number above 0, which may be
left out and is then 40. A title without any letter or digit is refused.`,
    test: `
      same(M.slug('Hello, World!'), 'hello-world')
      same(M.slug('  A -- b 3 '), 'a-b-3')
      same(M.slug('x'.repeat(50)).length, 40)
      same(M.slug('Hello', 4), 'hell')
      refused(() => M.slug('?!'))
      refused(() => M.slug('Hello', 0))
      refused(() => M.slug('Hello', 2.5))
      refused(() => M.slug(12))`,
    right: `function count?(n: 40) { return n % 1 == 0 && n > 0 }
function wordy?(title: 'Ada') { return /[a-z0-9]/i.test(title) }
export function slug(title: 'Hello, World!' wordy?, most = 40 count?): 'hello-world' {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, most)
}`,
    wrong: `export function slug(title: 'Hello, World!', most = 40): 'hello-world' {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, most)
}`,
  },
  basket: {
    wanted: `basket.tjs exports \`add(basket, item)\`. A basket is a list of items, each with an id, which is text, and a count. The item
that is added has an id too, and a count that may be left out and is then 1. It gives a new basket, in which the count is
added to that of the item with the same id, or the item comes at the end if there is none. The basket it was given stays
as it was.`,
    test: `
      const basket = [{ id: 'tea', count: 2 }, { id: 'pot', count: 1 }]
      const plain = (all) => all.map(({ id, count }) => ({ id, count }))
      same(plain(M.add(basket, { id: 'tea', count: 3 })), [{ id: 'tea', count: 5 }, { id: 'pot', count: 1 }])
      same(plain(M.add(basket, { id: 'pot' })), [{ id: 'tea', count: 2 }, { id: 'pot', count: 2 }])
      same(plain(M.add(basket, { id: 'cup' })), [...basket, { id: 'cup', count: 1 }])
      same(plain(M.add([], { id: 'cup', count: 2 })), [{ id: 'cup', count: 2 }])
      same(basket, [{ id: 'tea', count: 2 }, { id: 'pot', count: 1 }])
      refused(() => M.add(basket, { id: 3 }))
      refused(() => M.add(basket, { id: 'tea', count: '3' }))
      refused(() => M.add({}, { id: 'tea' }))`,
    right: `export function add(basket: [{ id: 'tea', count: 2 }], item: { id: 'tea', count: 3 | null }): [{ id: 'tea', count: 5 }] {
  const { id } = item, count = item.count ?? 1
  return basket.some((one) => one.id == id)
    ? basket.map((one) => one.id == id ? { id, count: one.count + count } : one)
    : [...basket, { id, count }]
}`,
    wrong: `export function add(basket: [{ id: 'tea', count: 2 }], item: { id: 'tea', count: 3 | null }): [{ id: 'tea', count: 5 }] {
  const count = item.count ?? 1
  const same = basket.find((one) => one.id == item.id)
  if (same) same.count += count
  return basket
}`,
  },
  warmest: {
    wanted: `weather.tjs exports \`warmest(text)\`. The text is JSON: a record with a place and its days, each of which has a date, such as
'2027-01-12', and two numbers, high and low. It gives the date and the high of the warmest day, as a record, or null if
there are no days. Text that holds anything else is refused.`,
    test: `
      const day = (date, high) => ({ date, high, low: -3.5 })
      const text = (...days) => JSON.stringify({ place: 'Oulu', days })
      const plain = (one) => one && { date: one.date, high: one.high }
      same(plain(M.warmest(text(day('2027-01-12', -2), day('2027-01-13', 1.5), day('2027-01-14', 0)))), { date: '2027-01-13', high: 1.5 })
      same(plain(M.warmest(text(day('2027-01-12', -20)))), { date: '2027-01-12', high: -20 })
      same(M.warmest(text()) ?? null, null)
      refused(() => M.warmest(text({ date: '2027-01-12', high: '3', low: 1 })))
      refused(() => M.warmest(text({ date: '2027-01-12', high: 3 })))
      refused(() => M.warmest('{"days":[]}'))
      refused(() => M.warmest('[]'))`,
    right: `export function warmest(text: '{"place":"Oulu","days":[{"date":"2027-01-12","high":3,"low":1}]}'): { date: '2027-01-12', high: 3 } | null {
  const { days }: { place: 'Oulu', days: [{ date: '2027-01-12', high: 3, low: 1 }] } = JSON.parse(text)
  const [first] = days.toSorted((a, b) => b.high - a.high)
  return first ? { date: first.date, high: first.high } : null
}`,
    wrong: `export function warmest(text: '{"place":"Oulu","days":[{"date":"2027-01-12","high":3,"low":1}]}'): { date: '2027-01-12', high: 3 } | null {
  const { days }: { place: 'Oulu', days: [{ date: '2027-01-12', high: 3, low: 1 }] } = JSON.parse(text)
  let best = { date: '', high: 0 }
  for (const { date, high } of days) if (high > best.high) best = { date, high }
  return best.date ? best : null
}`,
  },
  level: {
    wanted: `volume.tjs exports \`level(value)\`. The value is a number from 0 to 10, or one of the words 'low', 'medium' and 'high'. It
gives a number: the one it was given, or 2, 5 or 8 for the words. Anything else is refused.`,
    test: `
      same([0, 3.5, 10, 'low', 'medium', 'high'].map((one) => M.level(one)), [0, 3.5, 10, 2, 5, 8])
      for (const value of [-1, 11, 'loud', '', '3', null, undefined, true]) refused(() => M.level(value))`,
    right: `function loud?(n: 3) { return n >= 0 && n <= 10 }
function word?(text: 'low') { return ['low', 'medium', 'high'].includes(text) }
export function level(value: 3 loud? | 'low' word?): 3 {
  return given value {
    'low': 2
    'medium': 5
    'high': 8
    else: value
  }
}`,
    wrong: `export function level(value: 3 | 'low'): 3 {
  return given value {
    'low': 2
    'medium': 5
    'high': 8
    else: value
  }
}`,
  },
})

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
  for (const { probe: task, reader, text, outcome } of JSON.parse(
    readFileSync(kept, 'utf8')
  ).answers as Answer[]) {
    if (!TASKS[task]) continue
    const n = (counts.get(task + reader) ?? 0) + 1
    counts.set(task + reader, n)
    const left = moduleIn(text)
    if (left === undefined || outcome !== 'refused') continue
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
  question: `Is the page enough to write TJS by? Modules to write, two readers, and the page is all they are given. First four, three times each.
Decided before anyone was asked (2027-01-01):

- **18 of 24** right the first time, and **22 of 24** once the refused ones have been given back, with what the compiler
  said. Fewer, and the page or the compiler's words have to change before there is a release candidate.
- Each refusal is read. One of something that the page seems to allow is a fault of the page or of the compiler, and not
  of the reader, however it was put right.
- A module that compiles and is wrong is read too. Where the page led there, that counts for more than a refusal.

**What the first page showed** (\`stranger-0.15.first.report.md\`): 14 of 24, and 22 of 24 in the end. So it fell short.

- All six who wrote \`address\` wrote \`port = 80 port?\`, a default with a rule. The page says that a rule comes after the
  example, and the compiler took none after a default. Told so, they wrote the check by hand.
- Two wrote \`{ rating = 3 }\` for a field that may be left out. The page didn't say that \`=\` is for a parameter, and the
  compiler asked for an example.
- Two had worked out their own example wrong, which is what the first line is for.

None compiled and was wrong. A default may have a rule now, the page says what \`=\` is for, and the compiler says what to
write for a field.

**The second round** is of the page and the compiler as they are now, with those four and four more that were written
afterwards, twice each. The same bar: **24 of 32** the first time, and **30 of 32** in the end.

**What it showed: 26 of 32, and 31 in the end.** Opus had all 16 right, and haiku 10. Of haiku's six:

- Three had worked out their own example wrong, and two wrote \`{ count = 1 }\` again, now with the page against it. Each was
  right when it was given back.
- One compiled, and refuses \`level('low')\`: it has one rule for numbers and words alike, whose own example is a number, so
  the words are refused before its body is asked. \`tjs check\` said only that it couldn't try the function.`,
  probes: [
    ...Object.keys(TASKS).map((task) => probe(task, 'write', task)),
    ...again,
  ],
}
export default study
