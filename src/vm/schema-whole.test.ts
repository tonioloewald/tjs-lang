/**
 * A schema check in the VM checks the WHOLE value.
 *
 * The schema library checks a long array or dictionary by a spread of its elements unless it is
 * told `strict` (a fair default for a form). Every check the VM makes is a contract: what an
 * atom declared it takes and returns, what an agent declared it takes and returns, what a
 * guest asked `Schema.isValid` about, what a return type projects. Each was made without the
 * option, so past a hundred elements most were never looked at.
 *
 * Two halves. A PARSE of every call the VM makes to the library: each passes `WHOLE`. And a
 * row per door, with the one bad element where a spread would not look.
 *
 * Rows run transpile() output.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/index'
import { AgentVM, defineAtom, createProcedureStore, WHOLE } from './index'

const N = 400
/** A list of `N` in which only element 1 is wrong: a spread of a long list skips it. */
const allBut = <T, U>(good: (i: number) => T, bad: U): Array<T | U> =>
  Array.from({ length: N }, (_, i) => (i === 1 ? bad : good(i)))
/** The same as a dictionary. */
const dictAllBut = <T, U>(
  good: (i: number) => T,
  bad: U
): Record<string, T | U> =>
  Object.fromEntries(allBut(good, bad).map((v, i) => [`k${i}`, v]))

describe('every schema check the VM makes passes WHOLE', () => {
  const DIR = join(import.meta.dir)
  const under = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? under(join(dir, e.name)) : [join(dir, e.name)]
    )
  const files = under(DIR).filter(
    (f) =>
      f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.probe.ts')
  )

  /** Calls of a `validate`/`filter` imported from the schema library, and whether each is whole. */
  const calls = (file: string, text = readFileSync(file, 'utf8')) => {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const names = new Set<string>()
    for (const st of source.statements)
      if (
        ts.isImportDeclaration(st) &&
        (st.moduleSpecifier as ts.StringLiteral).text === 'tosijs-schema' &&
        st.importClause?.namedBindings &&
        ts.isNamedImports(st.importClause.namedBindings)
      )
        for (const el of st.importClause.namedBindings.elements)
          if (
            ['validate', 'filter'].includes((el.propertyName ?? el.name).text)
          )
            names.add(el.name.text)
    const found: Array<{ at: string; whole: boolean }> = []
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        names.has(node.expression.text)
      ) {
        const last = node.arguments[2]
        const whole =
          !!last &&
          ((ts.isIdentifier(last) && last.text === 'WHOLE') ||
            (ts.isObjectLiteralExpression(last) &&
              last.properties.some(
                (p) =>
                  ts.isSpreadAssignment(p) &&
                  ts.isIdentifier(p.expression) &&
                  p.expression.text === 'WHOLE'
              )))
        found.push({
          at: `${file.slice(DIR.length + 1)}:${
            source.getLineAndCharacterOfPosition(node.getStart()).line + 1
          }`,
          whole,
        })
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return found
  }

  it('the apparatus tells a whole call from a sampled one', () => {
    const probe = (body: string) =>
      calls(
        'probe.ts',
        `import { validate, filter as f } from 'tosijs-schema'\n${body}`
      )
    expect(probe('validate(a, b)').map((c) => c.whole)).toEqual([false])
    expect(probe('validate(a, b, (p, m) => 0)').map((c) => c.whole)).toEqual([
      false,
    ])
    expect(
      probe('validate(a, b, { strict: true })').map((c) => c.whole)
    ).toEqual([false])
    expect(probe('validate(a, b, WHOLE)').map((c) => c.whole)).toEqual([true])
    expect(
      probe('validate(a, b, { ...WHOLE, onError })').map((c) => c.whole)
    ).toEqual([true])
    expect(probe('f(a, b)\nf(a, b, WHOLE)').map((c) => c.whole)).toEqual([
      false,
      true,
    ])
    // a local of the same name is not the library's
    expect(calls('probe.ts', 'const validate = (a) => a\nvalidate(1)')).toEqual(
      []
    )
  })

  it('no call is sampled, and there are calls to check', () => {
    const all = files.flatMap((f) => calls(f))
    // the two a host's atom is checked at, what goes in and what comes back; a guest's schema never
    // reaches the library, nor (0.14.12) does the VM's own for one of its own atoms
    expect(all.length).toBe(2)
    expect(all.filter((c) => !c.whole).map((c) => c.at)).toEqual([])
    expect(WHOLE).toEqual({ strict: true })
    expect(Object.isFrozen(WHOLE)).toBe(true)
  })

  it('no file imports the filter of the library, which cannot say how much work it does', () => {
    const importing = (text: string) =>
      ts
        .createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
        .statements.filter(
          (n): n is ts.ImportDeclaration =>
            ts.isImportDeclaration(n) &&
            /^tosijs-schema/.test((n.moduleSpecifier as ts.StringLiteral).text)
        )
        .filter((n) => {
          const b = n.importClause?.namedBindings
          return (
            (b && ts.isNamespaceImport(b)) ||
            (b &&
              ts.isNamedImports(b) &&
              b.elements.some(
                (e) => (e.propertyName ?? e.name).text === 'filter'
              ))
          )
        }).length
    expect(
      importing("import { validate, filter as f } from 'tosijs-schema'")
    ).toBe(1)
    expect(importing("import * as all from 'tosijs-schema'")).toBe(1)
    expect(importing("import { validate } from 'tosijs-schema'")).toBe(0)
    expect(files.length).toBeGreaterThan(20)
    expect(files.filter((f) => importing(readFileSync(f, 'utf8')) > 0)).toEqual(
      []
    )
  })
})

describe('a contract is checked on every element', () => {
  let received: unknown = undefined
  const takesNumbers = defineAtom(
    'takesNumbers',
    s.object({ xs: s.array(s.number) }),
    s.any,
    async ({ xs }) => ((received = xs), 0),
    { effects: 'io' }
  )
  const takesNumberMap = defineAtom(
    'takesNumberMap',
    s.object({ m: s.record(s.number) }),
    s.any,
    async ({ m }) => ((received = m), 0),
    { effects: 'io' }
  )
  const givesNumbers = defineAtom(
    'givesNumbers',
    s.object({}),
    s.array(s.number),
    async (_input, ctx) => (ctx.capabilities as any).rows(),
    { effects: 'io' }
  )
  const vm = new AgentVM({ takesNumbers, takesNumberMap, givesNumbers })
  const compile = (source: string) =>
    transpile(source, { atoms: vm.atoms as any }).ast
  const run = (ast: any, args: any, capabilities: any = {}) =>
    vm.run(ast, args, { fuel: 100_000, capabilities })

  it('what an atom declared it takes: a list', async () => {
    const ast = compile(
      `function f(input: { xs: [] }) { const r = takesNumbers({ xs: input.xs })\n return { r } }`
    )
    received = undefined
    const bad = await run(ast, {
      input: { xs: allBut((i) => i, 'not a number') },
    })
    expect(String(bad.error?.message)).toMatch(
      /does not have the shape the atom declares/
    )
    expect(received).toBeUndefined()
    const good = await run(ast, { input: { xs: allBut((i) => i, 1) } })
    expect(good.error).toBeUndefined()
    expect((received as unknown[]).length).toBe(N)
  })

  it('what an atom declared it takes: a dictionary', async () => {
    const ast = compile(
      `function f(input: { m: {} }) { const r = takesNumberMap({ m: input.m })\n return { r } }`
    )
    received = undefined
    const bad = await run(ast, {
      input: { m: dictAllBut((i) => i, 'not a number') },
    })
    expect(String(bad.error?.message)).toMatch(
      /does not have the shape the atom declares/
    )
    expect(received).toBeUndefined()
    expect(
      (await run(ast, { input: { m: dictAllBut((i) => i, 1) } })).error
    ).toBeUndefined()
  })

  it('what an atom declared it returns', async () => {
    const ast = compile(
      `function f() { const r = givesNumbers({})\n return { n: r.length } }`
    )
    const bad = await run(
      ast,
      {},
      { rows: async () => allBut((i) => i, 'not a number') }
    )
    expect(String(bad.error?.message)).toMatch(
      /Output validation failed for 'givesNumbers'/
    )
    const good = await run(ast, {}, { rows: async () => allBut((i) => i, 1) })
    expect(good.error).toBeUndefined()
    expect(good.result).toEqual({ n: N })
  })

  it('what an agent declared it takes', async () => {
    const ast = compile(
      `function f(input: { xs: [0] }) { return { n: input.xs.length } }`
    )
    const bad = await run(ast, {
      input: { xs: allBut((i) => i, 'not a number') },
    })
    expect(String(bad.error?.message)).toMatch(/input\.xs\.1/)
    expect(
      (await run(ast, { input: { xs: allBut((i) => i, 1) } })).result
    ).toEqual({ n: N })
  })

  it('what an agent declared it returns', async () => {
    const ast = compile(
      `function f(input: { xs: [] }): { xs: [0] } { return { xs: input.xs } }`
    )
    const bad = await run(ast, {
      input: { xs: allBut((i) => i, 'not a number') },
    })
    expect(String(bad.error?.message)).toMatch(
      /Result does not match the declared result type/
    )
    expect(
      (await run(ast, { input: { xs: allBut((i) => i, 1) } })).error
    ).toBeUndefined()
  })

  it('a v1 return schema projects every element, not a spread of them', async () => {
    // Hand-built: a v1 AST, a persisted format (the builder writes it), whose `return` carries
    // the schema it strips the result to. A v2 return has none; the result contract above is
    // what holds it.
    // This row holds with or without WHOLE on the library as installed (its stripping is not
    // sampled, only its checking); it is here so that a library that samples the strip is seen.
    const ast = {
      op: 'seq',
      steps: [
        { op: 'varSet', key: 'rows', value: { $kind: 'arg', path: 'rows' } },
        {
          op: 'return',
          schema: {
            type: 'object',
            properties: {
              rows: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { name: { type: 'string' } },
                  additionalProperties: false,
                },
              },
            },
          },
        },
      ],
    }
    const rows = Array.from({ length: N }, (_, i) => ({
      name: `n${i}`,
      secret: `s${i}`,
    }))
    const r = await run(ast, { rows })
    expect(r.error).toBeUndefined()
    const out = (r.result as any).rows as Array<Record<string, unknown>>
    expect(out.length).toBe(N)
    expect(out.filter((row) => 'secret' in row).length).toBe(0)
    expect(out[1]).toEqual({ name: 'n1' })
  })

  it('what a guest asks Schema.isValid about', async () => {
    const ast = compile(
      `function f(input: { xs: [] }) { const ok = Schema.isValid(input.xs, { type: 'array', items: { type: 'number' } })\n return { ok } }`
    )
    expect(
      (await run(ast, { input: { xs: allBut((i) => i, 'x') } })).result
    ).toEqual({ ok: false })
    expect(
      (await run(ast, { input: { xs: allBut((i) => i, 1) } })).result
    ).toEqual({ ok: true })
  })

  it('what a sub-agent declared it takes, through agentRun', async () => {
    const child = transpile(
      `function child({ xs = [0] }) { return { n: xs.length } }`
    ).ast
    const parent = transpile(`function parent({ sub = {}, xs = [] }) {
  const r = agentRun({ agentId: sub, input: { xs } })
  return { r }
}`).ast
    const all = new AgentVM()
    const go = (xs: unknown[]) =>
      all.run(
        parent,
        { sub: child, xs },
        { fuel: 100_000, capabilities: { procedures: createProcedureStore() } }
      )
    expect(
      String((await go(allBut((i) => i, 'not a number'))).error?.message)
    ).toMatch(/sub-agent's arguments do not match its declared inputs/)
    expect((await go(allBut((i) => i, 1))).result).toEqual({ r: { n: N } })
  })
})
