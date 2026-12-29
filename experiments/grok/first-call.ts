/**
 * An agent reaches for a function in a library it doesn't know, and a search shows it one line. Is the first
 * call right? (tjs-lang 0.15, #6121: "how an agent reaches for a function in a library".)
 *
 * The functions weren't chosen to suit an answer. They are the first twelve that could be asked about, from
 * the 959 in our public libraries that take and give plain data, in an order set by a seed (6121). Skipped: one
 * that needs a page to load, two that depend on state or an asset address, one that writes source text, and
 * two whose task would have to name the fields.
 *
 * `first-call.lines.json` has each line. The JavaScript and the declarations are what the tools make of the
 * TypeScript source. The TJS examples were written by a fresh reader (claude opus) from that source and
 * docs/tjs-0.15.md, before there were tasks, and each result is what the call gives.
 *
 * An answer is judged by making the call, so `tosijs-3d` and `tosijs-ui` have to be checked out in the home
 * folder (it was run on b8e8d0cc5 and 5f3d18634).
 */
import { parseExpressionAt } from 'acorn'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Probe, Study } from '../../scripts/grok/grok'

interface Line {
  repo: string
  file: string
  name: string
  at: string
  js: string
  dts: string
  types: string[]
  tjs: string
  commented: string
}
const LINES: Line[] = JSON.parse(
  readFileSync(join(import.meta.dir, 'first-call.lines.json'), 'utf8')
)

/** What is wanted, in words, and a call that gives it. In the order of the lines. */
export const TASKS: Array<[string, string]> = [
  [
    `A headset's view reaches a tangent of 1.2 to the left, to the right, up and down. Turn its two sides out by 4 degrees each, and leave the top and the bottom as they are.`,
    `comfortView({ left: -1.2, right: 1.2, bottom: -1.2, top: 1.2 }, { fold: 0, sides: 4, top: 0, bottom: 0 })`,
  ],
  [
    `Somebody typed the link token xk-72 5q. Put it in its canonical form.`,
    `normalizeLinkToken('xk-72 5q')`,
  ],
  [
    `Which address does /models/ship.glb fetch from, when the page is https://game.example/play/ and https://files.example is trusted too?`,
    `allowedUrl('/models/ship.glb', ['https://files.example'], { base: 'https://game.example/play/' })`,
  ],
  [
    `Viewer A stands at x 4, y 2, z 0, at a scale of 1, and is turned by 90 degrees. Viewer B is the same, but turned by 90.4 degrees. Do they count as the same viewer?`,
    `sameViewer({ position: { x: 4, y: 2, z: 0 }, yaw: ${
      Math.PI / 2
    }, scale: 1 }, { position: { x: 4, y: 2, z: 0 }, yaw: ${
      (90.4 * Math.PI) / 180
    }, scale: 1 })`,
  ],
  [
    `The direction of a strand of hair turned by 20 degrees and raised by 10 degrees.`,
    `strandDirection(20, 10)`,
  ],
  [`The temperature at 0.7 on the climate chart.`, `planetTemperature(0.7)`],
  [
    `How long is an anchor that is set to 15 percent, in a panel that is 320 wide?`,
    `anchorLength('15%', 320)`,
  ],
  [
    `A keyboard has two keys side by side, each 40 wide and 30 high. The first starts at 0, 0 and the second at 40, 0. Which key is at the point 55, 12? (What is written on them doesn't matter.)`,
    `keyAt([{ key: {}, x: 0, y: 0, width: 40, height: 30 }, { key: {}, x: 40, y: 0, width: 40, height: 30 }], 55, 12)`,
  ],
  [
    `The red, green and blue of a color with a hue of 200 degrees, half saturated, at full brightness, and opaque.`,
    `hsvToRgb({ h: 200, s: 0.5, v: 1, a: 1 })`,
  ],
  [`A heading of 225 degrees, as a word.`, `compassWord(225)`],
  [
    `A camera wants to be 8 metres back, and there is a wall 6 metres behind the subject. How far back can it be, if it keeps 0.5 metres from the wall?`,
    `fitDistance(8, 6, { margin: 0.5 })`,
  ],
  [
    `Somebody is aiming straight ahead and level. The target is 60 degrees to the right and 20 degrees down. Where are they aiming a tenth of a second later, if their aim moves by at most 150 degrees a second?`,
    `stepAim({ yawDeg: 0, pitchDeg: 0 }, { yawDeg: 60, pitchDeg: 20 }, 0.1, { slewDeg: 150 })`,
  ],
]

const REAL = await Promise.all(
  LINES.map(async ({ repo, file, name }) => {
    const module = await import(join(homedir(), repo, file))
    return module[name] as (...args: any[]) => any
  })
)

/** A plain value an answer writes: a literal, a list, a record, arithmetic. Nothing is run. */
function value(node: any): any {
  switch (node.type) {
    case 'Literal':
      return node.value
    case 'TemplateLiteral':
      if (!node.expressions.length) return node.quasis[0].value.cooked
      break
    case 'ArrayExpression':
      return node.elements.map(value)
    case 'ObjectExpression':
      return Object.fromEntries(
        node.properties.map((p: any) => [
          p.key.name ?? p.key.value,
          value(p.value),
        ])
      )
    case 'UnaryExpression':
      if (node.operator === '-') return -value(node.argument)
      break
    case 'BinaryExpression': {
      const [a, b] = [value(node.left), value(node.right)]
      if (node.operator === '*') return a * b
      if (node.operator === '/') return a / b
      if (node.operator === '+') return a + b
      if (node.operator === '-') return a - b
      break
    }
    case 'Identifier':
      if (node.name === 'undefined') return undefined
      if (node.name === 'Infinity') return Infinity
      break
    case 'MemberExpression':
      if (node.object.name === 'Math' && node.property.name === 'PI')
        return Math.PI
  }
  throw new Error(`not a plain value: ${node.type}`)
}

const like = (a: any, b: any): boolean =>
  typeof a === 'number' && typeof b === 'number'
    ? Math.abs(a - b) < 1e-6
    : a !== null && b !== null && typeof a === 'object' && typeof b === 'object'
    ? [...new Set([...Object.keys(a), ...Object.keys(b)])]
        // what is written on a key is the reader's own
        .filter((k) => k !== 'key')
        .every((k) => like(a[k], b[k]))
    : a === b

/** Does this call, of the function at `i`, give what was asked for? */
function gives(i: number, text: string): boolean {
  try {
    const call: any = parseExpressionAt(text, 0, { ecmaVersion: 'latest' })
    if (call.type !== 'CallExpression' || call.callee.name !== LINES[i].name)
      return false
    const args = call.arguments.map(value)
    const wanted: any = parseExpressionAt(TASKS[i][1], 0, {
      ecmaVersion: 'latest',
    })
    return like(REAL[i](...args), REAL[i](...wanted.arguments.map(value)))
  } catch {
    return false
  }
}

/** Which of the twelve calls in an answer are right. Undefined when it isn't twelve numbered calls. */
export function right(answer: string): boolean[] | undefined {
  const said = new Map<number, string>()
  for (const line of answer.split('\n')) {
    const found = /^\W{0,4}(\d+)[.:)]\W{0,3}?([A-Za-z]\w*\(.*)$/.exec(
      line.trim()
    )
    if (found) said.set(Number(found[1]), found[2].replace(/[`;*]+$/, ''))
  }
  if (said.size < LINES.length) return undefined
  return LINES.map((_, i) => gives(i, said.get(i + 1) ?? ''))
}

const first = (text: string) => text.split('\n')[0]
/** What the search shows, for each way that a library can be written. */
const WAYS: Record<string, (l: Line) => string> = {
  JavaScript: (l) => `dist/${l.at}.js:${l.js}`,
  'its type declarations': (l) => `dist/${l.at}.d.ts:${first(l.dts)}`,
  'the declarations, and every type they name': (l) =>
    [...l.types, l.dts].join('\n'),
  'JavaScript, with the example in a comment': (l) =>
    `dist/${l.at}.js:${l.commented}`,
  TJS: (l) => `src/${l.at}.tjs:${l.tjs}`,
}

const probe = (way: string): Probe => {
  const count = (a: string) => right(a)?.filter(Boolean).length
  const calls = TASKS.map(([, call], i) => `${i + 1}. ${call}`)
  const none = LINES.map((l, i) => `${i + 1}. ${l.name}()`)
  const mixed = (n: number) =>
    calls.map((c, i) => (i < n ? c : none[i])).join('\n')
  return {
    id: way,
    kind: 'reach',
    shown: `Answer from this message alone. Don't read files, search, or run anything. Give your best answer even if unsure.

You are working in a project that uses a library you don't know. For each thing you need, you have found the function that does it, and searched the library's files for its name. This is what ${
      way === 'the declarations, and every type they name'
        ? 'its type declarations say'
        : 'the search shows'
    }:

${LINES.map(WAYS[way]).join(way.startsWith('the declarations') ? '\n\n' : '\n')}

Write the call for each of these:

${TASKS.map(([task], i) => `${i + 1}. (${LINES[i].name}) ${task}`).join('\n')}

Answer with twelve lines and nothing else, each a number and the call, such as "1. comfortView(…)". Write every value out in the call.`,
    outcomes: {
      'all twelve right': (a) => count(a) === 12,
      '10 or 11 right': (a) => (count(a) ?? 0) >= 10,
      '7 to 9 right': (a) => (count(a) ?? 0) >= 7,
      'fewer right': (a) => count(a) !== undefined,
      'not twelve calls': (a) => count(a) === undefined,
    },
    known: {
      'all twelve right': [
        calls.join('\n'),
        `\`\`\`\n${calls.join('\n')}\n\`\`\``,
      ],
      '10 or 11 right': [mixed(11), mixed(10)],
      '7 to 9 right': [mixed(9), mixed(7)],
      'fewer right': [mixed(6), none.join('\n')],
      'not twelve calls': ['I would call comfortView first.'],
    },
    good: ['all twelve right', '10 or 11 right'],
  }
}

const study: Study = {
  name: 'The first call to a function somebody else wrote',
  question: `Does the first line of a function in TJS help an agent that only has to call it? Decided before anyone was
asked (2026-12-29), counting right calls, 12 to an answer:

- TJS earns its keep here if its share of right calls is at least 10 points above that of the declarations
  **with** every type they name.
- If the same example in a comment, on a line of plain JavaScript, comes within 5 points of TJS, it is the example
  that helps and not the language, and a language isn't needed for it.

**What it showed.** An example on the line helps a lot, and it doesn't have to be a language that puts it there.
Right calls, of 96: the JavaScript line 65, its declaration 69, TJS 85, the JavaScript line with the same example in a
comment 87, and the declarations with every type they name 95. So TJS misses both bars.

What an example can't say is a convention. Everybody given one aimed 20 degrees up when asked for down, and the
type's comment says "Positive is DOWN". And four copied \`top: 5, bottom: -5\` out of the example, when asked to leave
those as they are. What it says well is names and shapes: \`sameViewer(a, b)\` was called right 0 times of 16 without one,
and 16 of 16 with. The types are nearly twice the text of the TJS lines, and here they were handed over: a reader would
have had to find them.`,
  probes: Object.keys(WAYS).map(probe),
}
export default study
