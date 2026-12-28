/**
 * A kernel gives what the same text gives as JavaScript (#6033, from tosijs-wasm, whose compiler began
 * as this one: `xs[i] /= 2` added, `Math.min(a, b, c)` ignored `a`, and four more).
 *
 * Every kernel here is compiled to WebAssembly, run, and run again as a plain JavaScript function on
 * the same arguments: the result and every array must be the same to the last bit. The rows are the
 * cases reported; then 300 kernels are generated. What the docs say is WebAssembly's own and not
 * JavaScript's is left out: sums of `i32`s past 32 bits, and two `f32`s combined, which stay `f32`.
 */
import { describe, expect, it } from 'bun:test'
import { tjs } from './index'

const g = globalThis as any

type Fn = (...args: any[]) => any
/** A kernel's parameters, its body, and each list of arguments it is called with. */
type Row = [params: string, body: string, ...calls: any[][]]

const returns = (body: string) => /\breturn\b/.test(body)

/**
 * The kernels, compiled into ONE module and instantiated. Every body must really be WebAssembly.
 * One module has one memory, which takes 150 ms to set up on GitHub's runner: a module each took
 * a minute there, and passed the time limit.
 */
async function kernels(rows: Row[]): Promise<Fn[]> {
  const r = tjs(
    rows
      .map(
        ([params, body], n) =>
          `wasm function f${n}(${params})${
            returns(body) ? ': f64' : ''
          } { ${body} }`
      )
      .join('\n'),
    { runTests: false }
  )
  expect(r.wasmCompiled?.map((b) => b.success)).toEqual(rows.map(() => true))
  const names = rows.map((_, n) => `f${n}`).join(', ')
  const fns = new Function(`${r.code}\nreturn [${names}]`)()
  await g.__tjs_wasm_ready?.()
  return fns
}
const asJavaScript = (params: string, body: string) =>
  new Function(
    ...params.split(',').map((p) => p.split(':')[0].trim()),
    body
  ) as Fn

/** Its arrays as lists of numbers. */
const plain = (args: any[]) =>
  args.map((a) => (ArrayBuffer.isView(a) ? Array.from(a as any) : a))

async function same(...rows: Row[]) {
  const compiled = await kernels(rows)
  rows.forEach(([params, body, ...calls], n) => {
    const js = asJavaScript(params, body)
    for (const args of calls) {
      const [mine, theirs] = [structuredClone(args), structuredClone(args)]
      const got = compiled[n](...mine)
      const want = js(...theirs)
      // as numbers: a NaN has many bit patterns, and a typed array is compared by its bits
      expect(
        { result: returns(body) ? got : undefined, args: plain(mine) },
        `${body} (${args.join('; ')})`
      ).toEqual({ result: want, args: plain(theirs) })
    }
  })
}
const refusal = (params: string, body: string, more = '') => {
  try {
    tjs(`${more}wasm function f(${params}): f64 { ${body} }`, {
      runTests: false,
    })
  } catch (e) {
    return (e as Error).message
  }
  return 'compiled'
}

const F64 = (...xs: number[]) => new Float64Array(xs)
const F32 = (...xs: number[]) => new Float32Array(xs)
const I32 = (...xs: number[]) => new Int32Array(xs)
const U8 = (...xs: number[]) => new Uint8Array(xs)

describe('storing in an array', () => {
  it('+=, -=, *= and /=, for every kind of array and of number', async () => {
    const rows: Row[] = []
    for (const op of ['+=', '-=', '*=', '/='])
      for (const value of ['2', '0.5', '1.1', 'k', 'a', 'fs[1]']) {
        const params = 'xs: ARRAY, fs: Float32Array, a: f64'
        const body = `let k = 3
  for (let i = 0; i < 3; i++) { xs[i] ${op} ${value} }`
        for (const [kind, xs] of [
          ['Float64Array', F64(8, -6.25, 1e9)],
          ['Float32Array', F32(8, -6.25, 123.456)],
          ['Int32Array', I32(8, -7, 1000)],
          ['Uint8Array', U8(8, 7, 200)],
        ] as const) {
          // a fraction below zero traps here and wraps in JavaScript, so the bytes stay above it
          rows.push([
            params.replace('ARRAY', kind),
            body,
            [xs, F32(9, 1.5), 7.7],
          ])
        }
      }
    await same(...rows)
  })

  it('%= and the bitwise ones on whole numbers', async () => {
    const ops = ['%=', '|=', '&=', '^=', '<<=', '>>=', '>>>=']
    await same(
      ...ops.map(
        (op): Row => [
          'xs: Int32Array',
          `for (let i = 0; i < 3; i++) { xs[i] ${op} 3 }`,
          [I32(8, 7, 1000)],
        ]
      )
    )
  })

  it('the place is worked out before the value, once', () =>
    same(
      ['xs: Float64Array', 'let i = 0; xs[i] = (i = 1)', [F64(9, 9)]],
      [
        'xs: Float64Array',
        'let i = 0; xs[i++] = 5.0; xs[i++] *= 3; xs[i] = i',
        [F64(9, 9, 9)],
      ],
      [
        'xs: Float64Array, n: f64',
        'let i = 0; xs[(i = i + 1)] += (i = i + 1); return i + n',
        [F64(1, 2, 3), 0.5],
      ]
    ))

  it('and is worth the value given, not the one that fits', () =>
    same(
      [
        'fs: Float32Array',
        'let y = 0.0; y = (fs[0] = 1.1); return y',
        [F32(0)],
      ],
      ['xs: Int32Array', 'let y = 0.0; y = (xs[0] = 2.5); return y', [I32(0)]],
      ['fs: Float32Array', 'let y = (fs[0] *= 1.1); return y', [F32(3)]]
    ))
})

describe('Math.min and Math.max', () => {
  it('of any number of numbers', async () => {
    const calls = [
      [1, 2, 3],
      [3, 2, 1],
      [2, 1, 3],
      [NaN, 1, 2],
      [1, NaN, 2],
      [-0, 0, 5],
      [Infinity, -Infinity, 0],
    ]
    const lists = ['', 'a', 'a, b', 'a, b, c', 'a, b, c, 2', 'c, 1, b, a']
    await same(
      ...['min', 'max'].flatMap((m) =>
        lists.map(
          (args): Row => [
            'a: f64, b: f64, c: f64',
            `return Math.${m}(${args})`,
            ...calls,
          ]
        )
      )
    )
  })

  it('the others take one, and say so', () => {
    expect(refusal('a: f64, b: f64', 'return Math.sqrt(a, b)')).toContain(
      'Math.sqrt takes one number, and is given 2'
    )
    expect(refusal('a: f64', 'return Math.abs()')).toContain('is given 0')
  })
})

describe('a variable with no value', () => {
  it('is NaN to arithmetic, each time it is declared', () =>
    same(
      ['a: f64', 'let x; return x + a', [1]],
      [
        'xs: Float64Array',
        'for (let i = 0; i < 3; i++) { let x; if (i < 1) { x = 5.0 } xs[i] = x }',
        [F64(1, 1, 1)],
      ]
    ))
})

describe('an array is not a number', () => {
  it('refused in a sum, a comparison and a return, naming it', () => {
    for (const body of [
      'return xs + 1.0',
      'let k = 0.0; if (xs > 0) { k = 1.0 } return k',
      'return xs',
      'let a = xs; return 1.0',
    ])
      expect(refusal('xs: Float64Array', body)).toContain(
        "'xs' is an array, not a number"
      )
  })

  it('another kernel is given the kind of array it takes', async () => {
    const first =
      'wasm function first(ys: Float64Array): f64 { return ys[0] }\n'
    expect(refusal('xs: Float32Array', 'return first(xs)', first)).toContain(
      "wasm function first takes a Float64Array for 'ys', and is given a Float32Array"
    )
    expect(refusal('a: f64', 'return first(a)', first)).toContain(
      'is given a number'
    )
    expect(refusal('xs: Float64Array', 'return first(xs)', first)).toBe(
      'compiled'
    )
  })

  it('and a Float32Array from JavaScript is converted for one that takes a Float64Array', async () => {
    const [f] = await kernels([
      ['xs: Float64Array', 'return xs[0] + xs[1] * 10'],
    ])
    expect(f(F32(5, 6))).toBe(65)
  })
})

describe('generated kernels', () => {
  let seed = 20261228
  const next = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 4294967296) * n)
  }
  const pick = <T>(xs: readonly T[]): T => xs[next(xs.length)]

  /** An f64 expression. An f32 or an i32 in it always meets an f64, so the whole is JavaScript's. */
  const expr = (depth: number): string => {
    if (depth <= 0 || next(4) === 0)
      return pick([
        'a',
        'b',
        't',
        '0.5',
        '1.1',
        '-3.25',
        'xs[i]',
        'xs[(i + 1) % 4]',
        '(0.0 + fs[i])',
        '(0.0 + ks[i])',
        '(0.0 + i)',
      ])
    const [x, y] = [expr(depth - 1), expr(depth - 1)]
    return pick([
      `(${x} + ${y})`,
      `(${x} - ${y})`,
      `(${x} * ${y})`,
      `(${x} / ${y})`,
      `Math.min(${x}, ${y})`,
      `Math.max(${x}, ${y}, ${expr(0)})`,
      `Math.abs(${x})`,
      `(t = ${x})`,
    ])
  }
  const statement = (depth: number): string => {
    const op = pick(['=', '+=', '-=', '*=', '/='])
    const kind = next(depth > 0 ? 8 : 6)
    if (kind < 2) return `xs[i] ${op} ${expr(2)}`
    if (kind === 2)
      return `xs[${pick(['0', '3', '(i + 2) % 4'])}] ${op} ${expr(2)}`
    if (kind === 3) return `fs[i] ${op} ${expr(2)}`
    if (kind === 4) return `t ${op} ${expr(2)}`
    // kept small: an i32 past 32 bits is a trap here and a wrap there
    if (kind === 5)
      return `ks[i] ${pick(['+=', '-='])} ${pick(['2', '1.75', 'i', '0.5'])}`
    if (kind === 6)
      return `if (${expr(1)} ${pick(['<', '>', '<=', '>=', '==', '!='])} ${expr(
        1
      )}) { ${statement(depth - 1)} } else { ${statement(depth - 1)} }`
    return `{ let v; v = ${expr(1)}; t = v; ${statement(depth - 1)} }`
  }

  it('300 of them, results and arrays to the last bit', async () => {
    const PARAMS =
      'xs: Float64Array, fs: Float32Array, ks: Int32Array, a: f64, b: f64'
    const kernelText = () => `let t = 0.25
  for (let i = 0; i < 4; i++) { ${Array.from({ length: 1 + next(4) }, () =>
    statement(2)
  ).join('; ')} }
  return t`
    const calls = [
      [
        F64(1.5, -2, 3e10, 0.1),
        F32(0.1, 7, -9.5, 1e-3),
        I32(1, -2, 30, 4),
        2.5,
        -0.75,
      ],
      [F64(0, NaN, -0, 1), F32(1, 2, 3, 4), I32(0, 0, -7, 9), 0, 1e300],
    ]
    for (let module = 0; module < 6; module++)
      await same(
        ...Array.from(
          { length: 50 },
          (): Row => [PARAMS, kernelText(), ...calls]
        )
      )
  }, 60_000)
})
