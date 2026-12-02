/**
 * Discriminated unions (#45): a `Union` names a closed set of TYPES as well as of values.
 *
 * Measured at 0.14.0, after the annotation half (`s: Circle | Rect`) and dispatch had landed:
 *
 *     Union Shape 'a shape' { Circle, Rect }      circle -> rejected   (members read as VALUES)
 *     const Shape = Union('kind', { circle: … })  { kind: 'tri' } -> accepted, null -> THROWS
 *
 * The block form compared `Circle` and `Rect` with `==`, so no shape could ever be a member and
 * a closed set of types could not be named — which is what a totality check would have to
 * consult. The function form, documented as a discriminated union, was a one-member VALUE union
 * whose member was the variants object, so its check accepted nothing; and since an annotation
 * naming a `const` was unresolvable, a parameter typed with it was not checked at all, and a
 * body reading `shape.kind` threw a raw TypeError on `null` instead of returning an error.
 *
 * Every row runs EMITTED code, with and without a shared runtime installed (the inline stub
 * always wins in emitted code, so both modes must agree), and the function form is also held to
 * the library's `Union` (src/types/Type.ts) on one corpus.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'
import { createRuntime, Union as RealUnion, Type as RealType } from './runtime'

const isErr = (v: unknown) =>
  !!v && typeof v === 'object' && (v as any).name === 'MonadicError'

const MODES = [
  ['standalone', false],
  ['shared runtime', true],
] as const

/** Transpile, then run with the import lines removed and `params` bound in their place. */
function run(
  src: string,
  names: string[],
  shared: boolean,
  params: Record<string, unknown> = {}
): any {
  const { code } = tjs(src, { filename: 'du.tjs', runTests: false })
  const body = code.replace(/^import[^\n]*\n/gm, '').replace(/^export /gm, '')
  const g = globalThis as any
  const saved = g.__tjs
  try {
    if (shared) g.__tjs = createRuntime()
    else delete g.__tjs
    const keys = Object.keys(params)
    return new Function(...keys, `${body}\nreturn { ${names.join(', ')} }`)(
      ...keys.map((k) => params[k])
    )
  } finally {
    g.__tjs = saved
  }
}

// `kind: Exactly(…)` is the discriminant: without it `kind: 'circle'` is an example meaning
// "a string", and a rect-shaped circle would satisfy Circle (DOCS-TJS.md says so).
const SHAPES = `Type Circle { example: { kind: Exactly('circle'), r: 0.0 } }
Type Rect { example: { kind: Exactly('rect'), w: 0.0, h: 0.0 } }
`
const circle = { kind: 'circle', r: 2 }
const rect = { kind: 'rect', w: 3, h: 4 }
const tri = { kind: 'tri', a: 1 }

describe('Union block form: members that name Types are type members (#45)', () => {
  for (const [mode, shared] of MODES) {
    describe(mode, () => {
      it('accepts each member type and refuses everything else', () => {
        const { Shape } = run(
          `${SHAPES}Union Shape 'a 2D shape' { Circle, Rect }`,
          ['Shape'],
          shared
        )
        expect(Shape.check(circle)).toBe(true)
        expect(Shape.check(rect)).toBe(true)
        expect(Shape.check(tri)).toBe(false)
        expect(Shape.check({ kind: 'circle' })).toBe(false) // missing r
        expect(Shape.check(null)).toBe(false)
        expect(Shape.check(undefined)).toBe(false)
        expect(Shape.check(42)).toBe(false)
        expect(Shape(circle)).toBe(true) // callable, like every runtime type
      })

      it('an annotation naming it is enforced, and null is an error, never a throw', () => {
        const { area } = run(
          `${SHAPES}Union Shape 'a 2D shape' { Circle, Rect }
function area(s: Shape) {
  return s.kind == 'circle' ? 3 * s.r * s.r : s.w * s.h
}`,
          ['area'],
          shared
        )
        expect(area(circle)).toBe(12)
        expect(area(rect)).toBe(12)
        expect(isErr(area(tri))).toBe(true)
        expect(isErr(area(null))).toBe(true)
        expect(isErr(area(42))).toBe(true)
      })

      it('`|`, commas, newlines and the inline form all mean the same set', () => {
        for (const decl of [
          `Union Shape 'a 2D shape' { Circle | Rect }`,
          `Union Shape 'a 2D shape' {\n  Circle\n  Rect\n}`,
          `Union Shape 'a 2D shape' {\n  Circle,\n  Rect,\n}`,
          `Union Shape 'a 2D shape' Circle | Rect`,
        ]) {
          const { Shape } = run(`${SHAPES}${decl}`, ['Shape'], shared)
          expect([decl, Shape.check(circle), Shape.check(tri)]).toEqual([
            decl,
            true,
            false,
          ])
        }
      })

      it('a member Type may be declared AFTER the Union (read when checked)', () => {
        const { Shape, area } = run(
          `Union Shape 'a 2D shape' { Circle, Rect }
function area(s: Shape) { return 1 }
${SHAPES}`,
          ['Shape', 'area'],
          shared
        )
        expect(Shape.check(circle)).toBe(true)
        expect(Shape.check(tri)).toBe(false)
        expect(area(rect)).toBe(1)
        expect(isErr(area(tri))).toBe(true)
      })

      it('a mixed block: a literal is a value, a Type is a type', () => {
        const { MaybeShape } = run(
          `${SHAPES}Union MaybeShape 'a shape, or none' { Circle | 'none' }`,
          ['MaybeShape'],
          shared
        )
        expect(MaybeShape.check('none')).toBe(true)
        expect(MaybeShape.check(circle)).toBe(true)
        expect(MaybeShape.check('other')).toBe(false)
        expect(MaybeShape.check(rect)).toBe(false)
        // A type member is not a VALUE member: the Type object itself is not a shape.
        const { MaybeShape: M2, Circle } = run(
          `${SHAPES}Union MaybeShape 'x' { Circle | 'none' }`,
          ['MaybeShape', 'Circle'],
          shared
        )
        expect(M2.check(Circle)).toBe(false)
      })

      it('Enum, Union and FunctionPredicate members are types too', () => {
        const { U } = run(
          `Enum Color 'c' {\n  Red = 'red'\n}
Union Dir 'd' 'up' | 'down'
Union U 'u' { Color | Dir | 0 }`,
          ['U'],
          shared
        )
        expect(U.check('red')).toBe(true)
        expect(U.check('up')).toBe(true)
        expect(U.check(0)).toBe(true)
        expect(U.check('blue')).toBe(false)
        expect(U.check(1)).toBe(false)
      })

      it('exposes its members and describes itself as anyOf', () => {
        const { Shape, Circle, Rect } = run(
          `${SHAPES}Union Shape 'a 2D shape' { Circle, Rect }
const _s = Shape.toJSONSchema()`,
          ['Shape', 'Circle', 'Rect'],
          shared
        )
        expect(Shape.values).toEqual([Circle, Rect])
        expect(Shape.values[0]).toBe(Circle)
        expect(Shape.toJSONSchema()).toEqual({
          anyOf: [Circle.toJSONSchema(), Rect.toJSONSchema()],
        })
      })

      it('a recursive union checks deep and cyclic data off the JS stack', () => {
        // Through the recursive-Type solver, as `Type Tree = Leaf | Branch` is. Recursing on
        // the stack refused a valid 5000-deep tree in Bun (fewer in Node) and every cycle.
        const { Tree } = run(
          `Type Leaf { example: { kind: Exactly('leaf'), value: 0 } }
Type Branch { example: { kind: Exactly('branch'), kids: [Tree] } }
Union Tree 'a tree' { Leaf, Branch }`,
          ['Tree'],
          shared
        )
        const nest = (leaf: unknown) => {
          let t: any = leaf
          for (let i = 0; i < 20000; i++) t = { kind: 'branch', kids: [t] }
          return t
        }
        expect(Tree.check(nest({ kind: 'leaf', value: 1 }))).toBe(true)
        expect(Tree.check(nest({ kind: 'leaf', value: 'x' }))).toBe(false)
        const cyc: any = { kind: 'branch', kids: [] }
        cyc.kids.push(cyc, { kind: 'leaf', value: 2 })
        expect(Tree.check(cyc)).toBe(true)
        cyc.kids.push({ kind: 'leaf' })
        expect(Tree.check(cyc)).toBe(false)
      })

      it('an imported binding is a type member when it is a runtime type', () => {
        const src = `import { Circle } from './shapes'
Type Rect { example: { kind: Exactly('rect'), w: 0.0, h: 0.0 } }
Union Shape 'a 2D shape' { Circle, Rect }`
        const ImportedCircle = RealType('Circle', undefined, {
          kind: 'circle',
          r: 1.5,
        })
        const { Shape } = run(src, ['Shape'], shared, {
          Circle: ImportedCircle,
        })
        expect(Shape.check({ kind: 'circle', r: 2 })).toBe(true)
        expect(Shape.check({ kind: 'circle', r: 'x' })).toBe(false)
        expect(Shape.check(rect)).toBe(true)
        // ...and, when it turns out NOT to be a type, a value member — never a crash.
        const { Shape: S2 } = run(src, ['Shape'], shared, { Circle: 'round' })
        expect(S2.check('round')).toBe(true)
        expect(S2.check(rect)).toBe(true)
        expect(S2.check(circle)).toBe(false)
      })
    })
  }

  it('a literal-only Union compiles exactly as before (eager values, no thunk)', () => {
    const { code } = tjs(`Union Dir 'a direction' { 'up' | 'down' }`, {
      runTests: false,
    })
    expect(code).toContain(`__tjs_rt.Union('a direction', ['up', 'down'])`)
  })

  it('a literal containing `|`, `,` or `}` is one member, byte-identical', () => {
    // The splitter was `input.split('|')` and the block end a raw brace count, so a member
    // MENTIONING the syntax was cut apart (literal-blindness, the repo's dominant defect).
    const src = `Union Odd 'odd' { 'a|b' | 'c,d' | '}' }`
    expect(tjs(src, { runTests: false }).code).toContain(`['a|b', 'c,d', '}']`)
    const { Odd } = run(src, ['Odd'], false)
    expect(Odd.check('a|b')).toBe(true)
    expect(Odd.check('c,d')).toBe(true)
    expect(Odd.check('}')).toBe(true)
    expect(Odd.check('a')).toBe(false)
  })

  it('an identifier that is neither declared nor imported is a transpile error', () => {
    expect(() =>
      tjs(`${SHAPES}Union Shape 'a 2D shape' { Circle, Triangle }`, {
        runTests: false,
      })
    ).toThrow(/Triangle/)
  })

  it('`undefined`, `NaN` and `Infinity` are values, not undeclared names', () => {
    const { U } = run(
      `${SHAPES}Union U 'u' { Circle | undefined | Infinity | NaN }`,
      ['U'],
      false
    )
    expect(U.check(undefined)).toBe(true)
    expect(U.check(Infinity)).toBe(true)
    expect(U.check(circle)).toBe(true)
    expect(U.check(0)).toBe(false)
  })
})

const FN_FORM = `const Shape = Union('kind', {
  circle: { radius: 1.5 },
  rectangle: { width: 1.5, height: 1.5 },
})
`

describe('Union function form: a discriminated union (#45)', () => {
  for (const [mode, shared] of MODES) {
    describe(mode, () => {
      it('the discriminant must name a variant, and the value must fit it', () => {
        const { Shape } = run(FN_FORM, ['Shape'], shared)
        expect(Shape.check({ kind: 'circle', radius: 2 })).toBe(true)
        expect(
          Shape.check({ kind: 'rectangle', width: 3, height: 4, extra: 1 })
        ).toBe(true)
        expect(Shape.check({ kind: 'tri', a: 1 })).toBe(false)
        expect(Shape.check({ kind: 'circle' })).toBe(false)
        expect(Shape.check({ kind: 'circle', radius: 'big' })).toBe(false)
        expect(Shape.check({ radius: 2 })).toBe(false)
        // Not an own variant: a prototype key must not count as one.
        expect(Shape.check({ kind: 'toString' })).toBe(false)
        expect(Shape.check({ kind: 'constructor' })).toBe(false)
      })

      it('null, undefined and non-objects are refused, never thrown on', () => {
        const { Shape } = run(FN_FORM, ['Shape'], shared)
        for (const v of [null, undefined, 42, 'circle', [], true])
          expect(Shape.check(v)).toBe(false)
      })

      it('an annotation naming it is enforced', () => {
        const { area } = run(
          `${FN_FORM}function area(shape: Shape) {
  return shape.kind == 'circle' ? shape.radius : shape.width * shape.height
}`,
          ['area'],
          shared
        )
        expect(area({ kind: 'circle', radius: 2 })).toBe(2)
        expect(area({ kind: 'rectangle', width: 3, height: 4 })).toBe(12)
        expect(isErr(area({ kind: 'tri', a: 1 }))).toBe(true)
        expect(isErr(area(null))).toBe(true)
      })

      it('a variant may be a declared Type', () => {
        const { Shape } = run(
          `${SHAPES}const Shape = Union('kind', { circle: Circle, rect: Rect })`,
          ['Shape'],
          shared
        )
        expect(Shape.check(circle)).toBe(true)
        expect(Shape.check(rect)).toBe(true)
        expect(Shape.check({ kind: 'circle', w: 1, h: 1 })).toBe(false)
      })

      it('describes itself as oneOf, the discriminant a const in each variant', () => {
        const { Shape } = run(
          `${FN_FORM}const _s = Shape.toJSONSchema()`,
          ['Shape'],
          shared
        )
        const s = Shape.toJSONSchema()
        expect(s.oneOf).toHaveLength(2)
        expect(s.oneOf[0].properties.kind).toEqual({ const: 'circle' })
        expect(s.oneOf[0].properties.radius).toEqual({ type: 'number' })
        expect(s.oneOf[0].required).toEqual(['kind', 'radius'])
        expect(s.oneOf[1].properties.kind).toEqual({ const: 'rectangle' })
        expect(Shape.discriminant).toBe('kind')
        expect(Object.keys(Shape.variants)).toEqual(['circle', 'rectangle'])
      })

      it('also works named through a Type declaration', () => {
        const { area } = run(
          `Type Shape { example: Union('kind', { circle: { radius: 1.5 } }) }
function area(s: Shape) { return s.radius }`,
          ['area'],
          shared
        )
        expect(area({ kind: 'circle', radius: 2 })).toBe(2)
        expect(isErr(area({ kind: 'square' }))).toBe(true)
      })
    })
  }

  it('any const built by a type combinator works as an annotation', () => {
    // The same mechanism, so `const MaybeEmail = Nullable(TEmail)` no longer needs a `Type`
    // declaration around it to be checked (guides/examples/tjs/built-in-types.md said so).
    const src = `import { Nullable, TEmail } from 'tjs-lang'
const MaybeEmail = Nullable(TEmail)
function assign(manager: MaybeEmail) { return manager == null ? 'none' : manager }`
    expect(
      (tjs(src, { runTests: false }).warnings ?? []).filter((w) =>
        String(w).includes('could not be resolved')
      )
    ).toEqual([])
    const { Nullable, TEmail } = require('./runtime')
    const { assign } = run(src, ['assign'], false, { Nullable, TEmail })
    expect(assign(null)).toBe('none')
    expect(assign('grace@example.com')).toBe('grace@example.com')
    expect(isErr(assign('grace'))).toBe(true)
  })

  it('a function called before the const is initialised is unchecked, not a crash', () => {
    // TDZ: `const` is unreadable until its line runs; the sentinel keeps the guard off it.
    const { early } = run(
      `const early = area({ kind: 'tri' })
function area(s: Shape) { return 'ran' }
const Shape = Union('kind', { circle: { radius: 1.5 } })`,
      ['early'],
      false
    )
    expect(early).toBe('ran')
  })

  it('a const that is not a runtime type stays unchecked, and does not crash', () => {
    const { f } = run(
      `const notAType = Math.max(1, 2)\nfunction f(x: notAType) { return x }`,
      ['f'],
      false
    )
    expect(f('anything')).toBe('anything')
  })

  it('a const with a literal value still warns that it is not a type', () => {
    const { warnings } = tjs(
      `const LIMIT = 5\nfunction f(x: LIMIT) { return x }`,
      {
        runTests: false,
      }
    )
    expect(
      (warnings ?? []).some((w) => String(w).includes('could not be resolved'))
    ).toBe(true)
  })
})

/**
 * The library's `Union` and the emitted stub answer the same question on one corpus. The stub
 * is what emitted code runs (docs/type-identity.md); the library is what `import { Union }`
 * gives a host. Asserted row by row, so a divergence names its case.
 */
describe('Union: the inline stub and the library agree', () => {
  const VALUES: unknown[] = [
    { kind: 'circle', radius: 2 },
    { kind: 'circle', radius: 2.5 },
    { kind: 'circle', radius: 2, extra: true },
    { kind: 'square', side: 2 },
    { kind: 'square', side: 2.5 },
    { kind: 'square' },
    { kind: 'tri' },
    { kind: 'toString' },
    { kind: Object('circle'), radius: 1 },
    { kind: 1 },
    {},
    null,
    undefined,
    42,
    'circle',
    [],
    'none',
  ]

  it('the discriminated form', () => {
    const variants = { circle: { radius: 1.5 }, square: { side: 1 } }
    const { S } = run(
      `const S = Union('kind', { circle: { radius: 1.5 }, square: { side: 1 } })`,
      ['S'],
      false
    )
    const real = RealUnion('kind', variants as any)
    for (const v of VALUES)
      expect([v, S.check(v) === true]).toEqual([v, real.check(v) === true])
    // Agreement is vacuous if both refuse everything — which is what they did before #45.
    expect(VALUES.filter((v) => S.check(v) === true).length).toBe(5)
  })

  it('a union of types and values', () => {
    const { S } = run(
      `Type Circle { example: { kind: Exactly('circle'), radius: 1.5 } }
Type Square { example: { kind: Exactly('square'), side: 1 } }
Union S 's' { Circle | Square | 'none' }`,
      ['S'],
      false
    )
    const real = RealUnion('s', [
      RealType('Circle', undefined, {
        kind: RealUnion('c', ['circle']),
        radius: 1.5,
      }),
      RealType('Square', undefined, {
        kind: RealUnion('s', ['square']),
        side: 1,
      }),
      'none',
    ])
    for (const v of VALUES)
      expect([v, S.check(v) === true]).toEqual([v, real.check(v) === true])
    expect(VALUES.filter((v) => S.check(v) === true).length).toBe(5)
  })

  it('the library form never throws on a non-object either', () => {
    const real = RealUnion('kind', { circle: { radius: 1.5 } } as any)
    for (const v of [null, undefined, 0, '', [], Symbol('s')])
      expect(real.check(v)).not.toBe(true)
  })
})

/**
 * A file whose only unions are all-literal declarations carries a small value-only `Union`
 * (no type members, thunks, variants or `__match`), so a value union costs what it did before
 * #45. Two copies of one rule stay honest only by being run side by side.
 */
describe('the value-only inline Union agrees with the full one', () => {
  const LIT = `Union D 'd' { 'a' | 1 | true | null | undefined }
const _s = D.toJSONSchema()`
  const FULL = `${LIT}\nconst _x = Union('x', ['y'])`

  it('the two files really carry different stubs', () => {
    expect(tjs(LIT, { runTests: false }).code).not.toContain('variants:o')
    expect(tjs(FULL, { runTests: false }).code).toContain('variants:o')
  })

  it('same verdicts, values and schema', () => {
    const { D: small } = run(LIT, ['D'], false)
    const { D: full } = run(FULL, ['D'], false)
    for (const v of [
      'a',
      Object('a'),
      1,
      Object(1),
      true,
      null,
      undefined,
      'b',
      0,
      false,
      {},
    ])
      expect([v, small.check(v)]).toEqual([v, full.check(v)])
    expect(small.check(undefined)).toBe(true)
    expect(small.values).toEqual(full.values)
    expect(small.toJSONSchema()).toEqual(full.toJSONSchema())
  })
})
