/**
 * `T | null | undefined` in TypeScript keeps both when it is converted (#3842). With one type beside them it
 * lost `undefined`, so a converted function in `TjsStrict` refused a value that its TypeScript allows.
 */
import { describe, expect, it } from 'bun:test'
import { fromTS } from './emitters/from-ts'
import { tjs } from './index'
import { createRuntime, isMonadicError } from './runtime'

/** The converted function, checking what it is given. */
function converted(source: string, name: string): (x?: any) => any {
  const { code } = tjs(
    fromTS(`/* @tjs TjsStrict */\n${source}`, { emitTJS: true }).code
  )
  const before = (globalThis as any).__tjs
  ;(globalThis as any).__tjs = createRuntime()
  try {
    return new Function(`${code.replace(/^export /gm, '')}\nreturn ${name}`)()
  } finally {
    ;(globalThis as any).__tjs = before
  }
}

const VALUES: Record<string, any> = {
  text: 'a',
  number: 1,
  null: null,
  undefined: undefined,
}
/** The type, and what TypeScript lets through. */
const ROWS: Array<[string, string[]]> = [
  ['string | null | undefined', ['text', 'null', 'undefined']],
  ['undefined | string | null', ['text', 'null', 'undefined']],
  ['string | null', ['text', 'null']],
  ['string | undefined', ['text', 'undefined']],
  [
    'string | number | null | undefined',
    ['text', 'number', 'null', 'undefined'],
  ],
]
const WHERE: Record<
  string,
  [(type: string) => string, (value: unknown) => unknown]
> = {
  'a parameter': [
    (type) => `export function f(x: ${type}): number { return 1 }`,
    (value) => value,
  ],
  'a field': [
    (type) => `export function f(x: { y: ${type} }): number { return 1 }`,
    (y) => ({ y }),
  ],
  'a list': [
    (type) => `export function f(x: (${type})[]): number { return 1 }`,
    (value) => [value],
  ],
}

for (const [where, [source, given]] of Object.entries(WHERE))
  describe(where, () => {
    for (const [type, allowed] of ROWS)
      it(type, () => {
        const f = converted(source(type), 'f')
        const taken = Object.keys(VALUES).filter(
          (name) => !isMonadicError(f(given(VALUES[name])))
        )
        expect(taken).toEqual(
          Object.keys(VALUES).filter((n) => allowed.includes(n))
        )
      })
  })
