/**
 * Emitted `__tjs` metadata is read by whatever runtime is installed on the page, which may be
 * OLDER than the emitter (`wrap(fn, fn.__tjs)`, `checkType`). An older runtime's
 * `descriptorMatches` returns `false` for a descriptor kind it does not know, so a new kind in
 * emitted metadata makes it refuse every call. A new kind is an ABI change (see
 * src/lang/runtime-abi.ts); until one is made deliberately, emitted metadata uses only the kinds
 * the oldest supported runtime handles.
 *
 * KNOWN_TO_0_14_0 is read from `git show v0.14.0:src/lang/runtime.ts` (the `case` labels of
 * `descriptorMatches`), 2026-12-03. Found by the 0.14.1 pre-release review: #45 added
 * `declared-binding` without bumping the ABI.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'

const KNOWN_TO_0_14_0 = new Set([
  'any',
  'string',
  'number',
  'integer',
  'non-negative-integer',
  'bigint',
  'boolean',
  'null',
  'undefined',
  'function',
  'array',
  'object',
  'union',
  'literal-union',
  'declared',
  'declared-import',
])

/** Every `kind` in a function's emitted `NAME.__tjs = {…}` metadata. */
function emittedKinds(code: string): string[] {
  const kinds: string[] = []
  for (const m of code.matchAll(/\.__tjs = (\{[\s\S]*?\n\})/g)) {
    JSON.parse(m[1], (key, value) => {
      if (key === 'kind' && typeof value === 'string') kinds.push(value)
      return value
    })
  }
  return kinds
}

describe('emitted metadata uses only descriptor kinds a 0.14.0 runtime knows', () => {
  it('a parameter typed by a const Union (declared-binding, #45)', () => {
    const { code } = tjs(`const Shape = Union('kind', {
  circle: { kind: 'circle', r: 1.0 },
  rect: { kind: 'rect', w: 1.0, h: 1.0 },
})
export function area(s: Shape) { return s.kind }
`)
    const kinds = emittedKinds(code)
    expect(kinds.length).toBeGreaterThan(0)
    expect(kinds.filter((k) => !KNOWN_TO_0_14_0.has(k))).toEqual([])
    expect(kinds).toContain('declared-import')
  })

  it('a spread of ordinary signatures', () => {
    const { code } = tjs(`import { Within } from './w'
Type Point { example: { x: 0.0, y: 0.0 } }
export function f(a: 0, b: '', c: true, d: [0], e: { k: '' }, p: Point, w: Within, u: 0 | '') { return a }
export function g(n: +0, x: 1.5, m: null, z: undefined): '' { return '' }
`)
    expect(emittedKinds(code).filter((k) => !KNOWN_TO_0_14_0.has(k))).toEqual(
      []
    )
  })
})
