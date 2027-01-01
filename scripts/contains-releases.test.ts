/** Whether a release contains the ones before it (#5544), against a real scratch repo. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git as run, releasesNotContained } from './contains-releases'

let root = ''
const git = (...args: string[]) => {
  const { exitCode, stderr } = run(root, ...args)
  if (exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${stderr}`)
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

it('leaves the repo alone that git is at work on, when a hook runs this', () => {
  const other = mkdtempSync(join(tmpdir(), 'other-'))
  try {
    run(other, 'init', '-q', '-b', 'main')
    const before = readFileSync(join(other, '.git/config'), 'utf8')
    const child = Bun.spawnSync(
      [
        process.execPath,
        'test',
        import.meta.path,
        '-t',
        'the next one on main',
      ],
      {
        env: {
          ...process.env,
          GIT_DIR: join(other, '.git'),
          GIT_INDEX_FILE: join(other, '.git/index'),
        },
      }
    )
    expect(child.stderr.toString()).toContain('1 pass')
    expect(child.exitCode).toBe(0)
    expect(readFileSync(join(other, '.git/config'), 'utf8')).toBe(before)
    expect(run(other, 'rev-parse', 'HEAD').exitCode).not.toBe(0)
  } finally {
    rmSync(other, { recursive: true, force: true })
  }
})
