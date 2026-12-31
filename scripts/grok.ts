#!/usr/bin/env bun
/**
 * Runs a grokkability study: `bun scripts/grok.ts experiments/grok/<study>.ts [options]`
 *
 *   --models a,b      `claude:haiku`, or a model on the local server (default google/gemma-4-e4b)
 *   --samples 5       answers per probe and model
 *   --probe text      only the probes whose id holds this
 *   --max-calls 100   refuse to start a run that is bigger
 *   --dry             check the study against its known answers, show the prompts, ask nobody
 *   --prompts         print the prompts as JSON, for readers asked by hand or by an agent
 *   --add file.json   `{ reader, answers: { probe: [text, …] } }` from such readers, judged and kept
 *   --rejudge         judge the kept answers again, with the study as it is now
 *   --compare file    set the kept answers against an earlier run's
 *
 * Answers are kept in `<study>.answers.json`, and the report is written to `<study>.report.md`, beside it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  compare,
  faults,
  readerFor,
  recorded,
  rejudge,
  report,
  run,
  type Results,
  type Study,
} from './grok/grok'

const args = process.argv.slice(2)
const FLAGS =
  '--models --samples --probe --max-calls --dry --prompts --add --rejudge --compare'.split(
    ' '
  )
const unknown = args.filter((a) => a.startsWith('--') && !FLAGS.includes(a))
if (unknown.length) {
  // (`--dyr` asked a hundred questions)
  console.error(
    `no such option: ${unknown.join(', ')}. There are ${FLAGS.join(' ')}`
  )
  process.exit(2)
}
const has = (flag: string) => args.includes(flag)
const value = (flag: string) =>
  has(flag) ? args[args.indexOf(flag) + 1] : undefined

const path = args[0]
if (!path || path.startsWith('--')) {
  console.error('usage: bun scripts/grok.ts <study.ts> [options]; see the file')
  process.exit(2)
}
const whole: Study = (await import(resolve(path))).default
const only = value('--probe')
const study: Study = only
  ? { ...whole, probes: whole.probes.filter((p) => p.id.includes(only)) }
  : whole

const kept = path.replace(/\.ts$/, '.answers.json')
const load = (file: string): Results => JSON.parse(readFileSync(file, 'utf8'))
const keep = (added: Results) => {
  const results = existsSync(kept)
    ? { ...added, answers: [...load(kept).answers, ...added.answers] }
    : added
  writeFileSync(kept, JSON.stringify(results, null, 2) + '\n')
  const text = report(whole, results)
  writeFileSync(path.replace(/\.ts$/, '.report.md'), text)
  return text
}

const wrong = faults(study)
if (wrong.length) {
  console.error(`the study isn't ready:\n  ${wrong.join('\n  ')}`)
  process.exit(1)
}
if (has('--dry')) {
  for (const probe of study.probes)
    console.log(`── ${probe.id} (${probe.kind})\n${probe.shown}\n`)
  console.log(
    `${study.probes.length} probes, and every known answer is judged right`
  )
} else if (has('--prompts')) {
  console.log(
    JSON.stringify(
      Object.fromEntries(study.probes.map((p) => [p.id, p.shown])),
      null,
      1
    )
  )
} else if (has('--add')) {
  const { reader, answers } = JSON.parse(readFileSync(value('--add')!, 'utf8'))
  console.log(keep(recorded(reader, answers, whole)))
} else if (has('--rejudge')) {
  const results = rejudge(whole, load(kept))
  writeFileSync(kept, JSON.stringify(results, null, 2) + '\n')
  const text = report(whole, results)
  writeFileSync(path.replace(/\.ts$/, '.report.md'), text)
  console.log(text)
} else if (has('--compare')) {
  console.log(compare(whole, load(value('--compare')!), load(kept)).join('\n'))
} else {
  const models = (value('--models') ?? 'google/gemma-4-e4b').split(',')
  const results = await run(study, models.map(readerFor), {
    samples: Number(value('--samples') ?? 5),
    maxCalls: Number(value('--max-calls') ?? 100),
    onAnswer: (a, done, of) =>
      console.error(`${done}/${of} ${a.reader} ${a.probe}: ${a.outcome}`),
  })
  console.log(keep(results))
}
