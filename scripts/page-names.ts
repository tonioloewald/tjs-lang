/**
 * Writes `src/page.ts`: the names that only a page or a worker has, as TypeScript lists them. Run it after TypeScript has
 * been updated (`bun scripts/page-names.ts`); `calls.test.ts` says so when it is needed.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// A page has these too, and they are words that one uses for something of one's own.
const WORDS =
  /^(blur|close|closed|event|external|find|focus|frames|length|name|open|opener|origin|parent|print|self|status|stop|top)$/

export function render(): string {
  const names = ['dom', 'webworker'].flatMap((lib) => {
    const path = import.meta.resolve(`typescript/lib/lib.${lib}.d.ts`)
    const text = readFileSync(fileURLToPath(path), 'utf8')
    return Array.from(
      text.matchAll(/^declare (?:var|let|const|function|class) ([\w$]+)/gm),
      ([, name]) => name
    )
  })
  const all = [...new Set(names)].filter((one) => !WORDS.test(one)).sort()
  const lines = all.join(' ').match(/.{1,110}(?: |$)/g)!
  return `// Made by scripts/page-names.ts. Change that one, and not this.

/** What a page has too, though whoever writes one of these has most likely forgotten to declare it. */
export const WORDS =
  ${WORDS}

/** What only a page or a worker has. */
export const PAGE = new Set(
  \`
${lines.map((line) => line.trim()).join('\n')}
\`
    .trim()
    .split(/\\s+/)
)
`
}

if (import.meta.main)
  writeFileSync(new URL('../src/page.ts', import.meta.url), render())
