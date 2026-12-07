/**
 * The reusable import-resolver service worker.
 *
 * Bundled (esbuild, IIFE — classic workers reject import/export) to
 * `dist/import-resolver-worker.js` and exported as the raw asset
 * `tjs-lang/import-resolver/worker`. A service worker is ORIGIN-SCOPED, so a
 * consumer must serve this file from their own origin (copy it into their
 * public root — like a favicon) and register it with
 * `registerImportResolver()` from `tjs-lang/import-resolver`. Served from a
 * subdirectory, broadening scope needs the `Service-Worker-Allowed: /`
 * response header.
 *
 * Configuration arrives as a query string on the registered script URL
 * (see resolve.ts's config codec) — available before the first intercepted
 * fetch and durable across worker restarts.
 *
 * This worker contains ONLY the generic import resolver. tjs-lang's own
 * playground worker (demo/src/tfs-worker.ts) composes the same core and adds
 * the playground-specific /iframe/ protocol on top.
 */

import { parseConfig, resolverPathOf, staleResolverCaches } from './resolve'
import { handleResolverFetch } from './worker-core'

declare const self: any
declare const caches: any

const config = parseConfig(new URL(self.location.href).searchParams)

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event: any) => {
  event.waitUntil(
    (async () => {
      // Drop EARLIER VERSIONS of this resolver's own cache only, never the host site's caches.
      const keys = await caches.keys()
      await Promise.all(
        staleResolverCaches(keys, config.cacheName).map((k: string) =>
          caches.delete(k)
        )
      )
      await self.clients.claim()
    })()
  )
})

self.addEventListener('fetch', (event: any) => {
  // this origin's requests only (see resolverPathOf)
  const resolverPath = resolverPathOf(
    event.request.url,
    self.location.origin,
    config.prefix
  )
  if (!resolverPath) return
  event.respondWith(handleResolverFetch(resolverPath, config))
})
