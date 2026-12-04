/**
 * The preview's test-checklist endpoints admit only a loopback Host (0.14.3 review, M4).
 *
 * `bun run preview:site` mounts tosijs-ui's `checklistHandler` on plain HTTP. Its own check
 * refuses a cross-site request, but a DNS-rebound page is same-origin to the browser, and with
 * `admit: () => true` it could read the list and post a verdict. These rows drive the real
 * handler with the preview's `admit`, on a real `Bun.serve`.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isLoopbackHost } from '../bin/loopback-host'

describe('isLoopbackHost', () => {
  const at = (host: string) =>
    new Request('http://127.0.0.1:8797/__checklist', { headers: { host } })
  for (const host of ['127.0.0.1:8797', 'localhost:8797', '[::1]:8797'])
    it(`admits ${host}`, () =>
      expect(isLoopbackHost(at(host), 8797)).toBe(true))
  for (const host of [
    'evil.example:8797',
    '127.0.0.1.evil.example:8797',
    'localhost:8798',
    '127.0.0.1',
    'localhost',
  ])
    it(`refuses ${host}`, () =>
      expect(isLoopbackHost(at(host), 8797)).toBe(false))
})

describe("the preview's checklist endpoints, on a real server", async () => {
  const { checklistHandler } = await import('tosijs-ui/site')
  const dir = mkdtempSync(join(tmpdir(), 'tjs-checklist-'))
  const port = 18797 + Math.floor(Math.random() * 1000)
  const handler = checklistHandler({
    dir,
    admit: (request: Request) => isLoopbackHost(request, port),
  })
  const server = Bun.serve({
    port,
    hostname: '127.0.0.1',
    fetch: async (req) =>
      (await handler(req)) ?? new Response('not found', { status: 404 }),
  })
  afterAll(() => {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })
  const get = (host: string) =>
    fetch(`http://127.0.0.1:${port}/__checklist`, {
      headers: {
        host,
        origin: `http://${host}`,
        'sec-fetch-site': 'same-origin',
      },
    })

  it('a rebound Host is refused (the shape the review reproduced)', async () => {
    expect((await get(`evil.example:${port}`)).status).toBe(403)
  })

  it('the loopback Host still reads it', async () => {
    expect((await get(`127.0.0.1:${port}`)).status).not.toBe(403)
  })
})
