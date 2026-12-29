/**
 * WHERE A FUNCTION'S METADATA IS WRITTEN: `name.__tjs = { … }`, after the statement that binds the
 * name, on the name the module sees, and closed off from what follows.
 *
 * `const f = function g(a: 0) {}` wrote `g.__tjs`, and `g` is in scope only inside the function: the
 * module passed `tjs check` and threw when it loaded (#5557, #4638). A statement after it that begins
 * with `(` was read as a call of the metadata (#4711). Every row here is loaded, not only parsed.
 */
import { describe, expect, it } from 'bun:test'
import { tjs } from './index'

/** The value of an expression after the program, run as the module's own text. */
const run = (source: string, value: string, options = {}) => {
  const { code } = tjs(source, { runTests: false, ...options })
  return new Function(`${code.replace(/^export /gm, '')}\nreturn (${value})`)()
}

describe('a function expression with a name of its own', () => {
  for (const [kind, source] of [
    ['const', 'const f = function g(a: 0): 0 { return a }'],
    ['let', 'let f = function g(a: 0): 0 { return a }'],
    ['exported', 'export const f = function g(a: 0): 0 { return a }'],
    ['a return check', 'const f = function g(a: 0):? 0 { return a }'],
    ['beside another', 'const a = 1, f = function g(a: 0): 0 { return a }'],
  ])
    it(`${kind}: loads, checks, and has its metadata`, () => {
      expect(run(source, '[f(3), f("x").expected]')).toEqual([3, 'integer'])
      expect(run(source, 'f.__tjs.params.a.type.kind')).toBe('integer')
      expect(run(source, 'typeof g')).toBe('undefined')
    })
  it('and can still call itself by it', () => {
    const source =
      'const f = function g(n: 3): 6 { return n > 1 ? n * g(n - 1) : 1 }'
    expect(run(source, 'f(5)')).toBe(120)
  })
})

describe('a statement that begins as the end of another would', () => {
  const after = {
    'an arrow, its semicolon on the next line':
      'const f = (x: 0) => x\n;(log.push)(1)',
    'an arrow, its semicolon on its own':
      'const f = (x: 0) => x\n;\n(log.push)(1)',
    'a declaration': 'function f(x: 0) { return x }\n;(log.push)(1)',
    'an array': 'const f = (x: 0) => x\n;[1].forEach((n) => log.push(n))',
    'a comment between':
      'const f = (x: 0) => x\n; /* why (not) */ // so\n[1].forEach((n) => log.push(n))',
    'a return check':
      'const f = (x: 0):? 0 => x\n;[1].forEach((n) => log.push(n))',
  }
  for (const [name, source] of Object.entries(after))
    it(name, () => {
      const bound = source.replace('(log.push)(1)', '(() => log.push(1))()')
      expect(
        run(`const log = []\n${bound}`, '[log, f(2), typeof f.__tjs]')
      ).toEqual([[1], 2, 'object'])
    })
  it('and in JavaScript, where nothing need come between', () => {
    expect(
      run(
        'const log = []\nfunction f(x) { return x }\n(() => log.push(1))()',
        '[log, f(2)]',
        { dialect: 'js' }
      )
    ).toEqual([[1], 2])
  })
})
