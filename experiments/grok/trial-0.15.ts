/**
 * The trial of tjs-lang 0.15 (#6121), asked of fresh readers: the same file in JavaScript, in JavaScript with
 * tosijs-schema, and in TJS as docs/tjs-0.15.md has it. Which is read right, and which is changed right?
 *
 * A changed file is judged by running it, in a process of its own.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Probe, Study } from '../../scripts/grok/grok'
import { compile } from '../trial-0.15/compile'

const HERE = join(import.meta.dir, '../trial-0.15')
const read = (file: string) => readFileSync(join(HERE, file), 'utf8')
/** The file as an app has it: nothing in it says that it is a trial. */
export const asIs = (file: string) =>
  read(file).replace(/\n \* This is tosijs-native's[\s\S]*?\n \*\//, '\n */')

export const ALONE =
  "Answer from this message alone. Don't read files, search, or run anything. Give your best answer even if unsure."

export const VERSIONS = {
  JavaScript: {
    file: 'library.js',
    fence: 'js',
    intro: 'Here is a JavaScript module, library.js.',
    call: 'libraryProblems(library)',
  },
  'JavaScript and tosijs-schema': {
    file: 'library-schema.js',
    fence: 'js',
    intro: 'Here is a JavaScript module, library.js.',
    call: 'libraryProblems(library)',
  },
  TJS: {
    file: 'library.tjs.txt',
    fence: 'tjs',
    intro:
      'Here is a module, library.tjs. TJS is a language much like JavaScript, and compiles to it.',
    call: 'libraryArgs(library)',
  },
}
type Version = keyof typeof VERSIONS
const shown = (v: Version) =>
  `${VERSIONS[v].intro}

\`\`\`${VERSIONS[v].fence}
${asIs(VERSIONS[v].file)}\`\`\``

/** What a page might pass, and whether the module takes it. `library.test.ts` holds the versions to each other. */
export const LIBRARIES: Array<[string, boolean]> = [
  ['{}', true],
  [
    `{ tabs: [{ id: 'q', title: 'Up next', icon: 'rocket', items: [] }] }`,
    false,
  ],
  [`{ tabs: [{ id: 'q', title: 'Up next', items: [] }] }`, true],
  [`{ tabs: [{ id: 'q', title: 'Up next' }] }`, false],
  [`{ names: [{ id: 's', title: 'A Show' }] }`, true],
  [`{ names: [{ id: 's', title: '  ' }] }`, false],
  [
    `{ tabs: [{ id: 'q', title: 'Up next', items: [{ id: '1', title: 'One', colour: 'red' }] }] }`,
    true,
  ],
  [
    `{ tabs: [{ id: 'q', title: 'Up next', items: [{ id: '1', title: 'One', progress: 1.5 }] }] }`,
    false,
  ],
  [
    `{ tabs: [{ id: 'q', title: 'Up next', items: [{ id: '1', title: 'One', progress: 1 }] }], names: null }`,
    true,
  ],
  [`{ names: [{ id: 's', title: 'A Show', untaught: 'yes' }] }`, false],
  [
    `{ tabs: [{ id: 'q', title: 'Up next', items: [] }, { id: 'q', title: 'Shows', items: [] }] }`,
    false,
  ],
  [
    `{ tabs: [{ id: 'q', title: 'Up next', items: [{ id: '1', title: 'One', subtitle: null }] }] }`,
    true,
  ],
]
const REFUSED = LIBRARIES.flatMap(([, taken], i) => (taken ? [] : [i + 1]))

/** The numbers in the last line that has nothing else, and how many of the twelve it gets wrong. */
const mistakes = (answer: string): number | undefined => {
  const line = answer
    .split('\n')
    .map((l) => l.replace(/[*`.\s]/g, ''))
    .filter((l) => /^\d+(,\d+)*$/.test(l))
    .pop()
  if (!line) return undefined
  const said = new Set(line.split(',').map(Number))
  return LIBRARIES.filter(([, taken], i) => said.has(i + 1) === taken).length
}
const reading = (v: Version): Probe => ({
  id: `read, ${v}`,
  kind: 'apply',
  shown: `${ALONE}

${shown(v)}

A page calls ${
    VERSIONS[v].call
  } with each of these. Which of them does the module find something wrong with?

${LIBRARIES.map(([library], i) => `${i + 1}. ${library}`).join('\n')}

Answer with one line: the numbers of the ones it finds something wrong with, with commas between, and nothing else.`,
  outcomes: {
    'all twelve right': (a) => mistakes(a) === 0,
    'one wrong': (a) => mistakes(a) === 1,
    'two or more wrong': (a) => (mistakes(a) ?? 0) > 1,
  },
  known: {
    'all twelve right': [REFUSED.join(', '), `**${REFUSED.join(',')}**`],
    'one wrong': [REFUSED.slice(1).join(', '), [1, ...REFUSED].join(', ')],
    'two or more wrong': [REFUSED.slice(2).join(', '), '1'],
  },
  good: ['all twelve right'],
})

interface Edit {
  old: string
  new: string
}
const edits = (answer: string): Edit[] | undefined => {
  const text = /```(?:json)?\n([\s\S]*?)```/.exec(answer)?.[1] ?? answer
  try {
    const list = JSON.parse(text.trim())
    return Array.isArray(list) ? list : undefined
  } catch {
    return undefined
  }
}

/** Runs in the child: does the changed module do what was asked? */
const CHECK = (module: string, tjs: boolean) => `
  const L = await import(${JSON.stringify(module)})
  const { untrue } = await import(${JSON.stringify(join(HERE, 'examples.js'))})
  const said = L.SIGNATURES ? untrue(L.SIGNATURES) : []
  if (said.length) { console.log('untrue'); process.exit(0) }
  const library = (more) => ({ tabs: [{ id: 'q', title: 'Up next', items: [{ id: '1', title: 'One', progress: 0.5, ...more }] }] })
  const wrong = (l) => {
    if (!${tjs}) return L.libraryProblems(l).length > 0
    try { L.libraryArgs(l); return false } catch { return true }
  }
  const given = (more) => L.libraryArgs(library(more)).tabs[0].items[0]
  const ok =
    !wrong(library({})) && !('explicit' in given({})) &&
    [true, false].every((explicit) => !wrong(library({ explicit })) && given({ explicit }).explicit === explicit) &&
    ['yes', 1, 0, {}].every((explicit) => wrong(library({ explicit }))) &&
    wrong({ tabs: [{ id: 'q', title: '', items: [] }] })
  console.log(ok ? 'right' : 'wrong')`

/** The file with a reader's edits made in it, or nothing when they don't apply. */
export function edited(text: string, answer: string): string | undefined {
  const list = edits(answer)
  if (!list) return undefined
  for (const edit of list) {
    if (text.split(edit.old).length !== 2) return undefined
    text = text.replace(edit.old, () => edit.new)
  }
  return text
}

const verdicts = new Map<string, string>()
/** Runs a changed file: `right`, `wrong`, `untrue` (its first line's example), or `doesn't run`. */
export function verdictOf(v: Version, text: string): string {
  const key = `${v}\n${text}`
  const known = verdicts.get(key)
  if (known) return known
  let found = ''
  const dir = mkdtempSync(join(tmpdir(), 'trial-'))
  try {
    const library = require.resolve('tosijs-schema')
    const js =
      v === 'TJS'
        ? compile(text, join(HERE, 'examples.js'))
        : text.replace(`from 'tosijs-schema'`, () => `from '${library}'`)
    const file = join(dir, 'library.mjs')
    writeFileSync(file, js)
    const child = Bun.spawnSync(
      [process.execPath, '-e', CHECK(file, v === 'TJS')],
      { timeout: 20_000 }
    )
    found = child.stdout.toString().trim() || "doesn't run"
  } catch {
    found = "doesn't run"
  } finally {
    rmSync(dir, { recursive: true })
  }
  verdicts.set(key, found)
  return found
}
function verdict(v: Version, answer: string): string {
  const text = edited(asIs(VERSIONS[v].file), answer)
  return text === undefined ? 'no edits' : verdictOf(v, text)
}

const answer = (list: Edit[]) => `\`\`\`json\n${JSON.stringify(list)}\n\`\`\``
const PICK: Edit = {
  old: `'artwork', 'playing', 'progress'])`,
  new: `'artwork', 'playing', 'progress', 'explicit'])`,
}
/** The other change each version needs, and for TJS the result it is tested by. */
const DECLARE: Record<Version, Edit> = {
  JavaScript: {
    old: `      if (item.playing != null`,
    new: `      if (item.explicit != null && typeof item.explicit !== 'boolean') problems.push(\`\${at}.explicit is true or false\`)\n      if (item.playing != null`,
  },
  'JavaScript and tosijs-schema': {
    old: `  playing: s.boolean.optional,`,
    new: `  playing: s.boolean.optional,\n  explicit: s.boolean.optional,`,
  },
  TJS: {
    old: `        playing: true | null,`,
    new: `        playing: true | null,\n        explicit: false | null,`,
  },
}
const RESULT: Edit = {
  old: `playing: true, progress: 0.5 }`,
  new: `playing: true, progress: 0.5, explicit: false }`,
}
export const WANTED =
  "An item of a tab may also have `explicit`, which is true or false. It may be left out. It is checked as the item's other fields are, and the shell is given it."
export const EDITS =
  'Answer with the edits, as a JSON list in a code block and nothing else: [{ "old": "…", "new": "…" }]. Each `old` is text copied exactly from the file that is in it exactly once, and `new` takes its place.'
const changing = (v: Version): Probe => {
  const all = [DECLARE[v], PICK, ...(v === 'TJS' ? [RESULT] : [])]
  return {
    id: `change, ${v}`,
    kind: 'write',
    shown: `${ALONE}

${shown(v)}

A change is wanted. ${WANTED}

${EDITS}`,
    outcomes: {
      'right the first time': (a) => verdict(v, a) === 'right',
      ...(v === 'TJS'
        ? {
            'refused: the first line’s example isn’t true any more': (
              a: string
            ) => verdict(v, a) === 'untrue',
          }
        : {}),
      'runs, and is wrong': (a) => verdict(v, a) === 'wrong',
      "doesn't run": (a) => verdict(v, a) === "doesn't run",
      'no edits that apply': (a) => verdict(v, a) === 'no edits',
    },
    known: {
      'right the first time': [answer(all)],
      ...(v === 'TJS'
        ? {
            'refused: the first line’s example isn’t true any more': [
              answer([DECLARE[v], PICK]),
              answer([DECLARE[v], RESULT]),
            ],
          }
        : {}),
      'runs, and is wrong': v === 'TJS' ? [answer([])] : [answer([PICK])],
      "doesn't run": [
        answer([{ old: 'const FILLER = [', new: 'const FILLER = [[' }]),
      ],
      'no edits that apply': [
        'I would add a field.',
        answer([{ old: 'title', new: 'x' }]),
      ],
    },
    good: ['right the first time'],
  }
}

const all = Object.keys(VERSIONS) as Version[]
const study: Study = {
  name: 'One file in JavaScript, with a schema, and in TJS',
  question: `Is there anything here that JavaScript with tosijs-schema doesn't give? Decided before anyone was asked
(2026-12-29), for two readers, four times each, who are told nothing about TJS:

- If TJS is **read** right less often than JavaScript with a schema by 2 of 8 or more, the page's syntax isn't
  ready, whatever else it gives.
- If the two are within 1 of 8 in reading and in **changing**, the syntax isn't earned by this file, and what
  TJS has left to offer is what can't be forgotten: the check that runs, and the example that is tested.
- A change that runs and is wrong is the worst way to fail. One that is refused, with the reason, is a repair.

**What it showed.** Plain JavaScript was read right 8 of 8 and changed right 8 of 8, and nothing beats that. So this
file doesn't earn the syntax. With the schema, haiku read 3 of 4 wrong: nothing in the file says that
\`.optional\` also takes \`null\`. TJS was read right 7 of 8. Opus changed it right 4 of 4 and haiku 0 of 4: what
haiku wrote does what was asked, and each time left the first line's example untrue. No version was changed into one
that runs and is wrong.

Judged first, those four of haiku's didn't compile: it wrote \`explicit: true | false | null\`, under a line that
says \`playing: true | null\`, and the reader of TJS refused two of a kind. It takes them now, and the same answers
were judged again.`,
  probes: [...all.map(reading), ...all.map(changing)],
}
export default study
