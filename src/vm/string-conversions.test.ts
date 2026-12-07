/**
 * Every place the VM turns a value of no known primitive type into a string is listed, with the
 * reason it cannot be a guest object (0.14.5 pre-release review B1, the H2 class).
 *
 * `String(x)`, a template's `${x}`: for an array that is its whole printed form, recursively, and
 * for a shared-reference array (`d = [d, d]`, k levels) 2^k copies, in one synchronous call no
 * budget sees. 0.14.5's first pass closed the sites a hand-written list named, and the review found
 * more. This scan uses the TYPE CHECKER: an operand typed `any`, `unknown` or an object type is a
 * finding unless listed. What it cannot see: a field DECLARED `string` that guest data does not
 * honour (the AST's node types say `op: string`; a guest-built AST says otherwise). That half is
 * `dag-slots.test.ts`, which puts a shared-reference value into every AST slot, enumerated from
 * the types and the atom contracts, at run time.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..', '..')
const FILES = [
  'src/vm/runtime.ts',
  'src/vm/vm.ts',
  'src/vm/string-methods.ts',
  'src/vm/regex.ts',
  'src/vm/ast-version.ts',
  'src/vm/admission.ts',
  'src/vm/procedure-store.ts',
  'src/vm/atoms/batteries.ts',
]

const ALLOWED: Record<string, string> = {
  'runtime.ts › quoted › x':
    'a primitive here: an object or function returned a placeholder above',
  'runtime.ts › jsonOf › v':
    'after allocate() charged its bound; String() only when JSON.stringify gave undefined',
  'runtime.ts › evaluateCallable › prop':
    'after primitiveOperand refused an object key',
  'runtime.ts › evaluateCallable › obj':
    'inside `obj === null || obj === undefined`',
  'runtime.ts › reduceThrown › e':
    'in the branch where e is neither an object nor a function',
  "runtime.ts › copy › proto?.constructor?.name || 'a class'":
    "the class name of the HOST's own schema object, at definition",
  "runtime.ts › template › values.get(key) ?? ''":
    'every occurrence was charged by stringFormBound and allocate() before the string is built',
  'runtime.ts › regexMatch › resolvedValue':
    'after primitiveOperand refused an object',
  'runtime.ts › fetch › method':
    "validated a string by the IO atom's input schema before the body runs",
  'vm.ts › chooseCoreAtoms › op':
    "the HOST's coreAtoms option, at construction",
  'vm.ts › run › e.message':
    "the transpiler's own error, re-thrown to the HOST",
  'string-methods.ts › piece › repl(...args)':
    'repl is a HOST function (the predicate-regex adapter); a guest cannot hold a function',
  'ast-version.ts › describeRaw › raw':
    'a primitive here: an object returned a placeholder above',
  'admission.ts › describe › v':
    "the HOST's run option, described in a host-side message",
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
        ts.isCallExpression(p.initializer))
    )
      return p.name.text
  }
  return '<module>'
}

function scan(): string[] {
  const cfgPath = ts.findConfigFile(ROOT, ts.sys.fileExists, 'tsconfig.json')!
  const cfg = ts.parseJsonConfigFileContent(
    ts.readConfigFile(cfgPath, ts.sys.readFile).config,
    ts.sys,
    ROOT
  )
  const program = ts.createProgram(
    FILES.map((f) => join(ROOT, f)),
    cfg.options
  )
  const checker = program.getTypeChecker()
  const loose = (e: ts.Expression): boolean => {
    const t = checker.getTypeAtLocation(e)
    const bad =
      ts.TypeFlags.Any |
      ts.TypeFlags.Unknown |
      ts.TypeFlags.Object |
      ts.TypeFlags.NonPrimitive
    return t.isUnion() ? t.types.some((u) => u.flags & bad) : !!(t.flags & bad)
  }
  const found: string[] = []
  for (const f of FILES) {
    const sf = program.getSourceFile(join(ROOT, f))!
    const short = f.replace(/^src\/vm\//, '')
    const visit = (n: ts.Node) => {
      let operand: ts.Expression | undefined
      if (ts.isTemplateSpan(n)) operand = n.expression
      else if (
        ts.isCallExpression(n) &&
        n.expression.getText(sf) === 'String' &&
        n.arguments.length === 1
      )
        operand = n.arguments[0]
      if (operand && loose(operand))
        found.push(
          `${short} › ${enclosingName(n)} › ${operand
            .getText(sf)
            .replace(/\s+/g, ' ')}`
        )
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return found
}

describe('string conversions in the VM take primitives', () => {
  const found = scan()

  it('the scan sees the corpus (apparatus)', () => {
    expect(found).toContain('runtime.ts › quoted › x')
  })

  it('no unlisted conversion of a loosely typed value', () => {
    expect(found.filter((k) => !(k in ALLOWED))).toEqual([])
  })

  it('no stale entry', () => {
    expect(Object.keys(ALLOWED).filter((k) => !found.includes(k))).toEqual([])
  })
}, 120_000)
