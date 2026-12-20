/**
 * The VM's public surface is a list someone wrote, and this holds it (0.15, #5021).
 *
 * The entries used to `export * from './runtime'`: 161 names, the VM's internals among them
 * (`guestStoreOf`, `admitName`, `membraneValue`, `newScopeState`). An exported internal is one
 * a host can call out of order and one we can never change. `src/vm/public.ts` is now the
 * list; this test reads what each entry REALLY exports (TypeScript's checker, so types count
 * and a re-export cannot hide) and fails on any name that is not below.
 *
 * Adding a name is a decision: add it here and in `public.ts`, and say in the commit who it
 * is for (a host, or an atom author). See `docs/vm-package.md`.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')

const PUBLIC = {
  values: [
    'ABANDON_GRACE_MS',
    'ARG_BYTES_PER_FUEL',
    'ATOM_CAPABILITY',
    'AgentError',
    'AgentVM',
    'DEFAULT_ARGS_MAX_BYTES',
    'DEFAULT_MAX_AST_SIZE',
    'DEFAULT_MAX_DEPTH',
    'DEFAULT_MAX_STORE_BYTES',
    'DEFAULT_PROCEDURE_TTL',
    'EFFECTFUL_CORE_OPS',
    'MAX_PROCEDURE_TOKEN',
    'PROCEDURE_TOKEN_PREFIX',
    'QUOTA_GROUPS',
    'admitFetchUrl',
    'allocate',
    'atomsOfCapability',
    'coreAtoms',
    'createChildScope',
    'createProcedureStore',
    'defineAtom',
    'egressValue',
    'isAgentError',
    'isBlockedUrl',
    'isProcedureToken',
    'releaseScope',
    'resolveValue',
    'seq',
    'storeOf',
    'systemClock',
    'systemRandom',
  ],
  types: [
    'AgentVMOptions',
    'Atom',
    'AtomDef',
    'AtomEffects',
    'AtomExec',
    'AtomOptions',
    'Capabilities',
    'CapabilityCall',
    'CostOverride',
    'ExprNode',
    'MembraneResult',
    'OpCode',
    'ProcedureCall',
    'ProcedurePut',
    'ProcedureStore',
    'ProcedureStoreOptions',
    'RunOptions',
    'RunResult',
    'RuntimeContext',
    'SchemaShape',
    'TimeoutOverride',
    'TraceEvent',
  ],
}

/** Every name a module exports, read with the checker: `[values, types]`, sorted. */
function exportsOf(
  files: string[]
): Record<string, { values: string[]; types: string[] }> {
  const paths = files.map((f) => join(ROOT, f))
  const program = ts.createProgram(paths, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
  })
  const checker = program.getTypeChecker()
  const out: Record<string, { values: string[]; types: string[] }> = {}
  files.forEach((f, i) => {
    const symbol = checker.getSymbolAtLocation(
      program.getSourceFile(paths[i])!
    )!
    const values: string[] = []
    const types: string[] = []
    for (const x of checker.getExportsOfModule(symbol)) {
      const target =
        x.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(x) : x
      ;(target.flags & ts.SymbolFlags.Value ? values : types).push(x.name)
    }
    out[f] = { values: values.sort(), types: types.sort() }
  })
  return out
}

describe("the VM's public surface", () => {
  const ENTRIES = ['src/vm/ast.ts', 'src/vm/index.ts']
  const found = exportsOf(ENTRIES)

  for (const entry of ENTRIES)
    it(`${entry} exports the list and nothing else`, () => {
      expect(found[entry].values).toEqual(PUBLIC.values)
      expect(found[entry].types).toEqual(PUBLIC.types)
    })

  it('the list is the size it was reviewed at', () => {
    // 161 before the list. A number, so that growth is seen as growth.
    // 54 until the battery atoms left for `tjs-lang/batteries` (0.15): `batteryAtoms` went.
    expect(PUBLIC.values.length + PUBLIC.types.length).toBe(53)
    expect([...PUBLIC.values].sort()).toEqual(PUBLIC.values)
    expect([...PUBLIC.types].sort()).toEqual(PUBLIC.types)
  })

  it('no entry re-exports a VM module whole', () => {
    // `export *` from the list, and from nothing else under src/vm
    const stars = (file: string) => {
      const source = ts.createSourceFile(
        file,
        readFileSync(join(ROOT, file), 'utf8'),
        ts.ScriptTarget.Latest,
        true
      )
      return source.statements
        .filter(
          (s): s is ts.ExportDeclaration =>
            ts.isExportDeclaration(s) && !s.exportClause
        )
        .map((s) => (s.moduleSpecifier as ts.StringLiteral).text)
    }
    expect(stars('src/vm/ast.ts')).toEqual(['./public'])
    expect(stars('src/vm/index.ts')).toEqual(['./public'])
    expect(stars('src/vm/public.ts')).toEqual([])
    const main = stars('src/index.ts')
    expect(
      main.filter(
        (m) => m.startsWith('./vm') || m === './runtime' || m === './atoms'
      )
    ).toEqual(['./vm/public'])
    // ...and no batteries (0.15): the main entry is the language and the VM's list
    expect(main.filter((m) => m.includes('batteries'))).toEqual([])
  })

  it('the main entry leaks no VM value past the list', async () => {
    // A value the main entry exports that IS one of the runtime's own must be on the list,
    // whatever route it took to get there (a legacy re-export, another module's `export *`).
    const main: Record<string, unknown> = await import('../index')
    const internals: Record<string, unknown> = {
      ...(await import('./runtime')),
      ...(await import('./vm')),
      ...(await import('./procedure-store')),
    }
    const leaked = Object.keys(internals).filter(
      (k) => k in main && main[k] === internals[k] && !PUBLIC.values.includes(k)
    )
    expect(leaked).toEqual([])
    // the apparatus: the list itself does come through, so the comparison can see a value
    expect(main.AgentVM).toBe(internals.AgentVM)
    expect(main.defineAtom).toBe(internals.defineAtom)
  })

  it('what the VM keeps to itself stays there', () => {
    // named here because each has been asked for, or was a finding
    for (const internal of [
      'guestStoreOf',
      'admitName',
      'membraneValue',
      'newScopeState',
      'guestValue',
      'setGuestKey',
      'evaluateExpr',
      'methodBudgets',
      'recordVmEvent',
      'JsonMeasure',
      // what the battery atoms imported until 0.15, when they were rewritten on the list:
      // the first three they now do themselves, the rest `admitFetchUrl(url, ctx, op)` does
      'admitTools',
      'admitResponseFormat',
      'admitGuestSchema',
      'urlMeter',
      'policyList',
      'reduceThrown',
      'quoted',
      'searchCount',
    ])
      expect(PUBLIC.values).not.toContain(internal)
  })
})

describe('the batteries are their own entry (0.15)', () => {
  // The LM Studio capabilities AND the atoms that reach them: `tjs-lang/batteries`, and no
  // other entry. They are a development convenience, and code a host does not ask for should
  // not be in the VM it runs untrusted programs on.
  const BATTERY_ATOMS = [
    'batteryAtoms',
    'llmPredictBattery',
    'llmVision',
    'storeCreateCollection',
    'storeSearch',
    'storeVectorAdd',
    'storeVectorize',
  ]
  const CAPABILITIES = [
    'LocalModels',
    'createBatteries',
    'getBatteries',
    'getLLMCapability',
    'getStandardCapabilities',
    'getStoreCapabilityDefault',
  ]
  const found = exportsOf([
    'src/batteries/index.ts',
    'src/vm/ast.ts',
    'src/vm/index.ts',
    'src/index.ts',
  ])

  it('tjs-lang/batteries exports the capabilities and the atoms, and nothing else', () => {
    expect(found['src/batteries/index.ts'].values).toEqual(
      [...BATTERY_ATOMS, ...CAPABILITIES].sort()
    )
    expect(found['src/batteries/index.ts'].types).toEqual([])
  })

  it('no other entry exports a battery', () => {
    for (const entry of ['src/vm/ast.ts', 'src/vm/index.ts', 'src/index.ts'])
      expect([
        entry,
        found[entry].values.filter((name) =>
          [...BATTERY_ATOMS, ...CAPABILITIES].includes(name)
        ),
      ]).toEqual([entry, []])
    // the apparatus: the main entry's exports were read (it has the VM's and the language's)
    expect(found['src/index.ts'].values).toContain('AgentVM')
    expect(found['src/index.ts'].values).toContain('transpile')
  })

  it('the battery atoms are defined by the VM the host imports, not a second copy', async () => {
    // the atoms import the VM by its package name; here that is the same module the entries
    // re-export, so an atom's errors are the VM's AgentError (in the built bundle the name
    // stays external: the next row reads dist/)
    const { batteryAtoms } = await import('../batteries')
    const vm = await import('./ast')
    const viaName: any = await import('tjs-lang/vm-ast')
    expect(viaName.AgentVM).toBe(vm.AgentVM)
    expect(viaName.defineAtom).toBe(vm.defineAtom)
    expect(Object.keys(batteryAtoms).length).toBe(6)
  })

  it('the built batteries bundle imports the VM by name and holds none of it', () => {
    const path = join(ROOT, 'dist', 'tjs-batteries.js')
    let bundle: string
    try {
      bundle = readFileSync(path, 'utf8')
    } catch {
      // no build here: CI builds before it tests, and requires dist/ (bundle-size.test.ts)
      if (process.env.CI) throw new Error('dist/tjs-batteries.js is missing')
      return
    }
    expect(bundle).toMatch(/from\s*["']tjs-lang\/vm-ast["']/)
    // names only the VM's runtime has: a second copy would bring them along
    for (const internal of ['Out of Fuel', 'membraneMaxBytes', 'maxHeapBytes'])
      expect([internal, bundle.includes(internal)]).toEqual([internal, false])
  })
})
