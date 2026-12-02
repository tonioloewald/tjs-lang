/**
 * One grammar for an example, wherever it is written (#4578, from tosijs-native).
 *
 * An example is written in two positions: a `Type`'s `example:` (or `= …`) and a function's
 * return example (`): …`, `):! …`, `):? …`). They had separate readers and disagreed. A Type
 * example could hold an object of functions (#3595) while the same object as a return example
 * gave "Could not parse return type", with no line, and degraded to `any`: the return reader
 * rewrote every `=` inside the object to `:`, the `=` of `=>` included. An object union
 * (`{ id: '' } | { error: '' }`) was refused there too, while a Type took it.
 *
 * The rows here hold the two positions to ONE grammar (src/lang/example-reader.ts): every
 * example in the corpus means the same type in both, and the Type's reading is recorded in the
 * result (`typeExamples`) so tools need not re-read the source.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'
import { readExample, readExampleAt } from './example-reader'
import { preprocess } from './parser'

/** Examples both positions must accept, and read the same way. */
const CORPUS: string[] = [
  `0`,
  `''`,
  `'a' | 'b'`,
  `{ a: 0 }`,
  `{ a: '' } | null`,
  `{ id: '' } | { error: '' }`,
  `[{ a: 0 }]`,
  `{ getItem: (key) => null, setItem: (key, value) => null }`,
  `{ f: x => 1 }`,
  `{ s: 'a => b: c', t: "x = y" }`,
]

const compile = (src: string) => tjs(src, { runTests: false })

describe('a Type example and a return example are one grammar (#4578)', () => {
  for (const example of CORPUS) {
    it(example, () => {
      const asType = compile(`Type T {\n  example: ${example}\n}`)
      const asReturn = compile(
        `export function f():! ${example} {\n  return null\n}`
      )
      expect(asReturn.warnings ?? []).toEqual([])
      const typeExample = (asType as any).typeExamples?.T
      expect(typeExample).toBeDefined()
      expect(asReturn.types.f.returns).toEqual(typeExample)
    })
  }
})

describe("tosijs-native's return example (#4578)", () => {
  const src = `export function memoryStorage():! { getItem: (key) => null, setItem: (key, value) => null } {
  return { getItem: (k) => null, setItem: (k, v) => null }
}`

  it('is read, with no warning', () => {
    const r = compile(src)
    expect(r.warnings ?? []).toEqual([])
    expect(r.types.memoryStorage.returns).toEqual({
      kind: 'object',
      shape: {
        getItem: {
          kind: 'function',
          params: [{ name: 'key', type: { kind: 'any' } }],
          returns: { kind: 'null' },
        },
        setItem: {
          kind: 'function',
          params: [
            { name: 'key', type: { kind: 'any' } },
            { name: 'value', type: { kind: 'any' } },
          ],
          returns: { kind: 'null' },
        },
      },
    })
  })

  it('an object union is read as a union, not truncated at its first member', () => {
    const r = compile(
      `export function f():! { id: '' } | { error: '' } {\n  return { id: 'x' }\n}`
    )
    expect(r.warnings ?? []).toEqual([])
    expect(r.types.f.returns?.kind).toBe('union')
  })

  it('a defaulted member of a return example is still a default', () => {
    // `key = value` in a return example (`:? { value: 0, error = '' }`) is the one TJS form
    // a return example has and a Type example does not. It went through the hand-rolled
    // `=`-to-`:` rewrite this replaces; the reader keeps it.
    const r = compile(
      `function f(n: 1):? { value: 0, error = '' } {\n  return { value: n }\n}\nconst probe = f`
    )
    expect(r.warnings ?? []).toEqual([])
    expect(r.types.f.returns).toEqual({
      kind: 'object',
      shape: { value: { kind: 'integer' }, error: { kind: 'string' } },
    })
  })
})

describe('a return example that cannot be read says where it is (#4578)', () => {
  const unread = (src: string) =>
    (compile(src) as any).diagnostics?.find(
      (d: any) => d.code === 'return-example-unparsed'
    )

  it('names the function and the line of the example', () => {
    const src = `const a = 1\n\nexport function bad():! { a: 1 +* 2 } {\n  return null\n}\n`
    const d = unread(src)
    expect(d?.message).toMatch(/'bad'/)
    expect(d?.line).toBe(3)
    expect((compile(src).warnings ?? []).join('\n')).toMatch(/^Line 3: 'bad'/m)
  })

  it('after a multi-line signature, the line the example is on', () => {
    const src = `function bad(\n  a: 0\n):! {\n  a: 1 +* 2\n} {\n  return null\n}\n`
    expect(unread(src)?.line).toBe(3)
  })
})

describe('a Generic example that cannot be read says where it is', () => {
  it('names the line of the example', () => {
    const src = `const a = 1\nGeneric Box<T> {\n  description: 'b'\n  example: { value: 1 +* 2 }\n}\n`
    expect(() => compile(src)).toThrow(/could not be read/)
    try {
      compile(src)
    } catch (e: any) {
      expect(String(e.message)).toMatch(/:4:\d+/)
    }
  })
})

describe('a Type example that cannot be read says where it is', () => {
  it('names the line of the example, not of the `Type` keyword', () => {
    const src = `const a = 1\nType T {\n  description: 'x'\n  example: { a: 1 +* 2 }\n}\n`
    expect(() => compile(src)).toThrow(/could not be read/)
    try {
      compile(src)
    } catch (e: any) {
      expect(String(e.message)).toMatch(/:4:\d+/)
    }
  })
})

describe('the parameter rewrite strips exactly the example the reader reads', () => {
  // `extractReturnTypeValue` (parser-params.ts) finds where a return example ends while the
  // parameters are rewritten, and strips it. It is not the example reader, deliberately: it
  // is shared with AJS, where it is linear and charged to the work budget, and the reader is
  // not. If the two disagreed on where an example ends, the rest of it would become the
  // function's body, or the body part of the example. So they are held to the same extents.
  const blank = (t: string) => t.replace(/[^\n]/g, ' ')
  for (const example of [
    ...CORPUS,
    `{ value: 0, error = '' }`,
    `{\n  call: (\n    m\n  ) => null\n} | null`,
  ])
    it(JSON.stringify(example), () => {
      const src = `function f():! ${example} {\n  return null\n}`
      const at = src.indexOf(':!') + 3
      const read = readExampleAt(src, at, { defaults: true, endAtArrow: true })
      expect(read?.value).toBe(example)
      const close = src.indexOf(')') + 1
      expect(preprocess(src).source).toBe(
        src.slice(0, close) +
          blank(src.slice(close, read!.end)) +
          src.slice(read!.end)
      )
    })
})

describe('the reader', () => {
  it('leaves an example with nothing to rewrite byte-identical', () => {
    for (const text of [
      `{ a: 0, b: [''], c: (x) => x }`,
      `'a' | 'b'`,
      `{ f: async (a, b = 1) => a }`,
    ])
      expect(readExample(text)?.js).toBe(text)
  })

  it('accepts `key = value` members only where a default is allowed', () => {
    expect(readExample(`{ a: 0, b = '' }`)).toBeNull()
    const ex = readExample(`{ a: 0, b = '' }`, { defaults: true })!
    expect(ex.js).toBe(`{ a: 0, b : '' }`)
    expect(ex.defaults).toEqual(['b'])
  })

  it('refuses what is not one expression', () => {
    for (const text of [`1 +* 2`, `a) + (b`, `(a: !!) => 0`, `{ a: 0 } {`, ``])
      expect(readExample(text)).toBeNull()
  })

  it('finds where an example ends, in a Type or before a function body', () => {
    const src = `x: { call: (m) => null } | null, y`
    expect(readExampleAt(src, 3)?.value).toBe(`{ call: (m) => null } | null`)
    const fn = `{ id: '' } | { error: '' } {\n  return 1\n}`
    expect(readExampleAt(fn, 0)?.value).toBe(`{ id: '' } | { error: '' }`)
  })
})
