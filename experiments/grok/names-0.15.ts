/**
 * A record whose names are the caller's own, such as counts by word: how is it said in TJS 0.15? (#6402)
 *
 * `{ apples: 3 }` after a colon means that `apples` has to be there. Two ways to say that the names are
 * examples too: each in brackets, or a word after the record.
 */
import type { Probe, Study } from '../../scripts/grok/grok'

const ALONE =
  "Answer from this message alone. Don't read files, search, or run anything. Give your best answer even if unsure."
const LANGUAGE = `TJS is JavaScript whose types are examples, and it checks them when the program runs. After a colon comes an example of what to pass, and after the parentheses comes what that call returns:

export function greet(name: 'Ada', age: 36): 'Ada is 36' { … }

An example gives the kind of thing, and no more: text, a number, true or false, a list of such things, a record with these names. A value that doesn't fit is refused. A record may have more names than the example has.`

type Way = 'plain' | 'brackets' | 'each?'
const FIRST: Record<Way, string> = {
  plain: '{ apples: 3, pears: 4 }',
  brackets: "{ ['apples']: 3, ['pears']: 4 }",
  'each?': '{ apples: 3, pears: 4 } each?',
}
const TOLD: Record<Way, string> = {
  plain: '',
  brackets: `\n\nA name in brackets is an example too: \`ages: { ['Ada']: 36 }\` takes a record with any names, or none, and a number for each.`,
  'each?': `\n\nWith \`each?\` after a record, its names are examples too: \`ages: { Ada: 36 } each?\` takes a record with any names, or none, and a number for each.`,
}

const CALLS = [
  'total({ plums: 1 })',
  'total({ apples: 2, figs: 9 })',
  "total({ plums: 'one' })",
  'total({})',
  'total({ apples: 3, pears: null })',
  'total({ pears: 1, apples: 2, figs: 9 })',
]
const ANY = 'fits fits refused fits refused fits'
const FIXED = 'refused refused refused refused refused fits'
/** What is said of each call, by the last of the two words on its line. */
const said = (answer: string) =>
  answer
    .split('\n')
    .filter((line) => /total\(/.test(line))
    .map(
      (line) =>
        line
          .slice(line.lastIndexOf(')') + 1)
          .match(/\b(fits|refused)\b/gi)
          ?.pop()
          ?.toLowerCase() ?? '?'
    )
    .join(' ')
const lines = (what: string, mark = '') =>
  CALLS.map((call, n) => `${mark}${call}${mark} = ${what.split(' ')[n]}`).join(
    '\n'
  )
const read = (way: Way, isTold: boolean): Probe => {
  const wanted = way === 'plain' ? FIXED : ANY
  const other = way === 'plain' ? ANY : FIXED
  const wrong = 'refused fits fits fits fits fits'
  return {
    id: `read ${way}${isTold ? ', told' : ', cold'}`,
    kind: isTold ? 'apply' : 'cold-read',
    shown: `${ALONE}

${LANGUAGE}${isTold ? TOLD[way] : ''}

Here is the first line of a function:

export function total(counts: ${FIRST[way]}): 7 { … }

Which of these calls fit it, and which are refused? Answer with exactly six lines, each the call, then " = ", then \`fits\` or \`refused\`.

${CALLS.join('\n')}`,
    outcomes: {
      'all six right': (a) => said(a) === wanted,
      [way === 'plain'
        ? 'takes the names for examples'
        : 'takes the names for fixed']: (a) => said(a) === other,
      'some other reading': (a) => said(a).split(' ').length === 6,
    },
    known: {
      'all six right': [lines(wanted), lines(wanted, '`')],
      [way === 'plain'
        ? 'takes the names for examples'
        : 'takes the names for fixed']: [lines(other)],
      'some other reading': [lines(wrong)],
    },
    good: ['all six right'],
  }
}

/** The example that a parameter has in what was written. */
const exampleOf = (answer: string, name: string) =>
  new RegExp(`\\b${name}\\s*:\\s*(\\{[^{}]*\\}(?:\\s*each\\?)?)`).exec(
    answer
  )?.[1]
const isAny = (way: Way, example = '') =>
  way === 'each?'
    ? /each\?$/.test(example)
    : /^\{(\s*\[\s*(['"]).*?\2\s*\]\s*:\s*-?[\d.]+\s*,?)+\s*\}$/.test(example)
const isFixed = (example = '') =>
  /^\{(\s*(['"]?)[\w$]+\2\s*:\s*[^,{}[\]]+,?)+\s*\}$/.test(example)
const body = (prices: string, product: string) => `\`\`\`
export function cheapest(prices: ${prices}): 'mug' {
  return Object.keys(prices).sort((a, b) => prices[a] - prices[b])[0]
}

export function label(product: ${product}): 'Lamp: 49.5' {
  return \`\${product.name}: \${product.price}\`
}
\`\`\``
const PRICES = {
  brackets: "{ ['lamp']: 49.5, ['mug']: 8 }",
  'each?': '{ lamp: 49.5, mug: 8 } each?',
}
const PRODUCT = {
  brackets: "{ ['name']: 'Lamp', ['price']: 49.5 }",
  'each?': "{ name: 'Lamp', price: 49.5 } each?",
}
const write = (way: 'brackets' | 'each?'): Probe => ({
  id: `write ${way}`,
  kind: 'write',
  shown: `${ALONE}

${LANGUAGE}${TOLD[way]}

Write two functions in TJS, each with an example for what it takes and for what it returns.

1. \`cheapest(prices)\` takes a shop's prices by product, each a number. Every shop has its own products. It returns the name of the cheapest one.
2. \`label(product)\` takes a product, which has a name and a price, and returns a text such as 'Lamp: 49.5'.

Answer with the two functions in a code block, and nothing else.`,
  outcomes: {
    'both right': (a) =>
      isAny(way, exampleOf(a, 'prices')) && isFixed(exampleOf(a, 'product')),
    'any names in both': (a) => isAny(way, exampleOf(a, 'prices')),
    'fixed names for the prices': (a) => isFixed(exampleOf(a, 'prices')),
  },
  known: {
    'both right': [
      body(PRICES[way], "{ name: 'Lamp', price: 49.5 }"),
      body(PRICES[way], '{ "name": "Lamp", "price": 49.5 }'),
    ],
    'any names in both': [body(PRICES[way], PRODUCT[way])],
    'fixed names for the prices': [
      body('{ lamp: 49.5, mug: 8 }', "{ name: 'Lamp', price: 49.5 }"),
    ],
  },
  good: ['both right'],
})

const study: Study = {
  name: "How to say that a record's names are the caller's own",
  question: `Decided before anyone was asked (2027-01-02):

- Brackets go into the language if readers who were told of them in one sentence read them right 7 times of 8, and write
  them right 7 of 8, which includes leaving them out where the names are fixed.
- \`each?\` takes their place if it is read or written better by ranges that don't overlap.
- What readers make of either without being told is only reported.

**What it showed.** Brackets pass: told of them in a sentence, every reader read them right and wrote them right, and left
them out of the product, whose names are fixed. So did \`each?\`, and where both do as well the brackets stand, as decided
above. Untold, 5 of 8 took the names in brackets for fixed ones, since that is what JavaScript means by them, and 7 of 8
got \`each?\` wrong in one way or another: neither explains itself, so the page has to say it, and an editor's comment
above a call doesn't. 8 answers can't show a small difference.`,
  probes: [
    read('plain', true),
    read('brackets', false),
    read('brackets', true),
    read('each?', false),
    read('each?', true),
    write('brackets'),
    write('each?'),
  ],
}
export default study
