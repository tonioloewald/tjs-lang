/**
 * Grokkability: ask readers who have never seen a thing what it means, and read what they get wrong (#6034).
 *
 * The method is in tosijs-coding-practices (`practices/grokkability.md`, and the `grokkability` skill). This
 * is the machine for it. A STUDY is data: probes, each with what is shown, the ways an answer can come out,
 * and an answer known to come out each way, which is judged before anyone is asked. Readers are anything that
 * takes a prompt. Every answer is kept as it was given, so a finding can be checked, and judged again.
 *
 * It costs model calls and never gives the same answer twice, so it isn't a test and never runs in CI.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** What an answer came out as: one of the probe's outcomes, or `other` when none fits. */
export type Outcome = string

export interface Probe {
  id: string
  /** `cold-read`, `reach`, `guess`, `write`, `apply`, `repair`, `review`: what the skill calls them. */
  kind: string
  /** Everything the reader gets. Nothing else is told to it. */
  shown: string
  /** Which outcome this answer is. The first that says yes, in the order written. */
  outcomes: Record<Outcome, (answer: string) => boolean>
  /** Answers known to come out as each outcome. A probe with an outcome nobody vouched for isn't run. */
  known: Record<Outcome, string[]>
  /** The outcomes that are what we hope for. */
  good: Outcome[]
}

export interface Study {
  name: string
  /** What is being decided, and the line drawn BEFORE anyone was asked. */
  question: string
  probes: Probe[]
}

export interface Reader {
  name: string
  ask(prompt: string): Promise<string>
}

export interface Answer {
  probe: string
  reader: string
  text: string
  outcome: Outcome
}

export interface Results {
  study: string
  date: string
  answers: Answer[]
}

export const OTHER = 'other'

export function judge(probe: Probe, text: string): Outcome {
  for (const [outcome, is] of Object.entries(probe.outcomes))
    if (is(text)) return outcome
  return OTHER
}

/**
 * What is wrong with a study before it is run. A first run of tjs-lang's scored 0 of 8 because the judge
 * couldn't read correct code: a surprising number is more often the harness than the reader.
 */
export function faults(study: Study): string[] {
  const found: string[] = []
  const ids = new Set<string>()
  for (const probe of study.probes) {
    if (ids.has(probe.id)) found.push(`${probe.id}: two probes have this id`)
    ids.add(probe.id)
    for (const outcome of probe.good)
      if (!probe.outcomes[outcome])
        found.push(`${probe.id}: '${outcome}' is good, and isn't an outcome`)
    for (const outcome of Object.keys(probe.outcomes)) {
      const known = probe.known[outcome] ?? []
      if (!known.length)
        found.push(`${probe.id}: no known answer comes out as '${outcome}'`)
      for (const text of known) {
        const got = judge(probe, text)
        if (got !== outcome)
          found.push(
            `${probe.id}: a known '${outcome}' comes out as '${got}': ${text}`
          )
      }
    }
  }
  return found
}

/** Asks every reader every probe, `samples` times. Refuses a study with faults, or one over its budget. */
export async function run(
  study: Study,
  readers: Reader[],
  options: {
    samples: number
    /** The most calls this run may make: said before it starts, not found out after. */
    maxCalls: number
    onAnswer?: (answer: Answer, done: number, of: number) => void
  }
): Promise<Results> {
  const wrong = faults(study)
  if (wrong.length)
    throw new Error(`the study isn't ready:\n  ${wrong.join('\n  ')}`)
  const of = study.probes.length * readers.length * options.samples
  if (of > options.maxCalls)
    throw new Error(
      `${of} calls, and the limit is ${options.maxCalls}: raise it, or ask less`
    )
  const answers: Answer[] = []
  // a reader at a time: a local server swaps models, which costs more than an answer
  for (const reader of readers)
    for (let sample = 0; sample < options.samples; sample++)
      for (const probe of study.probes) {
        const text = await reader.ask(probe.shown)
        const answer: Answer = {
          probe: probe.id,
          reader: reader.name,
          text,
          outcome: judge(probe, text),
        }
        answers.push(answer)
        options.onAnswer?.(answer, answers.length, of)
      }
  return { study: study.name, date: new Date().toISOString(), answers }
}

/** The answers judged again by the study as it is now: a judge that was wrong needs no new calls. */
export const rejudge = (study: Study, results: Results): Results => ({
  ...results,
  answers: results.answers.flatMap((a) => {
    const probe = study.probes.find((p) => p.id === a.probe)
    return probe ? [{ ...a, outcome: judge(probe, a.text) }] : []
  }),
})

export type Tally = Record<Outcome, number>

export function tally(answers: Answer[]): Tally {
  const counts: Tally = {}
  for (const { outcome } of answers)
    counts[outcome] = (counts[outcome] ?? 0) + 1
  return counts
}

/**
 * The range a share is really in, 19 times in 20 (Wilson's interval): 3 of 5 is anything from 23% to 88%.
 * Two shares whose ranges overlap haven't been shown to differ.
 */
export function range(count: number, of: number): [number, number] {
  if (!of) return [0, 1]
  const z = 1.96
  const p = count / of
  const middle = p + (z * z) / (2 * of)
  const half = z * Math.sqrt((p * (1 - p)) / of + (z * z) / (4 * of * of))
  const scale = 1 + (z * z) / of
  return [(middle - half) / scale, (middle + half) / scale]
}

const percent = (x: number) => `${Math.round(100 * x)}%`

/** The report: for each probe, how often each outcome came, for each reader and for all of them. */
export function report(study: Study, results: Results): string {
  const readers = [...new Set(results.answers.map((a) => a.reader))]
  const lines = [
    // not a page of a doc site that scans this folder
    '<!--{"hidden": true}-->',
    '',
    `# ${study.name}`,
    '',
    study.question,
    '',
    `${results.answers.length} answers from ${
      readers.length
    } readers (${readers.join(', ')}), ${results.date.slice(0, 10)}.`,
  ]
  for (const probe of study.probes) {
    const all = results.answers.filter((a) => a.probe === probe.id)
    if (!all.length) continue
    const good = all.filter((a) => probe.good.includes(a.outcome)).length
    const [low, high] = range(good, all.length)
    lines.push(
      '',
      `## ${probe.id} (${probe.kind})`,
      '',
      `Hoped for (${probe.good.join(', ')}): **${good} of ${
        all.length
      }**, so between ${percent(low)} and ${percent(high)}.`,
      '',
      `| Outcome | ${readers.join(' | ')} | All |`,
      `| --- |${' --- |'.repeat(readers.length + 1)}`
    )
    for (const outcome of [...Object.keys(probe.outcomes), OTHER]) {
      const row = readers.map(
        (r) => tally(all.filter((a) => a.reader === r))[outcome] ?? 0
      )
      const sum = row.reduce((x, y) => x + y, 0)
      if (sum || outcome !== OTHER)
        lines.push(`| ${outcome} | ${row.join(' | ')} | ${sum} |`)
    }
  }
  return lines.join('\n') + '\n'
}

/** Probe by probe, how the share of good answers moved since an earlier run, and whether that is a finding. */
export function compare(
  study: Study,
  before: Results,
  after: Results
): string[] {
  return study.probes.flatMap((probe) => {
    const share = (r: Results) => {
      const all = r.answers.filter((a) => a.probe === probe.id)
      const good = all.filter((a) => probe.good.includes(a.outcome)).length
      return { good, of: all.length, at: range(good, all.length) }
    }
    const [was, is] = [share(before), share(after)]
    if (!was.of || !is.of) return []
    const apart = was.at[1] < is.at[0] || is.at[1] < was.at[0]
    return [
      `${probe.id}: ${was.good}/${was.of} -> ${is.good}/${is.of} ${
        apart ? '(a difference)' : '(could be noise)'
      }`,
    ]
  })
}

/** What a local model may write, its thinking included. */
const MAX_TOKENS = 16_000

/** A model behind an OpenAI-compatible server (LM Studio, MLX, …). */
export const openAIReader = (
  model: string,
  baseUrl = process.env.TJS_LLM_BASE_URL ?? 'http://localhost:1234/v1',
  temperature = 0.7
): Reader => ({
  name: model,
  async ask(prompt) {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: MAX_TOKENS,
        messages: [{ role: 'user', content: prompt }],
      }),
    })
    if (!response.ok)
      throw new Error(`${model}: ${response.status} ${await response.text()}`)
    const body: any = await response.json()
    // half an answer would be judged as a bad one: a small model's thinking used up the first limit
    if (body.choices?.[0]?.finish_reason === 'length')
      throw new Error(`${model}: cut off after ${MAX_TOKENS} tokens`)
    // what a model thought before it answered isn't its answer
    return String(body.choices?.[0]?.message?.content ?? '')
      .replace(/<think>[\s\S]*?<\/think>/g, '')
      .trim()
  },
})

/**
 * A fresh Claude model, through the `claude` command: no tools, no settings, no project notes, and an empty
 * folder to stand in, so that it knows the prompt and nothing else. A session that has our CLAUDE.md in
 * front of it isn't a reader who has never seen the thing.
 */
export const claudeReader = (model: string): Reader => ({
  name: `claude ${model}`,
  async ask(prompt) {
    const flags = ['--model', model, '--tools', '', '--setting-sources', '']
    const quiet = ['--strict-mcp-config', '--no-session-persistence']
    const system = ['--system-prompt', "You answer the user's question."]
    const cwd = mkdtempSync(join(tmpdir(), 'grok-'))
    try {
      const child = Bun.spawn(['claude', '-p', ...flags, ...quiet, ...system], {
        cwd,
        stdin: new Blob([prompt]),
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [text, error] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (await child.exited)
        throw new Error(`claude ${model}: ${error || text}`)
      return text.trim()
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  },
})

/** `claude:haiku` is a Claude model, and anything else is the local server's. */
export const readerFor = (name: string): Reader =>
  name.startsWith('claude:') ? claudeReader(name.slice(7)) : openAIReader(name)

/**
 * Readers asked by hand, or by an agent's own tools: `answers` holds what each said, by probe.
 */
export const recorded = (
  name: string,
  answers: Record<string, string[]>,
  study: Study
): Results => ({
  study: study.name,
  date: new Date().toISOString(),
  answers: study.probes.flatMap((probe) =>
    (answers[probe.id] ?? []).map((text) => ({
      probe: probe.id,
      reader: name,
      text,
      outcome: judge(probe, text),
    }))
  ),
})
