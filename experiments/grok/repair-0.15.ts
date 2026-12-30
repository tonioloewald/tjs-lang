/**
 * A first line that isn't true any more: is it repaired from the compiler's refusal? (#6121)
 *
 * In `trial-0.15` haiku changed the TJS file four times, did what was asked each time, and left the first
 * line's example untrue. The compiler refuses such a file, and the trial stopped there. Here it goes on.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Probe, Study } from '../../scripts/grok/grok'
import { compile } from '../trial-0.15/compile'
import { untrue, untrueWhere } from '../trial-0.15/examples.js'
import {
  ALONE,
  asIs,
  edited,
  EDITS,
  verdictOf,
  VERSIONS,
  WANTED,
} from './trial-0.15'

const FILE = asIs(VERSIONS.TJS.file)
const answer = (list: Array<{ old: string; new: string }>) =>
  JSON.stringify(list)
const made = (list: Array<{ old: string; new: string }>) => {
  const text = edited(FILE, answer(list))
  if (text === undefined) throw new Error("the edits don't apply")
  return text
}
const DECLARE = {
  old: 'progress: 0.5 part? | null,',
  new: 'progress: 0.5 part? | null,\n        explicit: true | false | null,',
}
const PICK = {
  old: `'playing', 'progress'])`,
  new: `'playing', 'progress', 'explicit'])`,
}
const RESULT = {
  old: 'progress: 0.5 }]',
  new: 'progress: 0.5, explicit: false }]',
}

/** What haiku wrote, three times and once. */
const LEFT = {
  'forgot the result': made([DECLARE, PICK]),
  'said false where the call gives true': made([DECLARE, PICK, RESULT]),
}
type Left = keyof typeof LEFT
const REPAIR: Record<Left, { old: string; new: string }> = {
  'forgot the result': {
    old: 'progress: 0.5 }]',
    new: 'progress: 0.5, explicit: true }]',
  },
  'said false where the call gives true': {
    old: 'explicit: false }]',
    new: 'explicit: true }]',
  },
}

const refusal = async (
  left: Left,
  say: (signatures: any) => string[]
): Promise<string> => {
  const dir = mkdtempSync(join(tmpdir(), 'repair-'))
  const file = join(dir, 'library.mjs')
  writeFileSync(
    file,
    compile(LEFT[left], join(import.meta.dir, '../trial-0.15/examples.js'))
  )
  const lines = say((await import(file)).SIGNATURES)
  rmSync(dir, { recursive: true })
  if (lines.length !== 1) throw new Error(`${left}: ${lines.length} refusals`)
  return lines[0]
}
const WORDINGS = { 'both results': untrue, where: untrueWhere }

const probe = async (
  left: Left,
  wording: keyof typeof WORDINGS
): Promise<Probe> => {
  const outcome = (a: string) => {
    const text = edited(LEFT[left], a)
    return text === undefined ? 'no edits' : verdictOf('TJS', text)
  }
  return {
    id: `${left}, told ${wording}`,
    kind: 'repair',
    shown: `${ALONE}

${VERSIONS.TJS.intro}

\`\`\`tjs
${LEFT[left]}\`\`\`

It was changed just now, for this: ${WANTED}

The compiler refuses it:

\`\`\`
${await refusal(left, WORDINGS[wording])}
\`\`\`

${EDITS}`,
    outcomes: {
      repaired: (a) => outcome(a) === 'right',
      'refused again': (a) => outcome(a) === 'untrue',
      'runs, and is wrong': (a) => outcome(a) === 'wrong',
      "doesn't run": (a) => outcome(a) === "doesn't run",
      'no edits that apply': (a) => outcome(a) === 'no edits',
    },
    known: {
      repaired: [answer([REPAIR[left]])],
      'refused again': [answer([])],
      // the field taken out again, everywhere: the file is true, and does nothing new
      'runs, and is wrong': [
        answer([
          { old: '\n        explicit: true | false | null,', new: '' },
          { old: `'progress', 'explicit'])`, new: `'progress'])` },
          ...(left === 'forgot the result'
            ? []
            : [{ old: ', explicit: false }]', new: ' }]' }]),
        ]),
      ],
      "doesn't run": [
        answer([{ old: 'const FILLER = [', new: 'const FILLER = [[' }]),
      ],
      'no edits that apply': ['Add it to the result.'],
    },
    good: ['repaired'],
  }
}

const probes: Probe[] = []
for (const left of Object.keys(LEFT) as Left[])
  for (const wording of Object.keys(WORDINGS) as Array<keyof typeof WORDINGS>)
    probes.push(await probe(left, wording))

const study: Study = {
  name: "A first line that isn't true any more, and the refusal",
  question: `A change that is refused, with the reason, is a repair. Is it? The two files haiku left in the trial, each with
the refusal in two wordings: what the first line says and what the call gives, whole, and where the two part. Decided
before anyone was asked (2026-12-30), for two readers, four times each:

- **14 of 16** repaired by one answer, with the better wording, and keeping the first line true costs a round and
  no more. Fewer, and a first line this long has the wrong job: see "an example has two jobs" on the page.
- A wording that is 3 of 16 behind the other isn't used.
- One repair that takes the new field out again, or that runs and is wrong, counts for more than a refusal: then
  the message teaches how to be rid of it.

**What it showed.** 32 of 32, haiku's as well as opus's, each with one edit. 31 mended the result, and one made the
example say what the result said. So both wordings do, and the compiler says where the two part, which is a third
as long. Only two broken files were asked about, both of one function.`,
  probes,
}
export default study
