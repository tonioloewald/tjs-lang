/**
 * A kernel gives what the same text gives as JavaScript (#6033, from tosijs-wasm, whose compiler began
 * as this one: `xs[i] /= 2` added, `Math.min(a, b, c)` ignored `a`, and four more).
 *
 * Every kernel here is compiled to WebAssembly, run, and run again as a plain JavaScript function on
 * the same arguments: the result and every array must be the same to the last bit. The rows are the
 * cases reported; then 300 kernels are generated. What the docs say is WebAssembly's own and not
 * JavaScript's is left out: sums of `i32`s past 32 bits, and two `f32`s combined, which stay `f32`.
 * "nine more" are #6110's, from tosijs-wasm's release review, and what stood beside each.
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

describe('nine more (#6110), and what stood beside each', () => {
  const wide = [0, 1, -1, -5, 2147483647, -2147483648]

  it('a `var` belongs to the whole function', () =>
    same(
      ['a: f64', 'var x = 0; if (a > 0) { var x = 5 } return x', [1], [-1]],
      ['a: f64', '{ var a = 2 } return a', [1]],
      ['a: f64', 'var a; return a', [1]],
      [
        'n: i32',
        'let s = 0; for (var i = 0; i < n; i++) { s += i } for (var i = i; i < 9; i++) { s += i } return s * 100 + i',
        [5],
      ],
      [
        'a: f64',
        'let r = 0.0; for (let i = 0; i < 3; i++) { var x; if (i < 1) { x = 5.0 } r += x } return r',
        [1],
      ],
      ['a: f64', 'var x = 1; { let x = 2; x += 1 } return x', [1]]
    ))

  it('and is refused where it may not have been set', () => {
    for (const body of [
      'if (a > 0) { var x = 5 } return x',
      'if (a > 0) { var x = 5 } x = 2; return 1.0',
    ])
      expect(refusal('a: f64', body)).toContain(
        "'x' is a `var` set inside a block"
      )
    expect(refusal('a: f64', 'let y = x; var x = 1; return y')).toContain(
      'Unknown identifier: x'
    )
  })

  it('a variable that starts as a single holds what it is given', async () => {
    const xs = F32(0.3, 0.9, 16777216)
    const rows: Row[] = []
    for (const [change, more = ''] of [
      ['m = m / 3.0'],
      ['m = a'],
      ['if (a > 0) { m = a }'],
      ['m /= 3'],
      ['m += n'],
      ['m = n'],
      ['m++'],
      ['--m'],
      ['m = 0.1'],
      ['let k = m; k *= a; m = k'],
      ['m = 0; m += xs[1]'],
      ['{ let m = xs[1]; m /= 3; r = m }', 'let r = 0.0; '],
    ])
      rows.push([
        'xs: Float32Array, a: f64, n: i32',
        `${more}let m = xs[0]; ${change}; return m${more ? ' + r' : ''}`,
        [xs, 0.7, 16777217],
      ])
    rows.push(['x: f32', 'x = x / 3.0; return x', [1], [0.5]])
    await same(...rows)
  })

  it('and one given only singles stays one', async () => {
    const [f] = await kernels([
      [
        'xs: Float32Array',
        'let m = xs[0]; if (m > 9) { m = 0 } m += xs[1]; return m',
      ],
    ])
    expect(f(F32(0.1, 0.2))).toBe(
      Math.fround(Math.fround(0.1) + Math.fround(0.2))
    )
  })

  it('a single with a whole number is worked out in double', async () => {
    const rows: Row[] = []
    for (const op of ['+', '-', '*', '/', '<', '>', '<=', '>=', '==', '!='])
      for (const [l, r] of [
        ['xs[0]', 'n'],
        ['n', 'xs[0]'],
        ['xs[0]', '16777217'],
      ])
        rows.push([
          'xs: Float32Array, n: i32',
          `let r = 0.0; ${
            /[<>=]/.test(op)
              ? `if (${l} ${op} ${r}) { r = 1 }`
              : `r = ${l} ${op} ${r};`
          } return r`,
          [F32(16777216), 16777217],
          [F32(0.1), 3],
        ])
    await same(...rows)
  })

  it('`>>>` is never negative', () =>
    same(
      ...[
        'return n >>> 0',
        'return n >>> 32',
        'return n >>> k',
        'return n >>> 7',
        'return (n >>> 0) / 2.0',
        'let h = n >>> 0; return h + 1',
        'let h = 1.5; h += n >>> 0; return h',
        'if ((n >>> 0) > 5) { return 1.0 } return 0.0',
        'if (n >>> 0) { return 1.0 } return 0.0',
        'return Math.max(n >>> 0, 3)',
        'return -(n >>> 0) + 0.0',
        'return (n ^ (n >>> k)) + 0.0',
        'return ((n >>> 0) | (n >>> k)) + 0.0',
        'return ((n >>> 0) >> 3) + 0.0',
        'return (n >>> 0) >>> 0',
        'return ~(n >>> 0) + 0.0',
        'let h = 0; h = (n >>> 0) | 0; return h',
        'let h = 5; h ^= n >>> 0; return h',
        'xs[0] = n >>> 0; return xs[0]',
        'ks[0] = n >>> 0; ks[1] ^= n >>> k; ks[2] >>>= 0; ks[3] += n >>> 0; return 1.0',
        'let y = (ks[0] >>>= 0); return y',
        'return xs[(n >>> 0) & 1]',
      ].map(
        (body): Row => [
          'n: i32, k: i32, xs: Float64Array, ks: Int32Array',
          body,
          ...wide.flatMap((n) =>
            [0, 1, 31, 32].map((k) => [n, k, F64(3, 4), I32(-5, -5, -5, 7)])
          ),
        ]
      )
    ))

  // Each was right for these numbers in 0.14.15, whose `>>>` gave an i32, and then was refused.
  const BITS = [
    'return (n >>> 0) % 16',
    'return (n >>> 0) % (k + 1)',
    'return (n >>> k) % 2',
    'return (n >>> k) & 1',
    'let h = n >>> k; return h & 255',
    'let h = n >>> k; return h >> 1',
    'let h = n >>> k; return h % 10',
    'let h = n >>> 0; h = h ^ (h >>> 16); return h',
    'let h = n >>> 0; h ^= h >>> 16; h = h & 65535; return h % 7',
    'let h = n >>> 0; h %= 1000; return h',
    'let h = n >>> 0; h &= 1023; h <<= 2; h |= 1; return h',
    'let h = n >>> 0; h = h + 1; return h & 255',
    'let h = n >>> 0; h++; h += 3; h -= 2; return h % 100',
    'let h = n >>> 0; h = (h * 1664525 + 1013904223) >>> 0; return h % 6',
    'let h = n >>> 0; for (let i = 0; i < 9; i++) { h = n - h; h = 7 + h } return h & 4095',
    'let h = n >>> 0; for (let i = 0; i < 9; i++) { h = (h * 1664525 + 1013904223) >>> 0 } return h',
    'let h = n >>> 0; for (let i = 0; i < 40; i++) { h = h + n } return h & 4095',
    'let bits = 0; for (let h = n >>> 0; h > 0; h = h >>> 1) { bits = bits + (h & 1) } return bits',
    'let a = n >>> 0; let b = 0.0; b = a % 97; return b * 2',
    'return ((n >>> 0) % 5) << 3',
    'return ~((n >>> 0) + 7) + 0.0',
    'return (n >>> 0) % (n >>> 3) + 0.0',
    'let x = 1E3; return x % 7',
    'let x = 1e3; return x & 24',
    'let x = 4.0; let y = x * 3; return y | 1',
    'us[0] = n; return us[0] % 1000',
    'us[0] = n; us[0] %= 1000; us[1] = us[0] & 7; return us[1]',
    'const h = n >>> 0; return (h - 5) & 3',
    'let len = (n >>> 0) + 1; let at = 0; for (let i = 0; i < 9; i++) { at = (at + 3) % len } return at',
    'let sum = 0; for (let i = 0; i < 9; i++) { sum += (i * 31) % ((n >>> 0) + 1) } return sum',
    'return (n & 255) % ((k >>> 0) + 1)',
    'let a = n & 65535; a %= (k >>> 0) + 2; return a',
    'let h = n >>> 0; return h & -h',
    'let h = n >>> 0; return (-h) & 255',
    'let h = n >>> 0; let g = n >>> 1; return (h * g) & 4095',
    'let h = n >>> 0; return (h * h) >>> 7',
    'const h = n >>> 0; return (0 - h) | 0',
    'return (0.0 * -5.0) + 1 / ((h0 >>> 0) % 5.0 + 1)',
  ].map((body) => body.replace('h0', 'n'))
  it('and `%`, `&` and the rest work on what it gives, and on a variable that holds it', () =>
    same(
      ...BITS.map(
        (body): Row => [
          'n: i32, k: i32, us: Uint32Array',
          body,
          ...wide
            .filter((n) => !body.includes('% (n >>> 3)') || n >>> 3)
            .flatMap((n) =>
              [0, 1, 7, 31].map((k) => [n, k, new Uint32Array(4)])
            ),
        ]
      )
    ))

  it('but not on one that may hold a fraction, or more than 64 bits', () => {
    for (const body of [
      'let h = n >>> 0; h = h / 3; return h & 255',
      'let h = n >>> 0; h = h + 0.5; return h % 3',
      'let h = n >>> 0; for (let i = 0; i < k; i++) { h = h * 31 } return h & 255',
      'let h = n >>> 0; for (let i = 0; i < k; i++) { h = h + h } return h & 255',
      'let h = n >>> 0; let g = n >>> 0; for (let i = 0; i < k; i++) { h = h + g; g = g + h } return h & 255',
      'let h = n >>> 0; for (let i = 0; i < k; i++) { let g = h & 7; h = h / 2 } return h',
      'let h; h = n >>> 0; return h & 1',
      'let h = n >>> 0; h = a; return h % 2',
      'let h = -0.0; return h % 2',
      'return a % 2',
      'let h = n >>> 0; return (h - 5) % 3.0',
    ])
      expect([body, refusal('n: i32, k: i32, a: f64', body)]).toEqual([
        body,
        expect.stringMatching(/may not be whole numbers/),
      ])
    // an f32 parameter that is given an f64's room is no whole number either
    expect(refusal('n: i32, m: f32', 'm = m / 3.0; return m & 1')).toMatch(
      /may not be whole numbers/
    )
  })

  it('a long sum of them is compiled in no time', () => {
    const sum = Array.from({ length: 300 }, (_, i) => `(n >>> ${i % 5})`)
    const at = performance.now()
    expect(refusal('n: i32', `return (${sum.join(' + ')}) % 7`)).toBe(
      'compiled'
    )
    expect(performance.now() - at).toBeLessThan(5000)
  })

  it('and is refused in a variable that is an i32, saying what to write', () => {
    for (const change of ['h = n >>> 0', 'h = n >>> n', 'h >>>= 0'])
      expect(refusal('n: i32', `let h = 0; ${change}; return h`)).toContain(
        "'h' is an i32, and `>>>` can give more than one holds"
      )
    expect(refusal('n: i32', 'let h = 0; h = n >>> 3; return h')).toBe(
      'compiled'
    )
  })

  it('a written -0 is -0', () =>
    same(
      ['a: f64', 'return a / -0', [1]],
      ['a: f64', 'let x = -0; return a / x', [1]],
      ['a: f64', 'return -0', [1]],
      ['a: f64', 'return -(-0)', [1]],
      ['xs: Float64Array', 'return xs[-0]', [F64(3)]]
    ))

  it('a number means the same however it is written', () =>
    same(
      ['n: i32', 'return n * 1E3 + n * 1e3', [2000000000]],
      ['n: i32', 'return (n & 0xfe) + (n & 0XE) + 0.0', [511]]
    ))

  it('a select works out its mask first', async () => {
    const [f] = await kernels([
      [
        'x: f64',
        `let r = f32x4_select(f32x4_eq(f32x4_splat(x), f32x4_splat(0)), f32x4_splat(1), f32x4_splat(x = 5))
  return f32x4_extract_lane(r, 0) * 10 + x`,
      ],
    ])
    expect(f(0)).toBe(15)
  })

  it('a variable can’t be used before its own `let`', async () => {
    for (const body of [
      'let r = 0.0; { r = a; let a = 2.0 } return r',
      '{ a = 1; let a = 2 } return a',
      '{ a++; const a = 2 } return a',
      '{ let a = a; return a }',
      'let y = 0.0; { { y = x } let x = 2 } return y',
      'for (let a = a; a < 3; a++) {} return a',
    ])
      expect(refusal('a: f64', body)).toMatch(
        /'\w' is used before its own `let`/
      )
    await same([
      'a: f64',
      '{ let y = a; { let a = y + 1; y = a } return y + a }',
      [1],
    ])
  })

  it('a `const` can’t be changed, nor an array', async () => {
    for (const change of ['x = 2', 'x += 1', 'x++', '--x'])
      expect(refusal('a: f64', `const x = 1; ${change}; return x`)).toContain(
        "'x' is a `const`, so it can't be changed"
      )
    await same(['a: f64', 'const x = a; { let x = 1; x = 2 } return x', [7]])
    for (const change of ['xs = 5', 'xs++', 'var xs = 5'])
      expect(refusal('xs: Float64Array', `${change}; return xs[0]`)).toContain(
        "'xs' is an array: only its elements can be changed"
      )
    expect(
      refusal('xs: Float64Array', '{ let xs = 2; return xs[0] }')
    ).toContain('xs is not a typed array parameter')
  })

  it('any number is a condition', () =>
    same(
      ...['a', '-a', 'a * 2', 'xs[0]', 'n', 'n >>> 0', '!a == 0', 'n > a'].map(
        (test): Row => [
          'a: f64, xs: Float32Array, n: i32',
          `let r = 0; if (${test}) { r = 1 } for (let i = 3.0; i; i--) { r += 2 } return r`,
          ...[0, -0, NaN, 0.5, -3].map((a) => [a, F32(a), a | 0]),
        ]
      )
    ))

  it('a kernel may return from inside an `if`', async () => {
    await same(
      ['a: f64', 'if (a > 0) { return 1.0 } else { return 2.0 }', [1], [-1]],
      ['a: f64', 'if (a > 0) { return 1.0 }', [1]]
    )
    // where it gives undefined, there is a number to give: what undefined is to arithmetic
    const fs = await kernels([
      ['a: f64', 'if (a > 0) { return 1.0 }'],
      ['a: f64', 'if (a > 0) { return } return 1.0'],
    ])
    expect(fs.map((f, i) => f(i ? 1 : -1))).toEqual([NaN, NaN])
  })

  it('a kernel calls another that leaves its return type out', async () => {
    const r = tjs(
      `wasm function twice(a: f64) { return a * 2 }
wasm function bump(xs: Float64Array) { xs[0] += 1 }
wasm function f(xs: Float64Array): f64 { twice(1.0); bump(xs); return twice(xs[0]) }`,
      { runTests: false }
    )
    const f = new Function(`${r.code}\nreturn f`)()
    await g.__tjs_wasm_ready?.()
    expect(f(F64(2))).toBe(6)
  })

  it('and what one that gives nothing gives can’t be used', () => {
    const bump = 'wasm function bump(xs: Float64Array) { xs[0] += 1 }\n'
    for (const body of [
      'let a = bump(xs); return a',
      'return bump(xs)',
      'return 1 + bump(xs)',
      'return (1, bump(xs))',
    ])
      expect(refusal('xs: Float64Array', body, bump)).toContain(
        "'bump' gives nothing"
      )
    expect(
      refusal(
        'xs: Float64Array',
        'for (bump(xs); xs[0] < 8; bump(xs)) {} return (bump(xs), xs[0])',
        bump
      )
    ).toBe('compiled')
  })

  it('no name is taken for another', async () => {
    expect(refusal('floor: f64', 'return Math[floor](2.5)')).toContain(
      'Unsupported function call: Math[floor]'
    )
    expect(refusal('a: f64', 'return Math.constructor(a)')).toContain(
      'Unknown Math method: constructor'
    )
    for (const name of ['__addr_3', '__val_3', '__val_4'])
      await same([
        `x: f64, ${name}: f64, xs: Float64Array`,
        `xs[0] += 1; return ${name}`,
        [1, 100, F64(1)],
      ])
  })
})

describe('every kind of array', () => {
  const KINDS = [
    [Int8Array, [-3, 5]],
    [Uint8Array, [200, 5]],
    [Uint8ClampedArray, [200, 5]],
    [Int16Array, [-3, 5]],
    [Uint16Array, [60000, 5]],
    [Int32Array, [-3, 5]],
    [Uint32Array, [4000000000, 5]],
    [Float32Array, [1.5, 5]],
    [Float64Array, [1.5, 5]],
  ] as const
  // four of them, passed as they are and not in WASM memory, read as zeros
  for (const [Kind, values] of KINDS)
    it(`${Kind.name} is read and written as in JavaScript`, () =>
      same(
        ...[
          'return xs[0]',
          'return xs[0] + 1',
          'let i = xs[0]; return i / 2',
          'if (xs[0] > 9) { return 1.0 } return 0.0',
          'xs[1] = 300; return xs[1]',
          'xs[1] = 1.5; return xs[1]',
          'xs[1] = 2.5; return xs[1]',
          'xs[1] = -7.9; return xs[1]',
          'xs[1] = 3e9; return xs[1]',
          'xs[1] = a; return xs[1]',
          'xs[0] += 1; return xs[0]',
          'xs[0] *= 1.5; return xs[0]',
          'xs[0] -= xs[1]; return xs[0]',
        ].map(
          (body): Row => [
            `xs: ${Kind.name}, a: f64`,
            body,
            [new Kind(values), 1e12 + 0.5],
          ]
        )
      ))

  it('the 32 bits of an unsigned one', () =>
    same(
      ...[
        'return (xs[0] >> 4) + 0.0',
        'return ((xs[0] >>> 16) & 255) + 0.0',
        'return ks[xs[1]]',
        'ks[0] = xs[0]; ks[1] ^= xs[0]; xs[1] ^= xs[0]; return 1.0',
        'xs[0] >>>= 1; return xs[0]',
        'xs[0] <<= 1; return xs[0]',
      ].map(
        (body): Row => [
          'xs: Uint32Array, ks: Int32Array',
          body,
          [new Uint32Array([4000000001, 1]), I32(3, 4)],
        ]
      )
    ))
})

describe('generated kernels', () => {
  let seed = 20261228
  const next = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 4294967296) * n)
  }
  const pick = <T>(xs: readonly T[]): T => xs[next(xs.length)]

  /** An f64 expression. Two f32s never meet in it, nor two i32s that could wrap: those are WASM's. */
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
        '(fs[i] + ks[i])',
        '(fs[i] * i)',
        '(ks[i] >>> i)',
        '((ks[i] ^ (ks[i] >>> 1)) >>> 0)',
        '-0',
        '(0.0 + m)',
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
    const kind = next(depth > 0 ? 10 : 6)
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
    if (kind === 7) return `m ${op} ${expr(1)}`
    if (kind === 8) return `{ var u = ${expr(1)}; t += u }`
    return `{ let v; v = ${expr(1)}; t = v; ${statement(depth - 1)} }`
  }

  it('300 of them, results and arrays to the last bit', async () => {
    const PARAMS =
      'xs: Float64Array, fs: Float32Array, ks: Int32Array, a: f64, b: f64'
    const kernelText = () => `let t = 0.25, m = fs[0]; var u = 1.5
  for (let i = 0; i < 4; i++) { ${Array.from({ length: 1 + next(4) }, () =>
    statement(2)
  ).join('; ')} }
  return t + m + u`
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
