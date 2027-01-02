/**
 * What an example accepts, as the page has it, and what the refusal says.
 */
import { describe, expect, it } from 'bun:test'
import { Check, Each, Either, Fits, Ruled, misfit } from './fits'
import { Equals, SameContents } from './same'

const named = (name: string, rule: (value: any) => unknown, says?: string) =>
  Object.assign(Object.defineProperty(rule, 'name', { value: name }), { says })
const whole = named('whole?', (n) => n % 1 === 0, 'n % 1 == 0')

/** One of everything that a value may be. */
const VALUES: Record<string, unknown> = {
  "''": '',
  "'Ada'": 'Ada',
  '0': 0,
  '-2.5': -2.5,
  Infinity,
  NaN,
  '3n': 3n,
  true: true,
  false: false,
  null: null,
  undefined: undefined,
  '[]': [],
  '[1]': [1],
  "[1, 'a']": [1, 'a'],
  '{}': {},
  '{ a: 1 }': { a: 1 },
  'a function': () => 1,
  'a symbol': Symbol('s'),
  'a date': new Date(0),
  'boxed text': new String('Ada'),
  'a Map': new Map([['a', 1]]),
  "{ a: 1, b: 'x' }": { a: 1, b: 'x' },
  "Object.create({ a: 'x' })": Object.create({ a: 'x' }),
}

describe('an example', () => {
  const NUMBERS = ['0', '-2.5', 'Infinity']
  const MADE = ["{ a: 1, b: 'x' }", "Object.create({ a: 'x' })"]
  const RECORDS = ['{}', '{ a: 1 }', 'a date', 'boxed text', 'a Map', ...MADE]
  const LISTS = ['[]', '[1]', "[1, 'a']"]
  const ALL = Object.keys(VALUES)
  // Every example against every value: a row says which ones it accepts, and the others it has to refuse.
  it.each<[string, unknown, string[]]>([
    ["'Ada'", 'Ada', ["''", "'Ada'"]],
    ["''", '', ["''", "'Ada'"]],
    ['3', 3, NUMBERS],
    ['0', 0, NUMBERS],
    ['true', true, ['true', 'false']],
    ['false', false, ['true', 'false']],
    ['true | false', Either(true, false), ['true', 'false']],
    ["'Ada' | null", Either('Ada', null), ["''", "'Ada'", 'null', 'undefined']],
    ['null | 3', Either(null, 3), [...NUMBERS, 'null', 'undefined']],
    ["3 | 'Ada'", Either(3, 'Ada'), [...NUMBERS, "''", "'Ada'"]],
    ['null', null, ALL],
    ['[]', [], LISTS],
    ['[3]', [3], ['[]', '[1]']],
    ["['Ada']", ['Ada'], ['[]']],
    ["[3, 'Ada']", [3, 'Ada'], LISTS],
    ["[3 | 'Ada']", [Either(3, 'Ada')], LISTS],
    ['[null]', [null], LISTS],
    ['{}', {}, RECORDS],
    ['{ a: 3 }', { a: 3 }, ['{ a: 1 }', MADE[0]]],
    [
      '{ a: 3 | null }',
      { a: Either(3, null) },
      RECORDS.filter((r) => r !== MADE[1]),
    ],
    ["{ a: 'x' }", { a: 'x' }, [MADE[1]]],
    [
      "{ a: 'x' | null }",
      { a: Either('x', null) },
      RECORDS.filter((r) => r !== '{ a: 1 }' && r !== MADE[0]),
    ],
    // Any names. What has none, and isn't a plain record, holds something else than names.
    ["{ ['n']: 3 }", Each({ n: 3 }), ['{}', '{ a: 1 }']],
    [
      "{ ['n']: 3, ['m']: 'x' }",
      Each({ n: 3, m: 'x' }),
      ['{}', '{ a: 1 }', MADE[0]],
    ],
    [
      "{ ['n']: 3 | 'x' }",
      Each({ n: Either(3, 'x') }),
      ['{}', '{ a: 1 }', MADE[0]],
    ],
    [
      "{ ['n']: 3 } | null",
      Either(Each({ n: 3 }), null),
      ['null', 'undefined', '{}', '{ a: 1 }'],
    ],
    ['Each({})', Each({}), ['{}', '{ a: 1 }', MADE[0]]],
    ['{ a: null }', { a: null }, RECORDS],
    ['3 whole?', Ruled(3, whole), ['0']],
    [
      '3 whole? | null',
      Either(Ruled(3, whole), null),
      ['0', 'null', 'undefined'],
    ],
    ['[3 whole?]', [Ruled(3, whole)], ['[]', '[1]']],
    ['any?', named('any?', () => true), ALL],
    ['none?', named('none?', () => false), []],
    // It answers true or false, and nothing else is a yes.
    ['loose?', named('loose?', () => 'yes'), []],
  ])('%s accepts what it should', (_, example, accepted) => {
    expect(ALL.filter((name) => Fits(example, VALUES[name]))).toEqual(
      ALL.filter((name) => accepted.includes(name))
    )
  })

  it('asks a rule only about a value of its example’s kind', () => {
    const asked: unknown[] = []
    const rule = named('asked?', (value) => !!asked.push(value))
    for (const value of Object.values(VALUES)) Fits(Ruled(3, rule), value)
    expect(asked).toEqual([0, -2.5, Infinity])
  })

  it('takes a tosijs proxy for what it stands for', () => {
    const proxy = (value: unknown) =>
      new Proxy(Object, {
        get: (_, key) =>
          key === Symbol.for('xin-value')
            ? value
            : key === Symbol.for('xin-path')
            ? 'app.it'
            : undefined,
      })
    const orNothing = Either(3, null)
    for (const [example, value] of [
      [3, 1],
      ['Ada', ''],
      [[3], [1]],
      [{ a: 3 }, { a: 1 }],
      [whole, 3],
      [orNothing, null],
      [orNothing, undefined],
    ])
      expect(misfit(example, proxy(value))).toBeUndefined()
    expect(misfit([orNothing], [proxy(undefined), proxy(1)])).toBeUndefined()
    expect(misfit([3, null], [proxy(undefined), proxy(1)])).toBeUndefined()
    const names = Each({ a: 3, b: null })
    expect(misfit(names, { c: proxy(undefined), d: proxy(1) })).toBeUndefined()
    expect(misfit(3, proxy('Ada'))).toStartWith("it is 'Ada', which is text")
    expect(SameContents({ a: proxy([1]) }, { a: [1] })).toBe(true)
  })

  it('leaves what it doesn’t name alone', () => {
    const value = { a: 1, more: 'x' }
    expect(Check({ a: 3 }, value)).toBe(value)
  })

  it('reads a field where the world keeps it, on a prototype too', () => {
    class Input {
      get value() {
        return 'typed'
      }
    }
    expect(Fits({ target: { value: 'Ada' } }, { target: new Input() })).toBe(
      true
    )
  })
})

describe('a refusal', () => {
  const user = {
    name: 'Ada',
    age: Ruled(36, whole),
    'home town': Either('York', null),
    tags: ['a'],
  }
  const good = { name: 'Bo', age: 4, tags: ['x', 'y'] }
  it.each<[unknown, unknown, string]>([
    [3, '36', "user is '36', which is text, and a number such as 3 is wanted"],
    ['Ada', 3, "user is 3, and text such as 'Ada' is wanted"],
    ['Ada', undefined, "user is missing, and text such as 'Ada' is wanted"],
    ['Ada', null, "user is null, and text such as 'Ada' is wanted"],
    [3, NaN, 'user is NaN, and a number such as 3 is wanted'],
    [true, 1, 'user is 1, and true or false is wanted'],
    [[3], { a: 1 }, 'user is a record with a, and a list is wanted'],
    [
      [3],
      [1, 2, '3'],
      "user[2] is '3', which is text, and a number such as 3 is wanted",
    ],
    [
      [3, 'x'],
      [1, true],
      "user[1] is true, and a number such as 3 or text such as 'x' is wanted",
    ],
    [
      user,
      [],
      "user is a list of 0, and a record with name, age, 'home town' and tags is wanted",
    ],
    [
      user,
      { ...good, age: 4.5 },
      'user.age is 4.5, and whole? says no: n % 1 == 0',
    ],
    [
      user,
      { ...good, age: '4' },
      "user.age is '4', which is text, and a number such as 36 is wanted",
    ],
    [
      user,
      { ...good, 'home town': 3 },
      "user['home town'] is 3, and text such as 'York' or nothing is wanted",
    ],
    [
      user,
      { ...good, tags: ['x', 3] },
      "user.tags[1] is 3, and text such as 'a' is wanted",
    ],
    [
      user,
      { name: 'Bo' },
      'user.age is missing, and a number such as 36 is wanted',
    ],
    [
      Either(Ruled(3, whole), true),
      'a',
      "user is 'a', which is text, and a number such as 3 that whole? accepts or true or false is wanted",
    ],
    [
      Either(null, 3),
      'a',
      "user is 'a', which is text, and a number such as 3 or nothing is wanted",
    ],
    [
      Either(null, Either('x', { x: 1 })),
      { x: true },
      'user.x is true, and a number such as 1 is wanted',
    ],
    // Of several, the one that it was meant to be.
    [
      Either(
        Ruled(
          [1],
          named('ok?', () => true)
        ),
        'x'
      ),
      ['a'],
      "user[0] is 'a', which is text, and a number such as 1 is wanted",
    ],
    [
      Either({ x: 1 }, 'x', null),
      { x: 'a' },
      "user.x is 'a', which is text, and a number such as 1 is wanted",
    ],
    [
      Either({ x: 1 }, 'x'),
      3,
      "user is 3, and a record with x or text such as 'x' is wanted",
    ],
    // A record whose names are examples too.
    [
      Each({ Ada: 3 }),
      undefined,
      'user is missing, and a record with any names, such as Ada, is wanted',
    ],
    [
      Either(Each({ Ada: 3, 'B C': 4 }), null),
      [3],
      "user is a list of 1, and a record with any names, such as Ada and 'B C', or nothing is wanted",
    ],
    [
      Each({ Ada: 3 }),
      { Bo: 1, 'C D': 'x' },
      "user['C D'] is 'x', which is text, and a number such as 3 is wanted",
    ],
    [
      Either(Each({ Ada: { age: 3 } }), 'x'),
      { Bo: {} },
      'user.Bo.age is missing, and a number such as 3 is wanted',
    ],
    [
      Ruled(
        Each({ Ada: 3 }),
        named('few?', (all) => Object.keys(all).length < 2)
      ),
      { a: 1, b: 2 },
      'user is a record with a and b, and few? says no',
    ],
    [whole, 1.5, 'user is 1.5, and whole? says no: n % 1 == 0'],
    ['x', () => 1, "user is a function, and text such as 'x' is wanted"],
    // What a terminal or a log would take for an order is written out.
    [
      3,
      'a\r\n\x1b[31m',
      "user is 'a\\u000d\\n\\u001b[31m', which is text, and a number such as 3 is wanted",
    ],
    [
      { 'a b': 1 },
      '',
      "user is '', which is text, and a record with 'a b' is wanted",
    ],
    [
      3,
      { 'a\x1b[2J': 1, b: 2 },
      "user is a record with 'a\\u001b[2J' and b, and a number such as 3 is wanted",
    ],
    // Somebody forgot an `await`.
    [
      3,
      Promise.resolve(3),
      'user is a promise, and a number such as 3 is wanted',
    ],
    [
      { a: { b: 1 } },
      { a: Promise.resolve({ b: 1 }) },
      'user.a is a promise, and a record with b is wanted',
    ],
    [
      3,
      `it's\n${'long '.repeat(20)}`,
      "user is 'it\\'s\\nlong long long long long long long…', which is text, and a number such as 3 is wanted",
    ],
  ])('%# says where and what', (example, value, message) => {
    expect(misfit(example, value, 'user')).toBe(message)
  })

  it.each<[string, unknown, string]>([
    ['a Response', new Response('{}'), 'what `Response` makes'],
    ['a date', new Date(0), 'what `Date` makes'],
    ['an error', new Error('no'), 'what `Error` makes'],
    ['one of a class', new (class Shop {})(), 'what `Shop` makes'],
    ['one without a name', new (class {})(), 'no plain record'],
    ['one that inherits', Object.create({ a: 1 }), 'no plain record'],
    ['Headers', new Headers({ a: 'b' }), 'something for `for … of`'],
    ['a Map', new Map([['Ada', 3]]), 'a Map'],
    ['a promise', Promise.resolve({}), 'a promise'],
    ['nothing', undefined, 'missing'],
  ])('says what a caller took for a record of names: %s', (_, value, is) => {
    expect(misfit(Each({ Ada: 36 }), value, 'ages')).toBe(
      `ages is ${is}, and a record with any names, such as Ada, is wanted`
    )
  })

  it('takes a plain record of another window for one, and one of a class with names', () => {
    const { runInNewContext } = require('node:vm')
    const Shop = class {
      Ada = 36
    }
    for (const value of [
      runInNewContext('({})'),
      Object.create(null),
      new Shop(),
    ])
      expect(misfit(Each({ Ada: 36 }), value)).toBeUndefined()
  })

  // Names may be a caller's own, and as long as they like.
  const under = (name: string, value: unknown) => ({ [name]: value })
  it.each<[string, unknown, (name: string) => unknown]>([
    ['as a name', Each({ a: 3 }), (name) => under(name, 'x')],
    ['around a list', Each({ a: [3] }), (name) => under(name, [1, 'x'])],
    [
      'around a record',
      Each({ a: { b: 3 } }),
      (name) => under(name, { b: 'x' }),
    ],
    [
      'inside another',
      Each({ a: Each({ b: 3 }) }),
      (name) => under(name, under(name, 'x')),
    ],
    ['before a rule', Each({ a: Ruled(3, whole) }), (name) => under(name, 1.5)],
    ['in a value', 3, (name) => under(name, 1)],
    ['as a value', 3, (name) => name],
  ])('is as short where something very long stands %s', (_, example, make) => {
    for (const letter of ['a', 'é', ' ', "'", '\n', '.']) {
      const [short, long] = [1_000, 100_000].map(
        (length) => misfit(example, make(letter.repeat(length)))!
      )
      expect(long).toBe(short)
      expect(long.length).toBeLessThan(400)
    }
  })

  /**
   * How much longer it takes with twice the letters in one name and twice as many things under it: twice, or four times
   * where the name is read again for each of them. The quickest of several, since a busy machine only makes it longer.
   */
  it.each<[string, (value: unknown) => unknown]>([
    ['a list', (value) => Fits(Each({ a: [3] }), value)],
    ['each of several ways', (value) => Fits(Each({ a: ['x', 3] }), value)],
    ['SameContents', (value) => SameContents(value, structuredClone(value))],
  ])('reads a name once, and not for each thing under it: %s', (_, ask) => {
    const time = (size: number) => {
      const value = under('a'.repeat(size * 10), Array(size).fill(1))
      let best = Infinity
      for (let n = 0; n < 5; n++) {
        const from = performance.now()
        expect(ask(value)).toBe(true)
        best = Math.min(best, performance.now() - from)
      }
      return best
    }
    time(5_000)
    // 500,000 letters over 50,000 numbers: a few milliseconds.
    expect(time(50_000)).toBeLessThan(1_000)
  })

  it('is a TypeError, with what the caller adds', () => {
    expect(() => Check(3, 'a', 'count', '\nThis works: seats(3)')).toThrow(
      new TypeError(
        "count is 'a', which is text, and a number such as 3 is wanted.\nThis works: seats(3)"
      )
    )
  })

  it('doesn’t run what it is given to print it', () => {
    const trap = {
      toString: () => expect.unreachable(),
      toJSON: () => expect.unreachable(),
      [Symbol.toPrimitive]: () => expect.unreachable(),
    }
    expect(misfit(3, trap)).toContain('a record with')
    expect(misfit(3, Object.create(null))).toContain('a record with nothing')
  })
})

describe('SameContents', () => {
  const ring = (n: number) => {
    const one: any = { n }
    one.self = one
    return one
  }
  const date = new Date(5)
  const one = { n: 1 }
  it.each<[unknown, unknown, boolean]>([
    [1, 1, true],
    [NaN, NaN, true],
    [0, -0, true],
    [1, 2, false],
    [1, '1', false],
    [null, undefined, true],
    [null, 0, false],
    [[1, [2]], [1, [2]], true],
    [[1, [2]], [1, [3]], false],
    [[1], [1, 2], false],
    [[], {}, false],
    [{ a: 1, b: 2 }, { b: 2, a: 1 }, true],
    [{ a: 1 }, { a: 1, b: undefined }, true],
    [{ a: 1 }, { a: 1, b: 2 }, false],
    [{ a: { 'b c': [1] } }, { a: { 'b c': [2] } }, false],
    [{ toString: 1 }, {}, false],
    [{}, { constructor: Object }, false],
    [date, new Date(5), true],
    [date, new Date(6), false],
    [date, {}, false],
    [new Map([[1, [2]]]), new Map([[1, [2]]]), true],
    [new Map([[1, [2]]]), new Map([[1, [3]]]), false],
    [new Map([[1, undefined]]), new Map([[2, undefined]]), false],
    [new Set([1]), new Set([1]), true],
    [new Set([1]), new Set([2]), false],
    [/a/g, /a/g, true],
    [/a/g, /a/i, false],
    [new Uint8Array([1, 2]), new Uint8Array([1, 2]), true],
    [new Uint8Array([1, 2]), new Uint8Array([1, 3]), false],
    [new DataView(new ArrayBuffer(1)), new DataView(new ArrayBuffer(1)), false],
    [Promise.resolve(1), Promise.resolve(1), false],
    // What was met before is the same only beside what it was the same as.
    [[one, one], [{ n: 1 }, { n: 1 }], true],
    [[one, one], [{ n: 1 }, { n: 2 }], false],
    [ring(1), ring(1), true],
    [ring(1), ring(2), false],
  ])('%# %p and %p', (a, b, expected) => {
    for (const [x, y] of [
      [a, b],
      [b, a],
    ]) {
      expect(SameContents(x, y)).toBe(expected)
    }
  })
})

// --- Examples nobody thought of -------------------------------------------------------------------------------------

it('SameContents says yes wherever Equals does', () => {
  const all = Object.values(VALUES)
  for (const a of all)
    for (const b of all)
      if (Equals(a, b)) expect([a, b, SameContents(a, b)]).toEqual([a, b, true])
  expect(SameContents(new String('Ada'), 'Ada')).toBe(true)
  expect(SameContents([new Number(1)], [2])).toBe(false)
})

describe('a generated example', () => {
  let seed = Number(process.env.FITS_SEED ?? 15)
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T>(...all: T[]): T => all[Math.floor(next() * all.length)]
  const even = named('even?', (n) => n % 2 === 0)

  /**
   * An example, a value that fits it, and the places where that value can be made wrong: each with something that
   * isn't of any kind the example has there.
   */
  interface Made {
    example: unknown
    value: unknown
    wrongs: { place: string; value: unknown }[]
  }
  const NAMES = ['a', 'b c', 'given']
  const at = (place: string, name: string) =>
    name.includes(' ') ? `${place}['${name}']` : `${place}.${name}`

  function make(depth: number, place: string): Made {
    const odd = Symbol('wrong')
    const here = [{ place, value: odd as unknown }]
    switch (
      depth > 0 ? pick('one', 'list', 'record', 'names', 'either') : 'one'
    ) {
      case 'list': {
        const item = make(depth - 1, `${place}[1]`)
        return {
          example: [item.example],
          value: [item.value, item.value],
          wrongs: [
            ...here,
            ...item.wrongs.map((w) => ({
              place: w.place,
              value: [item.value, w.value],
            })),
          ],
        }
      }
      case 'record': {
        const fields = NAMES.filter(() => next() < 0.6).map(
          (name) => [name, make(depth - 1, at(place, name))] as const
        )
        const value = Object.fromEntries(
          fields.map(([name, f]) => [name, f.value])
        )
        return {
          example: Object.fromEntries(
            fields.map(([name, f]) => [name, f.example])
          ),
          value: next() < 0.5 ? value : { ...value, more: 1 },
          wrongs: [
            ...here,
            ...fields.flatMap(([name, f]) =>
              f.wrongs.map((w) => ({
                place: w.place,
                value: { ...value, [name]: w.value },
              }))
            ),
          ],
        }
      }
      case 'names': {
        const item = make(depth - 1, at(place, 'b c'))
        return {
          example: Each({ other: item.example }),
          value: next() < 0.3 ? {} : { a: item.value, 'b c': item.value },
          wrongs: [
            ...here,
            ...item.wrongs.map((w) => ({
              place: w.place,
              value: { a: item.value, 'b c': w.value },
            })),
          ],
        }
      }
      case 'either': {
        const one = make(depth - 1, place)
        const other = pick<unknown>(null, null, 'x', 3, true)
        // `null` alone accepts everything, so nothing is wrong there.
        if (one.example === null) return one
        // What the other way takes isn't wrong here.
        const taken = (value: unknown) =>
          other === null ? value == null : typeof value === typeof other
        return next() < 0.3
          ? { example: Either(one.example, other), value: other, wrongs: here }
          : {
              example: Either(other, one.example),
              value: one.value,
              wrongs: one.wrongs.filter((w) => !taken(w.value)),
            }
      }
    }
    return pick<Made>(
      {
        example: 'x',
        value: pick('', 'y'),
        wrongs: [...here, { place, value: undefined }],
      },
      {
        example: 3,
        value: pick(0, -1.5),
        wrongs: [...here, { place, value: NaN }],
      },
      { example: true, value: false, wrongs: [...here, { place, value: 0n }] },
      {
        example: Ruled(2, even),
        value: 4,
        wrongs: [...here, { place, value: 3 }],
      },
      { example: null, value: pick<unknown>(odd, 1, null), wrongs: [] }
    )
  }

  it('accepts what fits it, and says where what doesn’t is wrong', () => {
    let wrongs = 0
    for (let n = 0; n < 3000; n++) {
      const made = make(4, 'it')
      expect(misfit(made.example, made.value)).toBeUndefined()
      for (const wrong of made.wrongs) {
        wrongs++
        const said = misfit(made.example, wrong.value)
        if (!said?.startsWith(`${wrong.place} is `))
          throw new Error(`${wrong.place}: ${said}\n${Bun.inspect(made)}`)
      }
      expect(SameContents(made.value, made.value)).toBe(true)
    }
    expect(wrongs).toBeGreaterThan(5000)
  })
})
