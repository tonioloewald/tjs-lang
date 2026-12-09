/**
 * THE public surface of the VM: every name `tjs-lang/vm`, `tjs-lang/vm-ast` and the main entry
 * export from it, written out.
 *
 * It was `export * from './runtime'`, which published 161 names, the VM's own internals among
 * them (`guestStoreOf`, `admitName`, `membraneValue`, `newScopeState`, `allocate`'s siblings).
 * An internal that is exported is one a host can call out of order, and one we cannot change.
 *
 * Three groups, and nothing else:
 *   - for a HOST: the VM, its options and results, the procedure store, the constants a host
 *     reads, the tables that say what the core atoms are and what they reach;
 *   - for an ATOM AUTHOR: `defineAtom`, the types an atom names, and the few functions an
 *     atom calls (`storeOf`, `egressValue`, `allocate`, and for an atom that runs steps,
 *     `seq`, `createChildScope`, `releaseScope`, `resolveValue`);
 *   - the AST's types.
 *
 * An atom that needs anything else is a core atom. Adding a name here is a decision:
 * `export-surface.test.ts` holds the list, by reading what each entry really exports.
 * See `docs/vm-package.md`.
 */

// --- for a host -------------------------------------------------------------------------
export { AgentVM, DEFAULT_ARGS_MAX_BYTES, ARG_BYTES_PER_FUEL } from './vm'
export type { AgentVMOptions } from './vm'
export type { RunOptions } from './admission'
export {
  AgentError,
  isAgentError,
  coreAtoms,
  EFFECTFUL_CORE_OPS,
  QUOTA_GROUPS,
  DEFAULT_MAX_DEPTH,
  ABANDON_GRACE_MS,
  // what a host's own fetch capability or fetch atom asks before it connects
  isBlockedUrl,
  admitFetchUrl,
} from './runtime'
export type {
  Capabilities,
  CapabilityCall,
  CostOverride,
  TimeoutOverride,
  RunResult,
  TraceEvent,
} from './runtime'
export { ATOM_CAPABILITY, atomsOfCapability } from './atom-capabilities'
export {
  createProcedureStore,
  isProcedureToken,
  PROCEDURE_TOKEN_PREFIX,
  MAX_PROCEDURE_TOKEN,
  DEFAULT_PROCEDURE_TTL,
  DEFAULT_MAX_AST_SIZE,
  DEFAULT_MAX_STORE_BYTES,
} from './procedure-store'
export type {
  ProcedureStore,
  ProcedureStoreOptions,
  ProcedurePut,
  ProcedureCall,
} from './procedure-store'
export { systemClock, systemRandom } from './system-sources'

// --- for an atom author -----------------------------------------------------------------
export {
  defineAtom,
  storeOf,
  egressValue,
  allocate,
  // an atom that takes STEPS as input runs them with these
  seq,
  createChildScope,
  releaseScope,
  resolveValue,
} from './runtime'
export type {
  Atom,
  AtomDef,
  AtomEffects,
  AtomExec,
  AtomOptions,
  RuntimeContext,
  MembraneResult,
  SchemaShape,
} from './runtime'

// --- the AST ----------------------------------------------------------------------------
export type { ExprNode, OpCode } from './runtime'
