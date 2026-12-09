/**
 * Compile-time builders: `pattern.text('$').number().as('amount')` in an agent's source is RUN
 * by the transpiler, and what it builds is written into the agent as data.
 *
 * A VM runs data, never a library's objects, and a pattern (tosijs-pattern) is data with a
 * fluent builder in front of it. Writing the JSON by hand is nobody's idea of readable; the
 * builder is the readable form. So the host hands the transpiler the builder
 * (`transpile(source, { builders: { pattern } })`), and a call chain on it whose arguments are
 * all written out is evaluated here, once, where the agent is compiled. The VM receives the
 * result as an ordinary object literal. The builder never reaches it.
 *
 * "Written out" means: literals, arrays and objects of them, other chains on a builder, and
 * `const`s that were themselves built this way. Anything that depends on a run-time value is
 * refused, with the line, because it cannot be known when the agent is compiled.
 *
 * This RUNS THE BUILDER'S CODE on what the source says. Hand it only builders that are safe
 * on input you do not trust, if the source is not yours (tosijs-pattern's is written to be).
 *
 * A leaf over ESTree nodes: the emitter supplies scope lookups and the way to fail.
 */

/** The most JSON one built value may be, as text: it is written into the agent whole. */
export const MAX_BUILT_JSON = 64 * 1024

/** The most builder calls one source may make. */
export const MAX_BUILDER_CALLS = 5_000

/** "No such thing in scope": a builder or a built const may itself be any value. */
export const NONE: unique symbol = Symbol('none')

export interface BuildHost {
  /** The builder named `name`, or `NONE` if it is not one or something in scope shadows it. */
  builder(name: string): unknown
  /** The live value of a `const` built earlier and still in scope under `name`, or `NONE`. */
  built(name: string): unknown
  /** Refuse, at `node`. */
  fail(node: any, message: string): never
  /** Count one builder call; refuses past the ceiling. */
  count(node: any): void
}

/**
 * The identifier at the root of a call chain (`pattern` in `pattern.a(1).b()`), or `undefined`
 * if `expr` is not a chain of method calls on an identifier.
 */
export function chainRoot(expr: any): { name: string; node: any } | undefined {
  let node = expr
  if (node?.type !== 'CallExpression') return undefined
  while (node.type === 'CallExpression') {
    const callee = node.callee
    if (callee?.type !== 'MemberExpression' || callee.computed) return undefined
    node = callee.object
  }
  return node.type === 'Identifier' ? { name: node.name, node } : undefined
}

/** Names never called on a builder: every object has them, and none of them builds. */
const notAMethod = (name: string): boolean =>
  name in Object.prototype || name in Function.prototype || name === 'prototype'

const RUN_TIME =
  'is a run-time value, and this is built when the agent is compiled: write its ' +
  'arguments out (literals, or other pieces built the same way)'

/**
 * Evaluate a builder chain: the value its last call returned. `expr` is a chain whose root is
 * a builder or a built const (`chainRoot` and the host's lookups say so before this is called).
 */
export function buildChain(expr: any, host: BuildHost): unknown {
  const rootValue = (id: any): unknown => {
    const b = host.builder(id.name)
    if (b !== NONE) return b
    const c = host.built(id.name)
    if (c !== NONE) return c
    return host.fail(id, `'${id.name}' ${RUN_TIME}`)
  }

  const call = (node: any): unknown => {
    const callee = node.callee
    if (
      callee?.type !== 'MemberExpression' ||
      callee.computed ||
      callee.property?.type !== 'Identifier'
    )
      return host.fail(
        node,
        'A compile-time builder is used by calling its methods by name: pattern.digits()'
      )
    if (callee.optional || node.optional)
      return host.fail(
        node,
        'A compile-time builder call cannot be optional (?.)'
      )
    const name: string = callee.property.name
    const receiver =
      callee.object.type === 'Identifier'
        ? rootValue(callee.object)
        : callee.object.type === 'CallExpression'
        ? call(callee.object)
        : host.fail(
            callee.object,
            'A builder chain is method calls, one after another'
          )
    if (
      receiver === null ||
      (typeof receiver !== 'object' && typeof receiver !== 'function')
    )
      return host.fail(
        callee.property,
        `'.${name}()' is called on a value the builder already finished (not a builder)`
      )
    if (notAMethod(name) || typeof (receiver as any)[name] !== 'function')
      return host.fail(callee.property, `The builder has no method '${name}'`)
    const args = node.arguments.map(value)
    host.count(node)
    try {
      return (receiver as any)[name](...args)
    } catch (e) {
      const said = e instanceof Error ? e.message : String(e)
      return host.fail(
        node,
        said.length > 300 ? `${said.slice(0, 300)}…` : said
      )
    }
  }

  /** An argument: something written out, or built. */
  const value = (node: any): unknown => {
    switch (node?.type) {
      case 'Literal':
        if (node.regex)
          return host.fail(
            node,
            'A regular expression is not a value a builder takes'
          )
        if (typeof node.value === 'bigint')
          return host.fail(node, 'A BigInt is not a value a builder takes')
        return node.value
      case 'TemplateLiteral':
        if (node.expressions.length)
          return host.fail(node, `A template with \${…} in it ${RUN_TIME}`)
        return node.quasis[0].value.cooked
      case 'UnaryExpression':
        if (
          (node.operator === '-' || node.operator === '+') &&
          node.argument?.type === 'Literal' &&
          typeof node.argument.value === 'number'
        )
          return node.operator === '-'
            ? -node.argument.value
            : node.argument.value
        return host.fail(node, `This expression ${RUN_TIME}`)
      case 'ArrayExpression':
        return node.elements.map((el: any) =>
          el === null || el.type === 'SpreadElement'
            ? host.fail(
                el ?? node,
                'A list a builder takes is written out in full'
              )
            : value(el)
        )
      case 'ObjectExpression': {
        const out: Record<string, unknown> = Object.create(null)
        for (const prop of node.properties) {
          if (prop.type !== 'Property' || prop.computed || prop.kind !== 'init')
            return host.fail(
              prop,
              'Options a builder takes are written out in full'
            )
          const key =
            prop.key.type === 'Identifier'
              ? prop.key.name
              : typeof prop.key.value === 'string' ||
                typeof prop.key.value === 'number'
              ? String(prop.key.value)
              : host.fail(prop.key, 'An option name is a name or a string')
          if (key === '__proto__')
            return host.fail(prop.key, "'__proto__' is not an option name")
          Object.defineProperty(out, key, {
            value: value(prop.value),
            enumerable: true,
          })
        }
        // a plain object for the library: options are read by name
        return { ...out }
      }
      case 'Identifier': {
        if (node.name === 'undefined') return undefined
        const c = host.built(node.name)
        if (c !== NONE) return c
        return host.fail(node, `'${node.name}' ${RUN_TIME}`)
      }
      case 'CallExpression':
        return call(node)
      default:
        return host.fail(node ?? expr, `This expression ${RUN_TIME}`)
    }
  }

  return call(expr)
}

/**
 * What a built value is at run time: its `toJSON()` if it has one, as plain JSON. Refuses
 * what is not data, and what is too large to write into an agent.
 */
export function builtData(value: unknown, host: BuildHost, node: any): unknown {
  let data = value
  try {
    if (
      data !== null &&
      (typeof data === 'object' || typeof data === 'function') &&
      typeof (data as any).toJSON === 'function'
    )
      data = (data as any).toJSON()
  } catch (e) {
    const said = e instanceof Error ? e.message : String(e)
    return host.fail(node, said.length > 300 ? `${said.slice(0, 300)}…` : said)
  }
  let text: string | undefined
  try {
    text = JSON.stringify(data)
  } catch {
    text = undefined
  }
  if (text === undefined)
    return host.fail(
      node,
      'What this built is not data (it has no JSON form), so it cannot be written into the agent'
    )
  if (text.length > MAX_BUILT_JSON)
    return host.fail(
      node,
      `What this built is ${text.length} characters of JSON, over the ${MAX_BUILT_JSON} ` +
        `an agent's source may carry for one value. Build it in the host and pass it as an argument.`
    )
  return JSON.parse(text)
}

/**
 * `data` (plain JSON) as the literal the author could have written by hand, placed where
 * `like` was, so the emitter compiles it by its ordinary rules for literals.
 */
export function literalAst(data: unknown, like: any): any {
  const at = { start: like.start, end: like.end, loc: like.loc }
  const build = (v: unknown): any => {
    if (Array.isArray(v))
      return { type: 'ArrayExpression', elements: v.map(build), ...at }
    if (v !== null && typeof v === 'object')
      return {
        type: 'ObjectExpression',
        properties: Object.keys(v).map((key) => ({
          type: 'Property',
          key: { type: 'Literal', value: key, raw: JSON.stringify(key), ...at },
          value: build((v as Record<string, unknown>)[key]),
          kind: 'init',
          computed: false,
          method: false,
          shorthand: false,
          ...at,
        })),
        ...at,
      }
    return { type: 'Literal', value: v, raw: JSON.stringify(v), ...at }
  }
  return build(data)
}
