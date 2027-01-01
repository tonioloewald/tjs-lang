#!/usr/bin/env bun
/**
 * The apps written in TJS, on the build being released (#4603): their own checks, on a copy of each.
 *
 *   bun run test:apps                       tosijs-native, beside this repository
 *   bun run test:apps ../one ../other       these
 *
 * Packs this checkout as npm would (run `bun run make` first), copies each app's last commit into a
 * temporary folder, and runs its `check`, `test` and `typecheck` scripts, those it has, twice: with the
 * tjs-lang it pins, then with ours. Only what passes with its own and fails with ours counts against us. The apps'
 * folders are read and never written.
 *
 * An app that isn't there fails the run: one that was skipped and one that passed look alike.
 */
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  mkdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const LANES = ['check', 'test', 'typecheck']
const named = process.argv.slice(2)
/** The folder that holds this repository, also when this is a worktree of it. */
const beside = () =>
  join(
    Bun.spawnSync(
      ['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: ROOT }
    )
      .stdout.toString()
      .trim(),
    '../..'
  )
const apps = (named.length ? named : [join(beside(), 'tosijs-native')]).map(
  (app) => resolve(app)
)

const run = (cwd: string, ...command: string[]) => {
  const p = Bun.spawnSync(command, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 600_000,
  })
  return { ok: p.exitCode === 0, text: `${p.stdout}${p.stderr}` }
}
const must = (cwd: string, ...command: string[]) => {
  const r = run(cwd, ...command)
  if (!r.ok)
    throw new Error(`${command.join(' ')} failed:\n${r.text.slice(-2000)}`)
}

const missing = apps.filter((app) => !existsSync(join(app, 'package.json')))
if (missing.length) {
  console.error(`No app at ${missing.join(', ')}`)
  process.exit(1)
}
const scratch = mkdtempSync(join(tmpdir(), 'tjs-apps-'))
let failed = false
try {
  must(ROOT, 'bun', 'pm', 'pack', '--destination', scratch, '--ignore-scripts')
  const tarball = join(
    scratch,
    readdirSync(scratch).find((f) => f.endsWith('.tgz'))!
  )
  for (const app of apps) {
    const name = basename(app)
    const copy = join(scratch, name)
    must(scratch, 'git', 'clone', '-q', '--no-hardlinks', app, copy)
    must(copy, 'bun', 'install', '--frozen-lockfile')
    const { scripts = {} } = JSON.parse(
      readFileSync(join(copy, 'package.json'), 'utf8')
    )
    const lanes = LANES.filter((lane) => scripts[lane])
    const pinned = join(copy, 'node_modules/tjs-lang')
    const { version } = JSON.parse(
      readFileSync(join(pinned, 'package.json'), 'utf8')
    )
    const before = new Map(
      lanes.map((lane) => [lane, run(copy, 'bun', 'run', lane).ok])
    )
    rmSync(pinned, { recursive: true })
    mkdirSync(pinned)
    must(copy, 'tar', '-xzf', tarball, '-C', pinned, '--strip-components=1')
    // and what an install would have brought with it: a dependency the app's lockfile has never had
    const { dependencies = {} } = JSON.parse(
      readFileSync(join(pinned, 'package.json'), 'utf8')
    )
    for (const dep of Object.keys(dependencies)) {
      const there = join(copy, 'node_modules', dep)
      if (!existsSync(there))
        cpSync(join(ROOT, 'node_modules', dep), there, { recursive: true })
    }
    for (const lane of lanes) {
      const { ok, text } = run(copy, 'bun', 'run', lane)
      const was = before.get(lane) ? 'passes' : 'fails'
      console.log(
        `${ok ? '✓' : '✗'} ${name} ${lane}: ${
          ok ? 'passes' : 'fails'
        } (with ${version} it ${was})`
      )
      if (!ok) console.log(text.split('\n').slice(-40).join('\n'))
      if (!ok && before.get(lane)) failed = true
    }
    if (!lanes.length) {
      console.log(`✗ ${name} has none of: ${LANES.join(', ')}`)
      failed = true
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
