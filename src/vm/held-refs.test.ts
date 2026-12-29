/**
 * WHAT IS ALIVE WHILE A RUN GOES DEEPER IS WHAT ITS ROOTS REACH, asked of the engine.
 *
 * `held-locals.test.ts` lists the variables of every function that runs steps, each with why it is safe, and
 * can't tell whether the reason is true. Here a call holds a value, lets go of every name it has for it, and
 * calls itself. In the innermost call the garbage is collected, and each value still alive must be one a heap
 * root reaches: a value nothing reaches is one a measurement forgets, and calls inside calls hold one each.
 *
 * Each program runs on Bun and in a real `node`, traced and not. Not timed.
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { transpile } from '../lang/core'
import { AgentVM, defineAtom } from './ast'

const DEEP = 24
const V = '[n, n + 1, n + 2]'
const DEEPER = 'const q = hold(n - 1)'

/** A call that marks a value (`v`), lets go of it, and calls itself. */
const inCalls = (body: string, more = '') => `function hold(n) {
  if (n <= 0) { look({}) } else { ${body} }
  return 0
}
${more}
function f() {
  // (the error that waits comes out in the end)
  try { const r = hold(${DEEP}) } catch (e) { return { i: 0 } }
  return { i: 1 }
}`

const PROGRAMS: Record<string, string> = {
  'a name given another value': `let v = ${V}
  mark({})
  v = 0
  ${DEEPER}`,
  "a block's own name": `if (true) { const v = ${V}
  mark({}) }
  ${DEEPER}`,
  "map's item": `const xs = [${V}]
  const r = xs.map((v) => { mark({})
    v = 0
    xs.pop()
    ${DEEPER}
    return 0 })`,
  "a for...of's item": `const xs = [${V}]
  for (let v of xs) { mark({})
    v = 0
    xs.pop()
    ${DEEPER} }`,
  "a for...of's last item, after the loop": `for (let v of [${V}]) { mark({}) }
  ${DEEPER}`,
  "reduce's item": `const xs = [${V}]
  const r = xs.reduce((a, v) => { mark({})
    v = 0
    xs.pop()
    ${DEEPER}
    return 0 }, 0)`,
  "reduce's first value": `let v = ${V}
  mark({})
  const r = [1, 2].reduce((a, x) => {
    if (x === 2) { a = 0
      v = 0
      ${DEEPER} }
    return 0 }, v)`,
  "reduce's value so far": `const r = [1, 2].reduce((a, x) => {
    if (x === 2) { a = 0
      ${DEEPER}
      return 0 }
    const v = ${V}
    mark({})
    return v }, 0)`,
  "reduce's value so far, two turns ago": `const r = [1, 2, 3].reduce((a, x) => {
    if (x === 3) { a = 0
      ${DEEPER}
      return 0 }
    if (x === 2) { return 0 }
    const v = ${V}
    mark({})
    return v }, 0)`,
  'what a reduce was given for its value so far, when it returns another': `const r = [1, 2].reduce((v, x) => {
    if (x === 1) { v = ${V}
      mark({})
      return 0 }
    ${DEEPER}
    return 0 }, 0)`,
  "a list's items that a filter and a find kept": `const xs = [${V}]
  let ys = xs.filter((x) => x.length > 0)
  let v = xs.find((x) => x.length > 0)
  mark({})
  v = 0
  ys = 0
  xs.pop()
  ${DEEPER}`,
  'an argument the helper let go of': `const w = helper(n, ${V})`,
  'a return that waits': `try { const v = ${V}
    mark({})
    return v } finally { ${DEEPER} }`,
  'a value a condition was made from': `let v = ${V}
  mark({})
  if (v) { v = 0
    ${DEEPER} }`,
  "a while's condition": `let v = ${V}
  mark({})
  while (v) { v = 0
    ${DEEPER} }`,
  "what a host's atom threw, caught": `try { fail({}) } catch (e) { e = 0
    ${DEEPER} }`,
  "what a host's atom threw, waiting": `try { fail({}) } finally { ${DEEPER} }`,
  "what a host's atom threw, replaced": `try { try { fail({}) } finally { Error('x') } } catch (e) { ${DEEPER} }`,
}
const HELPER = `function helper(n, v) {
  mark({})
  v = 0
  ${DEEPER}
  return 0
}`

/** Programs that start themselves again, as a sub-agent or as code: ten deep at most. */
const AGENTS: Record<string, string> = {
  "a sub-agent's program": `function f({ t, box, n }) {
  let v = box.pop()
  mark({})
  v = 0
  if (n > 0) {
    const b = [Object.assign({}, t, { n })]
    const r = agentRun({ agentId: b[0], input: { t, box: b, n: n - 1 } })
  } else { look({}) }
  return { n }
}`,
  "a sub-agent's input": `function f({ t, box, n }) {
  if (n > 0) {
    let v = { t, box, n: n - 1 }
    mark({})
    const b = [v]
    v = 0
    const r = agentRun({ agentId: t, input: b.pop() })
  } else { look({}) }
  return { n }
}`,
  // STEP: the `if`, by its place. The program takes it out of its own list while it runs
  'a step a sub-agent takes out of its program': `function f({ t, box, n }) {
  if (n > 0) {
    let v = box[0].steps.pop()
    v = box[0].steps.pop()
    mark({})
    v = 0
    const steps = t.steps.slice(0, STEP)
    steps.push(Object.assign({}, t.steps[STEP], { n }))
    steps.push(t.steps[STEP + 1])
    const b = [Object.assign({}, t, { steps })]
    const r = agentRun({ agentId: b[0], input: { t, box: b, n: n - 1 } })
  } else { look({}) }
  return { n }
}`,
  'what code is given': `function f({ t, box, n }) {
  if (n > 0) {
    let v = { t, box, n: n - 1 }
    mark({})
    const b = [v]
    v = 0
    const r = runCode({ code: 'again', args: b.pop() })
  } else { look({}) }
  return { n }
}`,
}

const atoms = new AgentVM(
  {
    mark: defineAtom('mark', {} as any, undefined, async () => 1),
    fail: defineAtom('fail', {} as any, undefined, async () => 1),
    look: defineAtom('look', {} as any, undefined, async () => 1),
  } as any,
  { coreAtoms: 'all' } as any
).atoms
const compiled = (source: string) => {
  const { ast } = transpile(source, { atoms: atoms as any }) as any
  delete ast.inputSchema
  delete ast.outputSchema
  return ast
}

const rows: [name: string, ast: any, trace: boolean, args?: any][] = []
for (const trace of [false, true]) {
  for (const [name, body] of Object.entries(PROGRAMS))
    rows.push([
      name,
      compiled(inCalls(body, body.includes('helper(') ? HELPER : '')),
      trace,
    ])
  for (const [name, source] of Object.entries(AGENTS)) {
    const step = compiled(source.replace(/STEP/g, '0')).steps.findIndex(
      (s: any) => s.op === 'if'
    )
    const ast = compiled(source.replace(/STEP/g, String(step)))
    // (the first runs from the host's program, and has a copy to take steps from)
    const box = [name.startsWith('a step') ? structuredClone(ast) : [1]]
    rows.push([name, ast, trace, { t: ast, box, n: 8 }])
  }
}

async function ran(command: string[], target: 'node' | 'bun') {
  const dir = mkdtempSync(join(tmpdir(), 'held-refs-'))
  try {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, 'held-refs.probe.ts')],
      target,
      outdir: dir,
      naming: 'probe.mjs',
    })
    expect(built.success).toBe(true)
    const proc = Bun.spawn(
      [...command, join(dir, 'probe.mjs'), JSON.stringify(rows)],
      { stdout: 'pipe', stderr: 'inherit', timeout: 100_000 }
    )
    const out = await new Response(proc.stdout).text()
    return out
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  } finally {
    rmSync(dir, { recursive: true })
  }
}

describe('a value the program let go of is garbage, or a root reaches it', () => {
  for (const [engine, command, target] of [
    ['node', ['node', '--expose-gc'], 'node'],
    ['Bun', [process.execPath], 'bun'],
  ] as const)
    it(`on ${engine}`, async () => {
      const found = await ran([...command], target)
      expect(found.length).toBe(rows.length)
      const loose: Record<string, string> = {}
      for (const r of found) {
        const name = `${r.trace ? 'traced: ' : ''}${r.name}`
        // apparatus: it ran, all the way in
        expect({ name, error: r.error }).toEqual({ name, error: undefined })
        expect({ name, marked: r.marked >= 8 }).toEqual({ name, marked: true })
        // (the innermost calls may still have theirs)
        if (r.loose > 2) loose[name] = `${r.loose} of ${r.marked}`
      }
      expect(loose).toEqual({})
    }, 120_000)
})
