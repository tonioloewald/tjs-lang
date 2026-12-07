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
