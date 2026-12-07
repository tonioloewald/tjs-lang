/**
 * The local servers listen on this machine and answer only to it (0.14.4 security review L12).
 * `tjs-playground` and `bun run dev` listened on every interface, with
 * `Access-Control-Allow-Origin: *`.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  LOCAL_HOSTNAME,
  isLoopbackAddress,
  localRequestGate,
} from './local-server'

const req = (host: string) => new Request('http://x/', { headers: { host } })

describe('the local-server gate', () => {
  it('the default address is this machine only', () => {
    expect(isLoopbackAddress(LOCAL_HOSTNAME)).toBe(true)
    expect(isLoopbackAddress('0.0.0.0')).toBe(false)
  })

  it('a loopback server refuses a Host that is not this machine (DNS rebinding)', () => {
    const gate = localRequestGate(LOCAL_HOSTNAME, 8699)
    expect(gate(req('localhost:8699'))).toBeUndefined()
    expect(gate(req('127.0.0.1:8699'))).toBeUndefined()
    expect(gate(req('[::1]:8699'))?.status).toBeUndefined()
    expect(gate(req('evil.example:8699'))?.status).toBe(403)
    expect(gate(req('localhost:9999'))?.status).toBe(403)
  })

  it('a server the user put on the network is not gated', () => {
    expect(
      localRequestGate('0.0.0.0', 8699)(req('lan-box:8699'))
    ).toBeUndefined()
  })

  it('both servers listen on the gated address and send no CORS header for local files', () => {
    for (const f of ['../../bin/dev.ts', './playground.ts']) {
      const src = readFileSync(join(import.meta.dir, f), 'utf8')
      expect(src).toMatch(/hostname[:,]/)
      expect(src).toMatch(/localRequestGate\(/)
      expect(src).toMatch(/const refused = gate\(req\)/)
    }
    // the playground serves only local files: no CORS header at all
    expect(
      readFileSync(join(import.meta.dir, 'playground.ts'), 'utf8')
    ).not.toMatch(/Access-Control-Allow-Origin/)
  })
})

describe('the refusal says how to opt out (0.14.5 pre-release review, nit)', () => {
  it('names --host and TJS_DEV_HOST in its body', async () => {
    const { localRequestGate } = await import('./local-server')
    const gate = localRequestGate('127.0.0.1', 8699)
    const realWarn = console.warn
    console.warn = () => {}
    try {
      const refused = gate(
        new Request('http://evil.example:8699/', {
          headers: { host: 'evil.example:8699' },
        })
      )
      expect(refused?.status).toBe(403)
      const body = await refused!.text()
      expect(body).toMatch(/--host 0\.0\.0\.0.*TJS_DEV_HOST/)
      // the command it names is a real bin of this package
      const { bin } = JSON.parse(
        readFileSync(join(import.meta.dir, '..', '..', 'package.json'), 'utf8')
      )
      const named = /`([\w-]+) --host/.exec(body)?.[1]
      expect(Object.keys(bin)).toContain(named)
    } finally {
      console.warn = realWarn
    }
  })
})
