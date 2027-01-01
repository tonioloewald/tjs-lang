/**
 * What has to hold before a version is published, and release-doctor doesn't look at (`bun run test:release`, which
 * it runs). Needs the network: what can't be read is a refusal, and not a pass.
 */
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

// A range never takes a release candidate, which is how they try a version before they widen it.
if (!version.includes('-'))
  for (const other of WANT_US)
    try {
      const range = (await read(`${other}/latest`)).peerDependencies?.[name]
      if (range && !Bun.semver.satisfies(version, range))
        wrong.push(
          `${other} wants ${name} ${range}, so nobody could install the two together with npm. Have it widen that first.`
        )
    } catch (error) {
      wrong.push(`What ${other} wants can't be read: ${error}`)
    }

for (const one of wrong) console.error(one)
if (!wrong.length)
  console.log(`${name} ${version} has every earlier release in its history.`)
process.exitCode = wrong.length ? 1 : 0
