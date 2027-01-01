/**
 * Finds the functions that whoever imports a module can call: what it exports, and what can be got from that.
 *
 * Values are followed by the text: through names, records, lists, choices, classes and what they extend, `new`, and what
 * a function gives back. Where the text doesn't say which of two values it is, it is both: a check too many is slower,
 * and one too few lets something in. What is only handed to somebody else's function isn't exported by that.
 */
import { bare, namesIn, type Node } from './read'

/** A piece of the text, and where its names are looked up. */
interface Held {
  node: Node
  scope: Scope
}

/** A function's names, or the file's. What its blocks declare is among them. */
interface Scope {
  /** What each name may hold: nothing, if the text doesn't say. */
  names: Map<string, Held[]>
  above?: Scope
  /** The function. */
  of?: Node
  /** What `this` is. */
  self?: Held
}

const FUNCTION =
  /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/

/** These put what they are given into what they are called on. */
const FILLS = /^(push|unshift|splice|fill|set|add)$/
/** These put what they are given into the first of it. */
const FILLS_FIRST = /^(assign|defineProperty|defineProperties|setPrototypeOf)$/

/** These call what they are given, with what is inside, and hand on no more than what it answers. */
const CALLS_BACK =
  /^(map|flatMap|filter|find|findLast|findIndex|findLastIndex|some|every|forEach|reduce|reduceRight|sort|toSorted|replace|replaceAll|then|catch|finally)$/

/** What these give has no function in it. */
const PLAIN =
  /^(JSON|Math|Number|String|Boolean|BigInt|Date|parseInt|parseFloat)$/

const isNode = (value: any): value is Node =>
  !!value && typeof value === 'object' && typeof value.type === 'string'

const nodesIn = (node: Node): Node[] =>
  Object.values(node).flat().filter(isNode)

/** What a member is called, if the text says it. */
const keyOf = ({ key, property, computed }: Node): string | undefined => {
  const its = key ?? property
  if (its.type === 'PrivateIdentifier') return `#${its.name}`
  if (its.type === 'Literal') return String(its.value)
  return computed ? undefined : its.name
}

class Reach {
  /** What an importer can call. */
  readonly found = new Set<Node>()
  /** What a function or a class is called where it stands, if that isn't a name of its own. */
  readonly called = new Map<Node, string>()

  private file: Scope = { names: new Map() }
  private inside = new Map<Node, Scope>()
  /** What a function gives back. */
  private gives = new Map<Node, Held[]>()
  /** What is put into a class, a record, or what a function makes, by `this.a = …`. */
  private parts = new Map<Node, Held[]>()
  /** The class or the record that a function is a method of. */
  private holder = new Map<Node, Held>()
  private puts: { to: Node; held: Held }[] = []

  constructor(tree: Node) {
    for (const one of tree.body) this.walk(one, this.file)
    for (const { to, held } of this.puts) {
      const all =
        to.type === 'ThisExpression'
          ? this.partsOf(held.scope.self?.node)
          : this.heldBy(to.name, held.scope)
      all?.push(held)
    }
    const byName = (name: string) =>
      this.heldBy(name, this.file)?.forEach((one) => this.reach(one))
    for (const one of tree.body as Node[]) {
      const { declaration } = one
      if (one.type === 'ExportDefaultDeclaration')
        this.reach({ node: declaration, scope: this.file })
      else if (one.type === 'ExportNamedDeclaration' && !one.source) {
        for (const { local } of one.specifiers) byName(local.name)
        for (const one of declaration?.declarations ?? [declaration])
          for (const { name } of namesIn(one?.id)) byName(name)
      }
    }
  }

  // --- What the text says -----------------------------------------------------------------------------------------

  private partsOf(node?: Node): Held[] | undefined {
    if (node && !this.parts.has(node)) this.parts.set(node, [])
    return this.parts.get(node!)
  }

  private heldBy(name: string, scope?: Scope): Held[] | undefined {
    for (; scope; scope = scope.above)
      if (scope.names.has(name)) return scope.names.get(name)
  }

  /** Gives the names of a pattern, with what they may hold. */
  private declare(id: Node, scope: Scope, held?: Node | null) {
    for (const { name, other } of namesIn(id)) {
      const all = scope.names.get(name) ?? []
      scope.names.set(name, all)
      for (const node of [held, other]) if (node) all.push({ node, scope })
    }
  }

  private call(node: Node | null, name?: string) {
    if (node && name) this.called.set(bare(node), name)
  }

  private walk(node: Node, scope: Scope): void {
    const on = (one: Node) => this.walk(one, scope)
    if (FUNCTION.test(node.type)) return this.walkFunction(node, scope)
    if (/^Class/.test(node.type)) {
      if (node.id) this.declare(node.id, scope, node)
      if (node.superClass) on(node.superClass)
      const self = { node, scope }
      for (const one of node.body.body as Node[]) {
        if (one.value) {
          this.holder.set(one.value, self)
          this.call(
            one.value,
            one.kind === 'constructor'
              ? `new ${node.id?.name ?? this.called.get(node) ?? 'it'}`
              : keyOf(one)
          )
        }
        const own = { names: new Map(), above: scope, of: scope.of, self }
        for (const part of nodesIn(one)) this.walk(part, own)
      }
      return
    }
    switch (node.type) {
      case 'Note':
        return
      case 'ImportDeclaration':
        for (const { local } of node.specifiers) this.declare(local, scope)
        return
      case 'ObjectExpression':
        for (const one of node.properties)
          if (one.value) {
            this.holder.set(bare(one.value), { node, scope })
            this.call(one.value, keyOf(one))
          }
        break
      case 'VariableDeclarator':
        this.declare(node.id, scope, node.init)
        this.call(node.init, node.id.name)
        break
      case 'ForOfStatement': {
        const { left, right } = node
        if (left.type === 'VariableDeclaration')
          this.declare(left.declarations[0].id, scope, right)
        else this.put(left, right, scope)
        break
      }
      case 'CatchClause':
        if (node.param) this.declare(node.param, scope)
        break
      case 'AssignmentExpression':
        this.put(node.left, node.right, scope)
        this.call(
          node.right,
          node.left.name ?? (node.left.property && keyOf(node.left))
        )
        break
      case 'CallExpression': {
        const { callee, arguments: given } = node
        const name = callee.property && keyOf(callee)
        if (FILLS.test(name))
          for (const one of given) this.put(callee, one, scope)
        else if (FILLS_FIRST.test(name) && given.length)
          for (const one of given.slice(1)) this.put(given[0], one, scope)
        break
      }
      case 'ReturnStatement':
      case 'YieldExpression':
        if (node.argument && scope.of)
          this.gives.get(scope.of)!.push({ node: node.argument, scope })
    }
    nodesIn(node).forEach(on)
  }

  private walkFunction(node: Node, scope: Scope) {
    const { id, params, body } = node
    const isArrow = node.type === 'ArrowFunctionExpression'
    const its = { node, scope }
    const own: Scope = {
      names: new Map(),
      above: scope,
      of: node,
      self: isArrow ? scope.self : this.holder.get(node) ?? its,
    }
    this.inside.set(node, own)
    if (id)
      this.declare(id, node.type === 'FunctionDeclaration' ? scope : own, node)
    for (const one of params) this.declare(one, own)
    this.gives.set(
      node,
      body.type === 'BlockStatement' ? [] : [{ node: body, scope: own }]
    )
    for (const one of [...params, body]) this.walk(one, own)
  }

  /** `a.b = value`, `a.push(value)`: the value is in `a` from then on. */
  private put(to: Node, node: Node, scope: Scope) {
    if (/Pattern$/.test(to.type))
      for (const { name } of namesIn(to))
        this.puts.push({
          to: { type: 'Identifier', name, start: 0, end: 0 },
          held: { node, scope },
        })
    while (to.type === 'MemberExpression') to = bare(to.object)
    if (/^(Identifier|ThisExpression)$/.test(to.type))
      this.puts.push({ to, held: { node, scope } })
  }

  // --- What can be got --------------------------------------------------------------------------------------------

  private seen = new Set<Node>()
  private asked = new Set<Node>()

  /** Whoever imports the module can get this. */
  private reach(held?: Held): void {
    if (!held) return
    const { scope } = held
    const node = bare(held.node)
    if (this.seen.has(node)) return
    this.seen.add(node)
    const go = (one?: Node | null) => one && this.reach({ node: one, scope })
    const all = (some?: Held[]) => some?.forEach((one) => this.reach(one))
    if (FUNCTION.test(node.type)) {
      this.found.add(node)
      all(this.gives.get(node))
      return all(this.parts.get(node))
    }
    if (/^Class/.test(node.type)) {
      go(node.superClass)
      for (const one of node.body.body)
        if (one.key?.type !== 'PrivateIdentifier') go(one.value)
      return all(this.parts.get(node))
    }
    switch (node.type) {
      case 'Identifier':
        return all(this.heldBy(node.name, scope))
      case 'ThisExpression':
        return this.reach(scope.self)
      case 'MemberExpression': {
        const found = this.member(node, scope)
        return found ? all(found) : void go(node.object)
      }
      case 'ObjectExpression':
        node.properties.forEach((one: Node) => go(one.value ?? one))
        return all(this.parts.get(node))
      case 'ArrayExpression':
        return node.elements.forEach(go)
      case 'NewExpression':
        go(node.callee)
        return node.arguments.forEach(go)
      case 'CallExpression':
      case 'TaggedTemplateExpression':
        return this.reachAnswer(node, scope)
      case 'ConditionalExpression':
        go(node.consequent)
        return void go(node.alternate)
      case 'LogicalExpression':
        go(node.left)
        return void go(node.right)
      case 'Given':
        for (const { answer } of node.lines) go(answer)
        return void go(node.otherwise)
      case 'SequenceExpression':
        return void go(node.expressions.at(-1))
      case 'AssignmentExpression':
        return void go(node.right)
      case 'ChainExpression':
        return void go(node.expression)
      case 'AwaitExpression':
      case 'YieldExpression':
      case 'SpreadElement':
        return void go(node.argument)
    }
  }

  /** What a call gives can be got. What it is given may be in that, or be called by it. */
  private reachAnswer(node: Node, scope: Scope) {
    const callee = bare(node.callee ?? node.tag)
    const given: Node[] = node.arguments ?? node.quasi.expressions
    let root = callee
    while (root.type === 'MemberExpression') root = bare(root.object)
    if (PLAIN.test(root.name) && !this.heldBy(root.name, scope)) return
    const isMember = callee.type === 'MemberExpression'
    const found = isMember && this.member(callee, scope)
    const isCalledBack =
      isMember && !found && CALLS_BACK.test(keyOf(callee) ?? '')
    for (const one of given)
      if (isCalledBack) this.answers({ node: one, scope })
      else this.reach({ node: one, scope })
    this.answers({ node: callee, scope })
  }

  /** Whatever this gives when it is called can be got. */
  private answers(held: Held): void {
    const { scope } = held
    const node = bare(held.node)
    if (this.asked.has(node)) return
    this.asked.add(node)
    if (FUNCTION.test(node.type))
      return this.gives.get(node)!.forEach((one) => this.reach(one))
    if (node.type === 'Identifier')
      return this.heldBy(node.name, scope)?.forEach((one) => this.answers(one))
    const found = node.type === 'MemberExpression' && this.member(node, scope)
    if (found) return found.forEach((one) => this.answers(one))
    this.reach(held)
  }

  /** What `a.b` is, if the text says all that `a` may be. */
  private member(node: Node, scope: Scope): Held[] | undefined {
    const name = keyOf(node)
    const holders = this.holders({ node: node.object, scope })
    if (!name || !holders) return
    const found: Held[] = []
    for (const one of holders.values()) {
      const its: Node[] = one.node.properties ?? one.node.body.body
      for (const each of its) {
        if (each.type === 'StaticBlock') continue
        if (!each.key || !keyOf(each)) return
        if (keyOf(each) === name && each.value)
          found.push({ node: each.value, scope: one.scope })
      }
      if (this.parts.get(one.node)?.length) return
    }
    return found
  }

  private held = new Map<Node, Map<Node, Held> | undefined>()

  /** The records and classes that something may be, or nothing if it may be something else. */
  private holders(held: Held): Map<Node, Held> | undefined {
    const node = bare(held.node)
    if (!this.held.has(node)) {
      // What holds itself may be anything, until there is an answer.
      this.held.set(node, undefined)
      this.held.set(node, this.holdersOf(node, held.scope))
    }
    return this.held.get(node)
  }

  private holdersOf(node: Node, scope: Scope): Map<Node, Held> | undefined {
    const its = new Map([[node, { node, scope }]])
    if (node.type === 'ObjectExpression') return its
    if (/^Class/.test(node.type)) {
      if (!node.superClass) return its
      const base = this.holders({ node: node.superClass, scope })
      return base && new Map([...its, ...base])
    }
    if (node.type === 'NewExpression')
      return this.holders({ node: node.callee, scope })
    if (node.type === 'ThisExpression')
      return scope.self && this.holders(scope.self)
    if (node.type !== 'Identifier') return
    const all = this.heldBy(node.name, scope)?.map((one) => this.holders(one))
    return all?.length && all.every(Boolean)
      ? new Map(all.flatMap((one) => [...one!]))
      : undefined
  }
}

/** The functions of a module that whoever imports it can call, and what each function and class is called. */
export const reach = (tree: Node) => new Reach(tree)
