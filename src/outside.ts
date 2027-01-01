/**
 * What the world hands a program has to get a type before it is used.
 *
 * It looks for a closed list, by name, however the name is spelled. What a file gives a name of its own isn't followed.
 * An event is one of the world's too, and nothing in the text says that a value is one, so that is up to whoever
 * writes the handler.
 */
import { bare, namesIn, oneLine, refuse, type Node } from './read'

/** Each thing that gives what comes from outside: what a `const` for it looks like, and a call that is short. */
const USER = "user: { name: 'Ada', age: 36.5 }"
const PARSE = [USER, 'JSON.parse(text)']
const FETCHED = [USER, 'await response.json()']
const STORED = ["theme: 'dark' | null", "localStorage.getItem('theme')"]
const ASKED = ["name: 'Ada' | null", "prompt('Your name?')"]

const ROOTS = new Set(['window', 'globalThis', 'self'])
const STORES = new Set(['localStorage', 'sessionStorage'])
const WORLD = new Set([...ROOTS, ...STORES, 'JSON', 'prompt'])
/** What every store has. Its other names are what somebody has put in it. */
const OF_STORE = new Set(['setItem', 'removeItem', 'clear', 'key', 'length'])

const plain = (node: Node): Node => {
  const it = bare(node)
  return it.type === 'ChainExpression' ? plain(it.expression) : it
}

/** The name in `a.b`, `a['b']`, `a.#b` and `{ b: … }`, if the text has it. */
export function keyOf(node: Node): string | undefined {
  const key = plain(node.property ?? node.key)
  if (key.type === 'PrivateIdentifier') return `#${key.name}`
  if (key.type === 'Identifier' && !node.computed) return key.name
  if (key.type === 'Literal') return String(key.value)
  if (key.type === 'TemplateLiteral' && !key.expressions.length)
    return key.quasis[0].value.cooked
}

/** What is declared right in something: in a block, in a function's brackets, at the start of a loop. */
export function ownNames(node: Node): Set<string> {
  const all = [
    ...(Array.isArray(node.body) ? node.body : []),
    ...(node.cases ?? []).flatMap((one: Node) => one.consequent),
    node.init,
    node.left,
  ].map((one) => one?.declaration ?? one)
  const ids = [
    ...(node.params ?? []),
    node.param,
    // A function or a class that is a value knows itself by its name.
    /^(Function|Class)Expression$/.test(node.type) && node.id,
    ...all.flatMap((one) => [
      /^(Function|Class)Declaration$/.test(one?.type) && one.id,
      ...(one?.type === 'VariableDeclaration' ? one.declarations : []).map(
        (each: Node) => each.id
      ),
      ...(one?.type === 'ImportDeclaration' ? one.specifiers : []).map(
        (each: Node) => each.local
      ),
    ]),
  ]
  return new Set(
    ids.flatMap((id) => namesIn(id || null).map((one) => one.name))
  )
}

const OWN = new WeakMap<Node, Set<string>>()
/** Whether something in the file is called that, where these are what stands around a name. */
const isOwn = (name: string, around: Node[]): boolean =>
  around.some((node) => {
    if (!OWN.has(node)) OWN.set(node, ownNames(node))
    return OWN.get(node)!.has(name)
  })

/** What is called `name` in what has this path: what is in `window` has its own. */
const within = (path: string[], name: string) =>
  ROOTS.has(path[0]) ? [name] : [...path, name]

/** `window.JSON['parse']` is `JSON.parse`, unless the file has a `window` or a `JSON` of its own. */
function pathOf(node: Node, around: Node[]): string[] | undefined {
  const it = plain(node)
  if (it.type === 'Identifier')
    return WORLD.has(it.name) && !isOwn(it.name, around) ? [it.name] : undefined
  if (it.type !== 'MemberExpression') return
  const of = pathOf(it.object, around)
  return of && within(of, keyOf(it) ?? '…')
}

const isThen = (call: Node | undefined, given: Node) =>
  call?.type === 'CallExpression' &&
  call.arguments.includes(given) &&
  plain(call.callee).type === 'MemberExpression' &&
  /^(then|catch)$/.test(keyOf(plain(call.callee)) ?? '')

/**
 * Whether a name only says what something is called there: `a` in `let a`, `{ a: 1 }`, `b.a` and `export { b as a }`.
 * In `export { a }` one node is both that and the value.
 */
export const isLabel = (node: Node, user: Node) =>
  user.local !== node &&
  ([user.id, user.label, user.imported, user.exported].includes(node) ||
    (!user.computed && [user.property, user.key].includes(node)))

export function outside(source: string, tree: Node) {
  /**
   * Who uses a value, past what only hands it on, and the text of what gives it: of `response.json()` in
   * `f(await response.json())` that is `f(…)`, and `await response.json()`.
   */
  function usedBy(node: Node, above: Node[]) {
    let its = node
    let text = node
    for (let n = above.length - 1; n >= 0; n--) {
      const user = above[n]
      const isSame = text === its
      let next: Node | undefined = user
      switch (user.type) {
        case 'AwaitExpression':
          if (isSame) text = user
          break
        case 'ParenthesizedExpression':
        case 'ChainExpression':
          if (isSame) text = user
          break
        case 'ArrayExpression':
        case 'ObjectExpression':
        case 'SpreadElement':
        case 'LogicalExpression':
          break
        case 'Property':
          if (user.value !== its) next = undefined
          break
        case 'ConditionalExpression':
          if (user.test === its) next = undefined
          break
        case 'SequenceExpression':
          if (user.expressions.at(-1) !== its) next = undefined
          break
        case 'GivenLine':
          if (user.answer !== its) next = undefined
          break
        case 'Given':
          if (user.about === its) next = undefined
          break
        // `.then((response) => response.json())` gives it on.
        case 'ReturnStatement':
        case 'ArrowFunctionExpression': {
          while (!/Function/.test(above[n].type)) n--
          next = isThen(above[n - 1], above[n]) ? above[--n] : undefined
          if (next && isSame) text = next
          break
        }
        default:
          next = undefined
      }
      if (!next) return { user, its, text }
      its = next
    }
    return { user: tree, its, text }
  }

  function needs(node: Node, above: Node[], [example, short]: string[]) {
    const { user, its, text } = usedBy(node, above)
    const isChecked =
      (user.type === 'VariableDeclarator' && user.id.note) ||
      // Nobody uses it: whether it throws is all that is asked.
      user.type === 'ExpressionStatement' ||
      (user.type === 'CallExpression' &&
        ['Check', 'Fits'].includes(user.callee.name) &&
        user.arguments[1] === its)
    if (isChecked) return
    const all = oneLine(source.slice(text.start, text.end))
    const said = all.length > 60 ? short : all
    refuse(
      source,
      node.start,
      `\`${said}\` comes from outside, so it needs an example of what it gives before it is used: ` +
        `\`const ${example} = ${said}\`.`
    )
  }

  const handedOn = (node: Node, name: string, [example, short]: string[]) =>
    refuse(
      source,
      node.start,
      `What \`${name}\` gives comes from outside, so it isn't handed on. Write a function that says what that is: ` +
        `\`() => { const ${example} = ${short}; return ${
          example.split(':')[0]
        } }\`.`
    )

  /** What a pattern takes out of something: `{ JSON: { parse } } = window`. */
  function taken(to: Node, of: string[], above: Node[]) {
    if (to.type === 'AssignmentPattern') return taken(to.left, of, above)
    if (to.type !== 'ObjectPattern' || to.note) return
    for (const one of to.properties) {
      const path = within(of, one.key ? keyOf(one) ?? '…' : '…')
      known(path, one, above, true)
      if (one.value) taken(one.value, path, above)
    }
  }

  function look(node: Node, above: Node[]) {
    const user = above.at(-1)
    // `{ parse } = JSON`, and the same with a `const`.
    const [to, from] =
      node.type === 'VariableDeclarator'
        ? [node.id, node.init]
        : [node.left, node.right]
    const of = from && pathOf(from, above)
    if (of) taken(to, of, above)
    if (node.type === 'CallExpression' && !node.arguments.length) {
      const callee = plain(node.callee)
      if (
        callee.type === 'MemberExpression' &&
        !/^(ThisExpression|Super)$/.test(callee.object.type) &&
        keyOf(callee) === 'json'
      )
        needs(node, above, FETCHED)
    }
    if (
      /^(Identifier|MemberExpression)$/.test(node.type) &&
      !(user && isLabel(node, user)) &&
      // `export { prompt } from './ui.js'` is somebody else's.
      !(user?.type === 'ExportSpecifier' && above.at(-2)!.source)
    )
      known(pathOf(node, above) ?? [], node, above)
  }

  /** What has one of the names in the list, if it isn't written to, or only asked about. */
  function known(path: string[], node: Node, above: Node[], isTaken = false) {
    const [of, name] = path
    const isStore = STORES.has(of) && path.length === 2
    const isParse = path.join('.') === 'JSON.parse'
    const isPrompt = of === 'prompt' && path.length === 1
    if (!isParse && !isPrompt && !(isStore && !OF_STORE.has(name))) return
    let n = above.length - 1
    while (/^(Parenthesized|Chain)Expression$/.test(above[n]?.type)) n--
    const user = above[n]
    const its = above[n + 1] ?? node
    if (/^(typeof|delete)$/.test(user?.operator)) return
    if (isStore && name !== 'getItem') {
      const isWritten =
        user?.type === 'AssignmentExpression' && user.left === its
      return isWritten || needs(node, isTaken ? [] : above, STORED)
    }
    const how = isParse ? PARSE : isPrompt ? ASKED : STORED
    if (!isTaken && user?.type === 'CallExpression' && user.callee === its)
      return needs(user, above.slice(0, n), how)
    handedOn(node, path.join('.'), how)
  }

  const walk = (node: Node, above: Node[]) => {
    look(node, above)
    for (const value of Object.values(node))
      for (const one of Array.isArray(value) ? value : [value])
        if (one && typeof one === 'object' && typeof one.type === 'string')
          walk(one, [...above, node])
  }
  walk(tree, [])
}
