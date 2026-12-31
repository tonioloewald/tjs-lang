/**
 * An annotation that names a module-level constant is checked with it, however the constant is written
 * (#4124). `const T = lib.T` was, and `const { T } = lib` was not: one warning, and nothing checked. That
 * is what a live example on a page becomes, because a page turns an import into
 * `const { TEmail } = await import(…)`, so the guide's page on built-in types let a bad address through.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import * as types from '../types/Type'
import { tjs } from './index'
import { isMonadicError } from './runtime'

const AsyncFunction = (async () => {}).constructor as any
const run = (source: string, call: string) => {
  const { code, warnings } = tjs(source, { runTests: false })
  expect(warnings ?? []).toEqual([])
  return new AsyncFunction(`${code}\nreturn ${call}`)()
}

describe('a type that comes from', () => {
  beforeAll(() => {
    ;(globalThis as any).lib = types
  })
  afterAll(() => {
    delete (globalThis as any).lib
  })

  const invite = 'function invite(email: TEmail) { return email }'
  for (const [what, source] of [
    ['a member', `const TEmail = lib.TEmail\n${invite}`],
    ['an await', `const TEmail = await lib.TEmail\n${invite}`],
    ['a destructured object', `const { TEmail } = lib\n${invite}`],
    [
      'a destructured import, as a page has it',
      `const { TEmail, TUrl } = await lib\n${invite}`,
    ],
    [
      'one renamed, or with a default',
      `const { Type: _, TEmail: E, no: N = E } = lib\nfunction invite(email: E, other: N = 'a@b.c') { return email }`,
    ],
    ['one nested', `const { a: [{ TEmail }] } = { a: [lib] }\n${invite}`],
    ['one exported', `export const { TEmail } = lib\n${invite}`],
    ['one declared below', `${invite}\nconst { TEmail } = lib`],
  ])
    it(what, async () => {
      const source_ = source.replace('export ', '')
      expect(await run(source_, `invite('ada@example.com')`)).toBe(
        'ada@example.com'
      )
      expect(isMonadicError(await run(source_, `invite('ada')`))).toBe(true)
      // the module form parses too
      expect(() => tjs(source, { runTests: false })).not.toThrow()
    })

  it('and null as well, where the annotation says so', async () => {
    const source = `const { TEmail } = lib\nfunction invite(email: TEmail | null) { return email }`
    expect(await run(source, 'invite(null)')).toBe(null)
    expect(isMonadicError(await run(source, `invite('ada')`))).toBe(true)
  })

  it('a call before the declaration is not refused for it, nor does it throw', async () => {
    const source = `const early = invite('ada')\nconst { TEmail } = lib\n${invite}`
    expect(await run(source, 'early')).toBe('ada')
    expect(isMonadicError(await run(source, `invite('ada')`))).toBe(true)
  })

  it('a constant that is no type leaves the parameter as it was', async () => {
    const source = `const { Foo } = { ...{ Foo: { a: 1 } } }\nfunction f(x: Foo) { return x }`
    expect(await run(source, `f('x')`)).toBe('x')
  })

  it('and one with the name of a type does not replace it', async () => {
    const source = `const { number } = { number: 5 }\nfunction f(x: number) { return x }`
    expect(await run(source, 'f(2.5)')).toBe(2.5)
    expect(isMonadicError(await run(source, `f('x')`))).toBe(true)
  })
})

// 0.14.15 said so for every one of these; the first draft of #4124 took any destructured name for a type.
describe('a name the source shows is no type is still said to be unchecked', () => {
  const warned = (source: string) =>
    (tjs(source, { runTests: false }).warnings ?? []).some((w) =>
      /'by: size'.*unchecked/s.test(w)
    )
  const grow = 'function grow(by: size) { return by }'
  for (const source of [
    'const size = 10',
    'const { size } = { size: 10 }',
    'const { size, at } = { size: { w: 1 }, at: lib.TEmail }',
    'const { a: { size } } = { a: { size: 10 } }',
    'const { "s": size } = { s: () => 1 }',
    'const [, size] = [lib.TEmail, 10]',
    'const { size } = { other: 1 }',
  ])
    it(source, () => {
      expect(warned(`${source}\n${grow}`)).toBe(true)
    })
  for (const source of [
    'const { size } = { size: lib.TEmail }',
    'const { size } = { size: 10, ...lib }',
    'const { size } = { size: 10, [lib.k]: lib.T }',
    'const { size = lib.T } = { size: undefined }',
    'const { size } = { get size() { return lib.T } }',
    'const [size] = [...lib]',
    'const { ...size } = { a: 1 }',
    'const { size } = lib',
  ])
    it(`${source}, which may be one, isn't`, () => {
      expect(warned(`${source}\n${grow}`)).toBe(false)
    })
})
