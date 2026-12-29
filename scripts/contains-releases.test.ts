/** Whether a release contains the ones before it (#5544), against a real scratch repo. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releasesNotContained } from './contains-releases'

let root = ''
const git = (...args: string[]) => {
  const p = Bun.spawnSync(['git', '-C', root, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    // the contributor's own config (signing, hooks) has no part in this
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr}`)
}
const release = (version: string) => {
  git('commit', '-q', '--allow-empty', '-m', version)
  git('tag', `v${version}`)
}
const PUBLISHED = ['0.2.8', '0.14.0-rc.1', '0.14.9', '0.14.10', '0.15.0']

// 0.14.9 ─ 0.14.10 ─ 0.15.0        (main)
//              └ 0.14.11 ─ …       (old)
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'contains-'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  release('0.14.9')
  release('0.14.10')
  git('branch', 'old')
  release('0.15.0')
  git('checkout', '-q', 'old')
  release('0.14.11')
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const problems = (branch: string, version: string, published: string[]) => {
  git('checkout', '-q', branch)
  return releasesNotContained(root, version, published)
}

describe('a release contains every release before it', () => {
  it('the next one on main does', () => {
    expect(problems('main', '0.15.1', PUBLISHED)).toEqual([])
  })

  it('and not once the old line has had a fix main lacks', () => {
    const found = problems('main', '0.15.1', [...PUBLISHED, '0.14.11'])
    expect(found.length).toBe(1)
    expect(found[0]).toMatch(/^0\.14\.11 is on npm and is NOT in this history/)
  })

  it('a prerelease is held to it too', () => {
    const published = [...PUBLISHED, '0.14.11']
    expect(problems('main', '0.16.0-rc.0', published).length).toBe(1)
  })

  it('a fix to the old line needs nothing from the new one', () => {
    const published = [...PUBLISHED, '0.14.11']
    expect(problems('old', '0.14.12', published)).toEqual([])
  })

  it('the newest is by number, not by spelling', () => {
    git('checkout', '-q', '--detach', 'v0.14.9')
    const [found] = releasesNotContained(root, '0.14.11', PUBLISHED)
    expect(found).toMatch(/^0\.14\.10 /)
  })

  it('one with no tag is not known to be there', () => {
    const found = problems('main', '0.15.2', [...PUBLISHED, '0.15.1'])
    expect(found.length).toBe(1)
    expect(found[0]).toMatch(/no tag v0\.15\.1/)
  })

  it('a history git cannot read is not known to have it either', () => {
    expect(releasesNotContained(tmpdir(), '0.15.1', PUBLISHED).length).toBe(2)
  })
})
