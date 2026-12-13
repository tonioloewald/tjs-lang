/**
 * Lexical scope analysis over an ESTree `Program`: every reference resolved to the declaration
 * it names.
 *
 * Two clients. The linter (`linter.ts`) reads it for unused variables and the safe-assign and
 * type rules. The transpile-time test harness (`live-imports.ts`) reads it to find each
 * reference to an IMPORTED name, so the reference can read the exporting module's current
 * value, as an ES module binding does (#40, the 0.14.1 review's M2). It lived inside
 * `linter.ts` until the second client needed it; `linter.ts` imports the emitter, which
 * imports the harness, so the harness could not import the linter.
 */
import type { Program, Identifier, AssignmentExpression } from 'acorn'

export type BindingKind =
  | 'let'
  | 'const'
  | 'var'
  | 'parameter'
  | 'function'
  | 'class'
  | 'import'
  | 'catch'
  | 'self'

export interface Binding {
  name: string
  /** The identifier that declares it. */
  id: Identifier
  kind: BindingKind
  /**
   * Whether `no-unused-vars` reports it: a plain `let`/`const`/`var` name, or a plain
   * parameter with or without a default — the shapes the rule has always covered.
   * Destructured names, imports, catch parameters, classes and functions are bound (so
   * references resolve to the right declaration) but not reported: reporting them would be
   * a new rule rather than a fix.
   */
  reportable: boolean
  /** Some expression reads it (a plain `x = …` is a write, not a read). */
  read: boolean
  /** Assigned to after its declaration. */
  written: boolean
  /** Declared at module scope. */
  topLevel: boolean
  exported: boolean
  declarator?: any
  /**
   * For a `function` binding: every declaration of that name in its scope. More than one is
   * a polymorphic function (or a redeclaration), and then no single node is "the" function.
   */
  functions?: any[]
  /** Bound by `analyzeScopes`'s `outer` option, not by the program. */
  outer?: boolean
}

interface Scope {
  parent: Scope | null
  /** A function (or the module) — where `var` lands. */
  fn: boolean
  names: Map<string, Binding>
}

/**
 * Lexical scopes, done properly: every reference resolves to the declaration it names.
 *
 * The previous analysis kept a flat list of scopes in the order a POST-order walk met
 * function declarations, and resolved a name to the most recently listed scope declaring it.
 * So two functions with a parameter `x` (or `config`, or a local `problems`) shared one
 * entry: the first function's uses marked the SECOND function's `x` as used, and the first
 * `x` was reported unused while plainly used (#4233). Block scopes, `for` heads, `catch`
 * parameters and destructuring were not modelled at all.
 */
export function analyzeScopes(
  program: Program,
  options: {
    /**
     * Names bound in a scope ENCLOSING the program (kind `'import'`, `outer` set): what the
     * transpile-time test harness binds around a module's code (#40). The program's own
     * declarations shadow them, as any inner declaration shadows an outer one.
     */
    outer?: Iterable<string>
  } = {}
): {
  bindings: Binding[]
  /** Plain `x = …` assignments, with the binding `x` resolves to. */
  writes: Array<{ node: AssignmentExpression; binding: Binding }>
  /** Every identifier that was READ, with the binding it resolved to. */
  refs: Map<Identifier, Binding>
  /**
   * Every identifier that is an assignment TARGET (`x = …`, `x += …`, a destructuring
   * assignment, a `for (x of …)` head), with the binding it resolves to. `x++` is in `refs`.
   */
  targets: Map<Identifier, Binding>
  /**
   * Every reference (read or assignment target) that resolves to NO declaration in the program
   * or in `outer`: a global, or a name that does not exist (#4735). `typeof x` is left out, the
   * one read of an undeclared name that cannot throw.
   */
  unresolved: Identifier[]
} {
  const bindings: Binding[] = []
  const writes: Array<{ node: AssignmentExpression; binding: Binding }> = []
  const refs = new Map<Identifier, Binding>()
  const targets = new Map<Identifier, Binding>()
  const unresolved: Identifier[] = []
  /** Per function: the bindings of each parameter position. */
  const paramLists: Binding[][][] = []

  const open = (parent: Scope | null, fn: boolean): Scope => ({
    parent,
    fn,
    names: new Map(),
  })
  const resolve = (s: Scope | null, name: string): Binding | undefined => {
    for (; s; s = s.parent) {
      const b = s.names.get(name)
      if (b) return b
    }
    return undefined
  }
  const declare = (
    s: Scope,
    id: any,
    kind: BindingKind,
    reportable: boolean,
    declarator?: any
  ): Binding => {
    // A redeclaration (`var`, or a function and a `var`) is the SAME binding, so reads of
    // either count for both.
    const existing = s.names.get(id.name)
    if (existing) return existing
    const b: Binding = {
      name: id.name,
      id,
      kind,
      reportable,
      read: false,
      written: false,
      topLevel: s === top,
      exported: false,
      declarator,
    }
    s.names.set(id.name, b)
    bindings.push(b)
    return b
  }

  /** Every identifier a binding pattern binds. */
  const patternIds = (p: any, out: any[] = []): any[] => {
    switch (p?.type) {
      case 'Identifier':
        out.push(p)
        break
      case 'AssignmentPattern':
        patternIds(p.left, out)
        break
      case 'RestElement':
        patternIds(p.argument, out)
        break
      case 'ArrayPattern':
        for (const e of p.elements) if (e) patternIds(e, out)
        break
      case 'ObjectPattern':
        for (const q of p.properties)
          patternIds(q.type === 'RestElement' ? q.argument : q.value, out)
        break
    }
    return out
  }
  /** The name a pattern binds when it is a plain name (with or without a default). */
  const plainName = (p: any) =>
    p.type === 'Identifier'
      ? p
      : p.type === 'AssignmentPattern' && p.left.type === 'Identifier'
      ? p.left
      : null

  /** The expressions inside a binding pattern: defaults and computed keys. */
  const patternExprs = (p: any, s: Scope): void => {
    switch (p?.type) {
      case 'AssignmentPattern':
        patternExprs(p.left, s)
        visit(p.right, s)
        break
      case 'RestElement':
        patternExprs(p.argument, s)
        break
      case 'ArrayPattern':
        for (const e of p.elements) if (e) patternExprs(e, s)
        break
      case 'ObjectPattern':
        for (const q of p.properties) {
          if (q.type === 'RestElement') {
            patternExprs(q.argument, s)
          } else {
            if (q.computed) visit(q.key, s)
            patternExprs(q.value, s)
          }
        }
        break
    }
  }

  const fnScope = (s: Scope): Scope => {
    while (!s.fn && s.parent) s = s.parent
    return s
  }
  const declareVariables = (decl: any, s: Scope, exported: boolean) => {
    const target = decl.kind === 'var' ? fnScope(s) : s
    for (const d of decl.declarations) {
      const plain = d.id.type === 'Identifier' ? d.id : null
      for (const id of patternIds(d.id)) {
        const b = declare(target, id, decl.kind, id === plain, d)
        if (exported) b.exported = true
      }
    }
  }

  /** Hoist what a statement list declares, so a use before the declaration resolves. */
  const hoist = (stmts: any[], s: Scope) => {
    for (let st of stmts) {
      let exported = false
      if (
        (st.type === 'ExportNamedDeclaration' ||
          st.type === 'ExportDefaultDeclaration') &&
        st.declaration
      ) {
        // `export default <expression>` declares nothing.
        if (!/Declaration$/.test(st.declaration.type)) continue
        st = st.declaration
        exported = true
      }
      if (
        (st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') &&
        st.id
      ) {
        const kind = st.type === 'FunctionDeclaration' ? 'function' : 'class'
        const b = declare(s, st.id, kind, false)
        if (kind === 'function') (b.functions ??= []).push(st)
        if (exported) b.exported = true
      } else if (st.type === 'VariableDeclaration') {
        declareVariables(st, s, exported)
      } else if (st.type === 'ImportDeclaration') {
        for (const sp of st.specifiers) declare(s, sp.local, 'import', false)
      }
    }
  }

  /** `var` is function-scoped: hoist every one in a function body, nested blocks included. */
  const hoistVars = (node: any, s: Scope): void => {
    if (!node || typeof node.type !== 'string') return
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'ClassDeclaration' ||
      node.type === 'ClassExpression'
    )
      return
    if (node.type === 'VariableDeclaration' && node.kind === 'var')
      declareVariables(node, s, false)
    forEachChild(node, (c) => hoistVars(c, s))
  }

  const visitFunction = (node: any, outer: Scope) => {
    const s = open(outer, true)
    if (node.type === 'FunctionExpression' && node.id)
      declare(s, node.id, 'self', false)
    const groups: Binding[][] = []
    for (const p of node.params) {
      const plain = plainName(p)
      groups.push(
        // A plain parameter keeps its node: `n = 0` (from `n: 0`) carries the example.
        patternIds(p).map((id) =>
          declare(
            s,
            id,
            'parameter',
            id === plain,
            id === plain ? p : undefined
          )
        )
      )
    }
    paramLists.push(groups)
    const block = node.body.type === 'BlockStatement'
    if (block) hoistVars(node.body, s)
    for (const p of node.params) patternExprs(p, s)
    if (block) {
      hoist(node.body.body, s)
      for (const st of node.body.body) visit(st, s)
    } else {
      visit(node.body, s)
    }
  }

  /** A plain `=` target is written, not read; a compound one (`+=`) is both. */
  const assignTarget = (t: any, s: Scope, plain: boolean, whole?: any) => {
    switch (t.type) {
      case 'Identifier': {
        const b = resolve(s, t.name)
        if (!b) {
          unresolved.push(t)
          return
        }
        targets.set(t, b)
        b.written = true
        if (!plain) b.read = true
        else if (whole) writes.push({ node: whole, binding: b })
        return
      }
      case 'AssignmentPattern':
        assignTarget(t.left, s, true)
        visit(t.right, s)
        return
      case 'RestElement':
        assignTarget(t.argument, s, true)
        return
      case 'ArrayPattern':
        for (const e of t.elements) if (e) assignTarget(e, s, true)
        return
      case 'ObjectPattern':
        for (const q of t.properties) {
          if (q.type === 'RestElement') {
            assignTarget(q.argument, s, true)
          } else {
            if (q.computed) visit(q.key, s)
            assignTarget(q.value, s, true)
          }
        }
        return
      default:
        visit(t, s) // a member expression reads its object
    }
  }

  const visit = (node: any, s: Scope): void => {
    if (!node || typeof node.type !== 'string') return
    switch (node.type) {
      case 'Program':
        hoistVars(node, s)
        hoist(node.body, s)
        for (const st of node.body) visit(st, s)
        return
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        visitFunction(node, s)
        return
      case 'ClassDeclaration':
      case 'ClassExpression': {
        visit(node.superClass, s)
        const inner = open(s, false)
        if (node.type === 'ClassExpression' && node.id)
          declare(inner, node.id, 'self', false)
        visit(node.body, inner)
        return
      }
      case 'BlockStatement':
      case 'StaticBlock': {
        const inner = open(s, false)
        hoist(node.body, inner)
        for (const st of node.body) visit(st, inner)
        return
      }
      case 'SwitchStatement': {
        visit(node.discriminant, s)
        const inner = open(s, false)
        hoist(
          node.cases.flatMap((c: any) => c.consequent),
          inner
        )
        for (const c of node.cases) {
          visit(c.test, inner)
          for (const st of c.consequent) visit(st, inner)
        }
        return
      }
      case 'ForStatement': {
        const inner = open(s, false)
        if (node.init?.type === 'VariableDeclaration') hoist([node.init], inner)
        visit(node.init, inner)
        visit(node.test, inner)
        visit(node.update, inner)
        visit(node.body, inner)
        return
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        const inner = open(s, false)
        if (node.left.type === 'VariableDeclaration') {
          hoist([node.left], inner)
          visit(node.left, inner)
        } else {
          assignTarget(node.left, inner, true)
        }
        visit(node.right, inner)
        visit(node.body, inner)
        return
      }
      case 'CatchClause': {
        const inner = open(s, false)
        for (const id of patternIds(node.param))
          declare(inner, id, 'catch', false)
        patternExprs(node.param, inner)
        visit(node.body, inner)
        return
      }
      case 'VariableDeclaration':
        for (const d of node.declarations) {
          patternExprs(d.id, s)
          visit(d.init, s)
        }
        return
      case 'ExportNamedDeclaration':
        if (node.declaration) visit(node.declaration, s)
        else if (!node.source)
          for (const sp of node.specifiers) visit(sp.local, s) // `export { a }` reads `a`
        return
      case 'Identifier': {
        const b = resolve(s, node.name)
        if (b) {
          b.read = true
          refs.set(node, b)
        } else unresolved.push(node)
        return
      }
      case 'UnaryExpression':
        // `typeof x` is how code asks whether a global exists; it never throws.
        if (node.operator === 'typeof' && node.argument.type === 'Identifier') {
          const b = resolve(s, node.argument.name)
          if (b) {
            b.read = true
            refs.set(node.argument, b)
          }
          return
        }
        visit(node.argument, s)
        return
      case 'MemberExpression':
        visit(node.object, s)
        if (node.computed) visit(node.property, s)
        return
      case 'Property':
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) visit(node.key, s)
        visit(node.value, s)
        return
      case 'AssignmentExpression':
        assignTarget(node.left, s, node.operator === '=', node)
        visit(node.right, s)
        return
      case 'LabeledStatement':
        visit(node.body, s)
        return
      // Names that are not references.
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'MetaProperty':
      case 'PrivateIdentifier':
        return
      default:
        forEachChild(node, (c) => visit(c, s))
    }
  }

  // The enclosing scope of `outer` names, when given; the program's own scope is `top`.
  const enclosing = options.outer ? open(null, true) : null
  const top = open(enclosing, true)
  if (enclosing)
    for (const name of options.outer!)
      declare(
        enclosing,
        { type: 'Identifier', name } as any,
        'import',
        false
      ).outer = true
  visit(program, top)

  // A parameter BEFORE the last one used is not reported (ESLint's default, `after-used`):
  // it holds its place in the signature, so it cannot be deleted, and the only "fix" would
  // be a `_` rename. `every: (ms, tick) => { beat = tick }` must take `ms` to receive `tick`.
  for (const groups of paramLists) {
    let last = -1
    groups.forEach((g, i) => {
      if (g.some((b) => b.read)) last = i
    })
    for (let i = 0; i < last; i++)
      for (const b of groups[i]) b.reportable = false
  }
  return { bindings, writes, refs, targets, unresolved }
}

/** Call `fn` on every child node of an ESTree node. */
export function forEachChild(node: any, fn: (child: any) => void): void {
  for (const key in node) {
    if (key === 'loc') continue
    const v = node[key]
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === 'string') fn(c)
    } else if (v && typeof v === 'object' && typeof v.type === 'string') {
      fn(v)
    }
  }
}
