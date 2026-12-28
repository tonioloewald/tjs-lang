/**
 * `typeof` binds to the WHOLE member expression, not just the object.
 *
 * The lowering to `TypeOf(…)` consumed only `.name` / `?.name` chains, so a COMPUTED access
 * fell outside the call:
 *
 *     typeof obj[k] !== 'function'    ->    TypeOf(obj)[k] !== 'function'
 *
 * `TypeOf(obj)` is the string `'object'`, `'object'[k]` is `undefined`, and
 * `undefined !== 'function'` is ALWAYS TRUE. Every guard of that shape silently inverted to
 * "always pass" — no parse error, no type error, no warning, and the source reads correctly.
 * Reported from an ecosystem security sweep (issue #29); reproduces back to 0.8.1.
 *
 * Calls were wrong too, though loudly: `typeof f()` became `TypeOf(f)()`, calling a string.
 *
 * Every operand shape is enumerated rather than spot-checked, because the reported case was
 * one of SIX broken forms and fixing only the reported one is this codebase's most expensive
 * recurring mistake.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'

/** The emitted `TypeOf(...)` call for `expr`, as text. */
function lowered(expr: string): string {
  const code = tjs(
    `export function t(x, k, j, f, a, b) { return ${expr} === 'z' }\n`
  ).code
  return (code.match(/TypeOf\(.*?\) === 'z'/)?.[0] ?? '(none)').replace(
    / === 'z'$/,
    ''
  )
}

describe('typeof lowers the whole operand', () => {
  it('typeof x (a bare name) is guarded for an undeclared x, then lowered (#3822)', () => {
    // The parts, not the exact text: the truthiness pass rewrites the guard's condition.
    const code = tjs(`export function t(x) { return typeof x === 'z' }\n`).code
    expect(code).toContain("typeof x === 'undefined'")
    expect(code).toContain('__tjs_rt.TypeOf(')
  })

  const CASES: Array<[string, string]> = [
    ['typeof x.foo', 'TypeOf(x.foo)'],
    ['typeof x?.foo', 'TypeOf(x?.foo)'],
    // Every one of these was broken.
    ['typeof x[k]', 'TypeOf(x[k])'],
    ['typeof x[0]', 'TypeOf(x[0])'],
    [`typeof x['lit']`, `TypeOf(x['lit'])`],
    ['typeof x[k].foo', 'TypeOf(x[k].foo)'],
    ['typeof x.foo[k]', 'TypeOf(x.foo[k])'],
    ['typeof x[k][j]', 'TypeOf(x[k][j])'],
    ['typeof x[a[b]]', 'TypeOf(x[a[b]])'],
    ['typeof f()', 'TypeOf(f())'],
  ]

  for (const [src, want] of CASES) {
    it(`${src} -> ${want}`, () => {
      expect(lowered(src)).toBe(want)
    })
  }
})

describe('the guard that silently always passed', () => {
  const run = (src: string, name: string) =>
    new Function(tjs(src).code.replace(/^export /gm, '') + `\nreturn ${name}`)()

  it('filters out functions, as written', () => {
    // The exact reproduction from the issue. Before the fix this returned all three keys.
    const keep = run(
      `export function keep(obj) {
  const out = []
  for (const k of Object.keys(obj)) { if (typeof obj[k] !== 'function') out.push(k) }
  return out
}\n`,
      'keep'
    )
    expect(keep({ a: 1, fn: () => {}, b: 2 })).toEqual(['a', 'b'])
  })

  it('a computed access still gets the typeof-null correction', () => {
    // TypeOf exists to fix `typeof null === 'object'`. Through a computed access it was not
    // being applied at all — the value never reached TypeOf.
    const t = run(`export function t(o, k) { return typeof o[k] }\n`, 't')
    expect(t({ x: null }, 'x')).toBe('null')
    // TypeOf corrects null and leaves everything else as JS reports it — an array is
    // 'object', same as native typeof. (I asserted 'array' first; that was invented.)
    expect(t({ x: [] }, 'x')).toBe('object')
  })

  it('a bracket inside a STRING is not structure', () => {
    // The operand scan runs over a masked view; a literal must not extend the operand.
    const t = run(`export function t(x) { return typeof x + '[k]' }\n`, 't')
    expect(t(1)).toBe('number[k]')
  })
})

/**
 * EVERY way to write an operand, against JavaScript's own `typeof` of the same value. The list
 * above was "every shape" once, and `typeof a?.b?.[k]` was not on it: it read `'object'?.[k]`,
 * so viivat's `typeof profile?.seller?.[key] == 'string'` was false for every string (0.14.11).
 */
describe('typeof answers for the value the operand names', () => {
  const OPERANDS = [
    'a',
    'a.b',
    'a?.b',
    'a?.b?.c',
    'a[k]',
    'a?.[k]',
    "a?.['b']?.[k]",
    'a.b[k]',
    'a?.b[k]',
    'a?.b?.[k]',
    'a[k].c',
    'a[k]?.c',
    'a.f()',
    'a.f?.()',
    'a?.f?.()',
    'a?.f?.()?.length',
    "a.g('b')[k]",
    "a.g?.('b')?.[k]",
    '(a)[k]',
    '(a?.b)',
    '(a ?? k)',
    '(a, k)',
    '(a.f)()',
    '((a)).b',
    'a . b . c',
    'a /* one */ .b',
    'a\n  .b\n  ?.[k]',
    "a.b['c'].length",
    "a['b)']",
    'a.tag`x${k}y`',
    'new a.Made().made',
    'a.missing',
    'a?.missing?.[k]?.()',
    'missing',
    '(missing)',
    'void 0',
    'typeof a',
    '-1',
    "'text'",
    '`text`',
    '[a]',
    '/x/',
    '!a',
  ]
  const a = {
    b: { c: 'x', k: 'text' },
    k: { c: 5 },
    f: () => 's',
    g: () => ({ k: true }),
    'b)': 1n,
    tag: (parts: string[], k: string) => parts.join(k),
    Made: class {
      made = Symbol('made')
    },
  }
  const WAYS: Array<[string, (operand: string) => string]> = [
    ['alone', (x) => `typeof ${x}`],
    ['compared', (x) => `[typeof ${x} == 'string', typeof ${x} != 'object']`],
    [
      'with no space',
      (x) => (x.startsWith('(') ? `typeof${x}` : `typeof ${x}`),
    ],
    [
      'in a template',
      (x) => '`<${typeof ' + x + '} ${`${typeof ' + x + '}`}>`',
    ],
    ['before a ternary', (x) => `typeof ${x} ? .5 : [1]`],
    ['in a list', (x) => `[typeof ${x}, typeof ${x}]`],
  ]
  const native = (expr: string) =>
    new Function('a', 'k', `return ${expr}`)(a, 'k')
  const converted = (expr: string) =>
    new Function(
      'a',
      'k',
      `${tjs(`export function t(a, k) { return ${expr} }\n`).code.replace(
        /^export /gm,
        ''
      )}\nreturn t(a, k)`
    )(a, 'k')

  for (const [way, write] of WAYS)
    it(`${way}: ${OPERANDS.length} operands`, () => {
      const answers = (run: (expr: string) => unknown) =>
        Object.fromEntries(OPERANDS.map((x) => [x, run(write(x))]))
      expect(answers(converted)).toEqual(answers(native))
    })

  it('and null is null, wherever it is read from', () => {
    const answer = (expr: string, value: unknown) =>
      new Function(
        'n',
        'k',
        `${tjs(`export function t(n, k) { return ${expr} }\n`).code.replace(
          /^export /gm,
          ''
        )}\nreturn t(n, k)`
      )(value, 'k')
    for (const x of [
      'n?.k',
      'n?.[k]',
      'n[k]',
      '(n.k)',
      '(n?.[k])',
      '(n[k] ?? null)',
    ])
      expect([x, answer(`typeof ${x}`, { k: null })]).toEqual([x, 'null'])
    expect(answer('typeof (n)', null)).toBe('null')
    expect(answer('typeof n?.f?.()', { f: () => null })).toBe('null')
    expect(answer('`${typeof n?.[k]}`', { k: null })).toBe('null')
  })

  it('a statement that begins with typeof is not read as a call of the line above', () => {
    const run = (statement: string) => {
      const heard: string[] = []
      const t = new Function(
        `${tjs(
          `export function t(a, hear) {\n  const f = () => 'made'\n  const made = f()\n  ${statement}\n  return made\n}\n`
        ).code.replace(/^export /gm, '')}\nreturn t`
      )()
      return [t(null, (said: string) => heard.push(said)), heard]
    }
    for (const statement of [
      "typeof a == 'null' && hear('null')",
      "typeof (a) == 'null' && hear('null')",
      "typeof a?.b == 'undefined' && hear('null')",
      "typeof nowhere == 'undefined' && hear('null')",
    ])
      expect([statement, ...run(statement)]).toEqual([
        statement,
        'made',
        ['null'],
      ])
  })

  it('an awaited value too', async () => {
    const t = new Function(
      `${tjs(
        `export async function t(p) { return [typeof await p, typeof await p.then((x) => x?.a)] }\n`
      ).code.replace(/^export /gm, '')}\nreturn t`
    )()
    expect(await t(Promise.resolve(null))).toEqual(['null', 'undefined'])
    expect(await t(Promise.resolve({ a: null }))).toEqual(['object', 'null'])
  })

  it('a property or a method called typeof is not the operator', () => {
    const t = new Function(
      `${tjs(
        `export function t(o) { const own = { typeof(x) { return x }, a: 1 }; return [o.typeof (1), own.typeof(2)] }\n`
      ).code.replace(/^export /gm, '')}\nreturn t`
    )()
    expect(t({ typeof: (x: number) => x + 1 })).toEqual([2, 2])
  })
})
