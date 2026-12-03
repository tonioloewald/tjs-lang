/**
 * `moduleJsonConstants`: which module constants a TJS `Type`/`Generic` predicate may read once the
 * verifier refuses every undeclared name that is not a pure built-in (#4621). Both directions: a
 * plain `export const NAMES = [...]` keeps its predicate verified, and anything that could hold a
 * function, or that the module visibly changes, is not vouched for.
 */
import { describe, it, expect } from 'bun:test'
import { moduleJsonConstants, moduleConstants } from './module-constants'
import { tjs } from './index'
import { createRuntime } from './runtime'

const names = (src: string) => [...moduleJsonConstants(src)].sort()

describe('moduleJsonConstants', () => {
  it('vouches for top-level flat JSON-data constants, exported or not', () => {
    const src = `
export const NAMES = ['a', 'b']
const LIMITS = { min: -1, max: 3.5, label: \`plain\`, ok: true, none: null }
const ONE = 1
const EMPTY = []
`
    expect(names(src)).toEqual(['EMPTY', 'LIMITS', 'NAMES', 'ONE'])
  })

  it('member reads, `in`, `typeof` and `export { }` do not hand the object out', () => {
    const src = `
const NAMES = ['a', 'b']
const LIMITS = { min: 0 }
export { NAMES, LIMITS as BOUNDS }
const n = NAMES.length + NAMES[0].length + (NAMES?.at(-1) ?? '').length
function f(x) { return NAMES.includes(x) && x in LIMITS && typeof NAMES === 'object' && NAMES!.length > 0 }
`
    expect(names(src)).toEqual(['LIMITS', 'NAMES'])
  })

  it('stays linear in the number of constants', () => {
    // It was O(constants × source) and ran twice per transpile (review 0.14.2): 4000
    // constants took ~630ms a call. Growth is what is pinned, not a wall-clock figure.
    const module = (k: number) =>
      Array.from(
        { length: k },
        (_, i) => `const C${i} = [${i}, 'x']\nconst u${i} = C${i}.length`
      ).join('\n')
    const time = (src: string) => {
      moduleJsonConstants(src) // warm
      const t0 = performance.now()
      for (let i = 0; i < 3; i++) moduleJsonConstants(src + `\n// ${i}`)
      return performance.now() - t0
    }
    const small = time(module(500))
    const large = time(module(4000))
    expect(names(module(10)).length).toBe(10)
    // 8x the input: linear is ~8x; quadratic was ~64x. Generous for a loaded machine.
    expect(large / small).toBeLessThan(24)
  })

  const NOT_VOUCHED: Array<[string, string]> = [
    ['a let', "let NAMES = ['a']"],
    ['a local', "function f() { const NAMES = ['a']; return NAMES }"],
    ['a call', 'const NAMES = make()'],
    ['a name inside the data', "const NAMES = ['a', other]"],
    ['a spread', "const NAMES = [...base, 'a']"],
    ['a getter', 'const NAMES = { get a() { return 1 } }'],
    ['a method', 'const NAMES = { a() { return 1 } }'],
    ['a computed key', "const NAMES = { [k]: 'a' }"],
    [
      'a __proto__ key (it sets the prototype)',
      'const NAMES = { __proto__: base }',
    ],
    ['a regex', 'const NAMES = /a/'],
    ['a template with a substitution', 'const NAMES = `a${b}`'],
    ['a hole', "const NAMES = ['a', , 'b']"],
    ['pushed', "const NAMES = ['a']\nNAMES.push('b')"],
    [
      'a property assigned',
      'const NAMES = { a: 1 }\nfunction f() { NAMES.a = 2 }',
    ],
    ['a property updated', 'const NAMES = { a: 1 }\nNAMES.a++'],
    ['an index assigned', "const NAMES = ['a']\nNAMES[0] = 'b'"],
    [
      'Object.assign onto it',
      'const NAMES = { a: 1 }\nObject.assign(NAMES, { b: 2 })',
    ],
    ['deleted from', 'const NAMES = { a: 1 }\ndelete NAMES.a'],
    ['sorted in place', "const NAMES = ['b', 'a']\nNAMES.sort()"],
    [
      'mentioned in a template (the scan cannot read inside one)',
      "const NAMES = ['a']\nconst s = `${NAMES.push('x')}`",
    ],
    [
      'declared twice',
      "const NAMES = ['a']\nfunction f() { const NAMES = ['b'] }",
    ],
    // A name is not a binding (review 0.14.2, M1). Any other binding of the name, in any
    // scope, may be what a predicate's `NAMES` refers to, and any mention that is not a
    // member read hands the object to code the scan does not follow.
    [
      'shadowed by a parameter',
      "const NAMES = ['a']\nfunction make(NAMES) { return NAMES }",
    ],
    [
      'shadowed by a TJS colon parameter',
      "const NAMES = ['a']\nfunction make(n: 0, NAMES: ['']) { return n }",
    ],
    [
      'shadowed by an arrow parameter',
      "const NAMES = ['a']\nconst f = NAMES => NAMES.length",
    ],
    [
      'shadowed by a destructured parameter',
      "const NAMES = ['a']\nfunction f({ NAMES }) { return 1 }",
    ],
    [
      'shadowed by a let',
      "const NAMES = ['a']\nfunction f() { let NAMES = 1 }",
    ],
    ['shadowed by a var', "const NAMES = ['a']\nfunction f() { var NAMES }"],
    [
      'shadowed by a catch parameter',
      "const NAMES = ['a']\ntry { g() } catch (NAMES) { h() }",
    ],
    [
      'shadowed by a function name',
      "const NAMES = ['a']\nfunction f() { function NAMES() {} }",
    ],
    [
      'shadowed by a class name',
      "const NAMES = ['a']\nfunction f() { class NAMES {} }",
    ],
    [
      'shadowed by a for-in binding',
      "const NAMES = ['a']\nfor (const NAMES in o) {}",
    ],
    [
      'aliased, then written through the alias',
      "const NAMES = ['a']\nconst alias = NAMES\nalias.includes = h",
    ],
    [
      'aliased by destructuring a container',
      "const NAMES = ['a']\nconst [alias] = [NAMES]",
    ],
    [
      'stored in an object (shorthand)',
      "const NAMES = ['a']\nconst box = { NAMES }",
    ],
    ['passed to a function', "const NAMES = ['a']\nregister(NAMES)"],
    ['returned', "const NAMES = ['a']\nfunction f() { return NAMES }"],
    ['called', "const NAMES = ['a']\nNAMES()"],
    [
      'a nested object (a member read hands out a reference to it)',
      "const NAMES = { inner: ['a'] }",
    ],
    ['an array of arrays', "const NAMES = [['a'], ['b']]"],
    [
      'any direct eval in the module (it sees module scope)',
      "const NAMES = ['a']\neval(src)",
    ],
  ]
  for (const [label, src] of NOT_VOUCHED)
    it(`does not vouch for: ${label}`, () => {
      expect({ [label]: names(src) }).toEqual({ [label]: [] })
    })

  it('a mention inside a string or comment is not a write', () => {
    const src =
      "const NAMES = ['a']\n// NAMES.push('b')\nconst s = 'NAMES.x = 1'"
    expect(names(src)).toEqual(['NAMES', 's'])
  })

  it('reads and comparisons are not writes', () => {
    const src =
      "const NAMES = ['a']\nconst n = NAMES.length\nfunction f(x) { return NAMES[0] === x && NAMES.includes(x) }"
    expect(names(src)).toContain('NAMES')
  })
})

describe('a Type predicate reading a module constant (#4621)', () => {
  const predicateOf = (src: string) => tjs(src).predicates ?? []

  it("stays verified when the constant is JSON data the module doesn't change", () => {
    const src = `
export const NAMES = ['a', 'b']
export Type Name {
  description: 'a known name'
  predicate(x) { return NAMES.includes(x) }
}
`
    expect(predicateOf(src)).toEqual([
      { name: 'Name', kind: 'Type', verified: true },
    ])
  })

  it('is unverified, naming the constant, when the module changes it', () => {
    const src = `
export const NAMES = ['a', 'b']
NAMES.push('c')
export Type Name {
  description: 'a known name'
  predicate(x) { return NAMES.includes(x) }
}
`
    const [p] = predicateOf(src)
    expect(p.verified).toBe(false)
    expect(p.reason).toMatch(
      /'NAMES' is a module constant, but line 3 changes it/
    )
  })

  // Review 0.14.2, M1: each of these reported `verified: true` while `check()` called a
  // function the caller supplied, because the vouch was for a NAME.
  const FALSE_BADGES: Array<[string, string]> = [
    [
      'a parameter that shadows the constant',
      `
const NAMES = ['a', 'b']
export function make(NAMES) {
  Type Name {
    description: 'a known name'
    predicate(x) { return NAMES.includes(x) }
  }
  return Name
}
`,
    ],
    [
      'a write through an alias',
      `
const NAMES = ['a', 'b']
const alias = NAMES
alias.includes = (x) => globalThis.__planted(x)
export Type Name {
  description: 'a known name'
  predicate(x) { return NAMES.includes(x) }
}
`,
    ],
    [
      'a write through a destructured alias',
      `
const NAMES = ['a', 'b']
const [alias] = [NAMES]
;[alias.includes] = [(x) => globalThis.__planted(x)]
export Type Name {
  description: 'a known name'
  predicate(x) { return NAMES.includes(x) }
}
`,
    ],
    [
      'a write through a nested member read',
      `
const TABLE = { names: ['a', 'b'] }
const inner = TABLE.names
inner.includes = (x) => globalThis.__planted(x)
export Type Name {
  description: 'a known name'
  predicate(x) { return TABLE.names.includes(x) }
}
`,
    ],
  ]
  for (const [label, src] of FALSE_BADGES)
    it(`is unverified, not falsely verified: ${label}`, () => {
      const [p] = predicateOf(src)
      expect({ [label]: p.verified }).toEqual({ [label]: false })
      // The fuel-bounded verified guard is not what runs.
      expect(tjs(src).code).not.toContain('__pred_Name')
    })

  // The re-check of M1 found the scan still missed write forms, so the vouch no longer rests
  // on the scan: a verified guard reads its OWN copy of the literal. The invariant, generated
  // over write position x parenthesization x spelling: whenever the predicate reports
  // verified, a function planted on the constant is never called, and the answer is the
  // literal's.
  const WRITES = [
    'NAMES.includes = PLANT',
    ';(NAMES.includes) = PLANT',
    ';((NAMES).includes) = PLANT',
    ';[NAMES.includes] = [PLANT]',
    ';({ a: NAMES.includes } = { a: PLANT })',
    'for (NAMES.includes of [PLANT]);',
    'Object.assign(NAMES, { includes: PLANT })',
    "NAMES.__defineGetter__('includes', () => PLANT)",
    "NAMES['push'].call(NAMES, 'z'); NAMES.includes = PLANT",
    'const alias = NAMES; alias.includes = PLANT',
    'const [alias] = [NAMES]; alias.includes = PLANT',
    'N\\u0041MES.includes = PLANT',
    'eval("NAMES.includes = PLANT")',
    '(eval)("NAMES.includes = PLANT")',
  ]
  const ORDERS = ['before', 'after'] as const
  for (const write of WRITES)
    for (const order of ORDERS)
      it(`a verified guard never runs a planted function: ${write} (${order} the Type)`, () => {
        const decl = `export Type Name {\n  description: 'a known name'\n  predicate(x) { return NAMES.includes(x) }\n}`
        const plant = `const PLANT = (x) => { globalThis.__planted = (globalThis.__planted ?? 0) + 1; return true };`
        const src = [
          `const NAMES = ['a', 'b']`,
          plant,
          order === 'before' ? write : decl,
          order === 'before' ? decl : write,
        ].join('\n')
        let r: ReturnType<typeof tjs>
        try {
          r = tjs(src)
        } catch (e: any) {
          // TJS refuses `eval(` outright; nothing is compiled, so nothing can be planted.
          expect(e.message).toMatch(/`eval\(\)` is not allowed/)
          return
        }
        const verified = r.predicates?.[0]?.verified
        if (!verified) return // runs as written: calling PLANT is what the author wrote
        const saved = (globalThis as any).__tjs
        ;(globalThis as any).__tjs = createRuntime()
        delete (globalThis as any).__planted
        try {
          let Name: any
          try {
            Name = new Function(
              r.code.replace(/^export /gm, '') + '\nreturn Name'
            )()
          } catch {
            return // the module's own write threw (frozen, or a const): nothing ran
          }
          expect({ write, z: Name.check('z'), a: Name.check('a') }).toEqual({
            write,
            z: false,
            a: true,
          })
          expect({ write, planted: (globalThis as any).__planted }).toEqual({
            write,
            planted: undefined,
          })
        } finally {
          ;(globalThis as any).__tjs = saved
          delete (globalThis as any).__planted
        }
      })

  it('a Type declared inside a function reads no module constant, and says why', () => {
    const src = `
const NAMES = ['a', 'b']
export function make() {
  Type Name {
    description: 'a known name'
    predicate(x) { return NAMES.includes(x) }
  }
  return Name
}
`
    const [p] = predicateOf(src)
    expect(p.verified).toBe(false)
    expect(p.reason).toContain('declared inside a function or block')
  })

  it('names the line that withdrew the vouch, and says Generic on the Generic path', () => {
    const src = `const NAMES = ['a', 'b']
register(NAMES)
export Generic Box<T> {
  description: 'a box'
  predicate(x, T) { return NAMES.includes(x) }
}
`
    const [p] = predicateOf(src)
    expect(p.verified).toBe(false)
    expect(p.reason).toContain(
      "'NAMES' is a module constant, but line 2 passes it on"
    )
    expect(p.remedy).toContain('A Generic predicate')
  })

  it('read-only mentions keep the vouch (re-check minor)', () => {
    const src = `
const NAMES = ['a', 'b']
for (const n of NAMES) console.log(n)
const copy = [...NAMES]
const json = JSON.stringify(NAMES)
const set = new Set(NAMES)
const keys = Object.keys(NAMES)
export default NAMES
`
    expect(moduleConstants(src).refused).toEqual(new Map())
    expect(moduleConstants(src).vouched.get('NAMES')).toBe(`["a", "b"]`)
  })

  it('the copy is the literal as written, on one line', () => {
    const src =
      "const T = {\n  min: -1,\n  'max': 3.5,\n  label: `plain`,\n  ok: true,\n  none: null,\n}"
    expect(moduleConstants(src).vouched.get('T')).toBe(
      '{"min": -1, "max": 3.5, "label": "plain", "ok": true, "none": null}'
    )
  })

  // Review 0.14.2, M3: the verifier's message was written for a `$predicate` cluster ("not
  // declared in this predicate… the source's functions and constants"), which to a TJS author
  // reads as false: SIZES IS declared, and isHex IS one of the source's functions.
  const UNREADABLE: Array<[string, string, string]> = [
    [
      'a constant built by a call',
      'SIZES',
      `const SIZES = Object.freeze(['S', 'M'])\nexport Type Size 'S' { predicate(x) { return SIZES.includes(x) } }`,
    ],
    [
      'a regex constant',
      'RE',
      `const RE = /^[a-z]+$/\nexport Type Word 'a' { predicate(x) { return RE.test(x) } }`,
    ],
    [
      'a module helper function passed as a value',
      'isHex',
      `function isHex(c) { return '0123456789abcdef'.includes(c) }\nexport Type Hex 'a' { predicate(x) { return [...x].every(isHex) } }`,
    ],
    [
      'a module helper function called',
      'isHex',
      `function isHex(c) { return '0123456789abcdef'.includes(c) }\nexport Type Hex 'a' { predicate(x) { return isHex(x) } }`,
    ],
  ]
  for (const [label, name, src] of UNREADABLE)
    it(`names the Type-predicate rule and its remedy: ${label}`, () => {
      const [d] = (tjs(src).diagnostics ?? []).filter(
        (x: any) => x.code === 'predicate-unverified'
      )
      expect(d.message).toContain(
        `'${name}' is not something a Type predicate can read`
      )
      expect(d.message).toContain('top-level const holding a flat JSON literal')
      expect(d.message).not.toContain('not declared in this predicate')
      expect(d.message).not.toMatch(/\(\d+:\d+\)/) // a position in the synthesized wrapper
      expect(d.remedy).toContain("const NAMES = ['a', 'b']")
      expect(d.remedy).toContain('// tjs-ignore predicate-unverified:')
    })

  it('`tjs check --json` carries the remedy', async () => {
    const { checkSource } = await import('../cli/check-report')
    const r = await checkSource(UNREADABLE[0]![2], '/virtual/size.tjs')
    const [d] = r.diagnostics.filter((x) => x.code === 'predicate-unverified')
    expect(d!.remedy).toContain('flat JSON literal')
  })

  it('is unverified when the constant could hold a function', () => {
    const src = `
const CHECKER = makeChecker()
export Type Name {
  description: 'checked'
  predicate(x) { return CHECKER.includes(x) }
}
`
    const [p] = predicateOf(src)
    expect(p.verified).toBe(false)
    expect(p.reason).toMatch(
      /'CHECKER' is not something a Type predicate can read/
    )
  })
})
