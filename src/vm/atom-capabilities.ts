/**
 * The capability each effectful core atom reads, or `null` for an atom that reads none (it is
 * effectful for another reason: the console atoms have an effect outside the run, and
 * `memoize` keeps values across steps).
 *
 * `Eval` and `SafeFunction` read this to give code the atoms that go with the capabilities
 * their caller passed (0.15, owner 2026-12-09): the capability is the whole statement of what
 * the code may reach, and there is no second list that has to agree with it. A reviewer reads
 * it the other way: what does granting `store` make reachable?
 *
 * Kept true two ways. The type: keyed by `EFFECTFUL_CORE_OPS`, so an effectful atom with no
 * entry does not compile. The values: `atom-capabilities.test.ts` runs every atom against a
 * capabilities object that records what is read from it.
 *
 * A leaf: types only from the runtime, so the transpiler side can import it.
 */
import type { EFFECTFUL_CORE_OPS } from './runtime'

type EffectfulOp = (typeof EFFECTFUL_CORE_OPS)[number]

// Frozen: a table that decides what code may reach is not one a module can edit at run time.
export const ATOM_CAPABILITY = Object.freeze({
  httpFetch: 'fetch',
  storeGet: 'store',
  storeSet: 'store',
  storeQuery: 'store',
  storeQueryWhere: 'store',
  storeVectorSearch: 'store',
  cache: 'store',
  llmPredict: 'llm',
  agentRun: 'agent',
  transpileCode: 'code',
  runCode: 'code',
  random: 'random',
  uuid: 'random',
  storeProcedure: 'procedures',
  releaseProcedure: 'procedures',
  clearExpiredProcedures: 'procedures',
  xmlParse: 'xml',
  consoleLog: null,
  consoleWarn: null,
  consoleError: null,
  memoize: null,
} as const satisfies Record<EffectfulOp, string | null>)

/** The core atoms that read `capability`, in the table's order. */
export function atomsOfCapability(capability: string): string[] {
  return Object.entries(ATOM_CAPABILITY)
    .filter(([, needs]) => needs === capability)
    .map(([op]) => op)
}
