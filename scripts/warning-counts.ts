/**
 * What `tjs check` warns about in sources that haven't changed since the last release (#4550).
 *
 * A release once gave a consumer that runs `--max-warnings 0` 38 new warnings, for code it hadn't touched,
 * and nothing here could notice. So the last release's warnings are recorded for our examples, our
 * functions and every TJS block in the guides, by the CONTENT of each: a source that has changed since
 * isn't compared, so editing a page never trips this.
 *
 * `bun run make` runs this file, which records again when package.json's version has moved on: commit
 * `warning-counts.json` with the release, as `dist-sizes.json` is.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkSource } from '../src/cli/check-report'
import { sha256Hex } from '../src/sha256'

const ROOT = join(import.meta.dir, '..')
export const RECORD = join(ROOT, 'scripts/warning-counts.json')

export interface Record_ {
  version: string
  /** by the start of the content's hash: where it is, then each code and how often */
  sources: Record<string, string>
}

const FILES = ['examples', 'functions/src', 'src/rbac']
const PAGES = ['', '/sections', '/learn', '/language', '/examples/tjs']
/** These depend on what a test finds when it runs, not on the source alone. */
const RUN = new Set(['test-could-not-run', 'signature-example-inconclusive'])

export interface Source {
  name: string
  path: string
  text: string
  hash: string
}
export function sources(root = ROOT): Source[] {
  const list = (dir: string, end: string) =>
    existsSync(join(root, dir))
      ? readdirSync(join(root, dir))
          .filter((f) => f.endsWith(end))
          .sort()
      : []
  const read = (f: string) => readFileSync(join(root, f), 'utf8')
  const source = (name: string, path: string, text: string): Source => ({
    name,
    path: join(root, path),
    text,
    hash: sha256Hex(text).slice(0, 16),
  })
  return [
    ...FILES.flatMap((dir) =>
      list(dir, '.tjs').map((f) =>
        source(`${dir}/${f}`, `${dir}/${f}`, read(`${dir}/${f}`))
      )
    ),
    ...PAGES.flatMap((sub) =>
      list(`guides${sub}`, '.md').flatMap((f) =>
        [
          ...read(`guides${sub}/${f}`).matchAll(
            /^```tjs[^\n]*\n([\s\S]*?)^```/gm
          ),
        ].map((m, i) =>
          source(`guides${sub}/${f} block ${i + 1}`, 'guides/block.tjs', m[1])
        )
      )
    ),
  ]
}

/**
 * Each source's warnings by code. What the sources print while they are checked is dropped.
 *
 * Checking a source loads what it imports, tosijs among them, which stays loaded: use `measureAlone` where
 * anything else runs after.
 */
export async function measure(
  all: Source[]
): Promise<Map<string, Record<string, number>>> {
  const kept = { ...console }
  const counts = new Map<string, Record<string, number>>()
  try {
    for (const say of [
      'log',
      'info',
      'warn',
      'error',
      'debug',
      'table',
      'group',
    ] as const)
      console[say] = () => {}
    for (const s of all) {
      const by: Record<string, number> = {}
      for (const { severity, code } of (await checkSource(s.text, s.path))
        .diagnostics)
        if (severity === 'warning' && !RUN.has(code))
          by[code] = (by[code] ?? 0) + 1
      counts.set(s.hash, by)
    }
  } finally {
    Object.assign(console, kept)
  }
  return counts
}

export const line = (name: string, by: Record<string, number>): string =>
  [
    name,
    ...Object.entries(by)
      .sort()
      .map(([code, n]) => `${code}:${n}`),
  ].join(' | ')
export const countsOf = (recorded: string): Record<string, number> =>
  Object.fromEntries(
    recorded
      .split(' | ')
      .slice(1)
      .map((c) => [
        c.slice(0, c.lastIndexOf(':')),
        Number(c.slice(c.lastIndexOf(':') + 1)),
      ])
  )

/** `measure`, in a process of its own. */
export async function measureAlone(
  all: Source[]
): Promise<Map<string, Record<string, number>>> {
  const child = Bun.spawn([process.execPath, import.meta.path, '--measure'], {
    stdin: new Blob([JSON.stringify(all)]),
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const text = await new Response(child.stdout).text()
  if ((await child.exited) !== 0) throw new Error('the measuring failed')
  return new Map(JSON.parse(text.slice(text.lastIndexOf('\n[') + 1)))
}

if (import.meta.main && process.argv.includes('--measure')) {
  const counts = await measure(JSON.parse(await Bun.stdin.text()))
  await Bun.write(Bun.stdout, `\n${JSON.stringify([...counts])}`)
  // a source may have started a timer
  process.exit(0)
} else if (import.meta.main) {
  const { version } = JSON.parse(
    readFileSync(join(ROOT, 'package.json'), 'utf8')
  )
  const recorded: Record_ | undefined = existsSync(RECORD)
    ? JSON.parse(readFileSync(RECORD, 'utf8'))
    : undefined
  if (recorded?.version !== version) {
    const all = sources()
    const counts = await measure(all)
    const record: Record_ = {
      version,
      sources: Object.fromEntries(
        all.map((s) => [s.hash, line(s.name, counts.get(s.hash)!)])
      ),
    }
    writeFileSync(RECORD, JSON.stringify(record, null, 2) + '\n')
    console.log(
      `Recorded the warnings of ${all.length} sources for ${version}: commit it with the release.`
    )
  }
}
