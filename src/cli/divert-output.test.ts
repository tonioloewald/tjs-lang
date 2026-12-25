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
import { divertStdoutToStderr, writeAll } from './divert-output'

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

describe('writeAll: everything is out before it returns (board #5945)', () => {
  const error = (code: string) => Object.assign(new Error(code), { code })
  /** A pipe that takes `room` bytes at a time and is full (`EAGAIN`) until it is waited for. */
  const slowPipe = (room: number) => {
    let free = room
    const taken: number[] = []
    let waits = 0
    return {
      write: (bytes: Uint8Array) => {
        if (free === 0) throw error('EAGAIN')
        const n = Math.min(free, bytes.length)
        taken.push(...bytes.subarray(0, n))
        free -= n
        return n
      },
      wait: () => {
        waits++
        free = room
      },
      text: () => Buffer.from(taken).toString(),
      waits: () => waits,
    }
  }

  it('through a pipe that takes a little at a time and is often full', () => {
    // characters of two and four bytes, so that a write ends inside one
    const text = 'réc😀rd\n'.repeat(500)
    const pipe = slowPipe(7)
    writeAll(text, pipe.write, pipe.wait)
    expect(pipe.text()).toBe(text)
    expect(pipe.waits()).toBeGreaterThan(100) // apparatus: the pipe was full
  })

  it('a reader that went away ends it, and any other failure is thrown', () => {
    let calls = 0
    const gone = () => {
      calls++
      throw error('EPIPE')
    }
    expect(() => writeAll('x', gone, () => {})).not.toThrow()
    expect(calls).toBe(1)
    expect(() =>
      writeAll(
        'x',
        () => {
          throw error('EIO')
        },
        () => {}
      )
    ).toThrow('EIO')
  })

  it('nothing to write is not written', () => {
    writeAll('', () => {
      throw new Error('called')
    })
  })
})
