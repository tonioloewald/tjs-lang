/**
 * What the world hands a program has to get a type before it is used.
 *
 * It looks for a closed list of calls. An event is one of the world's too, and nothing in the text says that a value
 * is one, so that is up to whoever writes the handler.
 */
import { refuse, type Node } from './read'

const STORES = new Set(['localStorage', 'sessionStorage'])

/** What a call is to the world, if what it gives comes from there. */
function asked({ callee, arguments: given }: Node): string | undefined {
  if (callee.type === 'Identifier')
    return callee.name === 'prompt' ? 'prompt(…)' : undefined
  if (callee.type !== 'MemberExpression' || callee.computed) return
  const [of, name] = [callee.object.name, callee.property.name]
  if (of === 'JSON' && name === 'parse') return 'JSON.parse(…)'
  if (STORES.has(of) && name === 'getItem') return `${of}.getItem(…)`
  if (name === 'json' && !given.length) return '.json()'
}

/** What hands a value on as it is. */
const PASSES = new Set([
  'AwaitExpression',
  'ParenthesizedExpression',
  'ChainExpression',
])

export function outside(source: string, tree: Node) {
  const look = (node: Node, above: Node[]) => {
    const what = node.type === 'CallExpression' && asked(node)
    if (what) {
      const user = above.findLast((one) => !PASSES.has(one.type))!
      const isChecked =
        (user.type === 'VariableDeclarator' && user.id.note) ||
        // Nobody uses it: whether it throws is all that is asked.
        user.type === 'ExpressionStatement' ||
        (user.type === 'CallExpression' &&
          ['Check', 'Fits'].includes(user.callee.name))
      if (!isChecked)
        refuse(
          source,
          node.start,
          `\`${what}\` comes from outside, so it needs an example of what it gives before it is used: ` +
            `\`const user: { name: 'Ada', age: 36.5 } = ${what}\`.`
        )
    }
    for (const value of Object.values(node))
      for (const one of Array.isArray(value) ? value : [value])
        if (one && typeof one === 'object' && typeof one.type === 'string')
          look(one, [...above, node])
  }
  look(tree, [])
}
