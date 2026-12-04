/**
 * `known-globals.ts` is what `scripts/build-globals.ts` renders from the installed type
 * declarations (#4735). Red means a package upgrade added or removed a global: run
 * `bun run build:globals` and review the diff. Never edit the generated file.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { collect, render, globalsOf } from '../../scripts/build-globals'
import { isKnownGlobal, KNOWN_GLOBAL_COUNT } from './known-globals'

describe('known-globals.ts', () => {
  it('is what build:globals renders from what is installed', () => {
    const committed = readFileSync(
      join(import.meta.dir, 'known-globals.ts'),
      'utf8'
    )
    expect(committed).toBe(render(collect()))
  })

  it('holds every target and leaves out what is not a value', () => {
    // One per source, and the hand-added two.
    for (const n of [
      'document',
      'Intl',
      'WebAssembly',
      'process',
      'Bun',
      'undefined',
      'globalThis',
    ])
      expect(isKnownGlobal(n)).toBe(true)
    // A type-only namespace, a test runner's globals, an interface.
    for (const n of [
      'NodeJS',
      'expect',
      'describe',
      'test',
      'it',
      'EventListenerObject',
    ])
      expect(isKnownGlobal(n)).toBe(false)
    expect(KNOWN_GLOBAL_COUNT).toBeGreaterThan(900)
  })

  it('the reader: values count, types do not, a module counts only in declare global', () => {
    const script = `declare var a: number\ndeclare function b(): void\ndeclare class C {}\ninterface D {}\ntype E = 1\ndeclare namespace F { var x: 1 }\ndeclare namespace G { interface Y {} }\ndeclare namespace H { class Z {} }`
    expect(globalsOf('s.d.ts', script).sort()).toEqual(['C', 'F', 'a', 'b'])
    const mod = `import x from 'y'\ndeclare var notGlobal: 1\ndeclare global { var yes: 1; export import Alias = x }\ndeclare module 'm' { var inModule: 1; global { var fromModule: 1 } }`
    expect(globalsOf('m.d.ts', mod).sort()).toEqual([
      'Alias',
      'fromModule',
      'yes',
    ])
  })
})
