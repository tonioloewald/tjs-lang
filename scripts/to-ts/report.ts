/** TO-TS.md: what a person has to read after a conversion, and why. */
import type { Checked } from './check'
import type { Converted, Finding } from './repo'

const SECTIONS: Array<{ kind: Finding['kind']; title: string; why: string }> = [
  {
    kind: 'refusal',
    title: 'Refusals that were doing a check',
    why: `TJS refused a call whose argument had the wrong type, and the caller got an error value back. Nothing refuses now. Each of these asked for that error, or for an error whose source isn't known. Check the data where it comes in (tosijs-schema), and drop the question or ask it of an error that something really returns.`,
  },
  {
    kind: 'predicate',
    title: 'Types that checked at run time',
    why: 'The type says less than the check did. Where the value comes from outside, call a guard.',
  },
  {
    kind: 'typeof',
    title: '`typeof null`',
    why: "It was 'null' in TJS and is 'object' in JavaScript. Every comparison with 'object' was given its null check; these are used some other way.",
  },
  {
    kind: 'equality',
    title: '`==` that may convert',
    why: "TJS's `==` never converted: '5' was not 5, and 0 was not ''. JavaScript's does, and `tsc` objects only when it knows both types. Here it knows one. Give the other its type, or write `===` where neither side can be a tosijs box.",
  },
  {
    kind: 'merge',
    title: 'Merged defaults',
    why: 'A default object is merged with what the caller gave, as TJS did it. These need a look.',
  },
  {
    kind: 'import',
    title: 'Imports only the tests use',
    why: 'They ship although the tests don’t. Move each into the test that uses it: `const { it } = await import(…)`.',
  },
  {
    kind: 'example',
    title: 'Worked examples that never ran',
    why: 'TJS could not run these, so nobody knows whether they are right. They were left out: write one back if it holds.',
  },
  {
    kind: 'mention',
    title: 'What still says TJS',
    why: 'Build scripts, package.json, tests of file names, and prose.',
  },
]

export function report(
  converted: Converted,
  checked: Checked
): { page: string; summary: string } {
  const findings = [...converted.findings, ...checked.findings]
  const errors = [...checked.errors].sort((a, b) => b[1].count - a[1].count)
  const total = errors.reduce((sum, [, { count }]) => sum + count, 0)
  const sections = SECTIONS.flatMap(({ kind, title, why }) => {
    const own = findings.filter((one) => one.kind === kind)
    if (!own.length) return []
    const list = [
      ...new Set(
        own.map(({ file, line, text }) => `- ${file}:${line}: ${text}`)
      ),
    ]
    return [`## ${title} (${list.length})\n\n${why}\n\n${list.join('\n')}\n`]
  })
  const both = checked.unknownBoth
    ? `\n\nAnother ${checked.unknownBoth} \`==\` compare two values neither of whose types is known. \`tsc\` checks those as their types are written.`
    : ''
  const page = `# From TJS to TypeScript

Written by tjs-lang's \`scripts/to-ts.ts\`. Delete this file when everything in it has been read.

${converted.files.length} files, ${
    converted.examples
  } worked examples carried over as tests, ${
    converted.merged
  } default objects whose merge is written out. An \`undefined\` given for a member used to take the default, and is kept now: \`exactOptionalPropertyTypes\` finds the callers that give one.

Run in real browsers too: a tosijs box is always true in \`if (box)\`, where TJS asked its value. \`tosijs/eslint\` finds those.

${sections.join('\n')}
## Types to write (${total})

What \`tsc\` says with \`strict\` on. Where an example showed no type (\`null\`, \`{}\`, \`[]\`) the type is \`unknown\`, so each use asks for the real one.${both}

${errors
  .map(([code, { count, says }]) => `- ${count} × TS${code}, such as: ${says}`)
  .join('\n')}
`
  const counts = SECTIONS.map(
    ({ kind, title }) =>
      [title, findings.filter((one) => one.kind === kind).length] as const
  ).filter(([, count]) => count)
  const summary = [
    `${converted.files.length} files are TypeScript now. To read, in TO-TS.md:`,
    ...counts.map(
      ([title, count]) => `  ${String(count).padStart(5)}  ${title}`
    ),
    `  ${String(total).padStart(5)}  type errors`,
  ].join('\n')
  return { page, summary }
}
