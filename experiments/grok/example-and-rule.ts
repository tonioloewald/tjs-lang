/**
 * An example and a rule together: how is it written, so that it is read right? (tjs-lang 0.15, #6121)
 *
 * The owner: "Types as examples and predicates. That's it." Each alone is easy to write. A parameter that
 * needs both (3, and only whole numbers) has no obvious way, and the best idea looks like a function call.
 */
import type { Probe, Study } from '../../scripts/grok/grok'

const ALONE =
  "Answer from this message alone. Don't read files, search, or run anything. Give your best answer even if unsure."

const LANGUAGE = `Here is a small programming language. It is JavaScript, with one difference: a parameter is written with an EXAMPLE of what it takes, after a colon, and the function with an example of its result, after the closing parenthesis.

function area(width: 2.5, height: 4): 10 {
  return width * height
}

An example gives the kind of value: width takes any number. The compiler also calls the function with its examples, area(2.5, 4), and checks that the result is 10.`

const code = (answer: string) =>
  /```[a-z]*\n([\s\S]*?)```/.exec(answer)?.[1] ?? answer
/** The first parameter as it is written, from its colon to the comma or parenthesis that ends it. */
const written = (answer: string): string => {
  const text = /function\s+seats\s*\(\s*count\s*(:[\s\S]*)/.exec(
    code(answer)
  )?.[1]
  if (!text) return ''
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    if ('([{'.includes(text[i])) depth++
    if (')]}'.includes(text[i]) && depth-- === 0) return text.slice(0, i).trim()
    if (text[i] === ',' && depth === 0) return text.slice(0, i).trim()
  }
  return text.trim()
}

const guess: Probe = {
  id: 'guess',
  kind: 'guess',
  shown: `${ALONE}

${LANGUAGE}

Sometimes the kind isn't enough. In this program a number of seats has to be whole, and there is a function that says so:

const isWhole = (n) => n % 1 == 0

function seats(count: 3, price: 12.5): 37.5 {
  return count * price
}

The language has a way to say, in the signature, that \`count\` must also pass \`isWhole\`, and still give 3 as the example. How would you expect to write it? Answer with the first line of \`seats\` in a code block, and nothing else.`,
  outcomes: {
    'isWhole(3)': (a) => /^:\s*isWhole\s*\(\s*3\s*\)$/.test(written(a)),
    '3 isWhole': (a) => /^:\s*3\s+isWhole$/.test(written(a)),
    'a word between, such as 3 where isWhole': (a) =>
      /^:\s*3\s+[a-z]+\s+isWhole/.test(written(a)),
    'a sign between, such as 3 & isWhole': (a) =>
      /^:\s*3\s*[^\w\s(]+\s*isWhole/.test(written(a)),
    'the rule first, such as isWhole = 3': (a) =>
      /^:\s*isWhole\b/.test(written(a)),
    'something else with both': (a) =>
      /3/.test(written(a)) && /isWhole/.test(written(a)),
  },
  known: {
    'isWhole(3)': ['function seats(count: isWhole(3), price: 12.5): 37.5 {'],
    '3 isWhole': [
      '```\nfunction seats(count: 3 isWhole, price: 12.5): 37.5 {\n```',
    ],
    'a word between, such as 3 where isWhole': [
      'function seats(count: 3 where isWhole, price: 12.5): 37.5 {',
      'function seats(count: 3 where isWhole(count), price: 12.5): 37.5 {',
    ],
    'a sign between, such as 3 & isWhole': [
      'function seats(count: 3 & isWhole, price: 12.5): 37.5 {',
      'function seats(count: 3: isWhole, price: 12.5): 37.5 {',
      'function seats(count: 3 | isWhole, price: 12.5): 37.5 {',
    ],
    'the rule first, such as isWhole = 3': [
      'function seats(count: isWhole = 3, price: 12.5): 37.5 {',
    ],
    'something else with both': [
      'function seats(count: [3, isWhole], price: 12.5): 37.5 {',
    ],
  },
  good: ['isWhole(3)'],
}

const IS = 'const isWhole = (n) => n % 1 == 0'
/** The owner's: a predicate is a name that ends in `?`, as in Lisp's family and in Ruby. */
const ASK = `function whole?(n) {
  return n % 1 == 0
}`
const WAYS = {
  'isWhole(3)': [IS, 'count: isWhole(3)'],
  '3 isWhole': [IS, 'count: 3 isWhole'],
  '3 where isWhole': [IS, 'count: 3 where isWhole'],
  '3 & isWhole': [IS, 'count: 3 & isWhole'],
  'whole?(3)': [ASK, 'count: whole?(3)'],
  '3 whole?': [ASK, 'count: 3 whole?'],
  '3 where whole?': [ASK, 'count: 3 where whole?'],
}
const accepts = (a: string, call: string) => {
  const line = a
    .split('\n')
    .find((l) => l.replace(/[`*\s]/g, '').includes(call.replace(/\s/g, '')))
  const said = line?.slice(line.indexOf(')')) ?? ''
  return /refus|reject|error|invalid|not (?:accepted|allowed|ok)|fails?\b/i.test(
    said
  )
    ? false
    : /accept|ok\b|allowed|valid|runs|returns|works/i.test(said)
    ? true
    : undefined
}
const read = (way: keyof typeof WAYS): Probe => ({
  id: `read ${way}`,
  kind: 'apply',
  shown: `${ALONE}

${LANGUAGE}

You meet this program:

${WAYS[way][0]}

function seats(${WAYS[way][1]}, price: 12.5): 37.5 {
  return count * price
}

For each of these calls, say whether the language accepts or refuses it. Answer with exactly four lines, each the call, then a colon, then the one word "accepted" or "refused".

seats(3, 10)
seats(8, 10)
seats(2.5, 10)
seats(true, 10)`,
  outcomes: {
    'the rule, with 3 as an example of it': (a) =>
      accepts(a, 'seats(3, 10)') === true &&
      accepts(a, 'seats(8, 10)') === true &&
      accepts(a, 'seats(2.5, 10)') === false &&
      accepts(a, 'seats(true, 10)') === false,
    'only true or false': (a) =>
      accepts(a, 'seats(3, 10)') === false &&
      accepts(a, 'seats(true, 10)') === true,
    'only 3': (a) =>
      accepts(a, 'seats(3, 10)') === true &&
      accepts(a, 'seats(8, 10)') === false,
    'any number': (a) =>
      accepts(a, 'seats(8, 10)') === true &&
      accepts(a, 'seats(2.5, 10)') === true,
    'the rule, and true as well': (a) =>
      accepts(a, 'seats(2.5, 10)') === false &&
      accepts(a, 'seats(true, 10)') === true,
  },
  known: {
    'the rule, with 3 as an example of it': [
      'seats(3, 10): accepted\nseats(8, 10): accepted\nseats(2.5, 10): refused\nseats(true, 10): refused',
      '`seats(3, 10)`: accepted\n`seats(8, 10)`: accepted\n`seats(2.5, 10)`: refused\n`seats(true, 10)`: refused',
    ],
    'only true or false': [
      'seats(3, 10): refused\nseats(8, 10): refused\nseats(2.5, 10): refused\nseats(true, 10): accepted',
    ],
    'only 3': [
      'seats(3, 10): accepted\nseats(8, 10): refused\nseats(2.5, 10): refused\nseats(true, 10): refused',
    ],
    'any number': [
      'seats(3, 10): accepted\nseats(8, 10): accepted\nseats(2.5, 10): accepted\nseats(true, 10): refused',
    ],
    'the rule, and true as well': [
      'seats(3, 10): accepted\nseats(8, 10): accepted\nseats(2.5, 10): refused\nseats(true, 10): accepted',
    ],
  },
  good: ['the rule, with 3 as an example of it'],
})

const study: Study = {
  name: 'An example and a rule together',
  question: `How should a parameter say "3, and only whole numbers"? Decided before anyone was asked (2026-12-29):

- What most readers **guess** wins, if they also read it right.
- A way that fewer than 4 in 5 **read** right, with nothing explained, is out.
- \`isWhole(3)\` is out if any reader takes it for a boolean: in JavaScript it is \`true\`.

**What it showed.** It is the parentheses that mislead, not the name. A rule wrapped round the example is taken
for a call that gives true or false, whether it is called \`isWhole\` (haiku 0 of 6) or, the owner's idea,
\`whole?\` (1 of 6). The example first and the rule after it is read right by every reader, every time, with
either name and with \`where\`, \`&\` or nothing between. So: \`count: 3 whole?\`. Asked to guess, haiku writes
\`3 where isWhole\` and opus \`isWhole(3)\`, which is then read wrong by the other.`,
  probes: [guess, ...(Object.keys(WAYS) as (keyof typeof WAYS)[]).map(read)],
}
export default study
