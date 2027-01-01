/**
 * The second trial of TJS 0.15 (#6121), and the first with its compiler: a file that decides what a stored setting
 * means, in JavaScript and in TJS. Which is read right, which is changed right, and what does a change leave behind?
 *
 * A changed file is judged by running it, in a process of its own. A TJS file goes through `tjs check` first.
 */
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Probe, Study } from '../../scripts/grok/grok'
import { write } from '../../core/src/write'
import { ALONE, edited, EDITS } from './trial-0.15'

const ROOT = join(import.meta.dir, '../..')
const HERE = join(ROOT, 'experiments/trial-0.15')
/** The file as an app has it: nothing in it says that it is a trial. */
const asIs = (file: string) =>
  readFileSync(join(HERE, file), 'utf8').replace(
    /\n \* This is tosijs-native's[\s\S]*?\n \*\//,
    '\n */'
  )

export const VERSIONS = {
  JavaScript: {
    text: asIs('settings.js'),
    fence: 'js',
    intro: 'Here is a JavaScript module, settings.js.',
  },
  TJS: {
    text: asIs('settings.tjs.txt'),
    fence: 'tjs',
    intro:
      'Here is a module, settings.tjs. TJS is a language much like JavaScript, and compiles to it.',
  },
}
export type Version = keyof typeof VERSIONS
interface Shown {
  text: string
  fence: string
  intro: string
}
/**
 * Asked after the rest (2027-01-01), to see why haiku was wrong about the same one of the twelve each time: whether a
 * toggle that has '1' stored is valid turns on `raw == 1`, and `'1' == 1` is true in JavaScript and false in TJS.
 */
export const WHY: Record<string, Shown> = {
  'TJS with ===': {
    ...VERSIONS.TJS,
    text: VERSIONS.TJS.text.replace(/ ([=!])= (?!null)/g, ' $1== '),
  },
  'TJS, told of ==': {
    ...VERSIONS.TJS,
    intro: `${VERSIONS.TJS.intro} Its \`==\` never converts: \`'1' == 1\` is false.`,
  },
}
const shown = (v: Version) => showing(VERSIONS[v])
const showing = ({ intro, fence, text }: Shown) =>
  `${intro}

\`\`\`${fence}
${text}\`\`\``

// --- Reading --------------------------------------------------------------------------------------------------------

/** A setting, what is stored for it, and whether that is valid. `settings-0.15.test.ts` asks both versions. */
export const STORED: [field: string, raw: string, valid: boolean][] = [
  [
    "{ kind: 'number', schema: { type: 'number', minimum: 0, maximum: 100, default: 70 } }",
    "'30'",
    true,
  ],
  [
    "{ kind: 'number', schema: { type: 'number', minimum: 0, maximum: 100, default: 70 } }",
    "''",
    false,
  ],
  [
    "{ kind: 'number', schema: { type: 'number', minimum: 0, maximum: 100, default: 70 } }",
    "' 7 '",
    true,
  ],
  [
    "{ kind: 'number', schema: { type: 'number', minimum: 0, maximum: 100, default: 70 } }",
    '101',
    false,
  ],
  ["{ kind: 'toggle', schema: { type: 'boolean', default: true } }", '1', true],
  [
    "{ kind: 'toggle', schema: { type: 'boolean', default: true } }",
    "'1'",
    false,
  ],
  [
    "{ kind: 'toggle', schema: { type: 'boolean', default: true } }",
    "'false'",
    true,
  ],
  [
    "{ kind: 'choice', schema: { anyOf: [{ const: 1 }, { const: 2 }], default: 1 } }",
    "'2'",
    true,
  ],
  [
    "{ kind: 'choice', schema: { anyOf: [{ const: 'slow' }, { const: 'fast' }], default: 'slow' } }",
    "'Slow'",
    false,
  ],
  [
    "{ kind: 'text', schema: { type: 'string', maxLength: 5, default: '' } }",
    '5',
    false,
  ],
  [
    "{ kind: 'text', schema: { type: 'string', maxLength: 5, default: '' } }",
    'null',
    true,
  ],
  [
    "{ kind: 'number', schema: { type: 'integer', minimum: 1, maximum: 5, default: 3 } }",
    "'2.5'",
    false,
  ],
]
const REFUSED = STORED.flatMap(([, , valid], i) => (valid ? [] : [i + 1]))

/** The numbers in the last line that has nothing else, and how many of the twelve it gets wrong. */
const mistakes = (answer: string): number | undefined => {
  const line = answer
    .split('\n')
    .map((l) => l.replace(/[*`.\s]/g, ''))
    .filter((l) => /^\d+(,\d+)*$/.test(l))
    .pop()
  if (!line) return undefined
  const said = new Set(line.split(',').map(Number))
  return STORED.filter(([, , valid], i) => said.has(i + 1) === valid).length
}
const reading = ([name, file]: [string, Shown]): Probe => ({
  id: `read, ${name}`,
  kind: 'apply',
  shown: `${ALONE}

${showing(file)}

settingValue(field, raw) is called with each of these. For which of them is \`valid\` false in what it gives?

${STORED.map(
  ([field, raw], i) => `${i + 1}. settingValue(${field}, ${raw})`
).join('\n')}

Answer with one line: the numbers of those where \`valid\` is false, with commas between, and nothing else.`,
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

// --- Changing -------------------------------------------------------------------------------------------------------

/** What is asked for, and a test of it, which the reader isn't shown. */
export const CHANGES = {
  path: {
    wanted:
      "settingFields also gives each setting's `path`: the names it is found by, in order. That is ['sound'] for a setting, and ['display', 'size'] for one in a group.",
    test: `
      const fields = S.settingFields(SCHEMA)
      same(fields.map((one) => one.path), [['sound'], ['display', 'size']])
      same(fields.map(({ path, ...more }) => more), [
        { key: 'sound', kind: 'toggle', schema: SOUND, group: null },
        { key: 'display.size', kind: 'number', schema: SIZE, group: { key: 'display', title: 'Display', description: null } },
      ])
      same(S.settingsFrom(SCHEMA, { 'display.size': 4 }), { sound: true, display: { size: 4 } })`,
  },
  day: {
    wanted:
      "A setting may also be a day: { type: 'string', format: 'date', default: '2027-01-31' }. Its kind is 'day', which is one of SETTING_KINDS. What is stored for it is valid if its schema allows it, as for any setting.",
    test: `
      const day = { type: 'string', format: 'date', default: '2027-01-31', title: 'Since' }
      const schema = { type: 'object', properties: { since: day, name: NAME } }
      same(S.settingsProblems(schema), [])
      same(S.settingFields(schema).map((one) => one.kind), ['day', 'text'])
      same(S.SETTING_KINDS.includes('day') && S.SETTING_KINDS.length, 5)
      const [field] = S.settingFields(schema)
      same(S.settingValue(field, '2027-02-01'), { value: '2027-02-01', valid: true })
      same(S.settingValue(field, 'soon'), { value: '2027-01-31', valid: false })
      same(S.settingsProblems({ type: 'object', properties: { since: { ...day, default: 'soon' } } }).length, 1)
      same(S.settingsProblems({ type: 'object', properties: { name: { ...NAME, format: 'colour' } } }).length, 1)`,
  },
}
export type Change = keyof typeof CHANGES

const CHECK = (module: string, change: Change) => `
  import { isDeepStrictEqual } from 'node:util'
  // (TJS's \`{}\` inherits nothing, which this would take for a difference.)
  const same = (a, b) => { if (!isDeepStrictEqual(structuredClone(a), b)) throw 'wrong' }
  const SOUND = { type: 'boolean', default: true }
  const SIZE = { type: 'integer', minimum: 1, maximum: 5, default: 3 }
  const NAME = { type: 'string', default: '' }
  const SCHEMA = { type: 'object', properties: { sound: SOUND, display: { type: 'object', title: 'Display', properties: { size: SIZE } } } }
  const S = await import(${JSON.stringify(module)})
  try { ${CHANGES[change].test}
    console.log('right')
  } catch { console.log('wrong') }`

const verdicts = new Map<string, { is: string; says: string }>()
/** What a file comes to: `refused` with what the compiler says, `right`, `wrong`, or `doesn't run`. */
export function verdictOf(v: Version, change: Change, text: string) {
  const key = JSON.stringify([v, change, text])
  const known = verdicts.get(key)
  if (known) return known
  const dir = mkdtempSync(join(tmpdir(), 'settings-'))
  const run = (...command: string[]) =>
    Bun.spawnSync([process.execPath, ...command], { cwd: dir, timeout: 30_000 })
  const found = { is: "doesn't run", says: '' }
  try {
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'))
    let js = text
    if (v === 'TJS') {
      writeFileSync(join(dir, 'settings.tjs'), text)
      const { exitCode, stdout } = run(join(ROOT, 'core/src/tjs.ts'), 'check')
      if (exitCode) {
        found.is = 'refused'
        found.says = stdout.toString().trim()
        js = ''
      } else js = write(text, { run: join(ROOT, 'core/src/run.ts') })
    }
    if (js) {
      writeFileSync(join(dir, 'settings.mjs'), js)
      writeFileSync(join(dir, 'check.mjs'), CHECK('./settings.mjs', change))
      found.is = run('check.mjs').stdout.toString().trim() || "doesn't run"
      // What the file says of itself, where the change made it untrue: the comment names what each field has.
      if (v === 'JavaScript' && change === 'path' && found.is === 'right') {
        const above = text.slice(
          0,
          text.indexOf('export function settingFields')
        )
        if (!above.slice(above.lastIndexOf('/**')).includes('path'))
          found.is = 'right, and its comment says otherwise'
      }
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
  verdicts.set(key, found)
  return found
}
export const verdict = (
  v: Version,
  change: Change,
  before: string,
  answer: string
) => {
  const text = edited(before, answer)
  return text === undefined ? 'no edits' : verdictOf(v, change, text).is
}

interface Edit {
  old: string
  new: string
}
export const answer = (list: Edit[]) =>
  `\`\`\`json\n${JSON.stringify(list)}\n\`\`\``

/** For each version and change, edits that do it, and what those leave out that a reader may forget. */
export const EDITED: Record<
  Version,
  Record<Change, { all: Edit[]; half?: Edit[]; wrong: Edit[] }>
> = {
  JavaScript: {
    path: {
      all: [
        {
          old: '{ key, kind, schema, group }`, where',
          new: '{ key, kind, schema, group, path }`, where',
        },
        {
          old: 'schema: setting, group: null })',
          new: 'schema: setting, group: null, path: [key] })',
        },
        {
          old: 'schema: inner, group })',
          new: 'schema: inner, group, path: [key, child] })',
        },
      ],
      half: [
        {
          old: 'schema: setting, group: null })',
          new: 'schema: setting, group: null, path: [key] })',
        },
        {
          old: 'schema: inner, group })',
          new: 'schema: inner, group, path: [key, child] })',
        },
      ],
      wrong: [
        {
          old: 'schema: setting, group: null })',
          new: 'schema: setting, group: null, path: [key] })',
        },
      ],
    },
    day: {
      all: [
        {
          old: "['toggle', 'choice', 'number', 'text']",
          new: "['toggle', 'choice', 'number', 'text', 'day']",
        },
        {
          old: "if (setting.type === 'string') return 'text'",
          new: "if (setting.type === 'string') return setting.format === 'date' ? 'day' : 'text'",
        },
        {
          old: "s.enum(['email', 'uri'])",
          new: "s.enum(['email', 'uri', 'date'])",
        },
        { old: 'text: TEXT }', new: 'text: TEXT, day: TEXT }' },
      ],
      wrong: [
        {
          old: "['toggle', 'choice', 'number', 'text']",
          new: "['toggle', 'choice', 'number', 'text', 'day']",
        },
      ],
    },
  },
  TJS: {
    path: {
      all: [
        {
          old: 'group: null!! }] {',
          new: "group: null!!, path: ['sound'] }] {",
        },
        {
          old: 'schema: setting, group: null })',
          new: 'schema: setting, group: null, path: [key] })',
        },
        {
          old: 'kind: kindOf(schema), schema, group })',
          new: 'kind: kindOf(schema), schema, group, path: [key, child] })',
        },
      ],
      half: [
        {
          old: 'schema: setting, group: null })',
          new: 'schema: setting, group: null, path: [key] })',
        },
        {
          old: 'kind: kindOf(schema), schema, group })',
          new: 'kind: kindOf(schema), schema, group, path: [key, child] })',
        },
      ],
      wrong: [
        {
          old: 'group: null!! }] {',
          new: "group: null!!, path: ['sound'] }] {",
        },
        {
          old: 'schema: setting, group: null })',
          new: 'schema: setting, group: null, path: [key] })',
        },
      ],
    },
    day: {
      all: [
        {
          old: "['toggle', 'choice', 'number', 'text']",
          new: "['toggle', 'choice', 'number', 'text', 'day']",
        },
        {
          old: "'string': 'text'",
          new: "'string': setting.format == 'date' ? 'day' : 'text'",
        },
        {
          old: "s.enum(['email', 'uri'])",
          new: "s.enum(['email', 'uri', 'date'])",
        },
        { old: 'text: TEXT }', new: 'text: TEXT, day: TEXT }' },
      ],
      half: [{ old: "'string': 'text'", new: "'string' => 'text'" }],
      wrong: [
        {
          old: "['toggle', 'choice', 'number', 'text']",
          new: "['toggle', 'choice', 'number', 'text', 'day']",
        },
      ],
    },
  },
}

const changing = (v: Version, change: Change): Probe => {
  const is = (a: string) => verdict(v, change, VERSIONS[v].text, a)
  const { all, half, wrong } = EDITED[v][change]
  const middle =
    v === 'TJS'
      ? ['refused, with the reason', 'refused']
      : [
          'right, and its comment says otherwise',
          'right, and its comment says otherwise',
        ]
  const has = half !== undefined
  return {
    id: `change ${change}, ${v}`,
    kind: 'write',
    shown: `${ALONE}

${shown(v)}

A change is wanted. ${CHANGES[change].wanted}

${EDITS}`,
    outcomes: {
      'right the first time': (a) => is(a) === 'right',
      ...(has ? { [middle[0]]: (a: string) => is(a) === middle[1] } : {}),
      'runs, and is wrong': (a) => is(a) === 'wrong',
      ...(v === 'TJS'
        ? {}
        : { "doesn't run": (a: string) => is(a) === "doesn't run" }),
      'no edits that apply': (a) => is(a) === 'no edits',
    },
    known: {
      'right the first time': [answer(all)],
      ...(has ? { [middle[0]]: [answer(half)] } : {}),
      'runs, and is wrong': [answer(wrong)],
      ...(v === 'TJS'
        ? {}
        : {
            "doesn't run": [
              answer([
                { old: 'const LIST_MOST = 25', new: 'const LIST_MOST = [' },
              ]),
            ],
          }),
      'no edits that apply': [
        'I would add a field.',
        answer([{ old: 'title', new: 'x' }]),
      ],
    },
    good: ['right the first time'],
  }
}

const both = Object.keys(VERSIONS) as Version[]
const study: Study = {
  name: 'A second file, in JavaScript and in TJS, with its compiler',
  question: `Does TJS give this file anything that JavaScript with a comment doesn't? Decided before anyone was asked
(2027-01-01), for two readers, four times each, who are told nothing about TJS. What the compiler refuses goes back to
its reader with what the compiler said, at most twice.

- **Read.** If TJS is read right less often than JavaScript by 2 of 8 or more, its syntax costs something here.
- **Changed, in the end.** Of 16 changes each, TJS has to end up right as often as JavaScript, give or take one.
- **Left behind.** The change to \`settingFields\` makes what the file says of it untrue: in JavaScript the comment that
  lists the fields, in TJS the first line. The compiler sees to the first line. If 4 or more of the 8 JavaScript files
  are left with a comment that isn't so, that is what TJS gives. If it is 1 or none, a comment does as well.
- A TJS file that the compiler takes and that is wrong counts for more than any number of refusals.

**What it showed.** This file doesn't earn the syntax either, and reading it costs something.

- **Changed:** all 32 changes were right the first time, 16 of 16 in each. Nothing was refused, so nothing went back.
- **Left behind:** nothing. All 8 JavaScript files had their comment changed too, and it was true. In a file of this
  size, with the change beside what describes it, a comment does as well as a first line.
- **Read:** JavaScript 8 of 8, TJS 4 of 8. Opus had it right each time. Haiku had the same one of the twelve wrong each
  time: a toggle that has \`'1'\` stored, where the file asks \`raw == 1\`. In JavaScript \`'1' == 1\` is true.

That last was a guess until it was asked (8 more answers, after the rest). With \`===\` in the file haiku is right 4 of
4, and with \`==\` and one sentence saying that it never converts, 4 of 4. So it is \`==\` and nothing else in this file. It
is one of three places where TJS is spelled as JavaScript is and means another thing, and a reader who isn't told can't
see it. Of the other two, \`typeof null\` and what \`{}\` inherits, no question here depended on either.`,
  probes: [
    ...Object.entries({ ...VERSIONS, ...WHY }).map(reading),
    ...both.flatMap((v) =>
      (Object.keys(CHANGES) as Change[]).map((change) => changing(v, change))
    ),
  ],
}
export default study
