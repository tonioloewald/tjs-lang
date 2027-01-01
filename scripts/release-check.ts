/**
 * What has to hold before a version is published, and release-doctor doesn't look at (`bun run test:release`, which
 * it runs). Needs the network: what can't be read is a refusal, and not a pass.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import pkg from '../package.json'
import { releasesNotContained } from './contains-releases'

/** Ours, that name this package in `peerDependencies`. npm won't install the two together outside that range. */
const WANT_US = ['tosijs-ui']

const { name, version } = pkg
const wrong: string[] = []

const read = async (path: string) => {
  const answer = await fetch(`https://registry.npmjs.org/${path}`, {
    signal: AbortSignal.timeout(20_000),
  })
  const found = (await answer.json()) as any
  if (!found.name) throw new Error(`npm says ${answer.status}`)
  return found
}

try {
  const published = Object.keys((await read(name)).versions)
  wrong.push(
    ...releasesNotContained(join(import.meta.dir, '..'), version, published)
  )
} catch (error) {
  wrong.push(`What is published of ${name} can't be read: ${error}`)
}

// A package that is there and has nothing in it is worse than one that isn't: an install looks as if it went well.
const root = join(import.meta.dir, '..')
const texts = ['README.md', 'docs/tjs.md', 'src/read.ts'].map((one) =>
  readFileSync(join(root, one), 'utf8')
)
const named = new Map<string, Set<string>>()
for (const text of texts)
  for (const [, other, tag] of text.matchAll(
    /\b(tosijs-(?!ui\b)\w+)(?:@(\w+))?/g
  ))
    named.set(other, (named.get(other) ?? new Set()).add(tag ?? 'latest'))
for (const [other, tags] of named) {
  // Where a tag is given anywhere, it is the one that is meant.
  const tag = [...tags].find((one) => one !== 'latest') ?? 'latest'
  try {
    const found = await read(`${other}/${tag}`)
    if (!found.exports && !found.main)
      wrong.push(
        `${other}@${tag}, which the documents send people to, has nothing in it.`
      )
  } catch (error) {
    wrong.push(`What is in ${other}@${tag} can't be read: ${error}`)
  }
}

// A range never takes a release candidate, which is how they try a version before they widen it.
if (!version.includes('-'))
  for (const other of WANT_US)
    try {
      const range = (await read(`${other}/latest`)).peerDependencies?.[name]
      if (range && !Bun.semver.satisfies(version, range))
        wrong.push(
          `${other} wants ${name} ${range}, so nobody could install the two together with npm. It has to work with this version first, and then widen that.`
        )
    } catch (error) {
      wrong.push(`What ${other} wants can't be read: ${error}`)
    }

for (const one of wrong) console.error(one)
if (!wrong.length)
  console.log(
    `${name} ${version} has every earlier release in its history, and there is something in ${[
      ...named.keys(),
    ].join(', ')}.`
  )
process.exitCode = wrong.length ? 1 : 0
