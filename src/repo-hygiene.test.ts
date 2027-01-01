/**
 * Nothing the repo means to ignore is tracked, and the tarball is what we think it is.
 *
 * Two failures this release, both silent, both from a rule that looked right:
 *
 * **`.gitignore` has no inline comments.** A line reading
 * `.models.cache.json  # pre-0.13.0 location` matches **nothing** — git treats the whole
 * line as the pattern. So the very commit that stopped the model-audit cache littering a
 * consumer's cwd committed 830 bytes of local LM Studio inventory (`localhost:1234`, a
 * model list, no `probeVersion`) into the repo. The annotation that broke it was added in
 * the same session as the fix, which is the shape to watch for: a comment explaining a
 * pattern, written *onto* the pattern.
 *
 * **`files` is an allowlist that nobody diffed.** It gained 14 entries and 3 exclusions
 * this release with no assertion on what actually ships. `docs` was included wholesale,
 * so 258KB of internal review reports were going out in the tarball until someone ran
 * `npm pack --dry-run` by hand.
 *
 * Both are cheap to check and neither was checked. `git ls-files -i -c` asks git itself
 * whether a tracked file matches an ignore rule, so it cannot disagree with the rules the
 * way a hand-maintained list would.
 */
import { describe, it, expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' })

describe('tracked files respect .gitignore', () => {
  it('no tracked file matches an ignore rule', () => {
    // If this fails, either the file should not be committed, or the rule is wrong —
    // and a rule that is wrong is usually a rule that matches nothing.
    const offenders = git('ls-files', '-i', '-c', '--exclude-standard')
      .split('\n')
      .filter(Boolean)
    expect(offenders).toEqual([])
  })

  it('.gitignore has no inline comments', () => {
    // The mechanism behind the failure above, checked directly so the diagnosis arrives
    // with the symptom. A `#` mid-line is not a comment; it is part of the pattern.
    // The WORKING TREE, not `HEAD` — a guard should describe the state you are about to
    // commit, not the one you already did.
    const lines = readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n')
    const inline = lines
      .map((l, i) => ({ l, n: i + 1 }))
      .filter(({ l }) => {
        const t = l.trim()
        if (!t || t.startsWith('#')) return false
        // A literal `\#` is an escaped hash and legitimately part of a pattern.
        return /[^\\]\s#/.test(l)
      })
      .map(({ l, n }) => `.gitignore:${n}: ${l.trim()}`)
    expect(inline).toEqual([])
  })
})

describe('the published tarball', () => {
  /** What `npm pack` would actually ship. */
  const packed = (): string[] => {
    const out = execFileSync(
      'npm',
      ['pack', '--dry-run', '--json', '--ignore-scripts'],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    )
    const parsed = JSON.parse(out) as Array<{ files: Array<{ path: string }> }>
    return parsed[0].files.map((f) => f.path)
  }

  const files = packed()

  it('ships a plausible number of files (apparatus check)', () => {
    // A parse that returned nothing would make every assertion below vacuous.
    expect(files.length).toBeGreaterThan(100)
  })

  it('does not ship tests', () => {
    expect(files.filter((f) => f.endsWith('.test.ts'))).toEqual([])
  })

  it('does not ship review reports', () => {
    // `docs` is included wholesale, so this exclusion is load-bearing and easy to lose.
    expect(files.filter((f) => f.startsWith('docs/reviews/'))).toEqual([])
  })

  it('every directory named in `files` contributes something', () => {
    // An allowlist entry that matches nothing is either a typo or a directory that moved,
    // and both read as "we ship that" until someone looks.
    const pkg = JSON.parse(
      execFileSync('cat', ['package.json'], { cwd: ROOT, encoding: 'utf8' })
    ) as { files: string[] }
    const dirs = pkg.files.filter(
      (f) => !f.startsWith('!') && !f.includes('.') && f !== 'bin'
    )
    const empty = dirs.filter((d) => !files.some((f) => f.startsWith(`${d}/`)))
    expect(empty).toEqual([])
  })
})

describe('tracked markdown', () => {
  // Commit 8b305a3 wrote a TODO.md entry ONE CHARACTER PER LINE (~1,100 lines — a string
  // iterated where a list of lines was expected), Prettier then rewrote the fragments, and it
  // sat unnoticed for eight weeks until an importer turned them into tasks named `T` and `0`.
  // A run this long of near-empty lines is never prose, a table or a code block.
  const RUN = 25
  const longestRun = (text: string) => {
    let run = 0
    let worst = { length: 0, line: 0 }
    text.split('\n').forEach((line, i) => {
      run = line.length <= 2 ? run + 1 : 0
      if (run > worst.length) worst = { length: run, line: i + 2 - run }
    })
    return worst
  }

  it('APPARATUS: the detector sees a string written one character per line', () => {
    expect(
      longestRun([...'a sentence exploded into characters'].join('\n')).length
    ).toBeGreaterThan(RUN)
    expect(
      longestRun('ordinary\n\nprose\n\n- a list\n- of items\n').length
    ).toBeLessThan(RUN)
  })

  // Prettier no longer touches markdown (tosijs-ui 1.16.0's stack-wide rule: it only ever
  // escaped characters and rewrote bullets). One of those rewrites was a SIGNAL, though: a
  // wrapped prose line beginning `+ ` is a list item to CommonMark, so the `+` vanishes from the
  // rendered page, and Prettier turning it into `- ` was how anyone noticed. This replaces that
  // signal. (`- ` and `* ` starts are too common in real lists to check the same way.)
  it('no prose line starts with "+ " (CommonMark would swallow the plus as a list marker)', () => {
    const hits: string[] = []
    for (const f of git('ls-files', '*.md').split('\n').filter(Boolean)) {
      let fence = false
      let prev = ''
      readFileSync(join(ROOT, f), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/^\s*```/.test(line)) fence = !fence
          else if (
            !fence &&
            line.startsWith('+ ') &&
            prev.trim() !== '' &&
            !/^\s*([-*+]|\d+\.) /.test(prev)
          )
            hits.push(`${f}:${i + 1}: ${line.slice(0, 60)}`)
          prev = line
        })
    }
    expect(hits).toEqual([])
  })

  it('no tracked markdown file contains text exploded one character per line', () => {
    const files = git('ls-files', '*.md').split('\n').filter(Boolean)
    expect(files.length).toBeGreaterThan(20)
    const exploded = files
      .map((f) => ({ f, run: longestRun(readFileSync(join(ROOT, f), 'utf8')) }))
      .filter(({ run }) => run.length > RUN)
      .map(({ f, run }) => `${f}:${run.line} (${run.length} lines of ≤2 chars)`)
    expect(exploded).toEqual([])
  })
})

describe('the build compiles only what the repo holds', () => {
  // `tsc` takes every file its globs match, tracked or not, and `dist/` is what npm ships: a
  // local build once declared thirteen private working files in it. The publish workflow refuses
  // that package (it is not the one it builds itself), and a hand-made one would have shipped it.
  it('every file the declaration build reads is tracked by git', () => {
    const listed = execFileSync(
      'node',
      [
        join(ROOT, 'node_modules/typescript/lib/tsc.js'),
        '-p',
        'tsconfig.build.json',
        '--listFilesOnly',
      ],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }
    )
      .split('\n')
      .filter((f) => f.startsWith(ROOT) && !f.includes('/node_modules/'))
      .map((f) => f.slice(ROOT.length + 1))
    expect(listed.length).toBeGreaterThan(200) // apparatus: it listed the sources
    const tracked = new Set(git('ls-files').split('\n'))
    expect(listed.filter((f) => !tracked.has(f))).toEqual([])
    // 0.15's compiler is a package of its own, and no part of this one.
    expect(listed.filter((f) => f.startsWith('core/'))).toEqual([])
  }, 60_000)
})

describe('the lanes of a release', () => {
  // GitHub's publish check runs every `test:` script that package.json doesn't say was run here, or never blocks.
  // `test:apps` needs apps that are checked out on the release machine alone, was neither, and stopped 0.14.16
  // after everything else had passed (2026-12-31).
  it('each `test:` script is attested, advisory, or one GitHub can run', () => {
    const { scripts, releaseDoctor } = JSON.parse(
      readFileSync(join(ROOT, 'package.json'), 'utf8')
    )
    const GITHUB_CAN = ['test:release']
    const said = [
      ...releaseDoctor.attestedLanes,
      ...Object.keys(releaseDoctor.advisoryLanes),
      ...GITHUB_CAN,
    ]
    const lanes = Object.keys(scripts).filter((name) => /^test:/.test(name))
    expect(lanes.filter((name) => !said.includes(name))).toEqual([])
    expect(said.filter((name) => !lanes.includes(name))).toEqual([])
  })

  // A helper on the release machine marks build folders for Spotlight every six hours. It marked `dist` during the
  // check of 0.14.16, whose record then named a file that GitHub's build doesn't have (2027-01-01).
  it('a hidden file that something leaves in `dist` is not packed', () => {
    const { files } = JSON.parse(
      readFileSync(join(ROOT, 'package.json'), 'utf8')
    )
    const dir = mkdtempSync(join(tmpdir(), 'tjs-pack-'))
    try {
      mkdirSync(join(dir, 'dist'))
      for (const name of ['index.js', '.metadata_never_index', '.DS_Store.x'])
        writeFileSync(join(dir, 'dist', name), '')
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'packed', version: '1.0.0', files })
      )
      const { stdout } = Bun.spawnSync(
        ['npm', 'pack', '--dry-run', '--json', '--ignore-scripts'],
        { cwd: dir, stderr: 'ignore' }
      )
      const [{ files: packed }] = JSON.parse(stdout.toString())
      expect(packed.map((f: { path: string }) => f.path).sort()).toEqual([
        'dist/index.js',
        'package.json',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
