/**
 * `ATOM_CAPABILITY` says which capability each effectful core atom reads. `Eval` and
 * `SafeFunction` give code the atoms of the capabilities their caller passed, so a wrong row is
 * an atom reachable without its capability's grant, or a grant that reaches nothing.
 *
 * The type holds the KEYS (an effectful atom with no row does not compile). This holds the
 * VALUES, by behaviour: every effectful atom is run against a capabilities object that
 * records each key read from it, with inputs built from the atom's own schema.
 */
import { describe, it, expect } from 'bun:test'
import { AgentVM, coreAtoms, EFFECTFUL_CORE_OPS } from './ast'
import { ATOM_CAPABILITY, atomsOfCapability } from './atom-capabilities'

/** A value for an input, from the atom's JSON schema. */
const sample = (schema: any, name = ''): any => {
  if (!schema || typeof schema !== 'object') return 'x'
  if (schema.enum) return schema.enum[0]
  if (schema.anyOf) return sample(schema.anyOf[0], name)
  const t = Array.isArray(schema.type) ? schema.type[0] : schema.type
  if (t === 'string')
    return name === 'url'
      ? 'https://example.com/x'
      : name === 'token'
      ? 'proc_x'
      : 'k'
  if (t === 'number' || t === 'integer') return 1
  if (t === 'boolean') return true
  if (t === 'array') return []
  if (t === 'object')
    return Object.fromEntries(
      Object.entries(schema.properties ?? {})
        .filter(([k]) => (schema.required ?? []).includes(k))
        .map(([k, v]) => [k, sample(v, k)])
    )
  return name === 'steps' || name === 'ast' ? { op: 'seq', steps: [] } : 'k'
}

/** Runs one atom and returns the capability keys it read. */
async function capabilitiesRead(op: string): Promise<string[]> {
  const atom: any = (coreAtoms as any)[op]
  const inputs = sample(atom.inputSchema?.schema ?? atom.inputSchema)
  const read = new Set<string>()
  // whatever is asked of a capability, it answers; what matters is that it was asked
  const leaf = (): any =>
    new Proxy(function () {}, {
      get: (_t, k) =>
        typeof k === 'symbol' || k === 'then' ? undefined : leaf(),
      apply: async () => ({ ok: true }),
    })
  const note = (k: string | symbol) => typeof k === 'string' && read.add(k)
  const capabilities = new Proxy(
    {},
    {
      get: (_t, k) => (note(k), typeof k === 'symbol' ? undefined : leaf()),
      has: (_t, k) => (note(k), true),
      getOwnPropertyDescriptor: (_t, k) => (
        note(k), { configurable: true, enumerable: true, value: leaf() }
      ),
      ownKeys: () => [],
    }
  )
  // hand-built: one step that calls the atom with nothing around it, which no source compiles to
  const ast = {
    $ajs: 2,
    op: 'seq',
    steps: [
      { op, ...inputs, result: 'r' },
      { op: 'return', value: { ok: true } },
    ],
  }
  await new AgentVM({}, { coreAtoms: 'all' }).run(
    ast as any,
    {},
    {
      fuel: 1000,
      timeoutMs: 2000,
      capabilities: capabilities as any,
      context: { allowedFetchDomains: ['example.com'] },
    }
  )
  return [...read].sort()
}

/**
 * Atoms whose sample input is refused before the capability is read. Each is held to "reads
 * nothing else"; that it reads its own is not shown here.
 */
const REFUSED_BEFORE_THE_READ: Record<string, string> = {
  storeQueryWhere:
    'its predicate must be a canonical verified predicate, which a schema sample is not',
}

describe('ATOM_CAPABILITY', () => {
  it('has a row for every effectful core atom, and for nothing else', () => {
    expect(Object.keys(ATOM_CAPABILITY).sort()).toEqual(
      [...EFFECTFUL_CORE_OPS].sort()
    )
  })

  for (const op of EFFECTFUL_CORE_OPS) {
    const declared = ATOM_CAPABILITY[op]
    it(`${op} reads ${
      declared === null ? 'no capability' : `'${declared}'`
    }`, async () => {
      const read = await capabilitiesRead(op)
      if (op in REFUSED_BEFORE_THE_READ) expect(read).toEqual([])
      else expect(read).toEqual(declared === null ? [] : [declared])
    })
  }

  it('the exceptions are still exceptions', async () => {
    // an atom listed above that now reaches its capability should leave the list
    for (const op of Object.keys(REFUSED_BEFORE_THE_READ))
      expect(await capabilitiesRead(op)).toEqual([])
  })

  it('a pure atom reads none', async () => {
    // the apparatus sees a read when there is one (above), and none where there is none
    const pure = Object.keys(coreAtoms).filter(
      (op) => !(EFFECTFUL_CORE_OPS as readonly string[]).includes(op)
    )
    expect(pure.length).toBe(33)
    for (const op of ['jsonParse', 'template', 'varSet'].filter((o) =>
      pure.includes(o)
    ))
      expect(await capabilitiesRead(op)).toEqual([])
  })

  it('atomsOfCapability lists the atoms of a capability', () => {
    expect(atomsOfCapability('fetch')).toEqual(['httpFetch'])
    expect(atomsOfCapability('random')).toEqual(['random', 'uuid'])
    expect(atomsOfCapability('store')).toEqual([
      'storeGet',
      'storeSet',
      'storeQuery',
      'storeQueryWhere',
      'storeVectorSearch',
      'cache',
    ])
    expect(atomsOfCapability('nope')).toEqual([])
  })
})
