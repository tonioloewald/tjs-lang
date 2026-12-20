/**
 * The battery atoms on the VM's public surface (0.15).
 *
 * They were part of the VM's files and reached into it; now they are host atoms, exported only
 * by `tjs-lang/batteries`. Two things the VM used to do for them they now do themselves, and
 * each is held here to what the VM does:
 *
 *   - a COLLECTION NAME is at most the VM's name limit, and a longer one ENDS THE RUN (the VM's
 *     own store atoms refuse it the same way, through an internal funnel a host atom has no
 *     access to);
 *   - an IMAGE URL is admitted through the public `admitFetchUrl`, with the run's allowlist and
 *     each parse charged to the run.
 *
 * Rows run `transpile()` output.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { transpile } from '../lang/core'
import { AgentVM } from '../vm/ast'
import { V8_HASHED_LENGTH } from '../vm/guest-key-map'
import { urlParseSteps, URL_MAX } from '../vm/runtime'
import { FUEL_PER_METER_STEP } from '../vm/string-methods'
import * as entry from './index'
import { batteryAtoms, COLLECTION_NAME_MAX } from './atoms'

const vm = () => new AgentVM(batteryAtoms, { coreAtoms: 'all' })

/** A store that records what it is handed. */
function spyStore() {
  const seen: Array<[string, number]> = []
  const note = (method: string) => async (name: string) => {
    seen.push([method, name.length])
    return []
  }
  return {
    seen,
    store: {
      get: async () => undefined,
      set: async () => undefined,
      createCollection: note('createCollection'),
      vectorAdd: note('vectorAdd'),
      vectorSearch: note('vectorSearch'),
    },
  }
}

const CALLS: Array<[string, (name: string) => string]> = [
  [
    'storeCreateCollection',
    (n) => `storeCreateCollection({ collection: ${n}, dimension: 3 })`,
  ],
  [
    'storeVectorAdd',
    (n) =>
      `storeVectorAdd({ collection: ${n}, doc: { embedding: [1, 2, 3] } })`,
  ],
  [
    'storeSearch',
    (n) => `storeSearch({ collection: ${n}, queryVector: [1, 2, 3] })`,
  ],
]

describe('tjs-lang/batteries exports the atoms', () => {
  it('the six atoms and the table to register them', () => {
    expect(Object.keys(batteryAtoms).sort()).toEqual([
      'llmPredictBattery',
      'llmVision',
      'storeCreateCollection',
      'storeSearch',
      'storeVectorAdd',
      'storeVectorize',
    ])
    expect(entry.batteryAtoms).toBe(batteryAtoms)
    for (const [name, atom] of Object.entries(batteryAtoms))
      expect([name, (entry as any)[name]]).toEqual([name, atom])
  })

  it('each is IO, and the VM resolves its inputs (so they cross as checked copies)', () => {
    for (const [name, atom] of Object.entries(batteryAtoms) as any)
      expect([name, atom.effects, atom.resolveInputs]).toEqual([
        name,
        'io',
        true,
      ])
  })
})

describe('a collection name is a name', () => {
  it("the battery's limit is the VM's", () => {
    expect(COLLECTION_NAME_MAX).toBe(V8_HASHED_LENGTH)
  })

  for (const [op, call] of CALLS) {
    it(`${op}: a name at the limit reaches the store, one more ends the run`, async () => {
      const { seen, store } = spyStore()
      const at = await vm().run(
        transpile(`function f() {
  const r = ${call(`'n'.repeat(${COLLECTION_NAME_MAX})`)}
  return { ok: 1 }
}`).ast,
        {},
        { fuel: 1e5, capabilities: { store } }
      )
      expect(at.error?.message).toBeUndefined()
      expect(seen.map(([, n]) => n)).toEqual([COLLECTION_NAME_MAX])

      // CAUGHT by the agent, and the run still ends: the refusal is the run's halt, not an
      // error to retry in a loop
      const over = await vm().run(
        transpile(`function f() {
  let caught = 'no'
  try {
    const r = ${call(`'n'.repeat(${COLLECTION_NAME_MAX + 1})`)}
  } catch (e) {
    caught = 'yes'
  }
  return { caught }
}`).ast,
        {},
        { fuel: 1e5, capabilities: { store } }
      )
      expect(String(over.error?.message)).toMatch(
        new RegExp(
          `the collection name is ${
            COLLECTION_NAME_MAX + 1
          } characters; a key is a name, at most ${COLLECTION_NAME_MAX}`
        )
      )
      expect((over.result as any)?.caught).toBeUndefined()
      // the store never saw it
      expect(seen.map(([, n]) => n)).toEqual([COLLECTION_NAME_MAX])
    })
  }

  it("the words are the VM's own, atom for atom", async () => {
    // the core `storeVectorSearch` goes through the VM's funnel; `storeSearch` is the battery's
    const { store } = spyStore()
    const long = `'n'.repeat(${COLLECTION_NAME_MAX + 1})`
    const message = async (call: string) =>
      (
        await vm().run(
          transpile(`function f() {
  const r = ${call}
  return { ok: 1 }
}`).ast,
          {},
          { fuel: 1e5, capabilities: { store } }
        )
      ).error?.message
    expect(
      await message(
        `storeSearch({ collection: ${long}, queryVector: [1, 2, 3] })`
      )
    ).toBe(
      await message(
        `storeVectorSearch({ collection: ${long}, vector: [1, 2, 3] })`
      )
    )
  })

  it('a store without the method is an ordinary error, caught, whatever the name', async () => {
    const r = await vm().run(
      transpile(`function f() {
  let caught = 'no'
  try {
    const r = storeCreateCollection({ collection: 'n'.repeat(${
      COLLECTION_NAME_MAX + 1
    }), dimension: 3 })
  } catch (e) {
    caught = 'yes'
  }
  return { caught }
}`).ast,
      {},
      {
        fuel: 1e5,
        capabilities: {
          store: { get: async () => undefined, set: async () => undefined },
        },
      }
    )
    expect(r.error?.message).toBeUndefined()
    expect(r.result).toEqual({ caught: 'yes' })
  })
})

describe('an image URL is admitted by the run’s policy, and paid for', () => {
  const AGENT = transpile(`function f({ url = '' }) {
  const r = llmVision({ prompt: 'what is this', images: [url] })
  return { r }
}`).ast
  const see = async (
    url: string,
    context?: Record<string, unknown>,
    fuel = 1e6
  ) => {
    let sent: unknown
    const r = await vm().run(
      AGENT,
      { url },
      {
        fuel,
        context,
        capabilities: {
          llmBattery: {
            predict: async (_s: string, user: any) => {
              sent = user.images
              return { role: 'assistant', content: 'ok' }
            },
          },
        },
      }
    )
    return { sent, error: r.error?.message, fuel: r.fuelUsed }
  }

  it('no allowlist: an http image is refused, inline data passes', async () => {
    const refused = await see('https://images.example.com/a.png')
    expect(refused.sent).toBeUndefined()
    expect(refused.error).toMatch(
      /image URL refused \(Fetch blocked: no allowedFetchDomains configured\)/
    )
    const inline = 'data:image/png;base64,AAAA'
    expect((await see(inline)).sent).toEqual([inline])
  })

  it('the allowlist is the run’s, and what is forwarded is the admitted URL', async () => {
    const context = { allowedFetchDomains: ['images.example.com'] }
    expect(
      (await see('https://IMAGES.example.com:443/a/../b.png', context)).sent
    ).toEqual(['https://images.example.com/b.png'])
    expect(
      (await see('https://other.example.com/a.png', context)).error
    ).toMatch(/image URL refused \(Fetch blocked: domain not in allowlist\)/)
  })

  it('a private address needs the run’s opt-in', async () => {
    const list = { allowedFetchDomains: ['127.0.0.1:8080'] }
    expect((await see('http://127.0.0.1:8080/a.png', list)).error).toMatch(
      /image URL refused/
    )
    expect(
      (
        await see('http://127.0.0.1:8080/a.png', {
          ...list,
          allowPrivateNetwork: true,
        })
      ).sent
    ).toEqual(['http://127.0.0.1:8080/a.png'])
  })

  it('the parse is charged to the run: the square of the URL’s length', async () => {
    const context = { allowedFetchDomains: ['images.example.com'] }
    const urlOf = (n: number) =>
      'https://images.example.com/' + 'p'.repeat(n - 27)
    const [short, long] = [
      await see(urlOf(100), context),
      await see(urlOf(URL_MAX), context),
    ]
    expect((long.sent as string[])[0].length).toBe(URL_MAX)
    const owed =
      (urlParseSteps(URL_MAX) - urlParseSteps(100)) * FUEL_PER_METER_STEP
    expect(long.fuel - short.fuel).toBeGreaterThanOrEqual(owed)
    expect(owed).toBeGreaterThan(15)
  })
})

describe('the batteries are written the way a host writes its own atoms', () => {
  it('no file of the batteries imports a file of the VM: the VM is its public entry', () => {
    const DIR = join(import.meta.dir)
    const files = readdirSync(DIR).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts')
    )
    expect(files).toContain('atoms.ts')
    expect(files).toContain('guest-admission.ts')
    const imports = new Set<string>()
    for (const f of files) {
      const source = ts.createSourceFile(
        f,
        readFileSync(join(DIR, f), 'utf8'),
        ts.ScriptTarget.Latest,
        true
      )
      const visit = (node: ts.Node): void => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        )
          imports.add(node.moduleSpecifier.text)
        if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])
        )
          imports.add(node.arguments[0].text)
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    // the VM by its package name, never a path into src/vm
    expect([...imports].filter((m) => /(^|\/)vm(\/|$)/.test(m))).toEqual([])
    expect([...imports]).toContain('tjs-lang/vm-ast')
    // everything else: the batteries' own files, two shared leaves, the schema library, node
    expect(
      [...imports]
        .filter((m) => !m.startsWith('./') && !m.startsWith('node:'))
        .sort()
    ).toEqual([
      '../message-text',
      '../number-vector',
      'tjs-lang/vm-ast',
      'tosijs-schema',
    ])
  })
})

describe('the guards that parse the VM still read the battery atoms', () => {
  it('BATTERY_ATOM_FILES is the atoms file and every batteries file it imports', async () => {
    // The atoms left src/vm in 0.15; the guards that scan src/vm add this list, so that the
    // atoms did not leave the lists. It must be the whole of what runs in a run: the atoms
    // file and, transitively, each file of this directory it imports.
    const { BATTERY_ATOM_FILES } = await import(
      '../vm/battery-atom-files.probe'
    )
    const DIR = join(import.meta.dir)
    const reached = new Set<string>()
    const follow = (file: string) => {
      if (reached.has(file)) return
      reached.add(file)
      const source = ts.createSourceFile(
        file,
        readFileSync(join(DIR, file), 'utf8'),
        ts.ScriptTarget.Latest,
        true
      )
      for (const st of source.statements)
        if (
          (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) &&
          st.moduleSpecifier &&
          ts.isStringLiteral(st.moduleSpecifier) &&
          st.moduleSpecifier.text.startsWith('./')
        )
          follow(st.moduleSpecifier.text.slice(2) + '.ts')
    }
    follow('atoms.ts')
    expect([...reached].sort().map((f) => `../batteries/${f}`)).toEqual(
      [...BATTERY_ATOM_FILES].sort()
    )
  })
})

describe('the published bundle, in real node', () => {
  // The bundle keeps the VM external, by its package name. What that buys is checked where it
  // is true: in `node`, against dist/, where `tjs-lang/vm`, `tjs-lang/vm-ast` and the VM the
  // battery atoms were defined by are one module.
  const ROOT = join(import.meta.dir, '..', '..')
  const built = existsSync(join(ROOT, 'dist', 'tjs-batteries.js'))
  const hasNode = Bun.spawnSync(['node', '--version']).exitCode === 0
  if (process.env.CI)
    it('the bundle and node exist in CI', () => {
      expect(built).toBe(true)
      expect(hasNode).toBe(true)
    })
  if (!built || !hasNode) return

  const node = (body: string) => {
    const r = Bun.spawnSync(['node', '--input-type=module', '-e', body], {
      cwd: ROOT,
    })
    return (r.stdout.toString() + r.stderr.toString()).trim()
  }
  const STORE = transpile(`function f({ name = 'docs' }) {
  storeCreateCollection({ collection: name, dimension: 3 })
  storeVectorAdd({ collection: name, doc: { id: 'a', embedding: [1, 0, 0] } })
  storeVectorAdd({ collection: name, doc: { id: 'b', embedding: [0, 1, 0] } })
  const found = storeSearch({ collection: name, queryVector: [1, 0, 0], k: 1 })
  const ids = found.map((d) => d.id)
  return { ids }
}`).ast

  it('one VM: the atoms run on an AgentVM from either entry name, against the real store', () => {
    const out = node(`
      import { AgentVM, AgentError } from 'tjs-lang/vm'
      import { AgentVM as SameVM } from 'tjs-lang/vm-ast'
      import { batteryAtoms, createBatteries } from 'tjs-lang/batteries'
      import * as vm from 'tjs-lang/vm-ast'
      import * as main from 'tjs-lang'
      const ast = ${JSON.stringify(STORE)}
      const run = (name) => new AgentVM(batteryAtoms).run(ast, { name }, { fuel: 1e5, capabilities: createBatteries() })
      const ok = await run('docs')
      const long = await run('n'.repeat(${COLLECTION_NAME_MAX + 1}))
      console.log(JSON.stringify({
        same: AgentVM === SameVM,
        ids: ok.result?.ids,
        error: ok.error?.message,
        refused: /a key is a name, at most ${COLLECTION_NAME_MAX}/.test(String(long.error?.message)),
        vmError: long.error instanceof AgentError,
        onVm: 'batteryAtoms' in vm,
        onMain: 'batteryAtoms' in main || 'getBatteries' in main,
      }))
    `)
    expect(out).toBe(
      JSON.stringify({
        same: true,
        ids: ['a'],
        refused: true,
        vmError: true,
        onVm: false,
        onMain: false,
      })
    )
  })
})
