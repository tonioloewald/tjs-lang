/**
 * The VM lists and copies an object whose keys a guest or a server chose through `Object.keys`
 * (own-keys.ts says why: every other way is slow on V8 for keys that are chosen numbers).
 *
 * The helpers are held to the native answers. And every other use in the VM and the batteries, found
 * by PARSING, is listed with why its keys are not a guest's; `index-names.test.ts` times the doors.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { copyOwn, entriesOf, valuesOf } from './own-keys'

const ROOT = join(import.meta.dir, '..', '..')
const FILES = ['src/vm', 'src/batteries'].flatMap((dir) =>
  (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
    .filter(
      (f) =>
        f.endsWith('.ts') &&
        !f.endsWith('.d.ts') &&
        !/\.(test|probe|bench)\.ts$/.test(f) &&
        !f.includes('ast-fixtures')
    )
    .map((f) => `${dir}/${f}`)
)

const OURS = 'names written in the VM or the batteries'
const HOST = "the host's: its atoms, its options, its quotas"
const CONTEXT = "a run's context: a fixed set of fields"
const KEYWORDS =
  "a guest's schema by its keywords: admission refuses any it does not know"
const HEADERS =
  'request headers, each on the allowed list by then (admitHeaders)'
const GROUPS =
  'the named groups of a pattern: no group name begins with a digit'

/** `file › enclosing › way` → how many, and why the keys are not a guest's or a server's. */
const ALLOWED: Record<string, { n: number; why: string }> = {
  'src/vm/string-methods.ts › matchArray › Object.assign': {
    n: 1,
    why: GROUPS,
  },
  'src/vm/admission.ts › admitRunOptions › Object.entries': { n: 1, why: OURS },
  'src/vm/admission.ts › admitRunOptions › Reflect.ownKeys': {
    n: 1,
    why: HOST,
  },
  'src/vm/admission.ts › tableEntries › Reflect.ownKeys': { n: 1, why: HOST },
  'src/vm/runtime.ts › data › Object.entries': {
    n: 1,
    why: 'the data of a record the VM writes about itself',
  },
  'src/vm/runtime.ts › recordVmEvent › { ...(data === undefined ? {} : { data }) }':
    { n: 1, why: OURS },
  'src/vm/runtime.ts › admitKind › Reflect.ownKeys': {
    n: 1,
    why: 'a Date, admitted only when it holds no key of its own; one that does is refused, once',
  },
  'src/vm/runtime.ts › child › { ...ctx }': { n: 1, why: CONTEXT },
  'src/vm/runtime.ts › SET_METHODS › Object.assign': { n: 1, why: OURS },
  'src/vm/runtime.ts › DATE_METHODS › Object.assign': { n: 1, why: OURS },
  'src/vm/runtime.ts › REGEX_METHODS › Object.assign': { n: 1, why: OURS },
  'src/vm/runtime.ts › GUEST_SCHEMA › Object.assign': { n: 1, why: OURS },
  'src/vm/runtime.ts › builtins › Object.assign': { n: 1, why: OURS },
  'src/vm/runtime.ts › scans › { ...sig }': { n: 1, why: OURS },
  'src/vm/runtime.ts › fixed › { ...sig }': { n: 1, why: OURS },
  'src/vm/runtime.ts › built › { ...sig }': { n: 1, why: OURS },
  'src/vm/runtime.ts › sigTable › Object.entries': { n: 1, why: OURS },
  'src/vm/runtime.ts › methodWorkDeclarations › Object.entries': {
    n: 3,
    why: OURS,
  },
  'src/vm/runtime.ts › GUEST_SCHEMA_KEYWORDS › Object.assign': {
    n: 1,
    why: OURS,
  },
  'src/vm/runtime.ts › methodBudgets › Object.values': { n: 1, why: OURS },
  'src/vm/runtime.ts › unsupportedBuiltins › Object.assign': {
    n: 1,
    why: OURS,
  },
  'src/vm/runtime.ts › derived › { ...ctx }': { n: 1, why: CONTEXT },
  'src/vm/runtime.ts › atom › { ...input }': {
    n: 1,
    why: 'the builder: an atom call the host writes, not one that runs',
  },
  'src/vm/runtime.ts › runBlock › Object.entries': {
    n: 2,
    why: 'the names a block starts with: a `catch` has one',
  },
  'src/vm/runtime.ts › scopedCtx › { ...ctx }': { n: 1, why: CONTEXT },
  'src/vm/runtime.ts › QUOTA_GROUPS › Object.assign': { n: 1, why: OURS },
  'src/vm/runtime.ts › CALL_OVER › Object.assign': { n: 1, why: OURS },
  'src/vm/runtime.ts › fetch › { ...headers }': { n: 1, why: HEADERS },
  'src/vm/runtime.ts › res › { ...(headers as Record<string, string>) }': {
    n: 1,
    why: HEADERS,
  },
  'src/vm/runtime.ts › res › { ...depthHeaderFor(target, currentDepth + 1) }': {
    n: 1,
    why: OURS,
  },
  'src/vm/runtime.ts › llmPredict › Object.entries': { n: 1, why: OURS },
  'src/vm/runtime.ts › childCtx › { ...ctx }': { n: 2, why: CONTEXT },
  'src/vm/runtime.ts › HASH_ALGORITHMS › Object.assign': { n: 1, why: OURS },
  'src/vm/runtime.ts › <module> › Object.entries': { n: 1, why: OURS },
  'src/vm/vm.ts › chooseCoreAtoms › Object.entries': { n: 1, why: OURS },
  'src/vm/vm.ts › AgentVM › { ...chooseCoreAtoms(options.coreAtoms) }': {
    n: 1,
    why: OURS,
  },
  'src/vm/vm.ts › AgentVM › { ...customAtoms }': { n: 1, why: HOST },
  'src/vm/vm.ts › AgentVM › Object.values': { n: 2, why: HOST },
  'src/vm/vm.ts › targetAtoms › Object.values': { n: 1, why: HOST },
  'src/vm/vm.ts › run › Object.values': { n: 2, why: OURS },
  'src/vm/schema-check.ts › ownKeys › Object.getOwnPropertyNames': {
    n: 1,
    why: 'a list: its keys are its indexes, one after another, and `length`',
  },
  'src/vm/schema-check.ts › FORMATS › Object.assign': { n: 1, why: OURS },
  'src/vm/schema-check.ts › out › { ...rest }': { n: 1, why: KEYWORDS },
  'src/vm/schema-check.ts › out › { ...branch }': { n: 1, why: KEYWORDS },
  'src/vm/schema-check.ts › strip › { ...siblings } = ': {
    n: 1,
    why: KEYWORDS,
  },
  'src/vm/schema-check.ts › strip › { ...siblings }': { n: 1, why: KEYWORDS },
  'src/batteries/llm.ts › response › { ...(tools && tools.length > 0 ? { tools } : {}) }':
    { n: 1, why: OURS },
  'src/batteries/audit.ts › res › { ...options }': { n: 1, why: HOST },
}

const SLOW_CALLS = new Set([
  'Object.values',
  'Object.entries',
  'Object.assign',
  'Object.getOwnPropertyNames',
  'Object.getOwnPropertyDescriptors',
  'Reflect.ownKeys',
])

function enclosingName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (
      (ts.isFunctionDeclaration(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isPropertyDeclaration(p)) &&
      p.name
    )
      return p.name.getText()
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name))
      return p.name.text
    if (ts.isClassDeclaration(p) && p.name) return p.name.text
  }
  return '<module>'
}

/** How a node lists an object's keys by one of the slow ways, or undefined. */
function slowWay(n: ts.Node, sf: ts.SourceFile): string | undefined {
  if (ts.isPropertyAccessExpression(n)) {
    // read as a value too: `xs.map(Object.values)`
    const name = n.getText(sf).replace(/^globalThis\./, '')
    return SLOW_CALLS.has(name) ? name : undefined
  }
  if (ts.isSpreadAssignment(n)) return `{ ...${n.expression.getText(sf)} }`
  if (
    ts.isBindingElement(n) &&
    n.dotDotDotToken &&
    ts.isObjectBindingPattern(n.parent)
  )
    return `{ ...${n.name.getText(sf)} } = `
  return undefined
}

function sites(files: string[], read: (f: string) => string) {
  const out: Record<string, number> = {}
  for (const file of files) {
    const sf = ts.createSourceFile(
      file,
      read(file),
      ts.ScriptTarget.Latest,
      true
    )
    const visit = (n: ts.Node) => {
      const way = slowWay(n, sf)
      if (way) {
        const key = `${file} › ${enclosingName(n)} › ${way}`
        out[key] = (out[key] ?? 0) + 1
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

describe('own keys are listed through Object.keys', () => {
  const found = sites(FILES, (f) => readFileSync(join(ROOT, f), 'utf8'))

  it('the scan sees every way (apparatus)', () => {
    const seen = sites(
      ['x.ts'],
      () => `const a = { ...b, c }
const { d, ...e } = b
const f = [b].map(Object.values)
Reflect.ownKeys(b); Object.assign({}, b); Object.keys(b); const g = [...b]`
    )
    expect(Object.keys(seen).sort()).toEqual([
      'x.ts › <module> › Object.assign',
      'x.ts › <module> › Reflect.ownKeys',
      'x.ts › <module> › { ...e } = ',
      'x.ts › a › { ...b }',
      'x.ts › f › Object.values',
    ])
    expect(FILES).toContain('src/vm/own-keys.ts')
    expect(FILES).toContain('src/batteries/store.ts')
  })
  it('every other use is listed, at its count', () => {
    expect(
      Object.entries(found)
        .filter(([k, n]) => ALLOWED[k]?.n !== n)
        .map(([k, n]) => `${k} (${n})`)
    ).toEqual([])
  })
  it('no stale entry', () => {
    expect(Object.keys(ALLOWED).filter((k) => !(k in found))).toEqual([])
  })
})

describe('the helpers answer as the native ones do', () => {
  const VALUES: unknown[] = [
    {},
    { b: 1, a: undefined, 10: 'x', 2: null, '-1': 0, '01': [1] },
    JSON.parse('{"__proto__":{"polluted":1},"constructor":2}'),
    Object.assign(Object.create(null), { toString: 1 }),
    Object.create({ inherited: 1 }, { own: { value: 1, enumerable: true } }),
    Object.defineProperty({ a: 1 }, 'hidden', { value: 2 }),
    Object.assign([], { 0: 3, 2: 'x' }), // a hole at 1
    'text',
  ]
  it('entries, values and a spread', () => {
    for (const v of VALUES) {
      expect(entriesOf(v as object)).toEqual(Object.entries(v as object))
      expect(valuesOf(v as object)).toEqual(Object.values(v as object))
      const ours: any = copyOwn({ z: 1 } as object, v)
      const theirs: any = { z: 1, ...(v as object) }
      expect(Object.entries(ours)).toEqual(Object.entries(theirs))
      expect(Object.getPrototypeOf(ours)).toBe(Object.prototype)
      expect(Object.keys(copyOwn(Object.create(null), v))).toEqual(
        Object.keys(v as object)
      )
    }
    for (const none of [null, undefined])
      expect(copyOwn({ a: 1 }, none)).toEqual({ a: 1 })
    expect(({} as any).polluted).toBeUndefined()
  })
})
