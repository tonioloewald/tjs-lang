/**
 * `TjsCompat` gives a `.tjs` file JavaScript's rules, and its parameters are still checked, as TJS-SYNTAX.md
 * says (#3824: the page once said the opposite). With `safety none` as well, nothing is.
 */
import { describe, expect, it } from 'bun:test'
import { tjs } from './index'
import { isMonadicError } from './runtime'

const F = 'function f(n: 1) { return n == "1" }'
const load = (source: string) =>
  new Function(`${tjs(source, { filename: 'f.tjs' }).code}\nreturn f`)()

describe('TjsCompat', () => {
  it('has JavaScript’s ==, and checks parameters', () => {
    const f = load(`TjsCompat\n${F}`)
    expect(f(1)).toBe(true)
    expect(isMonadicError(f('x'))).toBe(true)
  })

  for (const top of ['TjsCompat\nsafety none', 'safety none\nTjsCompat'])
    it(`and with safety none checks nothing: ${top.replace(
      '\n',
      ', '
    )}`, () => {
      const f = load(`${top}\n${F}`)
      expect(f('1')).toBe(true)
      expect(f('x')).toBe(false)
    })

  it('safety counts after TjsStrict too, and a second one is still an error', () => {
    expect(load(`TjsStrict\nsafety none\n${F}`)('x')).toBe(false)
    expect(isMonadicError(load(`TjsStrict\n${F}`)('x'))).toBe(true)
    expect(() => load(`safety none\nTjsCompat\nsafety all\n${F}`)).toThrow()
  })

  it('and lines stay where they were', () => {
    const error = load(`TjsCompat\nsafety inputs\n\n${F}`)('x')
    expect(error.path).toBe('f.tjs:4:f.n')
  })

  it('without it, == never converts', () => {
    expect(load(F)(1)).toBe(false)
  })
})
