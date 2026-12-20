/**
 * `admitFetchUrl(url, ctx, op)`: the form an ATOM calls (0.15).
 *
 * An atom that forwards a URL an agent chose (a fetch of its own, an image for a model server)
 * needs three things the run holds: the host's allowlist, the host's private-network opt-in,
 * and a meter, because each parse of the agent's string is work the run has to pay for. The
 * battery atoms got them through two VM internals. The public function now takes the run
 * context and does all three, so a host's atom is held to the rule the VM's own `httpFetch` is.
 *
 * Rows run a host atom through `transpile()` output: the atom is the caller this form is for.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'
import {
  admitFetchUrl,
  defineAtom,
  urlParseSteps,
  URL_MAX,
  type RuntimeContext,
} from './runtime'
import { FUEL_PER_METER_STEP } from './string-methods'
import { s } from './schema-kit'

/** A host atom that admits a URL the way a host's own fetch atom would, and returns the verdict. */
const admit = defineAtom(
  'admit',
  s.object({ url: s.string, relative: s.boolean.optional }),
  s.any,
  async ({ url, relative }: any, ctx: RuntimeContext) => {
    try {
      return {
        url: relative
          ? admitFetchUrl(url, ctx, 'admit', false)
          : admitFetchUrl(url, ctx, 'admit'),
      }
    } catch (e: any) {
      return { refused: String(e.message) }
    }
  },
  { cost: 1, effects: 'io' }
)

/** Both forms on one URL, inside one atom call: the context's, and the policy's with the same policy. */
const both = defineAtom(
  'both',
  s.object({ url: s.string, required: s.boolean }),
  s.any,
  async ({ url, required }: any, ctx: RuntimeContext) => {
    const verdict = (f: () => string) => {
      try {
        return { url: f() }
      } catch (e: any) {
        return { refused: String(e.message) }
      }
    }
    return {
      context: verdict(() => admitFetchUrl(url, ctx, 'both', required)),
      policy: verdict(() =>
        admitFetchUrl(
          url,
          ctx.context?.allowedFetchDomains,
          required,
          ctx.context?.allowPrivateNetwork === true
        )
      ),
    }
  },
  { cost: 1, effects: 'io' }
)

const AGENT = transpile(`function f({ url = '', relative = false }) {
  const r = admit({ url, relative })
  return { r }
}`).ast
const BOTH = transpile(`function f({ url = '', required = true }) {
  const r = both({ url, required })
  return { r }
}`).ast

const run = async (
  url: string,
  context?: Record<string, unknown>,
  relative = false
) => {
  const r = await new AgentVM({ admit }).run(
    AGENT,
    { url, relative },
    { fuel: 1e6, context }
  )
  return {
    ...(r.result as any)?.r,
    error: r.error?.message,
    fuel: r.fuelUsed,
  } as { url?: string; refused?: string; error?: string; fuel: number }
}

describe('admitFetchUrl(url, ctx, op): the policy is the run’s', () => {
  it('with no allowlist nothing is admitted', async () => {
    const r = await run('https://api.example.com/x')
    expect(r.refused).toMatch(/no allowedFetchDomains configured/)
  })

  it('the allowlist is read from the run context, and the ADMITTED url comes back', async () => {
    const context = { allowedFetchDomains: ['api.example.com'] }
    expect((await run('https://API.example.com:443/a/../x', context)).url).toBe(
      'https://api.example.com/x'
    )
    expect((await run('https://other.example.com/x', context)).refused).toMatch(
      /domain not in allowlist/
    )
    // one string is checked and that string is sent: a WHATWG parse reads this as a.test
    expect(
      (
        await run('http://a.test\\@169.254.169.254/', {
          allowedFetchDomains: ['a.test'],
        })
      ).url
    ).toBe('http://a.test/@169.254.169.254/')
  })

  it('the private network needs the context’s own opt-in, a literal true', async () => {
    const list = { allowedFetchDomains: ['127.0.0.1:8080'] }
    expect((await run('http://127.0.0.1:8080/x', list)).refused).toMatch(
      /allowPrivateNetwork/
    )
    expect(
      (
        await run('http://127.0.0.1:8080/x', {
          ...list,
          allowPrivateNetwork: 1,
        })
      ).refused
    ).toMatch(/allowPrivateNetwork/)
    expect(
      (
        await run('http://127.0.0.1:8080/x', {
          ...list,
          allowPrivateNetwork: true,
        })
      ).url
    ).toBe('http://127.0.0.1:8080/x')
  })

  it('a malformed allowlist is an error, never a policy read one character at a time', async () => {
    const r = await run('https://a/x', { allowedFetchDomains: 'a' })
    expect(r.refused).toBe('allowedFetchDomains must be an array of strings')
  })

  it(`a URL past ${URL_MAX} characters is refused before any parser`, async () => {
    const context = { allowedFetchDomains: ['example.com'] }
    const at = 'https://example.com/' + 'p'.repeat(URL_MAX - 20)
    expect((await run(at, context)).url).toBe(at)
    expect((await run(at + 'p', context)).refused).toMatch(
      new RegExp(`at most ${URL_MAX} characters`)
    )
  })

  it('destinationRequired: false admits a plain relative path, and only without an allowlist', async () => {
    expect((await run('/api/x', undefined, true)).url).toBe('/api/x')
    expect((await run('//evil.test/x', undefined, true)).refused).toMatch(
      /not a plain relative path/
    )
    expect(
      (await run('/api/x', { allowedFetchDomains: ['a.test'] }, true)).refused
    ).toMatch(/an allowlist needs one to check/)
    // and the default requires a destination
    expect((await run('/api/x')).refused).toMatch(/Invalid URL/)
  })

  it('the name of the atom is required: a context with no op is a mistake, not a policy', () => {
    const ctx = { context: {} } as unknown as RuntimeContext
    expect(() => (admitFetchUrl as any)('https://a/x', ctx)).toThrow(
      /op is the name of the atom/
    )
    expect(() => (admitFetchUrl as any)('https://a/x', ctx, true)).toThrow(
      /op is the name of the atom/
    )
  })
})

describe('admitFetchUrl(url, ctx, op): each parse is charged to the run', () => {
  const context = { allowedFetchDomains: ['example.com'] }
  const urlOf = (n: number) => 'https://example.com/' + 'p'.repeat(n - 20)

  it('an absolute URL pays one parse, the square of its length', async () => {
    const [short, long] = [
      await run(urlOf(100), context),
      await run(urlOf(URL_MAX), context),
    ]
    expect([short.url?.length, long.url?.length]).toEqual([100, URL_MAX])
    const paid = long.fuel - short.fuel
    const owed =
      (urlParseSteps(URL_MAX) - urlParseSteps(100)) * FUEL_PER_METER_STEP
    // the difference between the two runs is the parse, and the argument's own bytes
    expect(paid).toBeGreaterThanOrEqual(owed)
    expect(paid).toBeLessThan(owed * 1.5 + 5)
    expect(owed).toBeGreaterThan(15) // a charge worth the name: about 21 fuel at the limit
  })

  it('a URL that is not absolute pays three parses', async () => {
    const path = (n: number) => '/' + 'p'.repeat(n - 1)
    const [short, long] = [
      await run(path(100), undefined, true),
      await run(path(URL_MAX), undefined, true),
    ]
    expect([short.url?.length, long.url?.length]).toEqual([100, URL_MAX])
    const owed =
      3 * (urlParseSteps(URL_MAX) - urlParseSteps(100)) * FUEL_PER_METER_STEP
    expect(long.fuel - short.fuel).toBeGreaterThanOrEqual(owed)
  })

  it('a run that cannot pay for the parse runs out of fuel before the parser is called', async () => {
    const Real = globalThis.URL
    let parsed = 0
    globalThis.URL = new Proxy(Real, {
      construct(target, args) {
        if (String(args[0]).length >= URL_MAX) parsed++
        return new (target as any)(...args)
      },
    })
    try {
      const r = await new AgentVM({ admit }).run(
        AGENT,
        { url: urlOf(URL_MAX), relative: false },
        { fuel: 10, context }
      )
      // the atom caught the meter's error like any other and reported it; the parser never ran
      expect(JSON.stringify([r.result, r.error?.message])).toMatch(
        /Out of Fuel/
      )
      expect(parsed).toBe(0)
    } finally {
      globalThis.URL = Real
    }
  })
})

describe('the two forms give one answer', () => {
  const URLS = [
    'https://api.example.com/x',
    'https://API.example.com:443/a/../x?q=1#f',
    'http://api.example.com/x',
    'https://other.example.com/x',
    'https://sub.api.example.com/x',
    'http://127.0.0.1:8080/x',
    'http://localhost/x',
    'http://169.254.169.254/latest',
    'http://[::1]/x',
    'http://a.test\\@169.254.169.254/',
    'file:///etc/passwd',
    'data:text/plain,hi',
    'javascript:alert(1)',
    '/api/x',
    'api/x',
    '//evil.test/x',
    '/\\evil.test/x',
    '',
    'https://',
    'https://example.com/' + 'p'.repeat(URL_MAX),
  ]
  const CONTEXTS: Array<Record<string, unknown> | undefined> = [
    undefined,
    {},
    { allowedFetchDomains: [] },
    { allowedFetchDomains: ['api.example.com'] },
    { allowedFetchDomains: ['*.example.com'] },
    { allowedFetchDomains: ['127.0.0.1:8080', 'localhost'] },
    {
      allowedFetchDomains: ['127.0.0.1:8080', 'localhost'],
      allowPrivateNetwork: true,
    },
    { allowPrivateNetwork: true },
  ]

  it(`${URLS.length} URLs under ${CONTEXTS.length} policies, a destination required or not`, async () => {
    let admitted = 0
    let refused = 0
    for (const context of CONTEXTS)
      for (const required of [true, false])
        for (const url of URLS) {
          const r = await new AgentVM({ both }).run(
            BOTH,
            { url, required },
            { fuel: 1e6, context }
          )
          expect(r.error?.message).toBeUndefined()
          const { context: byContext, policy } = (r.result as any).r
          expect([url, required, context, byContext]).toEqual([
            url,
            required,
            context,
            policy,
          ])
          if (policy.url !== undefined) admitted++
          else refused++
        }
    // both verdicts occur, or the comparison proves little
    expect(admitted).toBeGreaterThan(20)
    expect(refused).toBeGreaterThan(100)
  })
})
