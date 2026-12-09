/**
 * Compile-time builders: a chain on a builder in an agent's source is run by the transpiler,
 * and the agent carries what it built as data (`src/lang/builders.ts`).
 *
 * Held here: what is built is exactly what the library builds; what depends on a run-time
 * value is refused where it is written; the library's own complaints arrive at compile time
 * with a line; nothing but data reaches the AST; and the ceilings on what one source may build.
 */
import { describe, it, expect } from 'bun:test'
import { pattern } from 'tosijs-pattern'
import { transpile } from './index'
import { AgentVM } from '../vm/index'
import { patternAtoms, patternBuilders } from '../pattern/index'
import { MAX_BUILT_JSON, MAX_BUILDER_CALLS } from './builders'

const vm = new AgentVM(patternAtoms)
const compile = (
  source: string,
  builders: Record<string, unknown> = patternBuilders
) => transpile(source, { atoms: vm.atoms as any, builders })
const refusal = (source: string, builders?: Record<string, unknown>) => {
  try {
    compile(source, builders)
    return 'COMPILED'
  } catch (e) {
    return String((e as Error).message)
  }
}
/** Every object literal in an AST, as plain values (an `object` node rebuilt to what it writes). */
const literalAt = (node: any): unknown =>
  node?.$expr === 'object'
    ? Object.fromEntries(
        node.properties.map((p: any) => [p.key, literalAt(p.value)])
      )
    : node?.$expr === 'array'
    ? node.elements.map(literalAt)
    : node?.$expr === 'literal'
    ? node.value
    : node

describe('a builder chain in source becomes the data the library builds', () => {
  it("a pattern built in place runs, and is the library's JSON", async () => {
    const { ast } = compile(`function prices({ text = '' }) {
  const price = pattern.text('$').number().as('amount')
  let found = patternFindAll({ pattern: price, text })
  let amounts = found.map((m) => m.captures.amount)
  return { amounts }
}`)
    const run = await vm.run(
      ast,
      { text: 'Tea $3.50, cake $12.' },
      { fuel: 1000 }
    )
    expect(run.error).toBeUndefined()
    expect(run.result).toEqual({ amounts: [3.5, 12] })
    const decl = (ast as any).steps.find(
      (s: any) => s.op === 'constSet' && s.key === 'price'
    )
    expect(literalAt(decl.value)).toEqual(
      JSON.parse(
        JSON.stringify(pattern.text('$').number().as('amount').toJSON())
      )
    )
  })

  it('a built const is a piece of a later one, and a chain can be an argument in place', async () => {
    const { ast } = compile(`function f({ text = '' }) {
  const price = pattern.text('$').number().as('amount')
  const item = pattern.oneOf('tea', 'cake').as('what').whitespace().group(price)
  let first = patternFind({ pattern: item, text })
  let words = patternFindAll({ pattern: pattern.letters(), text })
  return { what: first.captures.what, amount: first.captures.amount, words: words.length }
}`)
    const run = await vm.run(
      ast,
      { text: 'tea $3.50, cake $12.' },
      { fuel: 1000 }
    )
    expect(run.error).toBeUndefined()
    expect(run.result).toEqual({ what: 'tea', amount: 3.5, words: 2 })
  })

  it('arguments that are written out: options, lists, numbers, a plain template', () => {
    const src = (expr: string) =>
      `function f() { const p = ${expr}\n return { p } }`
    const built = (expr: string) =>
      literalAt(
        (compile(src(expr)).ast as any).steps.find((s: any) => s.key === 'p')
          .value
      )
    const same = (expr: string, lib: { toJSON(): unknown }) =>
      expect(built(expr)).toEqual(JSON.parse(JSON.stringify(lib.toJSON())))
    same(
      "pattern.quoted('\"', { escape: '\\\\' })",
      pattern.quoted('"', { escape: '\\' })
    )
    same(
      "pattern.oneOf('a', 'b', pattern.digits(2))",
      pattern.oneOf('a', 'b', pattern.digits(2))
    )
    same('pattern.digits(4)', pattern.digits(4))
    same('pattern.text(`plain`)', pattern.text('plain'))
    same(
      "pattern.listOf(pattern.number(), { separatedBy: ',' })",
      pattern.listOf(pattern.number(), { separatedBy: ',' })
    )
    // a method that finishes with a plain value is fine too: it is data
    expect(built("pattern.digits().as('n').describe()")).toBe(
      pattern.digits().as('n').describe()
    )
  })

  it('any builder will do: the transpiler knows nothing about patterns', async () => {
    let calls = 0
    const geometry = {
      point: (x: number, y: number) => ({
        moved: (dx: number, dy: number) => geometry.point(x + dx, y + dy),
        toJSON: () => (calls++, { x, y }),
      }),
    }
    const { ast } = transpile(
      `function f() { const origin = geometry.point(1, 2)\n const p = origin.moved(-1, 10)\n return { origin, p } }`,
      { builders: { geometry } }
    )
    expect(calls).toBe(2)
    // run twice: the building happened when it was compiled, not when it runs
    const bare = new AgentVM()
    expect((await bare.run(ast, {}, { fuel: 100 })).result).toEqual({
      origin: { x: 1, y: 2 },
      p: { x: 0, y: 12 },
    })
    expect((await bare.run(ast, {}, { fuel: 100 })).result).toEqual({
      origin: { x: 1, y: 2 },
      p: { x: 0, y: 12 },
    })
    expect(calls).toBe(2)
  })

  it('the agent carries data and nothing else', () => {
    const { ast } = compile(
      `function f() { const p = pattern.letters().as('w')\n return { p } }`
    )
    expect(JSON.parse(JSON.stringify(ast))).toEqual(ast as any)
    expect(JSON.stringify(ast)).not.toMatch(/function|=>/)
  })
})

describe('what cannot be known when the agent is compiled is refused, where it is written', () => {
  it('a run-time value as an argument', () => {
    expect(
      refusal(
        `function f({ word = '' }) { const p = pattern.text(word)\n return { p } }`
      )
    ).toMatch(
      /'word' is a run-time value, and this is built when the agent is compiled.* at <source>:1:5\d/
    )
    expect(
      refusal(
        'function f({ n = 1 }) { const p = pattern.text(`a${n}`)\n return { p } }'
      )
    ).toMatch(/run-time value/)
    expect(
      refusal(
        `function f({ n = 1 }) { const p = pattern.digits(n + 1)\n return { p } }`
      )
    ).toMatch(/run-time value/)
  })

  it('using a built const at run time says where it goes', () => {
    expect(
      refusal(
        `function f({ text = '' }) { const p = pattern.digits()\n let r = p.findAll(text)\n return { r } }`
      )
    ).toMatch(
      /'text' is a run-time value.*'p' is data once the agent runs.*patternFindAll\(\{ pattern: p, text: … \}\)/
    )
  })

  it('a `let` holds the data but is not a piece: it may have been assigned since', () => {
    expect(
      refusal(
        `function f() { let p = pattern.digits()\n const q = pattern.optional(p)\n return { q } }`
      )
    ).toMatch(/'p' is a run-time value/)
  })

  it('a name in scope shadows a builder, and a later declaration shadows a built const', () => {
    // a parameter called `pattern` is the agent's own value: nothing is built
    expect(
      refusal(
        `function f({ pattern = '' }) { const n = pattern.trim()\n return { n } }`
      )
    ).toBe('COMPILED')
    // an inner `price` that was not built hides the outer one that was
    expect(
      refusal(`function f({ t = '' }) {
  const price = pattern.digits()
  if (t) { const price = t\n const q = pattern.optional(price)\n return { q } }
  return { price }
}`)
    ).toMatch(/'price' is a run-time value/)
  })

  it('the bare name is not a value, and without the option it is not defined', () => {
    expect(
      refusal(`function f() { const p = pattern\n return { p } }`)
    ).toMatch(
      /'pattern' builds data when the agent is compiled, and is not a value at run time/
    )
    expect(
      (() => {
        try {
          transpile(
            `function f() { const p = pattern.digits()\n return { p } }`
          )
          return 'COMPILED'
        } catch (e) {
          return String((e as Error).message)
        }
      })()
    ).toMatch(/'pattern' is not defined/)
  })
})

describe("the library's own complaints arrive when the agent is compiled", () => {
  it('a bad argument, with the line it is on', () => {
    const said = refusal(
      `function f() {\n  const p = pattern.digits().as('1bad')\n  return { p }\n}`
    )
    expect(said).toMatch(/as\(\)/)
    expect(said).toMatch(/at <source>:2:\d+/)
  })

  it('a method that does not exist, and names that are never methods', () => {
    expect(
      refusal(`function f() { const p = pattern.digitz()\n return { p } }`)
    ).toMatch(/The builder has no method 'digitz'/)
    for (const name of [
      'constructor',
      'toString',
      'hasOwnProperty',
      '__proto__',
      'valueOf',
      'call',
      'apply',
      'bind',
    ])
      expect([
        name,
        refusal(
          `function f() { const p = pattern.${name}('x')\n return { p } }`
        ),
      ]).toEqual([
        name,
        expect.stringMatching(
          new RegExp(`The builder has no method '${name}'`)
        ),
      ])
  })

  it('a chain is method calls by name, with everything written out', () => {
    expect(
      refusal(`function f() { const p = pattern['digits']()\n return { p } }`)
    ).not.toBe('COMPILED')
    expect(
      refusal(`function f() { const p = pattern.text(/a+/)\n return { p } }`)
    ).toMatch(/regular expression is not a value a builder takes/)
    expect(
      refusal(
        `function f() { const xs = ['a']\n const p = pattern.oneOf(...xs)\n return { p } }`
      )
    ).not.toBe('COMPILED')
    expect(
      refusal(
        `function f() { const p = pattern.oneOf(['a', , 'b'])\n return { p } }`
      )
    ).not.toBe('COMPILED')
    expect(
      refusal(
        `function f() { const p = pattern.quoted('"', { ['esc' + 'ape']: 'x' })\n return { p } }`
      )
    ).not.toBe('COMPILED')
  })

  it('what is built must be data', () => {
    const odd = {
      make: () => () => 1,
      cyc: () => {
        const o: any = {}
        o.self = o
        return o
      },
    }
    expect(
      refusal(`function f() { const p = odd.make()\n return { p } }`, { odd })
    ).toMatch(/is not data/)
    expect(
      refusal(`function f() { const p = odd.cyc()\n return { p } }`, { odd })
    ).toMatch(/is not data/)
  })
})

describe('ceilings on what one source may build', () => {
  it('one value is at most 64 KB of JSON', () => {
    const big = 'x'.repeat(MAX_BUILT_JSON)
    expect(
      refusal(
        `function f() { const p = pattern.text('${big}')\n return { p } }`
      )
    ).toMatch(/characters of JSON, over the 65536 .* pass it as an argument/)
    expect(
      refusal(
        `function f() { const p = pattern.text('${'x'.repeat(
          1000
        )}')\n return { p } }`
      )
    ).toBe('COMPILED')
  })

  it('one source makes at most 5,000 builder calls', () => {
    const chain = (n: number) =>
      `function f() { const p = pattern${'.digit()'.repeat(
        n
      )}\n return { n: 1 } }`
    expect(refusal(chain(200))).toBe('COMPILED')
    // spread over many statements, so that no single value is large
    const many = (n: number) =>
      `function f() {\n${Array.from(
        { length: n },
        (_, i) => `  const p${i} = pattern.digit().digit()`
      ).join('\n')}\n  return { n: 1 }\n}`
    expect(refusal(many(MAX_BUILDER_CALLS / 2 + 1))).toMatch(
      /more than 5000 builder calls/
    )
    expect(refusal(many(100))).toBe('COMPILED')
  })
})
