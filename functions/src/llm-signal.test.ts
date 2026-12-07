/**
 * The hosted LLM capability hands the VM's signal to fetch (tjs-lang 0.14.5). The VM aborts a
 * call that times out, and a call still running after that ends the run, so a capability that
 * ignores the signal turns every slow provider into a failed run. Imports the .tjs SOURCE.
 */
import { describe, it, expect, afterEach } from 'bun:test'
import { createLlmCapability } from './llm.tjs'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

describe('createLlmCapability', () => {
  it("passes the call's signal to fetch", async () => {
    let seen: AbortSignal | undefined
    globalThis.fetch = (async (_u: string, init: any) => {
      seen = init.signal
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' } }] })
      )
    }) as any
    const controller = new AbortController()
    const llm = createLlmCapability({ openai: 'test-key' })
    expect(await llm.predict('hi', {}, { signal: controller.signal })).toBe(
      'ok'
    )
    expect(seen).toBe(controller.signal)
  })
  it('works without one (an older VM passes none)', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' } }] })
      )) as any
    expect(
      await createLlmCapability({ openai: 'test-key' }).predict('hi')
    ).toBe('ok')
  })
})

describe('the model option is a short string or ignored (0.14.5 re-review 2, X1)', () => {
  // agent code chose `options.model`, and it went into a URL (Gemini) and a body
  for (const [provider, keys] of [
    ['openai', { openai: 'k' }],
    ['gemini', { gemini: 'k' }],
  ] as const)
    it(`${provider}: a non-string model is ignored, never serialized`, async () => {
      let url = ''
      let body = ''
      globalThis.fetch = (async (u: string, init: any) => {
        url = u
        body = init.body
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'ok' } }],
            candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          })
        )
      }) as any
      const d: any = ['x', 'y']
      await createLlmCapability(keys as any).predict('hi', { model: d })
      expect(url + body).not.toContain('x,y')
      expect(url.length + body.length).toBeLessThan(2000)
    })
})
