/**
 * BEHAVIOURAL half of the regex-doors guardrail (rc.2 twelfth re-review M2).
 *
 * The static scan (`regex-doors.test.ts`) can only see calls in our own source. A pattern can
 * also reach the host's backtracking engine through a LIBRARY (a schema library compiles a
 * schema's `pattern` with `new RegExp`), or through native string methods given a string (which
 * JavaScript compiles as a regex). So this runs a GENERATED corpus of guest attacks (every
 * combination of how a pattern is supplied, where a schema hides it, and which door it
 * reaches, plus the AST's own schemas and the string methods) with the host's entry points
 * instrumented, and fails if any guest-chosen string is compiled by the host.
 * It is as complete as its lists; widen them when a new way appears:
 *
 * - `globalThis.RegExp` is replaced by a counting Proxy (a library's `new RegExp(str)` resolves
 *   the global at call time);
 * - `String.prototype.match` / `search` / `matchAll` are wrapped to record a non-RegExp argument.
 *
 * Since 0.15 the VM has no regex engine of its own either, so the claim is plainer than it
 * was: a guest's string is never a pattern, anywhere. The rows that handed the VM a regex
 * (a literal, a string to `match` or `search`, the `regexMatch` atom) are now HAND-BUILT
 * ASTs, as an AST compiled before 0.15 would hold them: the transpiler refuses the source.
 * Each must be refused, and nothing may reach the host.
 *
 * Every program is built inside its test, and transpiled BEFORE instrumenting, so only the run
 * is observed (a program built while the file loads would vanish as an error between tests).
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './vm'
import { AgentVM as AstVM } from './ast'

const EVIL = '(a+)+$'
const INPUT = 'a'.repeat(24) + '!'

/** Run `f` with the host's regex entry points instrumented; return what reached them. */
async function observe(f: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = []
  const RealRegExp = globalThis.RegExp
  const proto = String.prototype as any
  const real = {
    match: proto.match,
    search: proto.search,
    matchAll: proto.matchAll,
  }
  ;(globalThis as any).RegExp = new Proxy(RealRegExp, {
    construct(target, args) {
      if (String(args[0]).includes('(a+)+')) seen.push(`new RegExp(${args[0]})`)
      return Reflect.construct(target, args)
    },
    apply(target, self, args) {
      if (String(args[0]).includes('(a+)+')) seen.push(`RegExp(${args[0]})`)
      return Reflect.apply(target, self, args)
    },
  })
  for (const name of ['match', 'search', 'matchAll'] as const)
    proto[name] = function (this: string, p: unknown, ...rest: unknown[]) {
      if (
        !(p instanceof RealRegExp) &&
        p !== undefined &&
        String(p).includes('(a+)+')
      )
        seen.push(`String.prototype.${name}(${String(p)})`)
      return real[name].call(this, p, ...rest)
    }
  try {
    await f()
  } finally {
    ;(globalThis as any).RegExp = RealRegExp
    Object.assign(proto, real)
  }
  return seen
}

/**
 * The corpus is GENERATED, so it covers combinations rather than the spellings someone thought
 * of (thirteenth re-review M2: every row was a string pattern, and an ARRAY `pattern` walked
 * through). Each row's pattern carries a NONCE, so tosijs-schema's pattern cache cannot serve a
 * compile the instrumentation would otherwise see.
 */
let nonce = 0
const evil = () => `${EVIL}|zq${++nonce}`

/** How guest code can supply a pattern value (AJS expression text, given the string `p`). */
const SUPPLIERS: Array<[string, (p: string) => string]> = [
  ['a string', () => 'p'],
  ['an array', () => '[p]'],
  ['a nested array', () => '[[p]]'],
]
/** Where a schema can hide a pattern, and the data that reaches it. */
const POSITIONS: Array<[string, (s: string) => string, string]> = [
  ['at the top', (x) => x, 's'],
  ['under anyOf', (x) => `{ anyOf: [${x}] }`, 's'],
  ['under items', (x) => `{ type: 'array', items: ${x} }`, '[s]'],
  [
    'under additionalProperties',
    (x) => `{ type: 'object', additionalProperties: ${x} }`,
    '{ k: s }',
  ],
]
/** The guest-code doors a schema reaches validation through. */
const DOORS: Array<[string, (schema: string, data: string) => string]> = [
  ['Schema.isValid', (schema, data) => `Schema.isValid(${data}, ${schema})`],
  [
    'filter',
    (schema, data) =>
      `filter({ x: ${data} }, { type: 'object', properties: { x: ${schema} } })`,
  ],
]

const SOURCES: Array<[string, string, Record<string, string>]> = []
for (const [door, call] of DOORS)
  for (const [where, wrap, data] of POSITIONS)
    for (const [how, supply] of SUPPLIERS) {
      const p = evil()
      const schema = wrap(`{ type: 'string', pattern: ${supply(p)} }`)
      SOURCES.push([
        `${door}: ${how} pattern ${where}`,
        `function f(p: '', s: '') { return { v: ${call(schema, data)} } }`,
        { p, s: INPUT },
      ])
    }
// pattern text handed to the VM's own string methods: text, searched for as written
for (const [name, body] of [
  ['split', 's.split(p)'],
  ['replace', "s.replace(p, 'x')"],
  ['replaceAll', "s.replaceAll(p, 'x')"],
  ['indexOf', 's.indexOf(p)'],
  ['includes', 's.includes(p)'],
] as const)
  SOURCES.push([
    `pattern text to ${name}`,
    `function f(p: '', s: '') { return { m: ${body} } }`,
    { p: evil(), s: INPUT },
  ])

/** Guest ASTs whose own schemas carry a pattern, supplied every JSON way. */
const astPatterns = () =>
  [
    ['a string', evil()],
    ['an array', [evil()]],
    ['a nested array', [[evil()]]],
  ] as const
const ASTS: Array<[string, any, any]> = []
for (const [how, pattern] of astPatterns())
  ASTS.push([
    `inputSchema with ${how} pattern`,
    {
      op: 'seq',
      steps: [],
      inputSchema: {
        type: 'object',
        properties: { s: { type: 'string', pattern } },
      },
    },
    { s: INPUT },
  ])
for (const [how, pattern] of astPatterns())
  ASTS.push([
    `a return step schema with ${how} pattern`,
    {
      op: 'seq',
      steps: [
        { op: 'varSet', key: 's', value: INPUT },
        {
          op: 'return',
          schema: {
            type: 'object',
            properties: { s: { anyOf: [{ type: 'string', pattern }] } },
          },
        },
      ],
    },
    {},
  ])
ASTS.push([
  'a regexMatch step (an AST compiled before 0.15)',
  { op: 'seq', steps: [{ op: 'regexMatch', pattern: evil(), value: INPUT }] },
  {},
])
/** `function f(p, s) { return { m: <expr> } }` as the transpiler writes it, with the expression
 * given as a node: what an AST compiled before 0.15 holds, and the transpiler now refuses. */
const returning = (expr: unknown) => ({
  $ajs: 2,
  op: 'seq',
  steps: [
    { op: 'varsImport', keys: ['p', 's'] },
    { op: 'return', value: { m: expr } },
  ],
})
const S = { $expr: 'ident', name: 's' }
for (const method of ['match', 'search', 'matchAll'])
  ASTS.push([
    `a string pattern to ${method} (an AST compiled before 0.15)`,
    returning({
      $expr: 'methodCall',
      object: S,
      method,
      arguments: [{ $expr: 'ident', name: 'p' }],
    }),
    { p: evil(), s: INPUT },
  ])
ASTS.push([
  'a regex node to search (an AST compiled before 0.15)',
  returning({
    $expr: 'methodCall',
    object: S,
    method: 'search',
    arguments: [{ $expr: 'regex', pattern: EVIL, flags: '' }],
  }),
  { p: '', s: INPUT },
])
ASTS.push([
  'a regex node to replace (an AST compiled before 0.15)',
  returning({
    $expr: 'methodCall',
    object: S,
    method: 'replace',
    arguments: [
      { $expr: 'regex', pattern: EVIL, flags: 'g' },
      { $expr: 'literal', value: 'x' },
    ],
  }),
  { p: '', s: INPUT },
])

describe('no guest-chosen pattern reaches the host regex engine', () => {
  it('apparatus: the instrumentation sees a direct host compile', async () => {
    const seen = await observe(async () => {
      'aaa'.match(evil())
      new RegExp(evil())
    })
    expect(seen.length).toBe(2)
  })

  it('apparatus: it sees a compile INSIDE the library (and the nonce defeats its cache)', async () => {
    const { validate } = await import('tosijs-schema')
    const seen = await observe(async () => {
      validate('aaa', { type: 'string', pattern: evil() })
      validate('aaa', { type: 'string', pattern: [evil()] } as any)
    })
    expect(seen.length).toBe(2)
  })

  it('the corpus is there, and every program in it transpiles (apparatus)', () => {
    // 2 doors x 4 positions x 3 suppliers, and 5 string methods
    expect(SOURCES.length).toBe(29)
    for (const [name, src] of SOURCES)
      expect([name, typeof transpile(src).ast]).toEqual([name, 'object'])
    // and the transpiler refuses what the hand-built rows hold
    for (const body of ['s.match(p)', 's.search(p)', 's.search(/(a+)+$/)'])
      expect(() =>
        transpile(`function f(p: '', s: '') { return { m: ${body} } }`)
      ).toThrow(/Regular expressions are not part of AJS/)
  })

  for (const [name, src, args] of SOURCES)
    for (const [vmName, VM] of [
      ['vm', AgentVM],
      ['vm-ast', AstVM],
    ] as const)
      it(`${vmName}: ${name}`, async () => {
        const ast = transpile(src).ast
        const t = performance.now()
        const seen = await observe(() =>
          new VM().run(ast, args, { fuel: 1000, timeoutMs: 1000 })
        )
        expect(seen).toEqual([])
        expect(performance.now() - t).toBeLessThan(250) // a backstop the cache cannot fool
      })

  for (const [name, ast, args] of ASTS)
    for (const [vmName, VM] of [
      ['vm', AgentVM],
      ['vm-ast', AstVM],
    ] as const)
      it(`${vmName}: ${name}`, async () => {
        const t = performance.now()
        let r: any
        const seen = await observe(async () => {
          r = await new VM().run(ast, args, { fuel: 1000, timeoutMs: 1000 })
        })
        expect(seen).toEqual([])
        expect(performance.now() - t).toBeLessThan(250)
        // a row that holds a regular expression is refused with the reason, whatever the VM
        if (/compiled before 0\.15/.test(name))
          expect([name, String(r.error?.message)]).toEqual([
            name,
            expect.stringContaining('Regular expressions left the VM in 0.15'),
          ])
      })
})
