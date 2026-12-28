/**
 * Converts a repo's `.tjs` files to TypeScript, in place, and says what a person has to read.
 *
 *     bun scripts/to-ts.ts <repo> [--preload <module>]
 *
 * Every `.tjs` file becomes a `.ts` file with the same meaning: types where the examples were,
 * the worked examples and tests as inline tests (tosijs-ui's), and the places where TJS and
 * JavaScript differ written out. What it can't decide goes to TO-TS.md in the repo. If one file
 * can't be converted, nothing is written.
 *
 * It needs a tosijs-ui that has `tosijs-ui/inline-tests` in the repo, to run the inline tests.
 *
 * `--preload` is imported first: a DOM (happy-dom), for modules that need one to load.
 */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runPreload } from '../src/cli/preload'
import { checkRepo } from './to-ts/check'
import { convertRepo } from './to-ts/repo'
import { report } from './to-ts/report'

const args = process.argv.slice(2)
const preload = args.indexOf('--preload')
const [module] = preload < 0 ? [] : args.splice(preload, 2).slice(1)
if (args.length !== 1) {
  console.error('usage: bun scripts/to-ts.ts <repo> [--preload <module>]')
  process.exit(2)
}
const repo = resolve(args[0])
if (module) await runPreload(module, repo)

const converted = await convertRepo(repo)
if (converted.left.length) {
  console.error(
    `Nothing was written. These need a person first:\n` +
      converted.left
        .map(({ file, line, text }) => `  ${file}:${line}  ${text}`)
        .join('\n')
  )
  process.exit(1)
}
const checked = checkRepo(repo, converted.files)
const { page, summary } = report(converted, checked)
writeFileSync(join(repo, 'TO-TS.md'), page)
console.log(summary)
process.exit(0)
