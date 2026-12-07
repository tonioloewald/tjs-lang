/**
 * No slot of an AST turns a shared-reference value into a string before a charge (0.14.5
 * pre-release review B1; the H2 class of the 0.14.4 security review).
 *
 * A guest DAG (`d = [d, d]`, k levels) is k objects and 2^k paths. Any slot the VM converts to a
 * string (a name used as a key, a value interpolated into a message) expands it per path, in one
 * synchronous call no budget sees. 0.14.5's first pass fixed the slots a hand-written list named,
 * and the pre-release review found five more. So this test lists NOTHING by hand. Its slots are:
 *   - every field of every ExprNode kind, PARSED from the type in runtime.ts, and
 *   - every declared input of every core atom, from CORE_ATOM_INPUTS (generated from coreAtoms),
 *   - plus the step fields every step has (`op`, `result`) and the `$kind: 'arg'` value node.
 * Each gets a 23-level DAG (8M paths) and must finish fast: a conversion takes about a second.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readFileSync } from 'fs'
import { join } from 'path'
import { AgentVM } from './vm'
import { CORE_ATOM_INPUTS } from './core-atom-inputs'
import { batteryAtoms } from './atoms'
import { createProcedureStore } from './procedure-store'
import { systemClock, systemRandom } from './system-sources'

const dag = (k: number) => {
  let d: unknown = ['xxxxxxxx']
  for (let i = 0; i < k; i++) d = [d, d]
  return d
}
const D = dag(23)
const LIMIT_MS = 300

/** Every `kind.field` of the ExprNode union, parsed (the same parse as ast-data-doors). */
function exprNodeFields(): Array<[string, string]> {
  const path = join(import.meta.dir, 'runtime.ts')
  const sf = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  )
  const out: Array<[string, string]> = []
  sf.forEachChild((node) => {
    if (!ts.isTypeAliasDeclaration(node) || node.name.text !== 'ExprNode')
      return
    if (!ts.isUnionTypeNode(node.type)) return
    for (const member of node.type.types) {
      if (!ts.isTypeLiteralNode(member)) continue
      let kind = ''
      const fields: string[] = []
      for (const m of member.members) {
        if (!ts.isPropertySignature(m) || !m.name) continue
        const name = m.name.getText(sf)
        if (name === '$expr') kind = m.type!.getText(sf).replace(/'/g, '')
        else fields.push(name)
      }
      for (const f of fields) out.push([kind, f])
    }
  })
  return out
}

const L = { $expr: 'literal', value: 1 }
/** A minimal well-formed node of each kind; the slot under test replaces one field. */
const MINIMAL: Record<string, Record<string, unknown>> = {
  literal: { value: 1 },
  ident: { name: 'x' },
  member: { object: { $expr: 'ident', name: 'o' }, property: 'a' },
  binary: { op: '+', left: L, right: L },
  unary: { op: '-', argument: L },
  logical: { op: '&&', left: L, right: L },
  conditional: { test: L, consequent: L, alternate: L },
  array: { elements: [L] },
  object: { properties: [{ key: 'a', value: L }] },
  call: { callee: 'parseInt', arguments: [{ $expr: 'literal', value: '1' }] },
  methodCall: {
    object: { $expr: 'literal', value: 'abc' },
    method: 'toUpperCase',
    arguments: [],
  },
  regex: { pattern: 'a', flags: '' },
}

/** A plausible value for a core atom input, by name, so the slot under test is reached. */
function plausible(name: string): unknown {
  if (/^(steps|try|catch|then|else|body|do)$/.test(name)) return []
  if (/^(condition|test)$/.test(name)) return { $expr: 'literal', value: false }
  if (/^(items|args|keys|vector|queryVector|elements|tools)$/.test(name))
    return []
  if (/^(input|obj|options|filter|schema|context|headers)$/.test(name))
    return {}
  return 'k'
}

const capabilities = {
  clock: systemClock,
  random: systemRandom,
  llm: { predict: async () => 'a', embed: async () => [1] },
  fetch: async () => ({ ok: true, status: 200, body: '' }),
  agent: { run: async () => ({}) },
  procedures: createProcedureStore(),
  llmBattery: {
    predict: async () => ({ content: 'a' }),
    embed: async () => [1],
  },
  vector: { embed: async () => [1] },
  code: { transpile: () => ({ op: 'seq', steps: [] }) },
}

/** The DAG as a guest VALUE: an expression that resolves to it (`d`, a run argument). A slot
 * holding an expression gets the value it names, which no AST check sees. */
const V = { $expr: 'ident', name: 'd' }

async function timed(
  steps: unknown[],
  vm: AgentVM = new AgentVM()
): Promise<number> {
  const t = performance.now()
  await vm.run(
    { $ajs: 2, op: 'seq', steps } as any,
    { d: D },
    {
      fuel: 10_000,
      timeoutMs: 20_000,
      maxHeapBytes: 16 * 1024 * 1024,
      capabilities,
    }
  )
  return performance.now() - t
}

describe('a shared-reference value in any AST slot is never expanded', () => {
  it('every ExprNode field (parsed from the type)', async () => {
    const fields = exprNodeFields()
    expect(fields.length).toBeGreaterThan(20) // apparatus
    const slow: string[] = []
    for (const [kind, field] of fields)
      for (const [form, x] of [
        ['data', D],
        ['value', V],
      ] as const) {
        const node = { $expr: kind, ...MINIMAL[kind], [field]: x }
        const ms = await timed([{ op: 'evaluate', value: node }])
        if (ms > LIMIT_MS)
          slow.push(`${kind}.${field} (${form}): ${Math.round(ms)} ms`)
      }
    // and the nested name slots: an object node's property key
    const keyMs = await timed([
      {
        op: 'evaluate',
        value: { $expr: 'object', properties: [{ key: D, value: L }] },
      },
    ])
    if (keyMs > LIMIT_MS)
      slow.push(`object.properties[].key: ${Math.round(keyMs)} ms`)
    expect(slow).toEqual([])
  })

  it("the value node { $kind: 'arg', path }", async () => {
    const ms = await timed([
      { op: 'evaluate', value: { $kind: 'arg', path: D } },
    ])
    expect(ms).toBeLessThan(LIMIT_MS)
  })

  it('every input of every core atom (CORE_ATOM_INPUTS), and every step’s op and result', async () => {
    const atoms = Object.entries(CORE_ATOM_INPUTS)
    expect(atoms.length).toBeGreaterThan(40) // apparatus
    const slow: string[] = []
    for (const [op, { keys }] of atoms) {
      for (const slot of [...(keys ?? []), 'result']) {
        const step: Record<string, unknown> = { op }
        for (const k of keys ?? []) step[k] = plausible(k)
        step[slot] = D
        const ms = await timed([step])
        if (ms > LIMIT_MS) slow.push(`${op}.${slot}: ${Math.round(ms)} ms`)
      }
      // the slot ALONE, the other inputs omitted: a placeholder can fail validation before the
      // slot under test is reached (random's format sat behind its other inputs)
      for (const slot of keys ?? [])
        for (const [form, x] of [
          ['data', D],
          ['value', V],
        ] as const) {
          const alone = await timed([{ op, [slot]: x }])
          if (alone > LIMIT_MS)
            slow.push(`${op}.${slot} (alone, ${form}): ${Math.round(alone)} ms`)
          const full: Record<string, unknown> = { op }
          for (const k of keys ?? []) full[k] = plausible(k)
          full[slot] = x
          const ms = await timed([full])
          if (ms > LIMIT_MS)
            slow.push(`${op}.${slot} (${form}): ${Math.round(ms)} ms`)
        }
      // an input given as an ARRAY of names or a record of paths (varsImport, varsExport)
      for (const slot of keys ?? []) {
        for (const shaped of [[D], { a: D }]) {
          const step: Record<string, unknown> = { op }
          for (const k of keys ?? []) step[k] = plausible(k)
          step[slot] = shaped
          const ms = await timed([step])
          if (ms > LIMIT_MS)
            slow.push(
              `${op}.${slot} (${
                Array.isArray(shaped) ? '[D]' : '{a: D}'
              }): ${Math.round(ms)} ms`
            )
        }
      }
    }
    const opMs = await timed([{ op: D }])
    if (opMs > LIMIT_MS) slow.push(`step.op: ${Math.round(opMs)} ms`)
    expect(slow).toEqual([])
  }, 120_000)

  it('every input of every battery atom (from its own schema)', async () => {
    const vm = new AgentVM(batteryAtoms)
    const atoms = Object.entries(batteryAtoms as Record<string, any>)
    expect(atoms.length).toBeGreaterThan(3) // apparatus
    const slow: string[] = []
    for (const [op, atom] of atoms) {
      const keys = Object.keys(atom.inputSchema?.schema?.properties ?? {})
      for (const slot of keys)
        for (const [form, x] of [
          ['data', D],
          ['value', V],
        ] as const) {
          const alone = await timed([{ op, [slot]: x }], vm)
          if (alone > LIMIT_MS)
            slow.push(`${op}.${slot} (alone, ${form}): ${Math.round(alone)} ms`)
          const full: Record<string, unknown> = { op }
          for (const k of keys) full[k] = plausible(k)
          full[slot] = x
          const ms = await timed([full], vm)
          if (ms > LIMIT_MS)
            slow.push(`${op}.${slot} (${form}): ${Math.round(ms)} ms`)
        }
    }
    expect(slow).toEqual([])
  }, 120_000)
})
