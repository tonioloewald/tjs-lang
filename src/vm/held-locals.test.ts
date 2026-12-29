/**
 * WHAT AN ATOM KEEPS IN ITS OWN VARIABLES WHILE OTHER STEPS RUN IS A ROOT, OR IS LET GO OF.
 *
 * A measurement of the heap walks the roots. An atom that runs steps (a loop, a `try`, a call) holds values in
 * its own variables meanwhile, and the program can let go of every reference of its own in one of those steps:
 * the measurement then forgets a value that is still there, and calls inside calls hold one each.
 *
 * So every variable of every function that runs steps is listed here with what becomes of it. A new one fails
 * the test until it is on the list. This reads names; `held-refs.test.ts` asks the engines whether what is
 * said of them is true.
 */
import { expect, it } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

interface Held {
  /** a root while the steps run */
  held?: string
  /** emptied before they do */
  gone?: string
  /** kept, and no root: to be made one of the two above */
  loose?: string
  /** no value of the program's: a scope, a count, the program's own text, what is made after the steps end */
  own: string
}
const LOCALS: Record<string, Held> = {
  // every step: what it has for its atom is `holding`, a root once the atom runs steps
  'src/vm/runtime.ts › exec': {
    held: 'callInput outerHolding resolvedInput stateBefore',
    own:
      'PENDING_FOREVER admittedOut admittedQuota armedTimeout atomCtx baseCost baseTimeout bytes call ' +
      'callController callSignal controller core counted cross crossedFirst ctx currentCost e error forward ' +
      'frame fuelBefore grace hostCall input key local origin outerFrame outerSignal overrideCost ' +
      'overrideTimeout owner quota quotaKeys raceSettled result runSignal running startedAt stateDiff step ' +
      'timedOut timedOutError timer traceFrame unforward used',
  },
  'src/vm/runtime.ts › seq': { own: 'atom ctx step steps' },
  'src/vm/runtime.ts › runBlock': {
    loose: 'bind v',
    own: 'block ctx k scoped steps',
  },
  'src/vm/runtime.ts › iff': { own: 'ctx step' },
  'src/vm/runtime.ts › whileLoop': { own: 'blockScoped ctx step' },
  'src/vm/runtime.ts › tryCatch': {
    held: 'pendingOutput texts',
    // (what was thrown, behind its texts)
    loose: 'pendingError',
    own: 'ctx release step',
  },
  'src/vm/runtime.ts › tryAndCatch': {
    loose: 'bind',
    own: 'ctx paramName step',
  },
  'src/vm/runtime.ts › scope': { own: 'ctx scopedCtx steps' },
  'src/vm/runtime.ts › callLocal': {
    gone: 'resolvedArgs',
    loose: 'arg entry',
    own: 'args ctx depth helper i name scopedCtx',
  },
  'src/vm/runtime.ts › map': {
    held: 'resolvedItems results',
    loose: 'item',
    own: 'as ctx items loop release scopedCtx steps',
  },
  'src/vm/runtime.ts › reduce': {
    held: 'acc held resolvedItems',
    loose: 'accEntry item resolvedInitial',
    own: 'accumulator as ctx initial items release scopedCtx steps',
  },
  'src/vm/runtime.ts › agentRun': {
    // (its keys: the object itself is `rawInput`)
    held: 'resolvedInput',
    loose: 'ast rawInput resolvedId',
    own: 'agentDepth agentId childCtx ctx failure input k result sent seqAtom',
  },
  'src/vm/runtime.ts › runCode': {
    loose: 'ast resolvedArgs resolvedCode',
    own: 'args childCtx code ctx currentDepth e',
  },
  'src/vm/runtime.ts › memoize': {
    loose: 'k',
    own: 'ctx key result scopedCtx steps',
  },
  'src/vm/runtime.ts › cache': {
    loose: 'cacheKey cached exp k',
    // (`entry` is made after)
    own: 'ctx entry expiry key result scopedCtx steps store ttl ttlMs',
  },
  // One a run, which no program can multiply. Its arguments are a root.
  'src/vm/vm.ts › run': {
    held: 'args memo memoryStore trace warnings',
    own:
      'admissionFuel admitted affordable allWarnings allowance argsBudget argsCap armed ast astOrToken ' +
      'capabilities ceiling checked checkedInput controller copies crossed ctx defaultStore distinctLimit e ' +
      'error excess expanded expandedSum failure firstFailure fuelBytes hazard heapCap heapRoots hostCaps ' +
      'inputSchema kept key left maxSource measure nextExcess nodes ok options outOfFuel outputSchema over ' +
      'paths purse reading refused resultOut schema startFuel sum timedOut timeout timeoutMs transpileImpl ' +
      'validationFuel verdict warn warned why work',
  },
}

const ROOT = join(import.meta.dir, '../..')
const FILES = ['src/vm', 'src/vm/atoms', 'src/batteries'].flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((f) => f.endsWith('.ts') && !/\.(test|probe)\.ts$/.test(f))
    .map((f) => `${dir}/${f}`)
)

const isAsync = (node: ts.Node): boolean =>
  ts.isFunctionLike(node) &&
  !!ts.canHaveModifiers(node) &&
  !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)

/** An atom's `exec`, a block, a `try`; and `fn`, the atom a step runs. (A pattern's `exec` waits for nothing.) */
const RUNS_STEPS = /(^|\.)(exec|runBlock|tryAndCatch|fn)$/

function namesIn(binding: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(binding)) out.add(binding.text)
  else
    for (const e of binding.elements)
      if (ts.isBindingElement(e)) namesIn(e.name, out)
}

function found(file: string, source: string): Record<string, string[]> {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const out: Record<string, string[]> = {}
  const visit = (node: ts.Node, name: string): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name))
      name = node.name.text
    if (
      (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
      node.name
    )
      name = node.name.getText(sf)
    const body = (node as ts.FunctionLikeDeclaration).body
    if (isAsync(node) && body) {
      const names = new Set<string>()
      let runs = false
      const own = (n: ts.Node): void => {
        if (
          ts.isCallExpression(n) &&
          RUNS_STEPS.test(n.expression.getText(sf).replace(/\?\./g, '.'))
        )
          runs = true
        if (ts.isVariableDeclaration(n)) namesIn(n.name, names)
        // (what an ordinary function inside it declares may be one with its variables, so it counts)
        ts.forEachChild(n, (c) => {
          if (!isAsync(c)) own(c)
        })
      }
      for (const p of (node as ts.FunctionLikeDeclaration).parameters)
        namesIn(p.name, names)
      own(body)
      if (runs) out[`${file} › ${name}`] = [...names].sort()
    }
    ts.forEachChild(node, (c) => visit(c, name))
  }
  visit(sf, '(module)')
  return out
}

it('the scan sees every way of running steps', () => {
  const seen = found(
    'a.ts',
    `export const a = defineAtom('a', x, y, async ({ p }, ctx) => { const q = 1
      for (const [r] of p) await seq.exec(r, ctx) })
    async function b(s) { let t; return () => this.resolve('seq')?.exec(s) }
    class C { async run(u) { const v = () => { const w = 1 }; await Promise.race([runBlock(u)]) } }
    function sync(z) { pattern.exec(z) }
    async function none(o) { await fetch(o) }`
  )
  expect(seen).toEqual({
    'a.ts › a': ['ctx', 'p', 'q', 'r'],
    'a.ts › b': ['s', 't'],
    'a.ts › run': ['u', 'v', 'w'],
  })
})

it('every variable of a function that runs steps is listed', () => {
  const all = Object.assign(
    {},
    ...FILES.map((f) => found(f, readFileSync(join(ROOT, f), 'utf8')))
  )
  const listed = Object.fromEntries(
    Object.entries(LOCALS).map(
      ([name, { held = '', gone = '', loose = '', own }]) => [
        name,
        `${held} ${gone} ${loose} ${own}`.split(' ').filter(Boolean).sort(),
      ]
    )
  )
  expect(all).toEqual(listed)
})
