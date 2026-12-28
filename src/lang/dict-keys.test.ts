/**
 * Which keys a dictionary default takes (#5291, from a podcast app that keys its places by episode
 * id, a publisher's choice: a feed whose id was `constructor` had every call refused).
 *
 * A key is refused only where a later merge could use it to change other objects: an own
 * `__proto__`, and a `constructor` that holds a `prototype` (the VM's rule for what crosses its
 * boundary). Every other key is data, and on an object with no prototype every key is.
 *
 * The second half: the checks use the built-ins they took when the module loaded, so a library that
 * overwrites one afterwards cannot break them.
 */
import { describe, expect, it } from 'bun:test'
import { tjs } from './index'
import { createRuntime, Is as sharedIs, isMonadicError } from './runtime'

type Fn = (...args: any[]) => any

/** The function, with the file's own runtime or with a shared one installed. */
function compile(source: string, name: string, shared: boolean): Fn {
  const g = globalThis as any
  const saved = g.__tjs
  if (shared) g.__tjs = createRuntime()
  else delete g.__tjs
  try {
    const { code } = tjs(source, { runTests: false })
    return new Function(`${code}\nreturn ${name}`)()
  } finally {
    g.__tjs = saved
  }
}

const LOOKUP = `function lookup(progress = {}, id = '') { return progress[id] }`
const PLACE = `function place(args = { x: 0, y: 0 }) { return args }`
const MOVE = `function move(args = { pos: { x: 0, y: 0 }, label: '' }) { return args }`

const bare = (entries: Record<string, unknown>) =>
  Object.assign(Object.create(null), entries)

for (const shared of [false, true])
  describe(`dictionary keys, ${
    shared ? 'a shared' : "the file's own"
  } runtime`, () => {
    const make = (source: string, name: string) => compile(source, name, shared)

    it('takes data keyed by outside text, whatever the text', () => {
      const lookup = make(LOOKUP, 'lookup')
      const places = {
        constructor: { at: 5 },
        prototype: { at: 6 },
        toString: { at: 7 },
        hasOwnProperty: { at: 8 },
      }
      for (const id of Object.keys(places)) {
        expect(lookup(places, id)).toEqual((places as any)[id])
        expect(lookup(bare(places), id)).toEqual((places as any)[id])
      }
      expect(lookup({ constructor: 'text' }, 'constructor')).toBe('text')
      expect(lookup({ constructor: null }, 'constructor')).toBe(null)
    })

    it('carries such a key through a merge as an own property', () => {
      const out = make(PLACE, 'place')({ x: 5, constructor: 1, prototype: 2 })
      expect(Object.entries(out)).toEqual([
        ['x', 5],
        ['constructor', 1],
        ['prototype', 2],
        ['y', 0],
      ])
      expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
      const nested = make(MOVE, 'move')({ pos: { x: 1, constructor: 3 } })
      expect(Object.hasOwn(nested.pos, 'constructor')).toBe(true)
      expect(nested.pos).toEqual({ x: 1, constructor: 3, y: 0 } as any)
    })

    it('leaves an object with no prototype without one, and takes any key on it', () => {
      const lookup = make(LOOKUP, 'lookup')
      const whole = bare({ a: 1 })
      Object.defineProperty(whole, '__proto__', {
        value: 'data',
        enumerable: true,
      })
      expect(lookup(whole, '__proto__')).toBe('data')
      expect(lookup(whole, 'toString')).toBeUndefined()
      expect(lookup(bare({ constructor: { prototype: 1 } }), 'constructor')) //
        .toEqual({ prototype: 1 })

      // a partial one is rebuilt, and what it is rebuilt as has no prototype either
      const out = make(PLACE, 'place')(bare({ x: 5, extra: 1 }))
      expect(Object.getPrototypeOf(out)).toBe(null)
      expect({ ...out }).toEqual({ x: 5, extra: 1, y: 0 })
      const moved = make(MOVE, 'move')({ pos: bare({ x: 1 }) })
      expect(Object.getPrototypeOf(moved)).toBe(Object.prototype)
      expect(Object.getPrototypeOf(moved.pos)).toBe(null)
      expect({ ...moved.pos }).toEqual({ x: 1, y: 0 })
    })

    it('refuses what a later merge could reach a prototype through, and says what it is', () => {
      const place = make(PLACE, 'place')
      const move = make(MOVE, 'move')
      const cases: [Fn, string, RegExp, RegExp][] = [
        [
          place,
          '{"x":1,"y":2,"__proto__":{"polluted":1}}',
          /place\.args\.__proto__$/,
          /'__proto__' is refused as a key: it would change the object's prototype/,
        ],
        [
          place,
          '{"x":1,"constructor":{"prototype":{"polluted":1}}}',
          /place\.args\.constructor$/,
          /'constructor' is refused when it holds a 'prototype'/,
        ],
        [
          move,
          '{"pos":{"__proto__":{"polluted":1}}}',
          /move\.args\.pos\.__proto__$/,
          /'__proto__' is refused as a key/,
        ],
        [
          move,
          '{"pos":{"constructor":{"prototype":{"polluted":1}}}}',
          /move\.args\.pos\.constructor$/,
          /'constructor' is refused when it holds a 'prototype'/,
        ],
      ]
      for (const [f, json, path, message] of cases) {
        const r = f(JSON.parse(json))
        expect(isMonadicError(r)).toBe(true)
        expect(r.path).toMatch(path)
        expect(r.expected).toBe('safe key')
        expect(r.message).toMatch(message)
      }
      expect(({} as any).polluted).toBeUndefined()
    })
  })

describe('a built-in overwritten after a module loads', () => {
  /** Runs `use` while `Object.prototype.hasOwnProperty.call` is a function that throws, while
   * `hasOwnProperty` itself is, and while `Object.hasOwn` is. */
  function tampered<T>(use: () => T): T[] {
    const own = Object.prototype.hasOwnProperty as any
    const boom = () => {
      throw new Error('tampered')
    }
    const out: T[] = []
    own.call = boom
    try {
      out.push(use())
    } finally {
      delete own.call
    }
    const plain = { configurable: true, writable: true, enumerable: false }
    Object.defineProperty(Object.prototype, 'hasOwnProperty', {
      ...plain,
      value: boom,
    })
    try {
      out.push(use())
    } finally {
      Object.defineProperty(Object.prototype, 'hasOwnProperty', {
        ...plain,
        value: own,
      })
    }
    const has = Object.hasOwn
    Object.hasOwn = boom
    try {
      out.push(use())
    } finally {
      Object.hasOwn = has
    }
    return out
  }

  it('the apparatus: a live lookup does break', () => {
    expect(() =>
      tampered(() => Object.prototype.hasOwnProperty.call({}, 'a'))
    ).toThrow('tampered')
    expect(Object.prototype.hasOwnProperty.call({ a: 1 }, 'a')).toBe(true)
  })

  for (const shared of [false, true])
    it(`does not break a checked call, ==, Is or a truth test (${
      shared ? 'a shared' : "the file's own"
    } runtime)`, () => {
      const f = compile(
        `function f(args = { x: 0, pos: { y: 0 } }, b = '') {
  const o = new Object(b)
  return [args.x, args.pos.y, o == 'k', Is({ a: [1] }, { a: [1] }), IsNot({ a: 1 }, { b: 1 }), !o]
}`,
        'f',
        shared
      )
      const want = [1, 0, true, true, true, false]
      expect(f({ x: 1 }, 'k')).toEqual(want)
      expect(tampered(() => f({ x: 1, pos: {} }, 'k'))).toEqual([
        want,
        want,
        want,
      ])
      const refused = tampered(() => f({ x: 'one' }, 'k'))
      expect(refused.map((r) => r.path?.endsWith('f.args.x'))).toEqual([
        true,
        true,
        true,
      ])
    })

  it("does not break tjs-lang/runtime's Is", () => {
    expect(
      tampered(() => [
        sharedIs({ a: { b: 1 } }, { a: { b: 1 } }),
        sharedIs({ a: undefined }, { b: undefined }),
      ])
    ).toEqual([
      [true, false],
      [true, false],
      [true, false],
    ])
  })

  it('works in an engine that has no Object.hasOwn (before 2022)', () => {
    const has = Object.hasOwn
    ;(Object as any).hasOwn = undefined
    let place: Fn
    try {
      place = new Function(
        `${tjs(PLACE, { runTests: false }).code}\nreturn place`
      )()
    } finally {
      Object.hasOwn = has
    }
    expect(place({ x: 5, constructor: 1 })).toEqual({
      x: 5,
      constructor: 1,
      y: 0,
    })
    expect(isMonadicError(place(JSON.parse('{"__proto__":1}')))).toBe(true)
  })
})
