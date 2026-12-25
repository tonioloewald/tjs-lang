#!/usr/bin/env bun
/**
 * Build the tosijs-ui doc site from a COMMIT and publish it to GitHub Pages (`gh-pages`),
 * served at https://tjs.tosijs.net.
 *
 *   bun run deploy:site            # builds HEAD
 *   bun run deploy:site <ref>      # builds <ref>
 *   bun run preview:site [ref]     # the SAME build, served on http://localhost:8797, not pushed
 *
 * `preview:site` is how to test the site locally: it builds exactly what `deploy:site` would
 * (a commit, in a worktree), so a check passed in the preview is a check on what ships. It needs
 * no remote and does not publish. tosijs-ui's `devServer` is not used for this because it builds
 * in THIS checkout, and `buildSite()` deletes `dist/` (reason 1 below).
 *
 * Built in a throwaway git worktree, never in this checkout, for two reasons:
 *
 * 1. `buildSite()` deletes `dist/` on every run, and this checkout's `dist/` is what the
 *    release attestation hashes and what `npm pack` ships. Running it here silently
 *    invalidates a release in progress.
 * 2. A worktree builds exactly what was committed, so the site names a commit, not whatever
 *    happened to be on disk.
 *
 * The old playground (`.demo/`, Firebase) is a separate deploy: `bun run deploy:hosting`.
 */
import { $ } from 'bun'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { isLoopbackHost } from './loopback-host'

const repo = (await $`git rev-parse --show-toplevel`.text()).trim()
const args = process.argv.slice(2)
const preview = args.includes('--preview')
const ref = args.find((a) => !a.startsWith('--')) ?? 'HEAD'
const PREVIEW_PORT = Number(process.env.SITE_PREVIEW_PORT ?? 8797)
const sha = (await $`git rev-parse --short ${ref}`.cwd(repo).text()).trim()

// A site that says "built from <sha>" must name a commit others can see. Refuse one that is
// not on any remote branch (unpushed, or a local experiment) rather than publish a receipt
// that points at nothing.
const onRemote = (
  await $`git branch -r --contains ${sha}`.cwd(repo).nothrow().text()
).trim()
if (!onRemote && !preview) {
  console.error(
    `✖ ${sha} is not on any remote branch — push it first, then deploy.`
  )
  process.exit(1)
}
// Clear worktrees left by an interrupted earlier run. `prune` only drops the records of
// worktrees whose directories are already gone, but it is repo-wide, so it says what it drops
// (`-v`) rather than doing it silently.
await $`git worktree prune -v`.cwd(repo)
const served = join(repo, '.site-preview')
const work = mkdtempSync(join(tmpdir(), 'tjs-site-'))
const tree = join(work, 'tree')

try {
  await $`git worktree add --detach ${tree} ${sha}`.cwd(repo).quiet()
  symlinkSync(join(repo, 'node_modules'), join(tree, 'node_modules'))
  await Bun.write(
    join(tree, '.build-site.ts'),
    `import { buildSite } from 'tosijs-ui/site'
import config from './tjs-site.config'
if (!(await buildSite(config))) process.exit(1)
`
  )
  console.log(`▶ building the site from ${sha}`)
  await $`bun .build-site.ts`.cwd(tree)

  const out = join(tree, '.site')
  // tosijs-ui skips copying the tjs-lang browser bundles WITHOUT A WORD when it cannot
  // resolve them, and live examples then run a CDN's tjs-lang instead of this commit's.
  for (const bundle of ['tjs/tjs-browser.js', 'tjs/tjs-browser-from-ts.js'])
    if (!existsSync(join(out, bundle))) {
      throw new Error(
        `✖ ${bundle} is missing from the build: live examples would run a CDN's tjs-lang, not ${sha}`
      )
    }
  // Every image a page references must be IN the build. The doc builder copies only the
  // static dirs, so an image beside the markdown (README's docs/diagrams/*.svg, the logo) is
  // a 404 on the site while it renders fine on GitHub, and nothing said so.
  const missing = missingAssets(out)
  if (missing.length)
    throw new Error(
      `✖ ${missing.length} referenced file(s) are not in the build:\n${missing
        .slice(0, 20)
        .map((m) => `    ${m}`)
        .join('\n')}`
    )
  if (preview) {
    // Copy out of the worktree, which `finally` removes; it is served after cleanup, so an
    // interrupted preview leaves nothing behind.
    rmSync(served, { recursive: true, force: true })
    await $`cp -R ${out} ${served}`
  } else {
    const remote = (await $`git remote get-url origin`.cwd(repo).text()).trim()
    await $`git init -q -b gh-pages`.cwd(out)
    await $`git add -A`.cwd(out)
    await $`git commit -qm ${`site: built from ${sha}`}`.cwd(out)
    console.log(`▶ publishing to gh-pages`)
    await $`git push -q -f ${remote} gh-pages`.cwd(out)
    console.log(
      `✅ published ${sha} → https://tjs.tosijs.net (GitHub Pages builds in ~1 minute)`
    )
  }
} finally {
  await $`git worktree remove --force ${tree}`.cwd(repo).nothrow().quiet()
  rmSync(work, { recursive: true, force: true })
}

if (preview) await serveStatic(served, sha)

/**
 * Local `src="…"` references (img, the logo's lottie, …) in built pages that resolve to
 * nothing in the output. Absolute URLs, data URIs and anchors are skipped.
 */
export function missingAssets(root: string): string[] {
  const out: string[] = []
  const pages = (readdirSync(root, { recursive: true }) as string[]).filter(
    (f) => f.endsWith('.html')
  )
  for (const page of pages) {
    const html = readFileSync(join(root, page), 'utf8')
    const pageUrl = new URL(`/${page.replaceAll('\\', '/')}`, 'http://site')
    for (const m of html.matchAll(/\ssrc="([^"]+)"/g)) {
      const src = m[1]
      if (/^(https?:|data:|\/\/|#|mailto:)/.test(src) || src.includes('${'))
        continue
      const target = decodeURIComponent(new URL(src, pageUrl).pathname)
      if (!existsSync(join(root, target))) out.push(`${page}: ${src}`)
    }
  }
  return [...new Set(out)]
}

/**
 * GitHub Pages' resolution: a path, else `<path>/index.html`, else `<path>.html`, else 404.
 *
 * Plus the TEST CHECKLIST (#4679, tosijs-ui 1.19+): an agent hands a feature or fix over with
 * `tosijs-checklist post checks.json`, and every page this preview serves shows the badge and
 * the panel to answer it. tosijs-ui's dev server does this for itself; this is our own server
 * (see the header), so it mounts the same handler and marks each page the way that server does,
 * first in `<head>`. The deployed site carries no mark, so its pages never ask.
 */
async function serveStatic(root: string, sha: string) {
  const { checklistHandler, checklistDirFor } = await import('tosijs-ui/site')
  const { CHECKLIST_ENDPOINT_SNIPPET } = await import(
    'tosijs-ui/checklist-client'
  )
  const checklist = checklistHandler({
    // The folder `tosijs-checklist` posts to when run from this repo.
    dir: checklistDirFor(repo, process.env.DEV_CHECKLIST_DIR),
    // Only a loopback Host: listening on 127.0.0.1 does not stop a DNS-rebound page, which the
    // browser treats as same-origin (see loopback-host.ts). The handler also refuses a
    // cross-origin request before asking. (UPSTREAM.md, tosijs-ui #4756.)
    admit: (request: Request) => isLoopbackHost(request, PREVIEW_PORT),
  })
  try {
    startStatic(root, checklist, CHECKLIST_ENDPOINT_SNIPPET)
  } catch (e: any) {
    if (e?.code !== 'EADDRINUSE') throw e
    console.error(
      `✖ port ${PREVIEW_PORT} is in use by another process. Set SITE_PREVIEW_PORT to pick another.`
    )
    process.exit(1)
  }
  console.log(
    `✅ preview of ${sha} → http://localhost:${PREVIEW_PORT} (not published; Ctrl-C to stop)`
  )
}

function startStatic(
  root: string,
  checklist: (request: Request) => Promise<Response | null>,
  checklistMark: string
) {
  const headers = { 'Cache-Control': 'no-store' }
  Bun.serve({
    port: PREVIEW_PORT,
    hostname: '127.0.0.1',
    async fetch(req: Request) {
      const answered = await checklist(req)
      if (answered) return answered
      const path = decodeURIComponent(new URL(req.url).pathname)
      if (path.split('/').includes('..'))
        return new Response('bad path', { status: 400 })
      for (const candidate of [path, `${path}/index.html`, `${path}.html`]) {
        const file = Bun.file(join(root, candidate))
        if (!(await file.exists()) || candidate.endsWith('/')) continue
        if (!candidate.endsWith('.html')) return new Response(file, { headers })
        // our own copy of tosijs-ui's page mark, until it exports one (UPSTREAM.md, #4757)
        const html = (await file.text()).replace(
          /<head(\s[^>]*)?>/i,
          (head: string) => head + checklistMark
        )
        return new Response(html, {
          headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      const notFound = Bun.file(join(root, '404.html'))
      return (await notFound.exists())
        ? new Response(notFound, { status: 404 })
        : new Response('not found', { status: 404 })
    },
  })
}
