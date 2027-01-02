#!/usr/bin/env node
/**
 * `tjs`, the command.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { tryCalls, Unusable } from './calls'
import { declare } from './declare'
import { Refused } from './read'
import { write } from './write'

const HELP = `tjs check [path…]        reads each .tjs file, and calls each function with its own example
tjs build <from> [<to>]  the same, and then writes a .js and a .d.ts of each
tjs types [path…]        writes only a .d.tjs.ts beside each, for TypeScript that imports .tjs itself

A path is a file or a folder; without one, it is this folder.
--json                   what is found, as a line of JSON for each, and one for all of it
--version, --help`

/** One thing that was found. Lines and columns count from 1. */
interface Finding {
  kind: 'refused' | 'untried'
  file: string
  line: number
  column: number
  message: string
}

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
)

/** Prints all of it before it goes on: what is only queued is lost where a process ends. */
function print(text: string, to = 1) {
  let left = Buffer.from(text + '\n')
  while (left.length)
    try {
      left = left.subarray(writeSync(to, left))
    } catch (error: any) {
      // Whoever reads it is slow, or has gone.
      if (error.code === 'EPIPE') return
      if (error.code !== 'EAGAIN') throw error
    }
}

/** The `.tjs` files of a folder, without what it only depends on. */
function filesIn(path: string): string[] {
  if (!existsSync(path)) throw new Unusable(`There is no ${path}.`)
  if (!statSync(path).isDirectory()) {
    if (path.endsWith('.tjs')) return [path]
    throw new Unusable(`${path} isn't a .tjs file.`)
  }
  return readdirSync(path, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((one) => {
      const at = join(path, one.name)
      if (one.isDirectory())
        return /^\.|^node_modules$/.test(one.name) ? [] : filesIn(at)
      return one.isFile() && one.name.endsWith('.tjs') ? [at] : []
    })
}

function filesOf(paths: string[]): string[] {
  const files = [...new Set(paths.flatMap(filesIn))]
  if (!files.length)
    throw new Unusable(`There is no .tjs file in ${paths.join(', ')}.`)
  return files
}

const refused = (file: string, error: unknown): Finding => {
  if (!(error instanceof Refused)) throw error
  const { line, column, message } = error
  return { kind: 'refused', file, line, column: column + 1, message }
}

async function check(files: string[]) {
  const found: Finding[][] = []
  let right = 0
  let next = 0
  const work = async () => {
    for (let n; (n = next++) < files.length; ) {
      const file = files[n]
      try {
        const tried = await tryCalls(file)
        right += tried.right
        found[n] = [
          ...tried.wrong.map((error) => refused(file, error)),
          ...tried.untried.map(({ line, column, text, why }) => ({
            kind: 'untried' as const,
            file,
            line,
            column: column + 1,
            message: `\`${text}\` couldn't be tried: ${why}.`,
            why,
          })),
        ]
      } catch (error) {
        found[n] = [refused(file, error)]
      }
    }
  }
  const atOnce = Math.min(8, availableParallelism(), files.length)
  await Promise.all(Array.from({ length: atOnce }, work))
  return { found: found.flat(), right }
}

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`

/**
 * What was found, for a person: each refusal with its line, and the rest by its reason. `right` is how many examples
 * are, where any were tried.
 */
function report(files: string[], found: Finding[], right?: number): string {
  const wrong = found.filter((one) => one.kind === 'refused')
  const shown = wrong.map(({ file, line, column, message }) => {
    const text = readFileSync(file, 'utf8').split(/\r?\n/)[line - 1] ?? ''
    // Of a long line, what is around the place.
    const from = column > 80 ? column - 40 : 0
    const part = text.slice(from, from + 110).replace(/\t/g, ' ')
    return `${file}:${line}:${column}\n  ${message}\n\n    ${part}\n    ${' '.repeat(
      column - 1 - from
    )}^\n`
  })
  const bad = new Set(wrong.map((one) => one.file)).size
  const left = new Map<string, string[]>()
  for (const { kind, file, line, why } of found as (Finding & {
    why?: string
  })[])
    if (kind === 'untried')
      left.set(why!, [...(left.get(why!) ?? []), `${file}:${line}`])
  const untried = found.length - wrong.length
  return [
    ...shown,
    `${
      bad
        ? `${bad} of ${count(files.length, 'file')} refused`
        : untried && !right
        ? count(files.length, 'file')
        : `${count(files.length, 'file')}, and nothing is wrong`
    }.${
      right === undefined
        ? ''
        : untried && !right
        ? ` Nothing that ${
            files.length === 1 ? 'it says' : 'they say'
          } could be tried:`
        : ` ${count(right, 'example is', 'examples are')} right${
            untried ? `, and ${untried} couldn't be tried:` : '.'
          }`
    }`,
    ...[...left].map(
      ([why, places]) =>
        `  ${places.length}  ${why}: ${places.slice(0, 3).join(', ')}${
          places.length > 3 ? ', …' : ''
        }`
    ),
  ].join('\n')
}

const MADE = /^\/\/ Made from .* by tjs-lang /m

/** Writes files, all of them or none: a file that somebody wrote by hand is never written over. */
function put(made: [path: string, text: string][]) {
  for (const [path] of made)
    if (existsSync(path) && !MADE.test(readFileSync(path, 'utf8')))
      throw new Unusable(
        `${path} is there already, and isn't one that tjs made, so nothing was written.`
      )
  for (const [path, text] of made) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
}

const mark = (file: string) =>
  `// Made from ${basename(
    file
  )} by tjs-lang ${version}. Change that one, and not this.\n`

function build(from: string, to: string, files: string[]) {
  const base = statSync(from).isDirectory() ? from : dirname(from)
  put(
    files.flatMap((file) => {
      const source = readFileSync(file, 'utf8')
      const path = join(to, relative(base, file)).slice(0, -4)
      // At the end, since every line keeps its number.
      const code = write(source, { extension: '.js' }).replace(/\n?$/, '\n')
      return [
        [`${path}.js`, code + mark(file)],
        [`${path}.d.ts`, mark(file) + declare(source)],
      ] as [string, string][]
    })
  )
}

/** The `package.json` for which Node takes a `.js` in a folder for CommonJS, if it says so: `npm init` writes one. */
function saysCommonJS(folder: string): string | undefined {
  const path = join(folder, 'package.json')
  if (!existsSync(path))
    return folder === dirname(folder)
      ? undefined
      : saysCommonJS(dirname(folder))
  try {
    if (JSON.parse(readFileSync(path, 'utf8')).type === 'commonjs')
      return relative('.', path)
  } catch {
    // Whoever reads it next says what is wrong with it.
  }
}

async function main(given: string[]): Promise<number> {
  const flags = given.filter((one) => one.startsWith('-'))
  const [command, ...paths] = given.filter((one) => !one.startsWith('-'))
  if (flags.includes('--version')) return print(version), 0
  if (flags.includes('--help') || !given.length) return print(HELP), 0
  const unknown = flags.find((one) => one !== '--json')
  if (unknown) throw new Unusable(`There is no ${unknown}.\n\n${HELP}`)
  const isJSON = flags.includes('--json')
  if (!['check', 'build', 'types'].includes(command))
    throw new Unusable(`There is no \`tjs ${command ?? ''}\`.\n\n${HELP}`)
  if (command === 'build' && (!paths.length || paths.length > 2))
    throw new Unusable('tjs build takes what to build, and where to write it.')
  const files = filesOf(
    command === 'build' ? [paths[0]] : paths.length ? paths : ['.']
  )
  if (command === 'types') {
    const found: Finding[] = []
    const made: [string, string][] = []
    for (const file of files)
      try {
        const text = declare(readFileSync(file, 'utf8'), '.tjs')
        made.push([file.replace(/\.tjs$/, '.d.tjs.ts'), mark(file) + text])
      } catch (error) {
        found.push(refused(file, error))
      }
    if (!found.length) put(made)
    tell(found)
    return found.length ? 1 : 0
  }
  const { found, right } = await check(files)
  const isWrong = found.some((one) => one.kind === 'refused')
  let path: string | undefined
  let folder = ''
  if (command === 'build' && !isWrong) {
    const [from, to = statSync(from).isDirectory() ? from : dirname(from)] =
      paths
    build(from, to, files)
    path = saysCommonJS(resolve(to))
    folder = to
  }
  tell(found, right)
  if (path)
    print(
      `Node can't import what was written: ${path} has "type": "commonjs", and these are modules. ` +
        'Write "type": "module" there. If files of yours are CommonJS, which that would stop, ' +
        `put a package.json with { "type": "module" } in ${folder} instead.`,
      2
    )
  return isWrong ? 1 : 0

  function tell(found: Finding[], right?: number) {
    if (!isJSON) return print(report(files, found, right))
    const wrong = found.filter((one) => one.kind === 'refused').length
    const all = {
      kind: 'all',
      files: files.length,
      refused: wrong,
      untried: found.length - wrong,
      right,
    }
    print([...found, all].map((one) => JSON.stringify(one)).join('\n'))
  }
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  if (!(error instanceof Unusable)) throw error
  print(error.message, 2)
  process.exitCode = 2
}
