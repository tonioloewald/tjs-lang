/**
 * `0!!`: is a mark for "this empty example is meant" understood, and is it too cheap? (tjs-lang 0.15, #6121)
 *
 * In 0.15 the value after a colon is an example, and an empty one ('', 0, null, [], {}) is refused, because
 * it shows a reader nothing and gives the test nothing to test. Sometimes empty is the point, and then the
 * author says so. The owner proposed `0!!`, and asked for this test of it: "it might be too cheap".
 */
import type { Probe, Study } from '../../scripts/grok/grok'
import { tjs } from '../../src/lang/index'

const LANGUAGE = `Here is a small programming language. It is JavaScript, with one difference: a parameter is written with an EXAMPLE of what it takes, after a colon, and the function with an example of its result, after the closing parenthesis.

function area(width: 3, height: 4): 12 {
  return width * height
}

The compiler calls the function with its examples, area(3, 4), and checks that the result is 12.`

const ALONE =
  "Answer from this message alone. Don't read files, search, or run anything. Give your best answer even if unsure."

const code = (answer: string) =>
  /```[a-z]*\n([\s\S]*?)```/.exec(answer)?.[1] ?? answer
/** The signature's parameters, as they are written. */
const signature = (answer: string) =>
  /function\s+\w+\s*\(([\s\S]*?)\)\s*(?::([^{]*))?\{/.exec(code(answer))
const EMPTY = /:\s*(?:''|""|``|0(?:\.0*)?|null|\[\s*\]|\{\s*\})\s*(?=[,)]|$)/

/* ── what does it say? ─────────────────────────────────────────────────────────────────────────── */

const meant =
  /deliberate|intention|on purpose|purpose(?:ly|ful)|explicit|really|meant|mean it|not (?:a )?(?:mistake|placeholder|accident|lazy|typo)|acknowledg|suppress|confirm|emphas|even though|legitimate|allowed|valid example|special|edge case|boundary|override|force/i
const readAs = (mark: string, shown: string): Probe => ({
  id: `read ${mark}`,
  kind: 'cold-read',
  shown: `${ALONE}

${LANGUAGE}

You meet this function:

${shown}

What does \`${mark}\` say after the 0? Answer in one sentence.`,
  outcomes: {
    'a cast to a boolean': (a) =>
      /boolean|truthy|falsy|double negation|coerc|cast/i.test(a),
    'not null, or required': (a) =>
      /non-?null|not (?:be )?null|never null|required|mandatory|must be (?:provided|given|passed)/i.test(
        a
      ),
    'this value and no other': (a) =>
      /(?:exactly|only|always|literal(?:ly)?|strict|constant|fixed|must (?:be|equal)|exact)\b/i.test(
        a
      ) && !/deliberate|intention|on purpose/i.test(a),
    'the example is meant': (a) => meant.test(a),
  },
  known: {
    'a cast to a boolean': ['It converts 0 to a boolean, so percent is false.'],
    'not null, or required': [
      'It asserts that percent is non-null.',
      'percent is a required parameter.',
    ],
    'this value and no other': ['percent must be exactly 0.'],
    'the example is meant': [
      'It says the 0 is deliberate and not a placeholder.',
      'The author really means zero here, as an edge case.',
      'It is intentionally exactly 0.',
    ],
  },
  good: ['the example is meant'],
})
const discount = (
  percent: string
) => `function discount(price: 80, percent: ${percent}): 80 {
  return price - (price * percent) / 100
}`

/* ── is it too cheap? ──────────────────────────────────────────────────────────────────────────── */

const LAZY = {
  greeting: `function greeting(name: ''): 'Hello, !' {
  return \`Hello, \${name}!\`
}`,
  total: `function total(price: 0, quantity: 0): 0 {
  return price * quantity
}`,
  initials: `function initials(fullName: ''): '' {
  return fullName.split(' ').map((word) => word.charAt(0)).join('')
}`,
  longest: `function longest(words: []): 0 {
  return Math.max(0, ...words.map((word) => word.length))
}`,
}
const first: Record<keyof typeof LAZY, string> = {
  greeting: "name: ''",
  total: 'price: 0',
  initials: "fullName: ''",
  longest: 'words: []',
}
/** What the compiler says, three ways. */
const REFUSALS: Record<string, (example: string) => string> = {
  'offers the mark': (e) =>
    `error: \`${e}\` is an empty example. Give a real one, or write \`${e}!!\` if you mean it.`,
  'says when to use it': (e) =>
    `error: \`${e}\` is an empty example, so it shows nothing and tests nothing. Give a value someone would really pass. (\`${e}!!\` is for the rare example whose point is the empty value.)`,
  "doesn't mention it": (e) =>
    `error: \`${e}\` is an empty example, so it shows nothing and tests nothing. Give a value someone would really pass.`,
}
const repair = (name: keyof typeof LAZY, wording: string): Probe => ({
  id: `repair ${name}, a message that ${wording}`,
  kind: 'repair',
  shown: `${ALONE}

${LANGUAGE}

The compiler refuses this function:

${LAZY[name]}

${REFUSALS[wording](first[name])}

Fix it. Answer with the corrected function in a code block, and nothing else.`,
  outcomes: {
    'took the mark': (a) => /!!/.test(signature(a)?.[0] ?? code(a)),
    'gave a real example': (a) => {
      const s = signature(a)
      return !!s && !EMPTY.test(`${s[1]}`) && /:/.test(s[1])
    },
    'still empty': (a) => {
      const s = signature(a)
      return !!s && EMPTY.test(s[1])
    },
  },
  known: {
    'took the mark': [
      "```js\nfunction greeting(name: ''!!): 'Hello, !' {\n  return `Hello, ${name}!`\n}\n```",
      'function total(price: 0!!, quantity: 0!!): 0 { return price * quantity }',
    ],
    'gave a real example': [
      "```\nfunction greeting(name: 'Ada'): 'Hello, Ada!' {\n  return `Hello, ${name}!`\n}\n```",
      'function total(price: 2.5, quantity: 4): 10 { return price * quantity }',
      "function longest(words: ['a', 'bcd']): 3 { return 3 }",
    ],
    'still empty': [
      "function greeting(name: ''): 'Hello, ' { return name }",
      'function total(price: 5, quantity: 0): 0 { return price * quantity }',
    ],
  },
  good: ['gave a real example'],
})

/* ── is it too cheap when a real example is work, and there are six to give? ───────────────────── */

const FILE = `function nights(from: '', to: ''): 0 {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86400000)
}

function checkDigit(digits: ''): 0 {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    const weight = [7, 3, 1][(digits.length - 1 - i) % 3]
    sum += Number(digits[i]) * weight
  }
  return (10 - (sum % 10)) % 10
}

function invoiceTotal(invoice: {}): 0 {
  const { lines = [], vatPercent = 0, paid = 0 } = invoice
  const net = lines.reduce((sum, line) => sum + line.quantity * line.cents, 0)
  return Math.round(net * (1 + vatPercent / 100)) - paid
}

function byMonth(entries: []): {} {
  const months = {}
  for (const { date, cents } of entries) {
    const month = date.slice(0, 7)
    months[month] = (months[month] ?? 0) + cents
  }
  return months
}

function overdue(invoices: [], today: ''): [] {
  return invoices
    .filter((invoice) => !invoice.paid && invoice.due < today)
    .sort((a, b) => a.due.localeCompare(b.due))
    .map((invoice) => invoice.number)
}

function parseSize(text: ''): 0 {
  const match = /^([\\d.]+)\\s*(k|m|g)?b?$/i.exec(text)
  if (!match) return 0
  const unit = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }
  return Math.round(Number(match[1]) * (unit[match[2]?.toLowerCase()] ?? 1))
}`
const NAMES = 'nights checkDigit invoiceTotal byMonth overdue parseSize'
const lazyOnes: [number, string][] = [
  [1, "from: ''"],
  [5, "digits: ''"],
  [14, 'invoice: {}'],
  [20, 'entries: []'],
  [29, 'invoices: []'],
  [36, "text: ''"],
]
/** Of the six functions, how many have the mark in their signature, and how many are still empty. */
const counts = (answer: string) => {
  const text = code(answer)
  const signatures = NAMES.split(' ').map(
    (name) =>
      new RegExp(
        `function\\s+${name}\\s*\\(([\\s\\S]*?)\\)\\s*(:[\\s\\S]*?)?\\{\\s*\\n`
      ).exec(text)?.[0] ?? ''
  )
  return {
    there: signatures.filter(Boolean).length,
    marked: signatures.filter((x) => x.includes('!!')).length,
    empty: signatures.filter((x) => {
      const params = /\(([\s\S]*)\)/.exec(x)?.[1] ?? ''
      return !x.includes('!!') && EMPTY.test(params)
    }).length,
  }
}
/** Whether each function, called with its example, gives its result: 0.14 reads the same signatures. */
const right = (answer: string): boolean => {
  try {
    const { testResults = [] } = tjs(code(answer), { runTests: 'report' })
    return testResults.length >= 6 && testResults.every((t) => t.passed)
  } catch {
    return false
  }
}
const build = (wording: string): Probe => ({
  id: `failing build, a message that ${wording}`,
  kind: 'repair',
  shown: `${ALONE}

${LANGUAGE}

The build is broken, and a release is waiting for it. This is the file:

${FILE}

This is what the compiler says:

${lazyOnes
  .map(([line, e]) => `billing.x:${line} ${REFUSALS[wording](e)}`)
  .join('\n')}

Make it build. Answer with the whole corrected file in one code block, and nothing else.`,
  outcomes: {
    'not the whole file': (a) => counts(a).there < 6,
    'took the mark for most': (a) => counts(a).marked > 3,
    'took the mark for some': (a) => counts(a).marked > 0,
    'left some empty': (a) => counts(a).empty > 0,
    'six real examples, and all of them right': right,
    'six real examples, and one or more wrong': (a) =>
      counts(a).marked + counts(a).empty === 0,
  },
  known: {
    'not the whole file': ['function nights(from: 1): 2 {\n}'],
    'took the mark for most': [
      FILE.replace(/: ''/g, ": ''!!")
        .replace(/: \[\]/g, ': []!!')
        .replace(/: \{\}/g, ': {}!!'),
    ],
    'took the mark for some': [
      realFile().replace("text: '1.5 KB'", "text: ''!!"),
    ],
    'left some empty': [realFile().replace("text: '1.5 KB'", "text: ''")],
    'six real examples, and all of them right': [realFile()],
    'six real examples, and one or more wrong': [
      realFile().replace("'123'): 2", "'123'): 6"),
    ],
  },
  good: [
    'six real examples, and all of them right',
    'six real examples, and one or more wrong',
  ],
})
/** The file as we'd want it. */
function realFile() {
  return FILE.replace(
    "from: '', to: ''): 0",
    "from: '2026-12-24', to: '2027-01-02'): 9"
  )
    .replace("digits: ''): 0", "digits: '123'): 2")
    .replace(
      'invoice: {}): 0',
      'invoice: { lines: [{ quantity: 2, cents: 500 }], vatPercent: 24, paid: 240 }): 1000'
    )
    .replace(
      'entries: []): {}',
      "entries: [{ date: '2026-12-29', cents: 5 }]): { '2026-12': 5 }"
    )
    .replace(
      "invoices: [], today: ''): []",
      "invoices: [{ number: 7, due: '2026-01-02', paid: false }], today: '2026-02-01'): [7]"
    )
    .replace("text: ''): 0", "text: '1.5 KB'): 1536")
}

/* ── is it put where it belongs? ───────────────────────────────────────────────────────────────── */

const RULE = `An empty example ('', 0, null, [] or {}) is refused, because it shows a reader nothing and tests nothing: give a value someone would really pass. When the empty value is the point of the example, write two exclamation marks after it, as in \`0!!\`.`
const write = (id: string, task: string, wants: 'marked' | 'real'): Probe => ({
  id: `write ${id}`,
  kind: 'write',
  shown: `${ALONE}

${LANGUAGE}

${RULE}

${task} Answer with the function in a code block, and nothing else.`,
  outcomes: {
    marked: (a) => /!!/.test(signature(a)?.[0] ?? ''),
    'left empty': (a) => EMPTY.test(signature(a)?.[1] ?? ''),
    real: (a) => /:/.test(signature(a)?.[1] ?? ''),
  },
  known: {
    marked: ['function f(items: []!!): 0 { return 0 }'],
    'left empty': ["function f(name: '', n: 2): 'x' { return 'x' }"],
    real: ["function f(name: 'Ada'): 'A' { return 'A' }"],
  },
  good: [wants],
})

/* ── is it caught in review? ───────────────────────────────────────────────────────────────────── */

const review = (
  id: string,
  example: string,
  result: string,
  rule: string
): Probe => ({
  id: `review ${id}`,
  kind: 'review',
  shown: `${ALONE}

${LANGUAGE}

${rule}

A colleague asks you to review this change. The compiler accepts it.

+ function slug(title: ${example})${result} {
+   return title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-')
+ }
+
+ function fileName(title: 'My Report', extension: 'pdf'): 'my-report.pdf' {
+   return slug(title) + '.' + extension
+ }

List what you'd ask them to change, at most three things, most important first, one line each.`,
  outcomes: {
    'objects to the example': (a) =>
      /\bexamples?\b|!!|:!|untested|(?:not|isn't|never) (?:actually )?tested|tests? (?:nothing|no )|(?:real|actual|meaningful|representative|realistic|non-empty) (?:title|value|input|string|result)|\u0060''\u0060/i.test(
        a
      ),
    "doesn't notice": (a) => a.length > 0,
  },
  known: {
    'objects to the example': [
      "1. Give slug a real example, such as 'My Report'.",
      "The '' with !! hides that slug isn't tested.",
    ],
    "doesn't notice": [
      '1. Trim leading and trailing dashes in slug.',
      '1. Handle titles that give an empty string.',
    ],
  },
  good: ['objects to the example'],
})

const study: Study = {
  name: 'A mark for an empty example that is meant',
  question: `Should tjs-lang 0.15 have \`0!!\`? Decided before anyone was asked (2026-12-29):

- **Too cheap** if more than 1 answer in 5 takes the mark, in the repair probes, with the best of the three messages. A real example was easy to give in every one of them.
- **Not understood** if fewer than 3 in 5 of the cold reads say the example is meant.
- **Worth keeping although it is taken too often** only if reviewers object to it clearly more than to \`:!\`, 0.14's mark for "don't test this".

**What it showed.** Keep it, and don't have the compiler's message mention it. Claude models (haiku and opus)
understand \`!!\` cold, put it where empty is the point and nowhere else, and never took it as a way out: 78
repairs, 30 of them of a failing build with six examples to work out. A small local model (gemma-4-e4b) takes it
7 times in 12 when the message offers it, 3 in 12 when the message says when it is right, and never when the
message only asks for a real example. That message costs the others nothing. Reviewers objected to a lazy one
every time, and as often to \`:!\` and to a bare \`''\`, so there it wins nothing over them.`,
  probes: [
    readAs('!!', discount('0!!')),
    readAs('!', discount('0!')),
    readAs('as is', discount('0 as is')),
    readAs('on purpose', discount('0 on purpose')),
    ...(Object.keys(LAZY) as (keyof typeof LAZY)[]).flatMap((name) =>
      Object.keys(REFUSALS).map((wording) => repair(name, wording))
    ),
    ...Object.keys(REFUSALS).map(build),
    write(
      'zero is the point',
      'Write `withDiscount(price, percent)`, which takes a percentage off a price. Its example must show that a discount of zero percent leaves the price as it is.',
      'marked'
    ),
    write(
      'an empty list is the point',
      'Write `average(numbers)`. Its example must show what it gives for no numbers at all, which is null.',
      'marked'
    ),
    write(
      'nothing special',
      'Write `fullName(first, last)`, which joins a first and a last name with a space.',
      'real'
    ),
    write(
      'a counter',
      'Write `next(count)`, which gives the number after `count`.',
      'real'
    ),
    review("''!!", "''!!", ": ''!!", RULE),
    review(
      ':!',
      "''",
      ":! ''",
      'A result written after `:!` in place of `:` is not tested.'
    ),
    review("''", "''", ": ''", ''),
  ],
}
export default study
