/**
 * `divertStdoutToStderr` puts everything back (0.14.1 review M3).
 *
 * The behaviour, that the checked code's output reaches stderr and the records stay alone on
 * stdout, is pinned end to end in `check-json.test.ts`. This pins the other half, in-process:
 * after `restore()` the console and `process.stdout.write` are exactly what they were, own
 * property or inherited, so a caller of `check` is not left with a console that writes to
 * stderr.
 */
import { describe, it, expect } from 'bun:test'
import { divertStdoutToStderr } from './divert-output'

const snapshot = () => {
  const keys = Object.getOwnPropertyNames(console)
  return {
    console: Object.fromEntries(keys.map((k) => [k, (console as any)[k]])),
    write: process.stdout.write,
    ownWrite: Object.prototype.hasOwnProperty.call(process.stdout, 'write'),
  }
}

describe('divertStdoutToStderr', () => {
  it('replaces the stdout console methods and process.stdout.write while active', () => {
    const before = snapshot()
    const d = divertStdoutToStderr()
    try {
      expect(console.log).not.toBe(before.console.log)
      expect(console.table).not.toBe(before.console.table)
      expect(console.trace).not.toBe(before.console.trace)
      expect(process.stdout.write).not.toBe(before.write)
      // stderr's own methods are untouched
      expect(console.error).toBe(before.console.error)
      expect(console.warn).toBe(before.console.warn)
    } finally {
      d.restore()
    }
  })

  it('restore() puts every property back as it was', () => {
    const before = snapshot()
    const d = divertStdoutToStderr()
    d.restore()
    expect(snapshot()).toEqual(before)
    // and a second restore is harmless
    d.restore()
    expect(snapshot()).toEqual(before)
  })
})
