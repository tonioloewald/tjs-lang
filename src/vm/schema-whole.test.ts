/**
 * A schema check in the VM checks the WHOLE value, with the VM's own validator.
 *
 * Until 0.14.6 the VM called the schema library's `validate` without its `strict` option, and
 * the library then looks at a spread of the elements of a long list or dictionary: past a
 * hundred elements most were never checked, at every contract the VM enforces (what an atom
 * declared it takes and returns, what an agent declared, what a guest asked `Schema.isValid`).
 * 0.14.6 passed the option at every call. Since 0.15 the VM does not call the library at all:
 * `schema-check.ts` is its own check, which has no way to check part of a value.
 *
 * Two halves. A PARSE of every file of the VM: none imports the library. And a row per door,
 * with the one bad element where a spread would not look.
 *
 * Rows run transpile() output.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/index'
import { AgentVM, defineAtom, createProcedureStore } from './index'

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

describe('the VM does not import the schema library', () => {
  const DIR = join(import.meta.dir)
  const under = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? under(join(dir, e.name)) : [join(dir, e.name)]
    )
  const files = under(DIR).filter(
    (f) =>
      f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.probe.ts')
  )

  /**
   * Files under src/vm that still import it, and why each is not the VM's. The LM Studio
   * battery atoms were the other one; they are `src/batteries/atoms.ts` since 0.15
   * (`tjs-lang/batteries`, where importing the library is fine).
   */
  const NOT_THE_VM: Record<string, string> = {
    'atoms/browser.ts':
      'browser atoms no entry exports; they leave the VM directory with the package cut',
  }

  /** Every module a file imports from, by any form of import or re-export. */
  const importsOf = (file: string, text = readFileSync(file, 'utf8')) => {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const found: string[] = []
    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        found.push(node.moduleSpecifier.text)
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === 'require')) &&
        node.arguments[0] &&
        ts.isStringLiteral(node.arguments[0])
      )
        found.push(node.arguments[0].text)
      ts.forEachChild(node, visit)
    }
    visit(source)
    return found
  }
  const usesLibrary = (specifiers: string[]) =>
    specifiers.some(
      (m) => m === 'tosijs-schema' || m.startsWith('tosijs-schema/')
    )

  it('the apparatus sees every way of importing it', () => {
    for (const text of [
      "import { validate } from 'tosijs-schema'",
      "import * as S from 'tosijs-schema'",
      "import S from 'tosijs-schema'",
      "import type { Base } from 'tosijs-schema'",
      "export { s } from 'tosijs-schema'",
      "export * from 'tosijs-schema'",
      "const S = await import('tosijs-schema')",
      "const S = require('tosijs-schema')",
      "import { infer } from 'tosijs-schema/infer'",
    ])
      expect([text, usesLibrary(importsOf('probe.ts', text))]).toEqual([
        text,
        true,
      ])
    for (const text of [
      "import { s } from './schema-kit'",
      "const name = 'tosijs-schema'",
      "// import { validate } from 'tosijs-schema'",
      "import { x } from 'tosijs-schema-not'",
    ])
      expect([text, usesLibrary(importsOf('probe.ts', text))]).toEqual([
        text,
        false,
      ])
  })

  it('no file of the VM imports it', () => {
    // the corpus is the VM's files (19 since the battery atoms left; the two the VM is
    // written in are named, so a scan of the wrong directory cannot pass)
    expect(files.length).toBeGreaterThan(15)
    expect(files).toContain(join(DIR, 'runtime.ts'))
    expect(files).toContain(join(DIR, 'vm.ts'))
    const importing = files
      .filter((f) => usesLibrary(importsOf(f)))
      .map((f) => f.slice(DIR.length + 1))
    expect(importing.filter((f) => !(f in NOT_THE_VM))).toEqual([])
    // and an entry that no longer imports it comes off the list
    expect(
      Object.keys(NOT_THE_VM).filter((f) => !importing.includes(f))
    ).toEqual([])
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
    const all = new AgentVM({}, { coreAtoms: ['pure', 'agentRun'] })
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
