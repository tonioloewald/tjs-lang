/**
 * Finds the functions that check what they are given: all but those that are only ever called, by their own file and by
 * name.
 *
 * So no value has to be followed. Once a file does anything else with a function's name (exports it, hands it on, puts
 * it into a record), or makes one that has no name of its own, it checks. A check too many is slower, and one too few
 * lets something in.
 */
import { keyOf, ownNames } from './outside'
import { bare, type Node } from './read'

const FUNCTION =
  /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/

/** What a file does with a name. */
interface Name {
  isOnlyCalled: boolean
}

const isNode = (value: any): value is Node =>
  !!value && typeof value === 'object' && typeof value.type === 'string'

/**
 * Whether a name only says what something is called there: `a` in `let a`, `{ a: 1 }`, `b.a` and `export { b as a }`.
 * In `export { a }` one node is both that and the value.
 */
const isLabel = (node: Node, user: Node) =>
  user.local !== node &&
  ([user.id, user.label, user.imported, user.exported].includes(node) ||
    (!user.computed && [user.property, user.key].includes(node)))

/** The functions of a module that check, and what each function and class without a name of its own is called. */
export function reach(tree: Node) {
  const found = new Set<Node>()
  const called = new Map<Node, string>()
  /** The functions that can be called by a name. */
  const named: [Node, Name][] = []
  /** What is declared in each of the blocks around here. */
  const scopes: Map<string, Name>[] = []
  /** `#save`, for all classes that have one. */
  const secrets = new Map<string, Name>()
  /** What stands before the brackets of a call. */
  const callees = new Set<Node>()

  const nameOf = (name: string): Name | undefined =>
    scopes.findLast((one) => one.has(name))?.get(name)

  const secretOf = (name: string): Name => {
    if (!secrets.has(name)) secrets.set(name, { isOnlyCalled: true })
    return secrets.get(name)!
  }

  const name = (node: Node | null | undefined, as: string | undefined) => {
    if (node && as) called.set(bare(node), as)
  }

  /** A function that has this name and no other. */
  const canCall = (node: Node | null, by: Name) => {
    const its = node && bare(node)
    if (its && FUNCTION.test(its.type) && !its.id) named.push([its, by])
  }

  function look(node: Node, user: Node) {
    if (FUNCTION.test(node.type)) found.add(node)
    const isExported = /^Export/.test(user.type)
    switch (node.type) {
      case 'Identifier': {
        const its = nameOf(node.name)
        if (its && !isLabel(node, user) && !callees.has(node))
          its.isOnlyCalled = false
        return
      }
      case 'MemberExpression':
        if (node.property.type === 'PrivateIdentifier' && !callees.has(node))
          secretOf(node.property.name).isOnlyCalled = false
        return
      case 'CallExpression':
        callees.add(bare(node.callee))
        return
      case 'FunctionDeclaration':
        if (!isExported) named.push([node, nameOf(node.id.name)!])
        return
      case 'VariableDeclaration':
        for (const { id, init } of node.declarations) {
          name(init, id.name)
          // What has an example is handed to the check of that.
          if (id.name && !id.note && !isExported)
            canCall(init, nameOf(id.name)!)
        }
        return
      case 'AssignmentExpression':
        name(
          node.right,
          node.left.name ?? (node.left.property && keyOf(node.left))
        )
        return
      case 'Property':
      case 'PropertyDefinition':
      case 'MethodDefinition':
        if (node.kind !== 'constructor') name(node.value, keyOf(node))
        if (node.key.type === 'PrivateIdentifier')
          canCall(node.value, secretOf(node.key.name))
        return
      case 'ClassDeclaration':
      case 'ClassExpression':
        for (const one of node.body.body)
          if (one.kind === 'constructor')
            name(one.value, `new ${node.id?.name ?? called.get(node) ?? 'it'}`)
    }
  }

  const walk = (node: Node, user: Node) => {
    look(node, user)
    // What a `switch` asks about stands outside of the block with its cases.
    const { discriminant } = node
    if (discriminant) walk(discriminant, node)
    const own = [...ownNames(node)]
    if (own.length)
      scopes.push(new Map(own.map((one) => [one, { isOnlyCalled: true }])))
    for (const value of Object.values(node))
      for (const one of Array.isArray(value) ? value : [value])
        if (isNode(one) && one !== discriminant) walk(one, node)
    if (own.length) scopes.pop()
  }
  walk(tree, tree)
  for (const [node, { isOnlyCalled }] of named)
    if (isOnlyCalled) found.delete(node)
  return { found, called }
}
