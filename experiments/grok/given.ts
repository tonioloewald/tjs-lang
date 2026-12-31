/**
 * `given` gives a value: what is written between a case and its value? (tjs-lang 0.15, #6216)
 *
 * In 0.15 `:` says that an example follows, and `=>` makes a function, so either would mean two things. Is a
 * word read and written as well as they are, and all of them as well as the chained ternary they are for?
 */
import { runInNewContext } from 'node:vm'
import type { Probe, Study } from '../../scripts/grok/grok'

const ALONE =
  "Answer from this message alone. Don't read files, search, or run anything. Give your best answer even if unsure."

const code = (answer: string) =>
  /```[a-z]*\n([\s\S]*?)```/.exec(answer)?.[1] ?? answer

const SIGNS = { then: 'then', '=>': '=>', ':': ':', '->': '->' }
type Way = keyof typeof SIGNS | 'ternary'
const WAYS: Way[] = [...(Object.keys(SIGNS) as Way[]), 'ternary']

/** One program, each way. It is cold: nobody is told what `given` does. */
const fee = (way: Way) =>
  way === 'ternary'
    ? `function fee(kind, weight, express) {
  return kind == 'gift' ? 0 : weight > 20 ? 40 : express || weight > 10 ? 25 : kind == 'book' || kind == 'map' ? 5 : kind == 'toy' ? 8 : 12
}`
    : `function fee(kind, weight, express) {
  return given {
    kind == 'gift' ${way} 0
    weight > 20 ${way} 40
    express || weight > 10 ${way} 25
    else given kind {
      'book', 'map' ${way} 5
      'toy' ${way} 8
      else 12
    }
  }
}`
const CALLS: Array<[string, number]> = [
  ["fee('gift', 30, true)", 0],
  ["fee('book', 25, false)", 40],
  ["fee('toy', 5, true)", 25],
  ["fee('map', 3, false)", 5],
  ["fee('toy', 3, false)", 8],
  ["fee('lamp', 10, false)", 12],
]
const RIGHT = CALLS.map(([, n]) => n)
/** The number at the end of each line that names a call. */
const said = (answer: string) =>
  answer
    .split('\n')
    .filter((l) => /fee\(/.test(l))
    .map((l) => /(-?\d+(?:\.\d+)?)\D*$/.exec(l.slice(l.lastIndexOf(')')))?.[1])
const read = (way: Way): Probe => ({
  id: `read ${way}`,
  kind: 'cold-read',
  shown: `${ALONE}

This program is written in a small language that is close to JavaScript.

${fee(way)}

What does each of these calls give? Answer with exactly six lines, each the call, then " = ", then what it gives.

${CALLS.map(([c]) => c).join('\n')}`,
  outcomes: {
    'all six right': (a) => said(a).map(Number).join() === RIGHT.join(),
    'one or more wrong': (a) => said(a).length === 6,
  },
  known: {
    'all six right': [
      CALLS.map(([c, n]) => `${c} = ${n}`).join('\n'),
      CALLS.map(([c, n]) => `\`${c}\` = **${n}**`).join('\n'),
    ],
    'one or more wrong': [
      CALLS.map(([c]) => `${c} = 12`).join('\n'),
      CALLS.map(([c, n]) => `${c} = () => ${n === 0 ? 'x' : n + 1}`).join('\n'),
    ],
  },
  good: ['all six right'],
})

/** What a written `given` or ternary answers, or undefined if it can't be read as one. */
function answers(text: string, way: Way): string | undefined {
  if (way !== 'ternary' && !/\bgiven\b/.test(code(text))) return undefined
  const js = way === 'ternary' ? code(text) : asJs(code(text), SIGNS[way])
  if (!js || /\b(import|require|process|constructor|while|for)\b/.test(js))
    return undefined
  try {
    return runInNewContext(
      `${js}\n;JSON.stringify(${JSON.stringify(
        ORDERS
      )}.map((o) => ship(...o)))`,
      Object.create(null),
      { timeout: 200 }
    )
  } catch {
    return undefined
  }
}
/** `given` as a chain of ternaries: enough to run what a reader wrote, and no more forgiving than that. */
function asJs(text: string, sign: string): string | undefined {
  const at = text.search(/\bgiven\b/)
  if (at < 0) return text
  const open = text.indexOf('{', at)
  let depth = 0
  let close = open
  for (; close < text.length; close++) {
    if (text[close] === '{') depth++
    if (text[close] === '}' && --depth === 0) break
  }
  if (open < 0 || close >= text.length) return undefined
  const subject = text.slice(at + 5, open).trim()
  const inner = asJsLines(text.slice(open + 1, close))
  let out = ''
  let ended = false
  for (const line of inner) {
    if (ended) return undefined
    const other = new RegExp(
      `^else\\s*(?:${escape(sign)})?\\s*([\\s\\S]+)$`
    ).exec(line)
    if (other) {
      const value = asJs(other[1], sign)
      if (!value) return undefined
      out += `(${value})`
      ended = true
      continue
    }
    const spaced = /\w/.test(sign) ? `\\s${sign}\\s` : escape(sign)
    const parts = line.split(new RegExp(spaced))
    if (parts.length < 2) return undefined
    const value = asJs(parts.slice(1).join(sign).trim(), sign)
    if (!value) return undefined
    out += subject
      ? `[${parts[0]}].includes(${subject}) ? (${value}) : `
      : `(${parts[0]}) ? (${value}) : `
  }
  if (!ended) return undefined
  return asJs(`${text.slice(0, at)}(${out})${text.slice(close + 1)}`, sign)
}
const escape = (s: string) => s.replace(/[^\w\s]/g, '\\$&')
/** The lines of a body, with a nested `given { … }` kept on the line it starts on. */
function asJsLines(body: string): string[] {
  const lines: string[] = []
  let depth = 0
  for (const raw of body.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim()
    if (!line) continue
    if (depth > 0) lines[lines.length - 1] += `\n${line}`
    else lines.push(line)
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length
  }
  return lines.map((l) => l.replace(/[,;]$/, ''))
}

const ORDERS = [
  [true, 60, 40, 'FI'],
  [true, 40, 40, 'FI'],
  [false, 90, 31, 'US'],
  [false, 90, 30, 'SE'],
  [false, 10, 1, 'EE'],
  [true, 50, 1, 'FI'],
  [false, 10, 1, 'US'],
]
const WANTED = JSON.stringify([
  'free',
  'freight',
  'freight',
  'nordic',
  'nordic',
  'nordic',
  'abroad',
])
const lesson = (way: Way) =>
  way === 'ternary'
    ? 'The language is JavaScript. Choose the value with one chain of conditional (ternary) expressions.'
    : `The language is JavaScript, and has one thing more: \`given\`, an expression that chooses a value. It asks about one thing, with one or more values to a line:

const label = given status {
  'paid', 'sent' ${way} 'Done'
  'draft' ${way} 'Not sent yet'
  else 'Unknown'
}

or about anything, and then the first line that holds is taken:

const size = given {
  width < 600 ${way} 'phone'
  width < 1000 || touch ${way} 'tablet'
  else 'desktop'
}

Choose the value with \`given\`.`
const solution = (way: Way, kg = 30) =>
  way === 'ternary'
    ? `function ship(member, total, kg, country) {
  return member && total > 50 ? 'free' : kg > ${kg} ? 'freight' : ['FI', 'SE', 'EE'].includes(country) ? 'nordic' : 'abroad'
}`
    : `function ship(member, total, kg, country) {
  return given {
    member && total > 50 ${way} 'free'
    kg > ${kg} ${way} 'freight'
    else given country {
      'FI', 'SE', 'EE' ${way} 'nordic'
      else 'abroad'
    }
  }
}`
const flat = (way: Way) =>
  `function ship(member, total, kg, country) {
  return given {
    member && total > 50 ${way} 'free',
    kg > 30 ${way} 'freight',
    country == 'FI' || country == 'SE' || country == 'EE' ${way} 'nordic',
    else ${way} 'abroad'
  }
}`
const write = (way: Way): Probe => ({
  id: `write ${way}`,
  kind: 'write',
  shown: `${ALONE}

${lesson(way)}

Write the function ship(member, total, kg, country), which gives how an order is sent. For a member whose total is over 50 it is 'free'. Otherwise, over 30 kg it is 'freight'. Otherwise, to FI, SE or EE it is 'nordic', and to anywhere else 'abroad'.

Answer with the function in a code block, and nothing else.`,
  outcomes: {
    'does what was asked': (a) => answers(a, way) === WANTED,
    'runs, and does something else': (a) => answers(a, way) !== undefined,
    "isn't the language": () => true,
  },
  known: {
    'does what was asked': [
      '```js\n' + solution(way) + '\n```',
      ...(way === 'ternary' ? [] : [flat(way)]),
    ],
    'runs, and does something else': [solution(way, 20)],
    "isn't the language": [
      'function ship(member) { return given { member then } }',
      'I would write it with a switch.',
    ],
  },
  good: ['does what was asked'],
})

const between = (answer: string) =>
  /['"`]draft['"`]\s*\)?\s*([^\s'"`({]+)/.exec(code(answer))?.[1]
const guess: Probe = {
  id: 'guess',
  kind: 'guess',
  shown: `${ALONE}

A small language is JavaScript with one thing more: \`given\`, an expression that chooses a value. It names what it asks about, and then has a line for each case, with one or more values, and what is given for them. The last line is \`else\`. Nothing falls through.

Written with \`given\`, \`label\` is 'Done' if \`status\` is 'paid' or 'sent', 'Not sent yet' if it is 'draft', and 'Unknown' otherwise.

How would you expect that to be written? Answer with the code in a code block, and nothing else.`,
  outcomes: {
    then: (a) => between(a) === 'then',
    '=>': (a) => between(a) === '=>',
    ':': (a) => between(a) === ':',
    '->': (a) => between(a) === '->',
  },
  known: {
    then: ["const label = given status {\n  'draft' then 'Not sent yet'\n}"],
    '=>': [
      "```js\nlet label = given (status) {\n  'draft' => 'Not sent yet'\n```",
    ],
    ':': ["const label = given status {\n  'draft': 'Not sent yet'\n}"],
    '->': ["const label = given status {\n  'draft' -> 'Not sent yet'\n}"],
  },
  good: ['then'],
}

const study: Study = {
  name: 'What stands between a case of `given` and its value',
  question: `Decided before anyone was asked (2026-12-31):

- A way that is read or written worse than the chained ternary, by ranges that don't overlap, is out.
- \`then\` stands, unless another way is read or written better than it by ranges that don't overlap: \`:\` says
  that an example follows, everywhere else in TJS, and \`=>\` makes a function.
- What readers guess is only told: they haven't been told what \`:\` and \`=>\` mean here.

**What it showed.** Nothing that tells the ways apart. All five, the chained ternary too, were read right 8 times of 8
and written right 8 of 8, so the program was too easy for these readers, and 8 answers can't show a small
difference. By the rule above \`then\` stands. It doesn't show that \`given\` is read better than a chained ternary.

Asked to guess, every reader wrote \`:\` every time, and \`else:\`. And the reason given above against \`:\` is weaker than
it says: in \`{ name: 'Ada' }\` a colon has a value after it in TJS too. So \`:\` is a question for the owner, on what it is like
to write and to teach, and not settled here.`,
  probes: [guess, ...WAYS.map(read), ...WAYS.map(write)],
}
export default study
