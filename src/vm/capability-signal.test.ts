/**
 * Every capability call from a run is told how to stop: its last argument carries the call's
 * `signal` (0.14.5 pre-release review M-A).
 *
 * Abandoning a host call ends the run: one still running after its timeout, once told to stop,
 * halts it. That is only fair to a call that WAS told: the store and procedure calls were given no
 * signal, so a slow store ended runs that 0.14.4 let catch the timeout and retry. Parsed, so a new
 * capability call without the signal fails here by name.
 */
import { describe, it, expect } from 'bun:test'

import { FILES, capabilityCalls } from './capability-calls.probe'

const SYNC_DOM =
  'synchronous (the DOM and Web Storage APIs return before the call does), so never abandoned; and no entry imports atoms/browser.ts'
const ALLOWED: Record<string, string> = {
  'atoms/browser.ts › <module> › caps.querySelector': SYNC_DOM,
  'atoms/browser.ts › <module> › caps.getItem': SYNC_DOM,
  'atoms/browser.ts › <module> › caps.setItem': SYNC_DOM,
  'runtime.ts › transpileCode › ctx.capabilities.code.transpile':
    'synchronous: the host transpiles before the call returns, so it is never abandoned',
  'runtime.ts › runCode › ctx.capabilities.code.transpile':
    'synchronous: the host transpiles before the call returns, so it is never abandoned',
}

describe('every capability call passes its signal', () => {
  const calls = FILES.flatMap(capabilityCalls)

  it('the scan sees the calls (apparatus)', () => {
    expect(calls.length).toBeGreaterThan(15)
    expect(calls.map((c) => c.key)).toContain(
      'runtime.ts › storeGet › guestStoreOf(ctx).get'
    )
    // the battery atoms, where they live since 0.15, and their calls
    expect(FILES).toContain('../batteries/atoms.ts')
    for (const call of [
      '../batteries/atoms.ts › storeVectorize › vectorCap.embed',
      '../batteries/atoms.ts › storeCreateCollection › storeCap.createCollection',
      '../batteries/atoms.ts › storeVectorAdd › storeCap.vectorAdd',
      '../batteries/atoms.ts › storeSearch › storeCap.vectorSearch',
      '../batteries/atoms.ts › llmPredictBattery › llmCap.predict',
      '../batteries/atoms.ts › llmVision › llmCap.predict',
    ])
      expect(calls.map((c) => c.key)).toContain(call)
  })

  it('no capability call without the signal, unless listed with a reason', () => {
    expect(
      calls.filter((c) => !c.signalled && !(c.key in ALLOWED)).map((c) => c.key)
    ).toEqual([])
  })

  it('no stale entry', () => {
    const unsignalled = calls.filter((c) => !c.signalled).map((c) => c.key)
    expect(
      Object.keys(ALLOWED).filter((k) => !unsignalled.includes(k))
    ).toEqual([])
  })
})
