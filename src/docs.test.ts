/**
 * What the README shows is what happens.
 */
import { afterAll, expect, it } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pkg from '../package.json'
import { tryCalls } from './calls'
import { Check, Equals, Fits } from './run'
import { write } from './write'

const ROOT = join(import.meta.dir, '..')
const README = readFileSync(join(ROOT, 'README.md'), 'utf8')
const all = [...README.matchAll(/^```(\w*)\n(.*?)^```$/gms)]
const fences = (language: string) =>
  all.filter((one) => one[1] === language).map((one) => one[2])
const folder = mkdtempSync(join(tmpdir(), 'tjs-docs-'))
afterAll(() => rmSync(folder, { recursive: true }))

it('the first example gives what its first line says, and refuses as is shown', async () => {
  const [source, ...more] = fences('tjs')
  expect(more).toEqual([])
  const file = join(folder, 'it.tjs')
  writeFileSync(file, source)
  expect(await tryCalls(file)).toEqual({ right: 1, wrong: [], untried: [] })
  const built = join(folder, 'it.mjs')
  writeFileSync(built, write(source, { run: join(ROOT, 'src/run.ts') }))
  const { timeAgo } = await import(built)
  expect(timeAgo('2027-01-14', '2027-01-15')).toBe('yesterday')

  const shown = fences('').find((one) => one.startsWith('> '))!
  const [call, ...told] = shown.trimEnd().split('\n')
  let error: unknown
  try {
    new Function('timeAgo', `return ${call.slice(2)}`)(timeAgo)
  } catch (thrown) {
    error = thrown
  }
  expect(String(error).split('\n')).toEqual(told)
})

it('what it says of JavaScript is so', () => {
  const block = fences('js').find((one) => one.includes('Equals('))!
  const said = [...block.matchAll(/^(\w+\(.*\)) \/\/ (true|false)$/gm)]
  expect(said.length).toBe(2)
  for (const [, call, is] of said) {
    const found = new Function('Equals', 'Fits', `return ${call}`)(Equals, Fits)
    expect([call, String(found)]).toEqual([call, is])
  }
  const check = /= (Check\(.*\)) \/\//.exec(block)![1]
  const text = '{"name":"Grace","age":45}'
  const made = new Function('Check', 'text', `return ${check}`)(Check, text)
  expect(made).toEqual(JSON.parse(text))
})

it('each file and entry that a document names is there', () => {
  for (const name of [
    'README.md',
    'CLAUDE.md',
    'llms.txt',
    'docs/tjs.md',
    'docs/decisions.md',
    'docs/plan.md',
  ]) {
    const text = readFileSync(join(ROOT, name), 'utf8')
    for (const [, to] of text.matchAll(/\]\((?!https?:|#)([^)#]+)/g))
      expect([name, to, existsSync(join(ROOT, name, '..', to))]).toEqual([
        name,
        to,
        true,
      ])
    for (const [, entry] of text.matchAll(/from 'tjs-lang(\/[\w-]+)?'/g))
      expect(Object.keys(pkg.exports)).toContain(`.${entry ?? ''}`)
  }
})

// npm shows the README beside this version for good, whatever becomes of a branch.
it('each link to this repository is to this version', () => {
  const texts = [README, readFileSync(join(ROOT, 'package.json'), 'utf8')]
  const links = texts.flatMap((text) => [
    ...text.matchAll(/tjs-lang\/blob\/([^/]+)\/([^)#"\s]+)/g),
  ])
  expect(links.length).toBeGreaterThan(2)
  for (const [, at, to] of links)
    expect([at, to, existsSync(join(ROOT, to))]).toEqual([
      `v${pkg.version}`,
      to,
      true,
    ])
})
