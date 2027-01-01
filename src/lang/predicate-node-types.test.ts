/**
 * The predicate verifier is an ALLOWLIST of ESTree node types (0.14.1 review M4).
 *
 * It used to be a list of things to refuse, so a construct nobody had listed was certified:
 * ``[].constructor.constructor`…` `` verified because a tagged template is its own node type and
 * the call check only looked at `CallExpression`, and `import()` verified because it is an
 * `ImportExpression`, which no name check can see. `PREDICATE_NODE_TYPES` classifies every node
 * type as analyzed or refused, and the verifier refuses anything unclassified.
 *
 * This file keeps that table honest:
 *   - it ENUMERATES acorn-walk's node types and fails on any the table does not classify (so a new
 *     ECMAScript construct is a decision, not a hole) and on any the table lists that acorn-walk
 *     does not know (a stale row);
 *   - every classified type has a FIXTURE that really parses to that node type, and the verifier
 *     accepts each analyzed fixture and refuses each refused one with the table's reason;
 *   - every name `compileVerified` cannot shadow (UNSHADOWABLE_NAMES) is refused by the verifier,
 *     since for those names the verifier is the only defense.
 */
import { describe, it, expect } from 'bun:test'
import * as acorn from 'acorn'
import * as walk from 'acorn-walk'
import {
  PREDICATE_NODE_TYPES,
  UNSHADOWABLE_NAMES,
  effectfulFromAtoms,
  verifyPredicate,
} from './predicate'

/** acorn-walk's dispatch names that are not node types (it routes through them). */
const WALKER_PSEUDO_TYPES = [
  'Statement',
  'Expression',
  'Pattern',
  'VariablePattern',
  'MemberPattern',
  'ForInit',
  'Function',
  'Class',
]

type Fixture = {
  src: string
  /** acorn options the type needs to appear at all (the verifier parses a script, no parens). */
  parse?: acorn.Options
}

/** One source per node type that parses to (at least one node of) that type. */
const FIXTURES: Record<string, Fixture> = {
  // analyzed
  Program: { src: '(v) => v > 0' },
  EmptyStatement: { src: ';function f(v) { return v > 0 };' },
  ExpressionStatement: {
    src: 'function f(v) { let a = 0; a = v; return a > 0 }',
  },
  BlockStatement: { src: 'function f(v) { { return v > 0 } }' },
  IfStatement: { src: 'function f(v) { if (v) return true; return false }' },
  SwitchStatement: {
    src: 'function f(v) { switch (v) { case 1: return true; default: return false } }',
  },
  SwitchCase: {
    src: 'function f(v) { switch (v) { case 1: return true } return false }',
  },
  ReturnStatement: { src: '(v) => { return v > 0 }' },
  ThrowStatement: { src: "function f(v) { if (!v) throw 'no'; return true }" },
  TryStatement: {
    src: 'function f(v) { try { return v.a > 0 } catch (e) { return false } }',
  },
  CatchClause: {
    src: 'function f(v) { try { return v.a > 0 } catch { return false } }',
  },
  LabeledStatement: {
    src: 'function f(v) { out: { if (v) break out; return false } return true }',
  },
  BreakStatement: {
    src: 'function f(v) { switch (v) { case 1: break } return true }',
  },
  ContinueStatement: { src: 'function f(v) { for (;;) { continue } }' },
  FunctionDeclaration: { src: 'function f(v) { return true }' },
  FunctionExpression: {
    src: '(v) => [v].every(function (x) { return x > 0 })',
  },
  ArrowFunctionExpression: { src: '(v) => v > 0' },
  VariableDeclaration: { src: 'function f(v) { const a = v; return a > 0 }' },
  VariableDeclarator: {
    src: 'const LIMIT = 3\nfunction f(v) { return v < LIMIT }',
  },
  ArrayPattern: { src: 'function f(v) { const [a] = v; return a > 0 }' },
  ObjectPattern: { src: 'function f({ a }) { return a > 0 }' },
  AssignmentPattern: { src: 'function f(v = 1) { return v > 0 }' },
  RestElement: { src: 'function f(...v) { return v.length > 0 }' },
  Identifier: { src: '(v) => v' },
  Literal: { src: '(v) => v === 1' },
  TemplateLiteral: { src: '(v) => `${v}`.length > 0' },
  TemplateElement: { src: '(v) => `a${v}`.length > 1' },
  ArrayExpression: { src: '(v) => [v].length > 0' },
  ObjectExpression: { src: '(v) => ({ a: v }).a > 0' },
  Property: { src: '(v) => ({ a: v }).a > 0' },
  SpreadElement: { src: '(v) => [...v].length > 0' },
  UnaryExpression: { src: '(v) => !v' },
  UpdateExpression: { src: 'function f(v) { let n = v; n++; return n > 0 }' },
  BinaryExpression: { src: '(v) => v + 1 > 0' },
  LogicalExpression: { src: '(v) => v && true' },
  AssignmentExpression: { src: 'function f(v) { let a; a = v; return a > 0 }' },
  ConditionalExpression: { src: '(v) => (v ? true : false)' },
  SequenceExpression: { src: '(v) => (v, true)' },
  CallExpression: { src: '(v) => Math.abs(v) > 0' },
  TaggedTemplateExpression: { src: '(v) => String.raw`${v}`.length > 0' },
  MemberExpression: { src: '(v) => v.length > 0' },
  ChainExpression: { src: '(v) => v?.a === 1' },
  ParenthesizedExpression: {
    src: '(v) => (v)',
    parse: { preserveParens: true },
  },
  // refused
  WhileStatement: { src: 'function f(v) { while (v) {} return true }' },
  DoWhileStatement: { src: 'function f(v) { do {} while (v); return true }' },
  ForStatement: { src: 'function f(v) { for (;;) {} }' },
  ForInStatement: {
    src: 'function f(v) { for (const k in v) {} return true }',
  },
  ForOfStatement: {
    src: 'function f(v) { for (const k of v) {} return true }',
  },
  AwaitExpression: { src: 'async function f(v) { await v; return true }' },
  YieldExpression: { src: 'function* f(v) { yield v }' },
  NewExpression: { src: '(v) => new Set(v).size > 0' },
  ThisExpression: { src: '(v) => this === v' },
  Super: { src: '(v) => ({ m() { return super.x } }).m === v' },
  MetaProperty: { src: 'function f(v) { return new.target === v }' },
  ImportExpression: { src: '(v) => !!import(v)' },
  WithStatement: { src: 'function f(v) { with (v) { return a } }' },
  DebuggerStatement: { src: 'function f(v) { debugger; return true }' },
  ClassDeclaration: { src: 'function f(v) { class A {} return true }' },
  ClassExpression: { src: '(v) => !!class {}' },
  ClassBody: { src: '(v) => !!class {}' },
  MethodDefinition: { src: '(v) => !!class { m() {} }' },
  PropertyDefinition: { src: '(v) => !!class { x = 1 }' },
  StaticBlock: { src: '(v) => !!class { static {} }' },
  PrivateIdentifier: { src: '(v) => !!class { #x; m(o) { return #x in o } }' },
  // module syntax: a predicate source is parsed as a SCRIPT, so these fail to parse
  ImportDeclaration: {
    src: "import { a } from 'x'\nfunction f(v) { return true }",
    parse: { sourceType: 'module' },
  },
  ImportSpecifier: {
    src: "import { a } from 'x'\nfunction f(v) { return true }",
    parse: { sourceType: 'module' },
  },
  ImportDefaultSpecifier: {
    src: "import a from 'x'\nfunction f(v) { return true }",
    parse: { sourceType: 'module' },
  },
  ImportNamespaceSpecifier: {
    src: "import * as a from 'x'\nfunction f(v) { return true }",
    parse: { sourceType: 'module' },
  },
  ImportAttribute: {
    src: "import a from 'x' with { type: 'json' }\nfunction f(v) { return true }",
    parse: { sourceType: 'module' },
  },
  ExportNamedDeclaration: {
    src: 'export function f(v) { return true }',
    parse: { sourceType: 'module' },
  },
  ExportDefaultDeclaration: {
    src: 'export default function f(v) { return true }',
    parse: { sourceType: 'module' },
  },
  ExportAllDeclaration: {
    src: "export * from 'x'\nfunction f(v) { return true }",
    parse: { sourceType: 'module' },
  },
}

/** Every node type in a parse, by a raw walk that does not depend on acorn-walk. */
function nodeTypes(src: string, parse: acorn.Options = {}): Set<string> {
  const ast = acorn.parse(src, { ecmaVersion: 'latest', ...parse })
  const seen = new Set<string>()
  const visit = (x: any) => {
    if (!x || typeof x !== 'object') return
    if (Array.isArray(x)) return x.forEach(visit)
    if (typeof x.type === 'string') seen.add(x.type)
    for (const [k, v] of Object.entries(x)) if (k !== 'loc') visit(v)
  }
  visit(ast)
  return seen
}

const why = (src: string) =>
  verifyPredicate(src).diagnostics.map((d) => d.message)

describe('PREDICATE_NODE_TYPES classifies every node type acorn-walk knows', () => {
  const walkerKeys = Object.keys(walk.base)

  it('the pseudo-type list is current (each is a real acorn-walk dispatch name)', () => {
    for (const p of WALKER_PSEUDO_TYPES) expect(walkerKeys).toContain(p)
  })

  it('every node type is classified, and every classified type exists', () => {
    const real = walkerKeys
      .filter((k) => !WALKER_PSEUDO_TYPES.includes(k))
      .sort()
    expect(Object.keys(PREDICATE_NODE_TYPES).sort()).toEqual(real)
  })

  it('every classified type has a fixture, and nothing else does', () => {
    expect(Object.keys(FIXTURES).sort()).toEqual(
      Object.keys(PREDICATE_NODE_TYPES).sort()
    )
  })

  for (const [type, { src, parse }] of Object.entries(FIXTURES)) {
    it(`fixture for ${type} really contains one`, () => {
      const types = nodeTypes(src, parse)
      expect({ type, found: types.has(type) }).toEqual({ type, found: true })
      // and no fixture ever produces a "type" that is really a walker dispatch name
      for (const p of WALKER_PSEUDO_TYPES) expect(types.has(p)).toBe(false)
    })
  }
})

describe('the verifier does what the table says, per node type', () => {
  for (const [type, rule] of Object.entries(PREDICATE_NODE_TYPES)) {
    const { src, parse } = FIXTURES[type]
    if (rule === true) {
      it(`${type} is analyzed: its fixture verifies`, () => {
        // ParenthesizedExpression exists only under `preserveParens`, which the verifier does not
        // set; ContinueStatement only inside a loop, which is refused for being a loop.
        if (parse?.preserveParens) return
        const messages = why(src)
        if (type === 'ContinueStatement')
          expect(
            messages.every((m) => m.startsWith('loops are not allowed'))
          ).toBe(true)
        else expect({ type, messages }).toEqual({ type, messages: [] })
      })
    } else {
      it(`${type} is refused: ${rule.slice(0, 60)}…`, () => {
        const r = verifyPredicate(src)
        expect(r.safe).toBe(false)
        const messages = r.diagnostics.map((d) => d.message)
        if (parse?.sourceType === 'module')
          expect(messages.join(' ')).toMatch(/^parse error/)
        else expect(messages).toContain(rule)
      })
    }
  }
})

describe('every name compileVerified cannot shadow is refused by the verifier', () => {
  /** Sources that use each unshadowable name. A new name must get a row. */
  const USES: Record<string, string[]> = {
    import: ['(v) => !!import(v)'],
    eval: ['(v) => eval(v)', '(v) => [v].map(eval).length > 0'],
    arguments: [
      '(v) => arguments.length > 0',
      'function f(v) { return arguments[0] }',
      'function f(v) { return [v].some((x) => arguments.length > 1) }',
    ],
  }

  it('every unshadowable name has rows', () => {
    expect(Object.keys(USES).sort()).toEqual([...UNSHADOWABLE_NAMES].sort())
  })

  for (const [name, sources] of Object.entries(USES))
    for (const src of sources)
      it(`${name}: ${src}`, () => {
        expect({ src, safe: verifyPredicate(src).safe }).toEqual({
          src,
          safe: false,
        })
      })

  it('the list is exact: each name really cannot be a strict-mode parameter, and every other effectful global can', () => {
    const asParam = (name: string) => {
      try {
        new Function(name, '"use strict"; return 1')
        return true
      } catch {
        return false
      }
    }
    for (const name of UNSHADOWABLE_NAMES)
      expect({ name, ok: asParam(name) }).toEqual({ name, ok: false })
    for (const name of effectfulFromAtoms({}))
      if (!UNSHADOWABLE_NAMES.has(name))
        expect({ name, ok: asParam(name) }).toEqual({ name, ok: true })
  })

  it('every effectful global is refused as a VALUE, not only as a callee', () => {
    // emitVerifiedPredicate shadows nothing, so in an emitted guard every one of these is live.
    for (const name of effectfulFromAtoms({})) {
      if (name === 'import') continue // a keyword, not an identifier: import() is its own node
      const src = `(v) => [v].map(${name}).length > 0`
      expect({ src, safe: verifyPredicate(src).safe }).toEqual({
        src,
        safe: false,
      })
    }
  })
})
