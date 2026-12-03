/**
 * Live import bindings for the transpile-time test harness (#40; the 0.14.1 review's M2).
 *
 * The harness runs a module as a function body, where an `import` cannot resolve, so it binds
 * each imported name itself. It used to bind a SNAPSHOT (`const count = ns.count`), and an ES
 * module binding is not a snapshot: it reads the exporting module's variable. So
 *
 *     // counter.tjs                    // app.tjs
 *     export let count = 0              import { count, inc } from './counter.tjs'
 *     export function inc() { count++ } test 'live' { inc(); expect(count).toBe(1) }
 *
 * FAILED under `tjs test` and `tjs check` ("Expected 1 but got 0") while `tjs run`, Bun and Node
 * all print 1. A test that could not run used to be inconclusive; a harness that answers
 * wrongly is worse than one that does not answer (PRINCIPLES.md).
 *
 * Now nothing declares an imported name. Every REFERENCE to one is rewritten to read a property
 * of the harness's `live` object, whose getter reads the exporting module's exports object,
 * whose getter reads the variable: live at every step. Which identifiers are references to the
 * import, and not to a parameter or local that shadows it, is decided by the scope analysis the
 * linter uses (`scope-analysis.ts`), never by matching text. Assigning to an import binding
 * throws a TypeError, as in a module: the `live` object's setter throws.
 *
 * The forms, each beginning with an identifier, as the name it replaces did, so a line that
 * relied on automatic semicolon insertion still does (a `(0, live.x)` read was tried first, and
 * a statement beginning with it continued the line before it as a call):
 *
 *   - a reference: `__tjs_ti.live["x"]`, which is also a valid assignment target everywhere
 *     (`x = 1`, `x++`, `[x] = a`, `for (x of a)`) and a valid `new` callee;
 *   - the callee of a call or the tag of a template: `__tjs_ti.read("x")`, whose value, called,
 *     gets no `this`, as a function called through a binding does;
 *   - `typeof x`, the whole expression: `__tjs_ti.typeOf("x")`, which is `'undefined'` for an
 *     import that could not be provided, as `typeof` of an undeclared name is (a reference to
 *     one throws "x is not defined", so a module guarding an optional import still loads);
 *   - a shorthand property gets its key back: `{ x }` becomes `{ x: __tjs_ti.live["x"] }`.
 */
import { parse } from 'acorn'
import { analyzeScopes, forEachChild } from './scope-analysis'

/**
 * `code` with every reference to one of `names` that is free at its top level rewritten to read
 * the harness's `__tjs_ti.live` (see above). Null when `code` does not parse, so the caller can
 * leave it as it was (its imports then unbound: inconclusive, never wrong).
 *
 * @param async parse with top-level `await` allowed (the asynchronous runner's body)
 */
export function rewriteImportReferences(
  code: string,
  names: ReadonlySet<string>,
  options: { async?: boolean } = {}
): string | null {
  if (names.size === 0) return code
  let program: any
  try {
    program = parse(code, {
      ecmaVersion: 'latest',
      // The harness runs the code as a FUNCTION BODY: a script, with `return` allowed.
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: !!options.async,
    })
  } catch {
    return null
  }
  const { refs, targets } = analyzeScopes(program, { outer: names })

  // The identifiers that are `x` in `x++` / `--x`, that are called (`x()`, `x?.()`, x`…`), and
  // the shorthand properties (`{ x }`, and `{ x = 1 }` in a destructuring assignment), whose
  // value node shares the key's position.
  const updated = new Set<any>()
  const called = new Set<any>()
  const shorthand = new Set<any>()
  /** `x` in `typeof x`, and the whole expression */
  const typeofs = new Map<any, any>()
  const scan = (node: any): void => {
    if (node.type === 'UpdateExpression' && node.argument.type === 'Identifier')
      updated.add(node.argument)
    else if (
      node.type === 'UnaryExpression' &&
      node.operator === 'typeof' &&
      node.argument.type === 'Identifier'
    )
      typeofs.set(node.argument, node)
    else if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier'
    )
      called.add(node.callee)
    else if (
      node.type === 'TaggedTemplateExpression' &&
      node.tag.type === 'Identifier'
    )
      called.add(node.tag)
    else if (node.type === 'Property' && node.shorthand) {
      const v = node.value
      shorthand.add(v?.type === 'AssignmentPattern' ? v.left : v)
    }
    forEachChild(node, scan)
  }
  scan(program)

  // Each reference once, as a write if it is written anywhere it appears.
  const found = new Map<any, boolean>()
  for (const [node, binding] of refs)
    if (binding.outer) found.set(node, updated.has(node))
  for (const [node, binding] of targets)
    if (binding.outer) found.set(node, true)
  if (found.size === 0) return code

  const edits = [...found].map(([node, write]) => {
    const name = JSON.stringify(node.name)
    const unary = typeofs.get(node)
    if (unary)
      return {
        start: unary.start as number,
        end: unary.end as number,
        text: `__tjs_ti.typeOf(${name})`,
      }
    const text =
      !write && called.has(node)
        ? `__tjs_ti.read(${name})`
        : `__tjs_ti.live[${name}]`
    return {
      start: node.start as number,
      end: node.end as number,
      text: shorthand.has(node) ? `${node.name}: ${text}` : text,
    }
  })
  edits.sort((a, b) => a.start - b.start)
  const parts: string[] = []
  let at = 0
  for (const e of edits) {
    parts.push(code.slice(at, e.start), e.text)
    at = e.end
  }
  parts.push(code.slice(at))
  return parts.join('')
}
