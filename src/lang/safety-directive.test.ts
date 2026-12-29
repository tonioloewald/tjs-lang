/**
 * What each `safety` directive checks, by calling the function. `safety all` was read and did nothing: a wrong
 * result came back from it as from any other, and `guides/tjs.md` said it validated results (#3833).
 */
import { describe, expect, it } from 'bun:test'
import { tjs } from './index'
import { isMonadicError } from './runtime'

const run = (source: string, call: string) =>
  new Function(`${tjs(source, { runTests: false }).code}\nreturn ${call}`)()

/** Whether a wrong argument, and a wrong result, come back as an error. */
const checks = (directive: string, open: string, close = '') => {
  const source = `${directive}\n${open} { return a }${close}`
  return [`f('x')`, `f(1)`].map((call) => isMonadicError(run(source, call)))
}

describe('the safety directive', () => {
  for (const [directive, result] of [
    ['', false],
    ['safety inputs', false],
    ['safety all', true],
  ] as const) {
    it(`${directive || 'none written'}: ${
      result ? 'arguments and results' : 'arguments'
    }`, () => {
      expect(checks(directive, `function f(a: 1): ''`)).toEqual([true, result])
      // what a return's own marker says still holds
      expect(checks(directive, `function f(a: 1):? ''`)).toEqual([true, true])
      expect(checks(directive, `function f(a: 1):! ''`)).toEqual([true, false])
      // with no example there is nothing to check a result by
      expect(checks(directive, `function f(a: 1)`)).toEqual([true, false])
      expect(checks(directive, `function f(! a: 1): ''`)).toEqual([
        false,
        false,
      ])
    })
  }

  it('safety none: nothing', () => {
    for (const mark of [':', ':?', ':!'])
      expect(checks('safety none', `function f(a: 1)${mark} ''`)).toEqual([
        false,
        false,
      ])
  })

  it('safety all: a right result is itself, and an async one is awaited', async () => {
    const source = `safety all
function same(a: { n: 1 }): { n: 2 } { return a }
async function later(a: 1): '' { return a }`
    const given = { n: 5 }
    expect(run(source, 'same')(given)).toBe(given)
    expect(isMonadicError(await run(source, 'later')(1))).toBe(true)
  })
})
