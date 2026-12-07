/**
 * Every implicit conversion the VM's host code applies to a value it has not proven primitive is
 * listed, with the reason it cannot hold guest data (0.14.5 pre-release review B1 and re-review
 * R1: the H2 class).
 *
 * JavaScript converts an object to a primitive (ToPrimitive) for `String(x)` and a template's
 * `${x}`, and EQUALLY for `<`, `*`, `-x`, `a + b`, loose `==` against a primitive, `k in o` and
 * `o[k]`. For an array that is its whole printed form, recursively, and for a shared-reference
 * array (`d = [d, d]`, k levels) 2^k copies, in one synchronous call no budget sees. B1's first
 * remediation enumerated `String()` and templates only, in a hand-listed set of files; the
 * re-review found `cache` comparing a stored `_exp` with `<`. So this scan enumerates by the
 * HOST OPERATION, every form, over every shipped file of src/vm and src/batteries found by readdir
 * (src/store is not shipped: no export reaches it). An operand typed `any`, `unknown`, an object
 * or a type parameter is a finding unless listed, and an entry covers a COUNT of sites, not a name.
 *
 * What it cannot see: a value DECLARED primitive that guest data does not honour (the battery
 * store's `embedding: number[]`; an AST node's `op: string`), and conversions inside
 * dependencies (tosijs-schema). That half is `dag-slots.test.ts`, which puts a shared-reference
 * value into every AST slot, every capability return and every battery input, at run time.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync } from 'fs'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..', '..')
const SHIPPED_DIRS = ['src/vm', 'src/batteries']
const shipped = (f: string) =>
  f.endsWith('.ts') &&
  !f.endsWith('.d.ts') &&
  !/\.(test|probe|bench)\.ts$/.test(f) &&
  !f.includes('.test.') &&
  !f.includes('ast-fixtures')
const FILES = SHIPPED_DIRS.flatMap((dir) =>
  (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
    .filter(shipped)
    .map((f) => `${dir}/${f}`)
)

const PRIMITIVE_OPERATOR =
  'operator evaluation: both operands passed primitiveOperand first (an object is refused, never converted)'
const CHECKED_KIND =
  "the method table checked this receiver's or argument's kind (kindOf/checkArgs): a string or array, so `.length` is a number"

/** `file › function › form › operand` → how many such sites, and why none holds guest data. */
const ALLOWED: Record<string, { n: number; why: string }> = {
  'src/vm/runtime.ts › quoted › String() › x': {
    n: 1,
    why: 'a primitive here: an object or function returned a placeholder above',
  },
  'src/vm/runtime.ts › jsonOf › String() › v': {
    n: 1,
    why: 'after allocate() charged its bound; String() only when JSON.stringify gave undefined',
  },
  'src/vm/runtime.ts › evaluateCallable › String() › prop': {
    n: 1,
    why: 'after primitiveOperand refused an object key',
  },
  'src/vm/runtime.ts › evaluateCallable › template › obj': {
    n: 1,
    why: 'inside `obj === null || obj === undefined`',
  },
  'src/vm/runtime.ts › reduceThrown › String() › e': {
    n: 1,
    why: 'in the branch where e is neither an object nor a function',
  },
  "src/vm/runtime.ts › copy › template › proto?.constructor?.name || 'a class'":
    {
      n: 1,
      why: "the class name of the HOST's own schema object, at definition",
    },
  "src/vm/runtime.ts › template › String() › values.get(key) ?? ''": {
    n: 1,
    why: 'every occurrence was charged by stringFormBound and allocate() before the string is built',
  },
  'src/vm/runtime.ts › regexMatch › String() › resolvedValue': {
    n: 1,
    why: 'after primitiveOperand refused an object',
  },
  'src/vm/runtime.ts › fetch › String() › method': {
    n: 1,
    why: "validated a string by the IO atom's input schema before the body runs",
  },
  'src/vm/runtime.ts › evaluateCallable › arith › left': {
    n: 5,
    why: PRIMITIVE_OPERATOR,
  },
  'src/vm/runtime.ts › evaluateCallable › arith › right': {
    n: 5,
    why: PRIMITIVE_OPERATOR,
  },
  'src/vm/runtime.ts › evaluateCallable › relational › left': {
    n: 4,
    why: PRIMITIVE_OPERATOR,
  },
  'src/vm/runtime.ts › evaluateCallable › relational › right': {
    n: 4,
    why: PRIMITIVE_OPERATOR,
  },
  'src/vm/runtime.ts › evaluateCallable › unary › arg': {
    n: 2,
    why: PRIMITIVE_OPERATOR,
  },
  'src/vm/runtime.ts › evaluateSum › plus › acc': {
    n: 2,
    why: PRIMITIVE_OPERATOR,
  },
  'src/vm/runtime.ts › evaluateSum › plus › values[i++]': {
    n: 2,
    why: PRIMITIVE_OPERATOR,
  },
  'src/vm/runtime.ts › convertExampleToSchema › relational › example.type.length':
    {
      n: 1,
      why: "inside `Array.isArray(example.type)`: an array's length is a number",
    },
  'src/vm/runtime.ts › cache › plus › (ttl ?? 24 * 3600 * 1000)': {
    n: 1,
    why: 'ttl was checked a finite non-negative number, or is undefined, at the top of the body',
  },
  'src/vm/atoms/browser.ts › <module> › template › selector': {
    n: 4,
    why: "an IO atom's input, validated a string by its schema before the body runs (and no entry imports this module)",
  },
  'src/vm/runtime.ts › STRING › arith › r.length': { n: 1, why: CHECKED_KIND },
  'src/vm/runtime.ts › SIGS › arith › r.length': { n: 5, why: CHECKED_KIND },
  'src/vm/runtime.ts › SIGS › arith › a[0].length': { n: 2, why: CHECKED_KIND },
  'src/vm/runtime.ts › GLOBAL_SIGS › arith › a[0].length': {
    n: 4,
    why: CHECKED_KIND,
  },
  'src/vm/vm.ts › chooseCoreAtoms › String() › op': {
    n: 1,
    why: "the HOST's coreAtoms option, at construction",
  },
  'src/vm/vm.ts › run › template › e.message': {
    n: 1,
    why: "the transpiler's own error, re-thrown to the HOST",
  },
  'src/vm/string-methods.ts › piece › String() › repl(...args)': {
    n: 1,
    why: 'repl is a HOST function (the predicate-regex adapter); a guest cannot hold a function',
  },
  'src/vm/ast-version.ts › describeRaw › String() › raw': {
    n: 1,
    why: 'a primitive here: an object returned a placeholder above',
  },
  'src/vm/admission.ts › describe › String() › v': {
    n: 2,
    why: "the HOST's run option, described in a host-side message",
  },
  'src/vm/procedure-store.ts › newToken › plus › c.randomUUID()': {
    n: 1,
    why: 'the host crypto source returns a string',
  },
}

function enclosingName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name)
      return p.name.getText()
    if (
      ts.isVariableDeclaration(p) &&
      ts.isIdentifier(p.name) &&
      p.initializer &&
      (ts.isArrowFunction(p.initializer) ||
        ts.isFunctionExpression(p.initializer) ||
        ts.isCallExpression(p.initializer) ||
        ts.isObjectLiteralExpression(p.initializer))
    )
      return p.name.text
  }
  return '<module>'
}

const K = ts.SyntaxKind
const RELATIONAL = new Set([
  K.LessThanToken,
  K.GreaterThanToken,
  K.LessThanEqualsToken,
  K.GreaterThanEqualsToken,
])
const ARITHMETIC = new Set([
  K.MinusToken,
  K.AsteriskToken,
  K.SlashToken,
  K.PercentToken,
  K.AsteriskAsteriskToken,
  K.AmpersandToken,
  K.BarToken,
  K.CaretToken,
  K.LessThanLessThanToken,
  K.GreaterThanGreaterThanToken,
  K.GreaterThanGreaterThanGreaterThanToken,
  K.MinusEqualsToken,
  K.AsteriskEqualsToken,
  K.SlashEqualsToken,
  K.PercentEqualsToken,
  K.AsteriskAsteriskEqualsToken,
  K.AmpersandEqualsToken,
  K.BarEqualsToken,
  K.CaretEqualsToken,
  K.LessThanLessThanEqualsToken,
  K.GreaterThanGreaterThanEqualsToken,
  K.GreaterThanGreaterThanGreaterThanEqualsToken,
])

/** Every implicit ToPrimitive on a loosely typed operand in `files`, as `file › fn › form › operand`. */
export function scan(files: string[], root = ROOT): string[] {
  const cfgPath = ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json')!
  const cfg = ts.parseJsonConfigFileContent(
    ts.readConfigFile(cfgPath, ts.sys.readFile).config,
    ts.sys,
    root
  )
  const program = ts.createProgram(
    files.map((f) => join(root, f)),
    cfg.options
  )
  const checker = program.getTypeChecker()
  const BAD =
    ts.TypeFlags.Any |
    ts.TypeFlags.Unknown |
    ts.TypeFlags.Object |
    ts.TypeFlags.NonPrimitive |
    ts.TypeFlags.TypeParameter
  const loose = (e: ts.Expression): boolean => {
    const t = checker.getTypeAtLocation(e)
    return t.isUnion() ? t.types.some((u) => u.flags & BAD) : !!(t.flags & BAD)
  }
  const nullish = (e: ts.Expression) =>
    e.kind === K.NullKeyword || (ts.isIdentifier(e) && e.text === 'undefined')
  const found: string[] = []
  for (const f of files) {
    const sf = program.getSourceFile(join(root, f))!
    const hit = (form: string, n: ts.Node, operand: ts.Expression) =>
      found.push(
        `${f} › ${enclosingName(n)} › ${form} › ${operand
          .getText(sf)
          .replace(/\s+/g, ' ')}`
      )
    const visit = (n: ts.Node) => {
      if (ts.isTemplateSpan(n) && loose(n.expression))
        hit('template', n, n.expression)
      else if (
        ts.isCallExpression(n) &&
        n.expression.getText(sf) === 'String' &&
        n.arguments.length === 1 &&
        loose(n.arguments[0])
      )
        hit('String()', n, n.arguments[0])
      else if (ts.isBinaryExpression(n)) {
        const op = n.operatorToken.kind
        if (RELATIONAL.has(op) || ARITHMETIC.has(op)) {
          for (const side of [n.left, n.right])
            if (loose(side))
              hit(RELATIONAL.has(op) ? 'relational' : 'arith', n, side)
        } else if (op === K.PlusToken || op === K.PlusEqualsToken) {
          for (const side of [n.left, n.right])
            if (loose(side)) hit('plus', n, side)
        } else if (
          op === K.EqualsEqualsToken ||
          op === K.ExclamationEqualsToken
        ) {
          // object == primitive converts the object; object == object, or == null, does not
          if (
            !nullish(n.left) &&
            !nullish(n.right) &&
            loose(n.left) !== loose(n.right)
          )
            hit('loose ==', n, loose(n.left) ? n.left : n.right)
        } else if (op === K.InKeyword && loose(n.left)) hit('in', n, n.left)
      } else if (
        ts.isPrefixUnaryExpression(n) &&
        (n.operator === K.PlusToken ||
          n.operator === K.MinusToken ||
          n.operator === K.TildeToken) &&
        loose(n.operand)
      )
        hit('unary', n, n.operand)
      else if (ts.isElementAccessExpression(n) && loose(n.argumentExpression))
        hit('key', n, n.argumentExpression)
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return found
}

const tally = (keys: string[]) => {
  const out: Record<string, number> = {}
  for (const k of keys) out[k] = (out[k] ?? 0) + 1
  return out
}

describe('the scan sees every form (apparatus)', () => {
  it('a planted file with one of each form reports each, and nothing for primitives', () => {
    const { mkdtempSync, writeFileSync } = require('fs')
    const { tmpdir } = require('os')
    const dir = mkdtempSync(join(tmpdir(), 'implicit-conv-'))
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', strict: true } })
    )
    writeFileSync(
      join(dir, 'planted.ts'),
      `declare const g: any
declare const o: object
declare const n: number
declare const t: Record<string, number>
export function planted() {
  const a = \`\${g}\`
  const b = String(g)
  const c = g < n
  const d = g * n
  const e = n + g
  const f = -g
  const h = g == n
  const i = g in t
  const j = t[g]
  const k = o > n
  // primitives and nullish comparisons: none of these is reported
  const ok = [\`\${n}\`, String(n), n < n, n * 2, -n, g == null, n in t]
  return [a, b, c, d, e, f, h, i, j, k, ok]
}
`
    )
    let forms: string[]
    try {
      forms = scan(['planted.ts'], dir).map((k) => k.split(' › ')[2])
    } finally {
      require('fs').rmSync(dir, { recursive: true, force: true })
    }
    expect(forms.sort()).toEqual(
      [
        'String()',
        'arith',
        'in',
        'key',
        'loose ==',
        'plus',
        'relational',
        'relational',
        'template',
        'unary',
      ].sort()
    )
  })
})

describe('implicit conversions in the VM take primitives', () => {
  const found = tally(scan(FILES))

  it('reads every shipped file of src/vm and src/batteries (apparatus)', () => {
    expect(FILES).toContain('src/vm/runtime.ts')
    expect(FILES).toContain('src/batteries/store.ts')
    expect(FILES.length).toBeGreaterThan(20)
    expect(found['src/vm/runtime.ts › quoted › String() › x']).toBe(1)
  })

  it('no unlisted conversion of a loosely typed value, and no more sites than listed', () => {
    const over = Object.entries(found)
      .filter(([k, n]) => n > (ALLOWED[k]?.n ?? 0))
      .map(([k, n]) => `${k} (×${n}, listed ×${ALLOWED[k]?.n ?? 0})`)
    expect(over).toEqual([])
  })

  it('no stale entry, and no entry listing more sites than exist', () => {
    const stale = Object.entries(ALLOWED)
      .filter(([k, { n }]) => (found[k] ?? 0) !== n)
      .map(([k, { n }]) => `${k} (listed ×${n}, found ×${found[k] ?? 0})`)
    expect(stale).toEqual([])
  })
}, 120_000)
